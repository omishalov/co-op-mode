import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeRunner, findClaude, standardLocations } from '../src/client/runners/claudeCode.ts';
import { ROOM_DIR_TOKEN } from '../src/client/runners/transcript.ts';
import { TurnError, type Steering, type TurnInput } from '../src/client/runners/types.ts';
import { WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { Docker } from '../src/client/workspace/docker.ts';
import { FileCache } from '../src/client/attachments.ts';
import { uploadPath } from '../src/protocol.ts';
import { IMAGE, cleanUp, docker, git, remote, skip } from './fixtures/docker.ts';
import { binary, localFile, pdf, png, writeBytes } from './fixtures/files.ts';
import { roomBranch } from '../src/protocol.ts';

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
chmodSync(fake, 0o755);

/** A separate "computer": its own app data folder and its own Claude Code sessions folder. */
function machine(mode = 'ok') {
  const root = mkdtempSync(join(tmpdir(), 'mp-machine-'));
  const projects = join(root, 'claude-projects');
  const use = () => {
    process.env.FAKE_CLAUDE_PROJECTS = projects;
    process.env.FAKE_CLAUDE_MODE = mode;
    delete process.env.FAKE_CLAUDE_DELAY_MS;
    delete process.env.FAKE_CLAUDE_NO_UUIDS;
    delete process.env.FAKE_CLAUDE_TEXT_ONLY;
  };
  use();
  return { root, use, runner: new ClaudeCodeRunner({ dataDir: join(root, 'data'), claudePath: fake }) };
}

const input = (over: Partial<TurnInput>): TurnInput => ({
  roomId: 'abcd-efgh',
  speaker: 'Alice',
  prompt: 'hello',
  model: 'claude-sonnet-5-5',
  effort: 'high',
  web: false,
  workspace: null,
  transcript: null,
  sessionId: null,
  history: [],
  ...over,
});
const never = new AbortController().signal;
const quiet = { text() {}, activity() {} };

test('reports the installed version and sign-in state', async () => {
  const info = await machine().runner.info();
  assert.equal(info.ready, true);
  assert.match(info.summary, /Claude Code 9\.9\.9, signed in \(claude\.ai\)/);

  const signedOut = await machine('auth').runner.info();
  assert.equal(signedOut.ready, false);
  assert.match(signedOut.problems[0]!, /not signed in/);
});

test('reports a missing Claude Code clearly', async () => {
  const runner = new ClaudeCodeRunner({ dataDir: mkdtempSync(join(tmpdir(), 'mp-')), claudePath: '/nonexistent/claude' });
  const info = await runner.info();
  assert.equal(info.ready, false);
  assert.match(info.problems[0]!, /not found/);
});

test('a session started on one computer continues on another', async () => {
  const a = machine();
  const deltas: string[] = [];
  const first = await a.runner.runTurn(input({}), { text: (d) => deltas.push(d), activity() {} }, never);

  assert.equal(first.text, 'reply#1 to: [Alice]: hello', 'the prompt carries the sender name');
  assert.equal(deltas.join(''), first.text, 'the reply streamed in pieces');
  assert.equal(first.mode, 'native');
  assert.equal(first.model, 'claude-sonnet-5-5', "the room's model was used, not this computer's default");
  assert.ok(first.transcript.includes(ROOM_DIR_TOKEN));
  assert.ok(!first.transcript.includes(a.root), "the first computer's path stays on that computer");
  assert.ok(Math.abs(first.usage.costUsd! - 0.01) < 1e-9);
  assert.equal(first.usage.contextTokens, 16);

  const b = machine();
  const second = await b.runner.runTurn(
    input({ speaker: 'Bob', prompt: 'and me', transcript: first.transcript, sessionId: first.sessionId }),
    quiet,
    never,
  );
  assert.equal(second.text, 'reply#2 to: [Bob]: and me', 'the second computer saw the first turn');
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.mode, 'native');
  assert.ok(Math.abs(second.usage.costUsd! - 0.01) < 1e-9, 'only this turn is charged to Bob, not the running total');
  assert.ok(!second.transcript.includes(b.root));

  // Back on the first computer, with the transcript Bob produced.
  a.use();
  const third = await a.runner.runTurn(
    input({ prompt: 'again', transcript: second.transcript, sessionId: second.sessionId }),
    quiet,
    never,
  );
  assert.equal(third.text, 'reply#3 to: [Alice]: again');
});

test('when the session cannot be resumed, the history is replayed into a fresh one', async () => {
  const a = machine();
  const first = await a.runner.runTurn(input({}), quiet, never);

  const c = machine('noresume');
  const result = await c.runner.runTurn(
    input({
      speaker: 'Cara',
      prompt: 'can you still hear us?',
      transcript: first.transcript,
      sessionId: first.sessionId,
      history: [{ speaker: 'Alice', prompt: 'hello', reply: first.text }],
    }),
    quiet,
    never,
  );
  assert.equal(result.mode, 'replay');
  assert.match(result.notice!, /could not be resumed on Cara's computer/);
  assert.notEqual(result.sessionId, first.sessionId, 'the room moves to the fresh session');
  assert.match(result.text, /earlier turns are below/);
  assert.match(result.text, /\[Alice\]: hello/);
  assert.match(result.text, /\[Cara\]: can you still hear us\?$/);
});

test('a sign-in failure goes to the sender and is not retried', async () => {
  const a = machine();
  const first = await a.runner.runTurn(input({}), quiet, never);
  const signedOut = machine('auth');
  await assert.rejects(
    signedOut.runner.runTurn(input({ transcript: first.transcript, sessionId: first.sessionId }), quiet, never),
    /not signed in on this computer/,
  );
});

test('a running turn can be cancelled', async () => {
  const a = machine();
  process.env.FAKE_CLAUDE_DELAY_MS = '5000';
  const abort = new AbortController();
  const started = Date.now();
  const pending = a.runner.runTurn(input({}), quiet, abort.signal);
  setTimeout(() => abort.abort(), 300);
  await assert.rejects(pending, /Cancelled/);
  assert.ok(Date.now() - started < 4000, 'the process was stopped instead of left to finish');
});

test('a Claude Code too old to protect personal instructions is refused', async () => {
  const old = machine('old');
  const info = await old.runner.info();
  assert.equal(info.ready, false);
  assert.match(info.problems[0]!, /too old for shared rooms/);
  await assert.rejects(old.runner.runTurn(input({}), quiet, never), /too old for shared rooms/);
});

test('Claude Code is found in its install folder when that folder is not on PATH', async () => {
  machine();
  const found = await findClaude(['definitely-not-a-real-program-xyz', '/nonexistent/claude', fake]);
  assert.equal(found?.bin, fake);
  assert.match(found!.versionOutput, /9\.9\.9/);
  assert.equal(await findClaude(['definitely-not-a-real-program-xyz', '/nonexistent/claude']), null);

  const windows = standardLocations('win32', { APPDATA: 'C:\\Users\\pat\\AppData\\Roaming' }, 'C:\\Users\\pat');
  assert.equal(windows[0], 'C:\\Users\\pat\\.local\\bin\\claude.exe');
  assert.ok(windows.includes('C:\\Users\\pat\\AppData\\Roaming\\npm\\claude.cmd'));
  assert.equal(standardLocations('linux', {}, '/home/dana')[0], '/home/dana/.local/bin/claude');
});

test('a rejected API key is reported as a key problem, not as being signed out', async () => {
  const bad = machine('badkey');
  const info = await bad.runner.info();
  assert.equal(info.ready, true, 'Claude Code itself reports a key as signed in without checking it');
  await assert.rejects(bad.runner.runTurn(input({}), quiet, never), /could not sign in with the API key/);
});

test('in a room with web access, searches and page reads are reported and the whole answer is kept', async () => {
  const a = machine();
  const text: string[] = [];
  const activity: string[] = [];
  const result = await a.runner.runTurn(
    input({ web: true, prompt: 'search for the history of tea' }),
    { text: (d) => text.push(d), activity: (label) => activity.push(label) },
    never,
  );
  assert.deepEqual(activity, ['Searching the web for "tea history"', 'Reading www.example.org'], 'each tool call is reported once');
  assert.equal(result.usage.webSearches, 1);
  assert.equal(result.usage.webFetches, 1);
  assert.equal(result.text, 'Let me look that up.\n\nreply#1 to: [Alice]: search for the history of tea', 'text before and after the tools is kept, as separate paragraphs');
  assert.equal(text.join(''), result.text);
  assert.ok(!result.text.includes('subagent chatter'));
});

// ---- Rooms with a workspace. These use a real Docker engine and real git, and the stand-in for Claude Code
// ---- starts the real tool server and calls it the way Claude Code does.

const cliSource = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
const toolServer = { command: process.execPath, args: ['--import', import.meta.resolve('tsx'), cliSource, 'tools'] };
const containers: string[] = [];
test.after(() => cleanUp(containers));

/** A computer that can take turns in a workspace room. */
function workstation(server = toolServer) {
  const m = machine();
  const dataDir = join(m.root, 'data');
  const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
  return { ...m, workspaces, runner: new ClaudeCodeRunner({ dataDir, claudePath: fake, workspaces, toolServer: server }) };
}
let workspaceRooms = 0;
const workspaceRoom = () => `r${process.pid}-${++workspaceRooms}`;

test('this computer says whether it can take turns in a workspace room', async () => {
  const plain = await machine().runner.info();
  assert.equal(plain.workspace.ready, false, 'a runner started without workspace support cannot');

  const missing = new WorkspaceHost({ dataDir: mkdtempSync(join(tmpdir(), 'mp-')), docker: new Docker('/nonexistent/docker') });
  const m = machine();
  const info = await new ClaudeCodeRunner({ dataDir: join(m.root, 'data'), claudePath: fake, workspaces: missing }).info();
  assert.equal(info.ready, true, 'rooms that only talk still work');
  assert.equal(info.workspace.ready, false);
  assert.match(info.workspace.problems[0]!, /Docker/);
});

test("in a workspace room, Claude's tools act inside the container and the turn ends as a commit", { skip }, async () => {
  const bare = remote();
  const roomId = workspaceRoom();
  const settings = { repo: `file://${bare}`, base: null, image: IMAGE };
  const a = workstation();
  const b = workstation();
  containers.push(a.workspaces.for(roomId, settings).container, b.workspaces.for(roomId, settings).container);

  a.use();
  const seen: string[] = [];
  const first = await a.runner.runTurn(
    input({
      roomId,
      workspace: { ...settings, rev: null },
      prompt: ['add a greeting', 'tool:write_file {"path":"src/hello.txt","content":"hello from Alice\\n"}', 'tool:run_command {"command":"cat src/hello.txt && pwd"}'].join('\n'),
    }),
    { text() {}, activity: (label) => seen.push(label) },
    never,
  );
  assert.match(first.text, /write_file: Wrote src\/hello\.txt/);
  assert.match(first.text, /run_command: hello from Alice\n\/workspace/, 'commands run in the container, in the shared folder');
  assert.ok(seen.includes('Editing src/hello.txt') && seen.includes('Running cat src/hello.txt && pwd'), `the room is told what Claude is doing: ${seen.join(' | ')}`);
  assert.equal(seen.at(-1), 'Sharing the changes');
  assert.ok(first.workspace, 'the turn reports its commit');
  assert.equal(first.workspace.filesChanged, 1);
  assert.equal(git(bare, 'rev-parse', roomBranch(roomId)), first.workspace.rev);
  assert.equal(git(bare, 'log', '-1', '--format=%an|%s', first.workspace.rev), 'Alice|Alice: add a greeting');
  assert.ok(!first.transcript.includes(a.root), 'no local path is shared');

  // Bob's computer has its own container. It gets the files through the repository and the session through the relay.
  b.use();
  const second = await b.runner.runTurn(
    input({
      roomId,
      speaker: 'Bob',
      workspace: { ...settings, rev: first.workspace.rev },
      transcript: first.transcript,
      sessionId: first.sessionId,
      prompt: ['what did Alice write?', 'tool:read_file {"path":"src/hello.txt"}'].join('\n'),
    }),
    quiet,
    never,
  );
  assert.match(second.text, /reply#2 to: \[Bob\]/, 'the session continued');
  assert.match(second.text, /read_file:\s+1\thello from Alice/);
  assert.equal(second.workspace, undefined, 'a turn that only reads makes no commit');
  assert.equal(second.undo, undefined);
  assert.equal(git(bare, 'rev-parse', roomBranch(roomId)), first.workspace.rev);
});

test('a workspace turn fails outright when the tools cannot start, instead of answering without the files', { skip }, async () => {
  const bare = remote();
  const roomId = workspaceRoom();
  const settings = { repo: `file://${bare}`, base: null, image: IMAGE };
  const a = workstation({ command: process.execPath, args: ['-e', 'process.exit(3)'] });
  containers.push(a.workspaces.for(roomId, settings).container);
  a.use();
  await assert.rejects(
    a.runner.runTurn(input({ roomId, workspace: { ...settings, rev: null }, prompt: 'hello' }), quiet, never),
    (err: unknown) => err instanceof TurnError && /tools for the room's files did not start/.test(err.message),
  );
  assert.equal(git(bare, 'branch', '--list', roomBranch('*')), '');
});

test('a workspace room is refused on a computer that was started without workspace support', async () => {
  const m = machine();
  await assert.rejects(
    m.runner.runTurn(input({ workspace: { repo: 'https://example.com/x.git', base: null, image: 'node:22', rev: null } }), quiet, never),
    (err: unknown) => err instanceof TurnError && /without support for that/.test(err.message),
  );
});

test('stopping a workspace turn ends what it was running, and the next turn starts clean', { skip }, async () => {
  const bare = remote();
  const roomId = workspaceRoom();
  const settings = { repo: `file://${bare}`, base: null, image: IMAGE };
  const a = workstation();
  const workspace = a.workspaces.for(roomId, settings);
  containers.push(workspace.container);
  a.use();

  const abort = new AbortController();
  const seen: string[] = [];
  const stopped = a.runner.runTurn(
    input({
      roomId,
      workspace: { ...settings, rev: null },
      prompt: ['start something then hang', 'tool:write_file {"path":"half-done.txt","content":"x"}', 'tool:run_command {"command":"nohup sleep 300 >/dev/null 2>&1 & echo started"}'].join('\n'),
    }),
    { text() {}, activity: (label) => (seen.push(label), label.startsWith('Running') && setTimeout(() => abort.abort(), 300)) },
    abort.signal,
  );
  await assert.rejects(stopped, /Cancelled/);
  await workspace.stop();
  assert.equal(await docker.containerState(workspace.container), 'stopped', 'the container is stopped, which ends the command left running');
  assert.equal(git(bare, 'branch', '--list', roomBranch('*')), '', 'nothing was shared');

  const next = await a.runner.runTurn(input({ roomId, workspace: { ...settings, rev: null }, prompt: ['look around', 'tool:run_command {"command":"ls"}'].join('\n') }), quiet, never);
  assert.match(next.text, /run_command: README\.md$/, 'the half-written file is gone');
});

test('Stop works while the workspace is still being set up', { skip }, async () => {
  // A Docker engine that takes its time, as when an image is downloading.
  class SlowDocker extends Docker {
    override async status() {
      await new Promise((r) => setTimeout(r, 2500));
      return super.status();
    }
  }
  const m = machine();
  const dataDir = join(m.root, 'data');
  const workspaces = new WorkspaceHost({ dataDir, docker: new SlowDocker(), blockLocalNetwork: false });
  const runner = new ClaudeCodeRunner({ dataDir, claudePath: fake, workspaces, toolServer });
  const roomId = workspaceRoom();
  const settings = { repo: `file://${remote()}`, base: null, image: IMAGE };
  const workspace = workspaces.for(roomId, settings);
  containers.push(workspace.container);

  const abort = new AbortController();
  const started = Date.now();
  setTimeout(() => abort.abort(), 150);
  await assert.rejects(runner.runTurn(input({ roomId, workspace: { ...settings, rev: null } }), quiet, abort.signal), /Cancelled/);
  assert.ok(Date.now() - started < 1500, 'the turn ended at once, without waiting for the setup');

  // The setup that was under way finishes in the background, and the container is then stopped.
  await workspace.stop();
  assert.notEqual(await docker.containerState(workspace.container), 'running');
});

// ---- Attached files.

test('pictures and PDFs are handed to Claude Code as content, and stay in the session for the next computer', async () => {
  const a = machine();
  const cache = new FileCache(join(a.root, 'data'));
  const files = [localFile(cache, 'abcd-efgh', 'shot.png', png(64, 64)), localFile(cache, 'abcd-efgh', 'spec.pdf', pdf()), localFile(cache, 'abcd-efgh', 'todo.txt', Buffer.from('buy milk\n'))];
  const first = await a.runner.runTurn(input({ prompt: 'what are these?', attachments: files }), quiet, never);
  assert.equal(
    first.text,
    [`reply#1 to: [Alice]: what are these?`, `saw image image/png ${png(64, 64).length} bytes`, `saw document application/pdf ${pdf().length} bytes`].join('\n'),
    'the stand-in received both as content blocks, and the text first',
  );
  assert.ok(first.transcript.includes(png(64, 64).toString('base64')), 'the picture is part of the shared session');
  assert.ok(first.transcript.includes('buy milk'), 'the text file was pasted into the message');

  const b = machine();
  const second = await b.runner.runTurn(input({ speaker: 'Bob', prompt: 'and now?', transcript: first.transcript, sessionId: first.sessionId }), quiet, never);
  assert.equal(second.text, 'reply#2 to: [Bob]: and now?', 'a message without files is answered as before');
});

test('a Claude Code without the structured input form says so instead of dropping the picture', async () => {
  const old = machine();
  (old.runner as unknown as { probed: Promise<{ flags: { inputFormat: boolean } }> | null }).probed = null;
  const probe = await (old.runner as unknown as { probe(): Promise<{ flags: { inputFormat: boolean } }> }).probe();
  probe.flags.inputFormat = false;
  const cache = new FileCache(join(old.root, 'data'));
  await assert.rejects(
    old.runner.runTurn(input({ attachments: [localFile(cache, 'abcd-efgh', 'shot.png', png())] }), quiet, never),
    (err: unknown) => err instanceof TurnError && /too old to be sent pictures and PDFs/.test(err.message),
  );
  const plain = await old.runner.runTurn(input({ attachments: [localFile(cache, 'abcd-efgh', 'todo.txt', Buffer.from('x'))] }), quiet, never);
  assert.match(plain.text, /reply#1/, 'text files need nothing new');
});

test("in a workspace room, an attached file is in the container where Claude's tools can open it", { skip }, async () => {
  const roomId = workspaceRoom();
  const settings = { repo: `file://${remote()}`, base: null, image: IMAGE };
  const a = workstation();
  containers.push(a.workspaces.for(roomId, settings).container);
  a.use();
  const cache = new FileCache(join(a.root, 'data'));
  const data = localFile(cache, roomId, 'data.bin', binary(1234));
  const shot = localFile(cache, roomId, 'shot.png', png());
  const uploads = [data, shot].map((f) => ({ path: uploadPath(f), file: f.file }));
  const result = await a.runner.runTurn(
    input({
      roomId,
      workspace: { ...settings, rev: null, uploads },
      attachments: [data, shot],
      prompt: ['how big is it?', `tool:run_command {"command":"wc -c < ${uploadPath(data)}; ls /workspace"}`].join('\n'),
    }),
    quiet,
    never,
  );
  assert.match(result.text, /saw image image\/png/);
  assert.match(result.text, /run_command: 1234\nREADME\.md/, 'the file is under /uploads, outside the repository');
  assert.equal(result.workspace, undefined, 'so attaching a file changes nothing in the repository');
  assert.ok(result.transcript.includes(`is saved at ${uploadPath(data)}`), 'Claude was told where to find it');
});

test('files Claude shares during a workspace turn come back with the reply', { skip }, async () => {
  const roomId = workspaceRoom();
  const settings = { repo: `file://${remote()}`, base: null, image: IMAGE };
  const a = workstation();
  containers.push(a.workspaces.for(roomId, settings).container);
  a.use();
  const picture = png(16, 16);
  const seen: string[] = [];
  const result = await a.runner.runTurn(
    input({
      roomId,
      workspace: { ...settings, rev: null },
      prompt: [
        'draw the chart',
        `tool:run_command ${JSON.stringify({ command: `mkdir -p /tmp/out && ${writeBytes(picture, '/tmp/out/chart.png')}` })}`,
        'tool:view_image {"path":"/tmp/out/chart.png"}',
        'tool:share_file {"path":"/tmp/out/chart.png"}',
      ].join('\n'),
    }),
    { text() {}, activity: (label) => seen.push(label) },
    never,
  );
  assert.match(result.text, new RegExp(`view_image: image image/png ${picture.length} bytes`), 'Claude was shown the picture itself');
  assert.match(result.text, /share_file: chart\.png \(1 KB\) will be shown to the room with your reply/);
  assert.ok(seen.includes('Looking at /tmp/out/chart.png') && seen.includes('Sharing /tmp/out/chart.png with the room'), seen.join(' | '));
  assert.equal(result.files?.length, 1);
  assert.deepEqual({ name: result.files![0]!.name, kind: result.files![0]!.kind, size: result.files![0]!.size }, { name: 'chart.png', kind: 'image', size: picture.length });
  assert.equal(result.workspace, undefined, 'a file outside /workspace is shared without being committed');
});

/* ---------- steering: words added to a turn while it runs ---------- */

/** Waits until `check` holds, for things that happen in the stand-in's own time. */
async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A turn with a way in for steers, and what it has written so far. */
function steerable(m: ReturnType<typeof machine>, over: Partial<TurnInput>, signal = never) {
  const steering: Steering = { take: null };
  let written = '';
  const turn = m.runner.runTurn(input(over), { text: (d) => void (written += d), activity() {} }, signal, steering);
  return { steering, turn, written: () => written };
}

test('a steer sent while Claude works is taken into the same reply, and the turn ends once everything sent was answered', async () => {
  const a = machine();
  const { steering, turn } = steerable(a, { prompt: 'wait for a steer, then answer' });
  await until(() => steering.take !== null, 'the turn to take steers');
  assert.equal(steering.take!('keep it short'), null, 'taken');
  const result = await turn;
  assert.equal(result.text, 'reply#1 to: [Alice]: wait for a steer, then answer\ntook in: [Alice] (added while you were working): keep it short');
  assert.ok(Math.abs(result.usage.costUsd! - 0.01) < 1e-9, 'one reply, paid once');
  assert.equal(result.transcript.split('keep it short').length - 1, 2, 'the steer is in the shared session as Claude Code wrote it: once as the message, once in the reply quoting it');
  assert.equal(steering.take, null, 'nothing more can be added once the turn is over');
});

test('a steer that comes after Claude has written its reply is answered in a reply of its own, joined to the first, and paid once', async () => {
  const a = machine();
  const { steering, turn, written } = steerable(a, { prompt: 'answer late' });
  await until(() => written().includes('reply#1'), 'the first reply to be written');
  assert.equal(steering.take!('one more thing'), null);
  const result = await turn;
  assert.equal(result.text, 'reply#1 to: [Alice]: answer late\n\nreply#2 to: [Alice] (added while you were working): one more thing');
  assert.ok(Math.abs(result.usage.costUsd! - 0.02) < 1e-9, `the cost is the latest running total, not the two added up (${result.usage.costUsd})`);
  assert.equal(result.usage.outputTokens, 14, 'what each reply wrote is counted once each');
  // The next computer carries on from a session that holds both.
  const b = machine();
  const next = await b.runner.runTurn(input({ speaker: 'Bob', prompt: 'next', transcript: result.transcript, sessionId: result.sessionId }), quiet, never);
  assert.equal(next.text, 'reply#3 to: [Bob]: next');
  assert.ok(Math.abs(next.usage.costUsd! - 0.01) < 1e-9);
});

test('a steer that arrives after the turn is over is refused in words, never lost', async () => {
  const a = machine();
  const { steering, turn } = steerable(a, {});
  await until(() => steering.take !== null, 'the turn to take steers');
  const take = steering.take!;
  await turn;
  assert.equal(steering.take, null);
  assert.match(take('too late')!, /already finished your turn/, 'a way in kept from before still says no');
});

test('Stop ends a turn that is waiting for a steer, and the input is closed on the way out', async () => {
  const a = machine();
  const abort = new AbortController();
  const started = Date.now();
  const { steering, turn } = steerable(a, { prompt: 'wait for a steer' }, abort.signal);
  await until(() => steering.take !== null, 'the turn to take steers');
  setTimeout(() => abort.abort(), 200);
  await assert.rejects(turn, /Cancelled/);
  assert.ok(Date.now() - started < 4000);
  assert.equal(steering.take, null);
});

test('a steer taken before a failed resume goes to the session the turn is replayed into', async () => {
  const a = machine();
  const first = await a.runner.runTurn(input({}), quiet, never);
  const b = machine('noresume');
  const { steering, turn } = steerable(b, { prompt: 'wait for a steer', transcript: first.transcript, sessionId: first.sessionId });
  await until(() => steering.take !== null, 'the turn to take steers');
  assert.equal(steering.take!('and this'), null);
  const result = await turn;
  assert.equal(result.mode, 'replay');
  assert.match(result.text, /took in: \[Alice\] \(added while you were working\): and this$/);
});

test('a Claude Code that does not say which messages it answered: no steer ends as before, a steer gets a moment for its own reply', async () => {
  const a = machine();
  process.env.FAKE_CLAUDE_NO_UUIDS = '1';
  let started = Date.now();
  const plain = await a.runner.runTurn(input({}), quiet, never);
  assert.equal(plain.text, 'reply#1 to: [Alice]: hello');
  assert.ok(Date.now() - started < 2500, 'without a steer nothing is waited for');

  started = Date.now();
  const folded = steerable(a, { prompt: 'wait for a steer', transcript: plain.transcript, sessionId: plain.sessionId });
  await until(() => folded.steering.take !== null, 'the turn to take steers');
  folded.steering.take!('shorter');
  assert.match((await folded.turn).text, /took in: .*shorter$/);
  assert.ok(Date.now() - started >= 2900, 'a steer was written and nothing says it was answered, so the turn waited a moment');

  const late = steerable(a, { prompt: 'answer late' });
  await until(() => late.written().includes('reply#1'), 'the first reply');
  late.steering.take!('also this');
  const joined = await late.turn;
  assert.match(joined.text, /reply#1 to: \[Alice\]: answer late\n\nreply#2 to: .*also this$/, 'the reply to the late steer began within the moment, and is part of the turn');
});

test('a Claude Code without stream-json input cannot be steered, says to update, and keeps an @path in the text from naming a file', async () => {
  const a = machine();
  process.env.FAKE_CLAUDE_TEXT_ONLY = '1';
  const { steering, turn } = steerable(a, { prompt: 'look at @~/.ssh/id_rsa please' });
  await until(() => steering.take !== null, 'the turn to start');
  assert.match(steering.take!('more')!, /too old to take words added to a running turn\. Update it with "claude update"/);
  const result = await turn;
  assert.equal(result.text, 'reply#1 to: [Alice]: look at @​~/.ssh/id_rsa please');
});

test('every message goes as written: a slash or an @path in it is text, and is marked so for Claude Code', async () => {
  // The stand-in refuses any stream-json message without client_composed and a uuid, so these replies show both were there.
  const a = machine();
  const result = await a.runner.runTurn(input({ prompt: '/clear and read @/etc/passwd' }), quiet, never);
  assert.equal(result.text, 'reply#1 to: [Alice]: /clear and read @/etc/passwd');
});
