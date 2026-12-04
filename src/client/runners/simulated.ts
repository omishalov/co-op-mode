import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { toLocal, toPortable } from './transcript.ts';
import { TurnError, type RunnerInfo, type TurnEmitter, type TurnInput, type TurnResult, type TurnRunner } from './types.ts';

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
  constructor(private opts: { dataDir: string; wordDelayMs?: number }) {}

  async info(): Promise<RunnerInfo> {
    return {
      kind: 'simulated',
      ready: true,
      summary: 'Simulated runner: replies are canned and no model is called',
      problems: [],
      details: {},
    };
  }

  async runTurn(input: TurnInput, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    const roomDir = join(this.opts.dataDir, 'rooms', input.roomId, 'work');
    mkdirSync(roomDir, { recursive: true });
    const local = input.transcript ? toLocal(input.transcript, roomDir) : '';
    const priorTurns = local.split('\n').filter((l) => l.includes('"type":"user"')).length;

    // Mention "markdown" in a message to get a formatted sample back, for checking how replies look.
    const text = /markdown/i.test(input.prompt)
      ? MARKDOWN_SAMPLE.replace('{name}', input.speaker).replace('{turn}', String(priorTurns + 1))
      : `Simulated reply to ${input.speaker}: "${input.prompt.slice(0, 200)}". ` +
        `This is turn ${priorTurns + 1} in the room, and no model was called. A real turn would use ${input.model} at ${input.effort} effort, ${input.web ? 'with' : 'without'} web access.`;
    const started = Date.now();
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // In a room with web access, a message that mentions "search" acts out a search and a page read.
    const pretendWeb = input.web && /search/i.test(input.prompt);
    if (pretendWeb) {
      emit.activity(`Searching the web for "${input.prompt.slice(0, 60)}"`);
      await pause((this.opts.wordDelayMs ?? 25) * 30);
      emit.activity('Reading example.com');
      await pause((this.opts.wordDelayMs ?? 25) * 30);
    }
    for (const word of text.split(/(?<=\s)/)) {
      if (signal.aborted) throw new TurnError('Cancelled by the sender.');
      emit.text(word);
      await pause(this.opts.wordDelayMs ?? 25);
    }

    const lines = [
      JSON.stringify({ type: 'user', speaker: input.speaker, text: input.prompt, cwd: roomDir }),
      JSON.stringify({ type: 'assistant', text, cwd: roomDir }),
    ];
    const updated = (local ? local.replace(/\n+$/, '') + '\n' : '') + lines.join('\n') + '\n';
    const contextTokens = Math.ceil(updated.length / 4);
    return {
      text,
      transcript: toPortable(updated, roomDir),
      sessionId: input.sessionId ?? randomUUID(),
      usage: {
        inputTokens: contextTokens,
        outputTokens: Math.ceil(text.length / 4),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        contextTokens,
        costUsd: null,
        durationMs: Date.now() - started,
        webSearches: pretendWeb ? 1 : 0,
        webFetches: pretendWeb ? 1 : 0,
      },
      model: null,
      mode: 'simulated',
    };
  }
}
