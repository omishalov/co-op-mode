import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { composePrompt, whyNotShown, type LocalFile } from '../attachments.ts';
import { collectShared, readFile, runCommand, shareFile, writeFile } from '../workspace/tools.ts';
import type { CaughtUp, FinishedTurn, PickedUp, WorkspaceHost } from '../workspace/workspace.ts';
import type { WorkspaceSettings } from '../../protocol.ts';
import { toLocal, toPortable } from './transcript.ts';
import { TurnError, type PaidBy, type RunnerInfo, type Steering, type TurnEmitter, type TurnInput, type TurnResult, type TurnRunner } from './types.ts';

/** A reply with a visual in it, so the frame it is shown in can be tried without a model. */
const VISUAL_SAMPLE = [
  'Here is a sample visual for {name}. No model was called; a real reply would draw something to do with the question.',
  '',
  '```visual',
  '<style>',
  '  .bars { display: flex; align-items: flex-end; gap: 14px; height: 150px; padding: 0 4px; border-bottom: 2px solid #1d2420; }',
  '  .bars div { flex: 1; background: #2f6f5e; border-radius: 3px 3px 0 0; transition: height 0.4s; }',
  '  .labels { display: flex; gap: 14px; padding: 6px 4px 0; font-size: 13px; color: #55605a; }',
  '  .labels span { flex: 1; text-align: center; }',
  '  button { margin-top: 14px; padding: 6px 12px; font: inherit; border: 1px solid #1d2420; border-radius: 3px; background: #fff; cursor: pointer; }',
  '</style>',
  '<strong>Messages sent this week</strong>',
  '<div class="bars" id="bars"></div>',
  '<div class="labels"><span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span></div>',
  '<button id="again">Shuffle the numbers</button> <span id="total"></span>',
  '<script>',
  '  const bars = document.getElementById("bars");',
  '  function draw() {',
  '    const values = Array.from({ length: 5 }, () => 20 + Math.round(Math.random() * 80));',
  '    bars.innerHTML = values.map((v) => `<div style="height:${v}%" title="${v}"></div>`).join("");',
  '    document.getElementById("total").textContent = `Total ${values.reduce((a, b) => a + b, 0)}`;',
  '  }',
  '  document.getElementById("again").addEventListener("click", draw);',
  '  draw();',
  '</script>',
  '```',
  '',
  'The button works: the visual runs its own script, sealed off from this page and from the network.',
].join('\n');

const MARKDOWN_SAMPLE = [
  'Here is a formatted sample for {name}. This is turn {turn} in the room, and no model was called.',
  '',
  '## What a turn does',
  '',
  '1. Waits for the lock, so only **one** reply runs at a time.',
  '2. Loads the shared session from the relay.',
  '3. Runs `claude -p` on the sender\'s computer.',
  '',
  '- Replies keep the colour of whoever paid.',
  '- The tab adds up each person\'s share.',
  '',
  '> A turn that fails leaves the session exactly as it was.',
  '',
  '```ts',
  'const turn = await room.requestTurn("hello");',
  'await turn.commit();',
  '```',
].join('\n');

/**
 * Stands in for Claude Code so rooms, the turn lock and transcript sync can be exercised
 * without a login or any model call. It keeps a small transcript of its own in the same
 * portable form the real runner uses.
 */
export class SimulatedRunner implements TurnRunner {
  constructor(
    private opts: {
      dataDir: string;
      wordDelayMs?: number;
      workspaces?: WorkspaceHost;
      /** For trying out a host: what this computer is to be taken as signed in with, and what each reply is to be said to cost. */
      paidBy?: PaidBy;
      costUsd?: number;
    },
  ) {}

  async info(): Promise<RunnerInfo> {
    return {
      kind: 'simulated',
      paidBy: await this.paidBy(),
      ready: true,
      summary: 'Simulated runner: replies are canned and no model is called',
      problems: [],
      workspace: this.opts.workspaces ? await this.opts.workspaces.status() : { ready: false, problems: ['This copy of the app was started without support for shared repositories.'] },
      details: {},
    };
  }

  /** No model is called, so nothing is paid. A test can have it stand in for a computer signed in some other way. */
  async paidBy(): Promise<PaidBy> {
    return this.opts.paidBy ?? 'nothing';
  }

  async release(roomId?: string): Promise<void> {
    await this.opts.workspaces?.release(roomId);
  }

  async catchUp(roomId: string, workspace: WorkspaceSettings & { rev: string | null; moved?: boolean; branch?: string }, author: string, say: (activity: string) => void): Promise<CaughtUp> {
    if (!this.opts.workspaces) throw new TurnError('This copy of the app was started without support for shared repositories.');
    return this.opts.workspaces.for(roomId, workspace, workspace.moved, workspace.branch).catchUp(workspace.rev, author, say);
  }

  async pickUp(roomId: string, workspace: WorkspaceSettings & { rev: string | null; moved?: boolean; branch?: string }): Promise<PickedUp> {
    if (!this.opts.workspaces) throw new TurnError('This copy of the app was started without support for shared repositories.');
    return this.opts.workspaces.for(roomId, workspace, workspace.moved, workspace.branch).pickUp(workspace.rev);
  }

  async runTurn(input: TurnInput, emit: TurnEmitter, signal: AbortSignal, steering?: Steering): Promise<TurnResult> {
    // Words the asker adds while the reply is being written are taken in at the next word, and said so in the reply.
    const steers: string[] = [];
    let over = false;
    if (steering) steering.take = (text) => (over ? 'The reply was already finished when this arrived. Send it as a message instead.' : input.summarize ? 'A turn that writes the note to start afresh from cannot be added to.' : (steers.push(text), null));
    try {
      return await this.simulate(input, emit, signal, steers);
    } finally {
      over = true;
      if (steering) steering.take = null;
    }
  }

  private async simulate(input: TurnInput, emit: TurnEmitter, signal: AbortSignal, steers: string[]): Promise<TurnResult> {
    const roomDir = join(this.opts.dataDir, 'rooms', input.roomId, 'work');
    mkdirSync(roomDir, { recursive: true });
    const local = input.transcript ? toLocal(input.transcript, roomDir) : '';
    const priorTurns = local.split('\n').filter((l) => l.includes('"type":"user"') && !l.includes('"steer":true')).length;

    // Mention "markdown" in a message to get a formatted sample back, for checking how replies look.
    // What a real turn would have been given, worked out the same way, so the attached files are checked too.
    const composed = composePrompt(input.speaker, input.prompt, input.attachments ?? [], input.workspace !== null, { setup: input.setup, chat: input.chat, tasks: input.tasks, ownChanges: input.ownChanges });
    // "task" in a message acts out Claude changing the room's task list: it adds one, and finishes the first open one.
    const firstOpen = input.tasks?.find((t) => !t.done);
    const taskBlock = /\btask/i.test(input.prompt)
      ? `\n\n\`\`\`tasks\nadd: Follow up on "${input.prompt.split('\n')[0]!.replace(/"/g, '').slice(0, 60)}"${firstOpen ? `\ndone: ${firstOpen.id}` : ''}\n\`\`\``
      : '';
    const context =
      (input.chat?.length ? ` It came with ${input.chat.length} chat ${input.chat.length === 1 ? 'message' : 'messages'}, the last from ${input.chat.at(-1)!.speaker}.` : '') +
      (input.tasks?.length ? ` The task list had ${input.tasks.length} on it.` : '') +
      (input.ownChanges?.length ? ` It was told of ${input.ownChanges.length === 1 ? 'a change' : `${input.ownChanges.length} changes`} made by hand, the last by ${input.ownChanges.at(-1)!.speaker}.` : '') +
      (input.setup?.length ? ` It was told of ${input.setup.length === 1 ? 'a change' : `${input.setup.length} changes`} to the room's setup.` : '') +
      (input.carried ? ` The conversation continues from a note of ${input.carried.length} characters.` : '');
    const files = (input.attachments ?? []).map((f) => `${f.name} (${whyNotShown(f) ? 'not shown to Claude' : f.kind === 'text' ? 'pasted into the message' : `shown to Claude as ${f.kind === 'pdf' ? 'a PDF' : 'an image'}`})`);
    const text = input.summarize
      ? `Simulated note for starting afresh, asked for by ${input.speaker}. The conversation had ${priorTurns} ${priorTurns === 1 ? 'turn' : 'turns'} before this; a real note would say where the work stands.` +
        (input.summarize.keep ? ` Asked to keep: ${input.summarize.keep}` : '')
      : /\bvisual\b/i.test(input.prompt)
      ? VISUAL_SAMPLE.replace('{name}', input.speaker)
      : /markdown/i.test(input.prompt)
      ? MARKDOWN_SAMPLE.replace('{name}', input.speaker).replace('{turn}', String(priorTurns + 1))
      : `Simulated reply to ${input.speaker}: "${input.prompt.slice(0, 200)}". ` +
        `This is turn ${priorTurns + 1} in the room, and no model was called. A real turn would use ${input.model} at ${input.effort} effort, ${input.web ? 'with' : 'without'} web access${
          input.agents === 'workflows' ? ', and could use subagents and workflows' : input.agents === 'subagents' ? ', and could use subagents' : ''
        }.` +
        (files.length ? ` It came with ${files.join(', ')}; ${composed.blocks.length ? 'Claude Code would get them in its structured input form' : 'they fit in the message as text'}.` : '') +
        context +
        taskBlock;
    const started = Date.now();
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // In a workspace room the container and the git handoff are real; only Claude is acted out.
    // Each turn adds a line to a notes file, the way Claude would with its tools.
    let finish: (() => Promise<FinishedTurn>) | null = null;
    let shared: LocalFile[] = [];
    if (input.workspace) {
      if (!this.opts.workspaces) throw new TurnError('This room works in a shared repository, and this copy of the app was started without support for that.');
      const workspace = this.opts.workspaces.for(input.roomId, input.workspace, input.workspace.moved, input.workspace.branch);
      const from = await workspace.prepare(input.workspace.rev, (label) => emit.activity(label), input.workspace.uploads, input.workspace.withBase);
      const target = { docker: this.opts.workspaces.docker, container: workspace.container };
      if (input.workspace.withBase) {
        // Asked to merge the base branch, as Claude would be: the merge is real, and where the two sides clash the room's side is kept.
        emit.activity('Running git merge refs/mp/base');
        const merged = await runCommand(target, 'git -c user.name=Simulated -c user.email=simulated@co-op-mode.invalid merge --no-edit -X ours refs/mp/base 2>&1');
        if (merged.failed) throw new TurnError(merged.text);
      } else {
        emit.activity('Editing co-op-mode-notes.md');
        const existing = await readFile(target, 'co-op-mode-notes.md', 1, 5000);
        const lines = existing.failed ? [] : existing.text.split('\n').filter((l) => /^\s*\d+\t/.test(l)).map((l) => l.replace(/^\s*\d+\t/, ''));
        lines.push(`- ${input.speaker}: ${input.prompt.split('\n')[0]!.slice(0, 120)}`);
        const written = await writeFile(target, 'co-op-mode-notes.md', `${lines.join('\n')}\n`);
        if (written.failed) throw new TurnError(written.text);
      }
      // "share" in the message hands the notes file to the room, through the same tool Claude would use.
      if (/\bshare\b/i.test(input.prompt)) {
        const outbox = join(this.opts.dataDir, 'rooms', input.roomId, 'outbox', randomUUID());
        emit.activity('Sharing co-op-mode-notes.md with the room');
        const answer = await shareFile({ ...target, outbox }, 'co-op-mode-notes.md');
        if (answer.failed) throw new TurnError(answer.text);
        shared = collectShared(outbox);
      }
      finish = () => workspace.finish(from, `${input.speaker}: ${input.prompt.split('\n')[0]!.slice(0, 72)}\n\nCo-op Mode room ${input.roomId}`, input.speaker);
    }
    // In a room with web access, a message that mentions "search" acts out a search and a page read.
    const pretendWeb = input.web && /search/i.test(input.prompt);
    if (pretendWeb) {
      emit.activity(`Searching the web for "${input.prompt.slice(0, 60)}"`);
      await pause((this.opts.wordDelayMs ?? 25) * 30);
      emit.activity('Reading example.com');
      await pause((this.opts.wordDelayMs ?? 25) * 30);
    }
    // In a room that allows them, a message that mentions "subagent" acts out two helpers at work, and one
    // that mentions "workflow" acts out a workflow, the way the room would be told of the real thing.
    const pretendHelpers = input.agents && !input.summarize && /subagent/i.test(input.prompt) ? 2 : 0;
    const pretendWorkflow = input.agents === 'workflows' && !input.summarize && /workflow/i.test(input.prompt);
    const beat = (this.opts.wordDelayMs ?? 25) * 20;
    const parts = Array.from({ length: pretendHelpers }, (_, i) => ({ id: `sim-helper-${i + 1}`, name: `part ${i + 1} of the work` }));
    for (const { id, name } of parts) {
      emit.helper?.({ id, kind: 'subagent', name });
      emit.activity(`Starting a subagent: ${name}`, { step: false });
    }
    if (parts.length) await pause(beat);
    // They work at the same time, as real ones do, and the second takes longer than the first.
    await Promise.all(
      parts.map(async ({ id, name }, i) => {
        const does = [input.workspace ? 'Running ls /workspace' : 'Searching the web for "an example"', 'Reading what it found', 'Checking it against the question'];
        for (let n = 0; n <= i + 1; n++) {
          emit.activity(`Subagent "${name}": ${does[n]}`, { id: `${id}-step-${n}`, helper: id, label: does[n] });
          await pause(beat * (1 + i));
          emit.done?.(`${id}-step-${n}`);
        }
        emit.helper?.({ id, done: true, report: `Simulated report from the helper given ${name}. A real helper would say what it found and what it changed.` });
      }),
    );
    if (pretendWorkflow) {
      emit.helper?.({ id: 'sim-workflow', kind: 'workflow', name: 'a sample sweep' });
      emit.activity('Running a workflow: a sample sweep', { step: false });
      await pause((this.opts.wordDelayMs ?? 25) * 20);
      emit.activity('The workflow: Reading README.md', { id: 'sim-workflow-step', helper: 'sim-workflow', label: 'Reading README.md' });
      await pause((this.opts.wordDelayMs ?? 25) * 20);
      emit.done?.('sim-workflow-step');
      emit.helper?.({ id: 'sim-workflow', done: true, report: 'Simulated workflow: one agent read the README.' });
    }
    const words = text.split(/(?<=\s)/);
    // A message that mentions "think" acts out a long think a few words in, during which nothing arrives.
    // One that mentions "linger" thinks for half a minute instead, long enough for others to line up behind it.
    const lingers = !input.summarize && /\blinger/i.test(input.prompt);
    const thinkAt = !input.summarize && (lingers || /\bthink/i.test(input.prompt)) ? Math.min(6, words.length - 1) : -1;
    const beats = lingers ? 60 : 12;
    // What was written, steers taken in included, and the steers themselves for the session.
    let reply = '';
    const taken: string[] = [];
    const say = (piece: string) => {
      reply += piece;
      emit.text(piece);
    };
    const takeIn = () => {
      for (const steer of steers.splice(0)) {
        taken.push(steer);
        say(`${reply && !reply.endsWith('\n\n') ? '\n\n' : ''}Taking in what ${input.speaker} added: "${steer.slice(0, 200)}".\n\n`);
      }
    };
    for (const [i, word] of words.entries()) {
      if (signal.aborted) throw new TurnError('Cancelled by the sender.');
      if (i === thinkAt) for (let n = 0; n < beats && !signal.aborted; n++) await pause(beat);
      takeIn();
      say(word);
      await pause(this.opts.wordDelayMs ?? 25);
    }
    takeIn();

    const lines = [
      JSON.stringify({ type: 'user', speaker: input.speaker, text: input.prompt, cwd: roomDir }),
      ...taken.map((steer) => JSON.stringify({ type: 'user', speaker: input.speaker, text: steer, steer: true, cwd: roomDir })),
      JSON.stringify({ type: 'assistant', text: reply, cwd: roomDir }),
    ];
    const updated = (local ? local.replace(/\n+$/, '') + '\n' : '') + lines.join('\n') + '\n';
    const contextTokens = Math.ceil(updated.length / 4);
    let finished: FinishedTurn | null = null;
    if (finish) {
      emit.activity('Sharing the changes');
      finished = await finish();
    }
    return {
      ...(shared.length ? { files: shared } : {}),
      ...(finished?.notice ? { notice: finished.notice } : {}),
      ...(finished?.pushed && finished.rev ? { workspace: { rev: finished.rev, filesChanged: finished.filesChanged } } : {}),
      ...(finished?.pushed ? { undo: finished.undo } : {}),
      text: reply,
      transcript: toPortable(updated, roomDir),
      sessionId: input.sessionId ?? randomUUID(),
      usage: {
        inputTokens: contextTokens,
        outputTokens: Math.ceil(reply.length / 4),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        contextTokens,
        costUsd: this.opts.costUsd ?? null,
        durationMs: Date.now() - started,
        webSearches: pretendWeb ? 1 : 0,
        webFetches: pretendWeb ? 1 : 0,
        ...(pretendHelpers ? { subagents: pretendHelpers } : {}),
        ...(pretendWorkflow ? { workflows: 1 } : {}),
      },
      model: null,
      mode: 'simulated',
    };
  }
}
