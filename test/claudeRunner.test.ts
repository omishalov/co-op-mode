import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeRunner, findClaude, standardLocations } from '../src/client/runners/claudeCode.ts';
import { ROOM_DIR_TOKEN } from '../src/client/runners/transcript.ts';
import type { TurnInput } from '../src/client/runners/types.ts';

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

  const windows = standardLocations('win32', { APPDATA: 'C:\\Users\\omish\\AppData\\Roaming' }, 'C:\\Users\\omish');
  assert.equal(windows[0], 'C:\\Users\\omish\\.local\\bin\\claude.exe');
  assert.ok(windows.includes('C:\\Users\\omish\\AppData\\Roaming\\npm\\claude.cmd'));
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
