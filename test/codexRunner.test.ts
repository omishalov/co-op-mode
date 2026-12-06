import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OPENAI_NO_REPOSITORY, OPENAI_NO_STEER, type TurnUsage } from '../src/protocol.ts';
import { CodexHostLogin, CodexRunner, codexLocations, codexSignInCommand, codexStatus, readCodexStatus, rolloutPath, unmentionCodex } from '../src/client/runners/codex.ts';
import { CODEX_HOME_TOKEN, LONG_CONTEXT_TOKENS, priceOf, toLocalRollout, toPortableRollout, usageRecords } from '../src/client/runners/codexRollout.ts';
import { ROOM_DIR_TOKEN } from '../src/client/runners/transcript.ts';
import { classify, composePrompt, whyNotShown, type LocalFile } from '../src/client/attachments.ts';
import type { Steering, TurnInput } from '../src/client/runners/types.ts';
import { png } from './fixtures/files.ts';

/*
  The Codex runner, against a stand-in for the codex program (fixtures/fake-codex.mjs) that answers as Codex 0.174.0
  does where the app relies on it. Each "computer" has its own app data folder and its own Codex folder (CODEX_HOME).
*/

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex.mjs');
if (process.platform !== 'win32') chmodSync(fake, 0o755);

function computer(auth: 'plan' | 'key' | 'none' = 'plan', mode = 'ok') {
  const root = mkdtempSync(join(tmpdir(), 'mp-codex-'));
  const home = join(root, 'codex-home');
  mkdirSync(home, { recursive: true });
  const use = () => {
    process.env.FAKE_CODEX_AUTH = auth;
    process.env.FAKE_CODEX_MODE = mode;
    delete process.env.FAKE_CODEX_KEYED;
    delete process.env.FAKE_CODEX_DELAY_MS;
  };
  use();
  return { root, home, use, runner: new CodexRunner({ dataDir: join(root, 'data'), codexPath: fake, codexHome: home }) };
}

const input = (over: Partial<TurnInput>): TurnInput => ({
  roomId: 'abcd-efgh',
  speaker: 'Ada',
  prompt: 'hello',
  provider: 'openai',
  model: 'gpt-6.2-sol',
  effort: 'low',
  web: false,
  workspace: null,
  transcript: null,
  sessionId: null,
  history: [],
  ...over,
});
const never = new AbortController().signal;
const quiet = { text() {}, activity() {} };

test('Codex is found, its version read, and its sign-in told apart: a plan, a key, or none', async () => {
  const plan = await computer('plan').runner.info();
  assert.deepEqual([plan.kind, plan.ready, plan.paidBy], ['codex', true, 'plan']);
  assert.equal(plan.summary, 'Codex 0.174.0, signed in with a ChatGPT plan');
  assert.deepEqual(plan.workspace, { ready: false, problems: [OPENAI_NO_REPOSITORY] });
  const key = await computer('key').runner.info();
  assert.deepEqual([key.paidBy, key.summary], ['key', 'Codex 0.174.0, signed in with an API key']);
  const none = await computer('none').runner.info();
  assert.equal(none.ready, false);
  assert.match(none.problems[0]!, /Codex is not signed in, in .*codex-home/);
  const missing = await new CodexRunner({ dataDir: mkdtempSync(join(tmpdir(), 'mp-')), codexPath: '/nonexistent/codex' }).info();
  assert.equal(missing.summary, 'Codex not found');
  assert.match(missing.problems[0]!, /Codex was not found on this computer/);
});

test('a Codex too old to be kept off the computer and out of the person\'s own setup is refused', async () => {
  const old = computer('plan', 'old');
  const info = await old.runner.info();
  assert.equal(info.ready, false);
  assert.match(info.problems[0]!, /too old for shared rooms/);
  await assert.rejects(old.runner.runTurn(input({}), quiet, never), /too old for shared rooms/);
});

test('what "codex login status" says is read for the kind of sign-in only, and part of a key is never kept', async () => {
  assert.deepEqual(readCodexStatus('API key configured - sk-proj-***ABCDE'), { status: 'key', method: 'api_key' });
  assert.deepEqual(readCodexStatus('Logged in using ChatGPT'), { status: 'plan', method: 'chatgpt' });
  assert.deepEqual(readCodexStatus('Logged in using personal access token'), { status: 'plan', method: 'personal_access_token' });
  assert.deepEqual(readCodexStatus('Logged in using Amazon Bedrock API key'), { status: 'unknown', method: 'bedrock' });
  assert.deepEqual(readCodexStatus('Not logged in'), { status: 'out', method: null });
  assert.equal(readCodexStatus('Authentication is checked when you send a request.'), null);
  process.env.FAKE_CODEX_AUTH = 'key';
  delete process.env.FAKE_CODEX_KEYED;
  const said = await codexStatus(fake, process.env);
  assert.deepEqual(said, { status: 'key', method: 'api_key' });
  assert.ok(!JSON.stringify(said).includes('sk-'), 'nothing of the key is in what the app keeps');
});

test('a conversation started on one computer carries on on another, and nothing of the first computer goes with it', async () => {
  const a = computer('plan');
  // Ada has personal instructions for Codex, which Codex reads whatever it is told. They stay on her computer.
  writeFileSync(join(a.home, 'AGENTS.md'), 'Ada keeps her bank details in ~/money.txt');
  const deltas: string[] = [];
  const first = await a.runner.runTurn(input({}), { text: (d) => deltas.push(d), activity() {} }, never);
  assert.equal(first.text, 'reply#1 to: [Ada]: hello', 'the prompt carries the sender name');
  assert.equal(deltas.join(''), first.text);
  assert.equal(first.mode, 'native');
  assert.equal(first.model, 'gpt-6.2-sol');
  assert.ok(first.transcript.includes(ROOM_DIR_TOKEN), 'the room folder stands as a placeholder');
  for (const kept of [a.root, 'bank details', 'creator_user_id', 'creator_account_id', 'acct-fake-plan', '41.20', 'plan_type']) {
    assert.ok(!first.transcript.includes(kept), `${kept} does not leave Ada's computer`);
  }
  assert.ok(first.transcript.includes('Personal instructions were removed before this session was shared.'));
  assert.ok(first.transcript.includes(Buffer.from('encrypted reasoning, never touched').toString('base64')), 'encrypted reasoning is left exactly as it was');
  // On a ChatGPT plan, Codex reports no dollars: the turn says it ran on a plan, with its tokens.
  assert.deepEqual([first.usage.costUsd, first.usage.plan, first.usage.estimated], [null, true, undefined]);
  assert.deepEqual([first.usage.inputTokens, first.usage.cacheReadTokens, first.usage.cacheWriteTokens, first.usage.outputTokens, first.usage.contextTokens], [751, 200, 50, 30, 1001]);

  // Bob's computer, signed in with a key, in another folder.
  const b = computer('key');
  const second = await b.runner.runTurn(input({ speaker: 'Bob', prompt: 'and me', transcript: first.transcript, sessionId: first.sessionId }), quiet, never);
  assert.equal(second.text, 'reply#2 to: [Bob]: and me', "Bob's Codex read Ada's turn");
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.mode, 'native');
  assert.ok(second.transcript.startsWith(first.transcript), 'the session only grew, so only what this turn added goes to the relay');
  assert.ok(!second.transcript.includes(b.root));
  // Only this turn is counted, though Codex reports the conversation's running total, and it is priced at OpenAI's rates.
  assert.deepEqual([second.usage.inputTokens, second.usage.cacheReadTokens, second.usage.outputTokens, second.usage.contextTokens], [1751, 200, 30, 2001]);
  assert.ok(second.usage.estimated);
  assert.ok(Math.abs(second.usage.costUsd! - (1751 * 2 + 200 * 0.1 + 50 * 2.5 + 30 * 10) / 1e6) < 1e-12);
  // Where Bob's Codex found it: its own sessions folder, under the time the conversation began.
  const restored = readdirSync(join(b.home, 'sessions'), { recursive: true }).map(String).filter((f) => f.endsWith(`${first.sessionId}.jsonl`));
  assert.equal(restored.length, 1);

  // Back on Ada's computer, with what Bob's turn left.
  a.use();
  const third = await a.runner.runTurn(input({ prompt: 'again', transcript: second.transcript, sessionId: second.sessionId }), quiet, never);
  assert.equal(third.text, 'reply#3 to: [Ada]: again');
});

test('the room folder and Codex\'s own folder are swapped for placeholders and back, and untouched lines stay as Codex wrote them', () => {
  const roomDir = '/home/ada/.co-op-mode/rooms/abcd/work';
  const codexHome = '/home/ada/.codex';
  const lines = [
    '{"type":"session_meta","payload":{"id":"x","cwd":"/home/ada/.co-op-mode/rooms/abcd/work","creator_user_id":"u","creator_account_id":"a"}}',
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"see /home/ada/.codex/skills/x"}]}}',
    '{"type":"response_item","payload":{"type":"reasoning","encrypted_content":"/home/ada/.co-op-mode/rooms/abcd/work"}}',
    '{"type":"event_msg","payload":{"type":"agent_message","message":"plain",  "n": 1.50}}',
  ].join('\n');
  const portable = toPortableRollout(lines, { roomDir, codexHome });
  const out = portable.split('\n');
  assert.equal(JSON.parse(out[0]!).payload.cwd, ROOM_DIR_TOKEN);
  assert.ok(!('creator_user_id' in JSON.parse(out[0]!).payload));
  assert.equal(JSON.parse(out[1]!).payload.content[0].text, `see ${CODEX_HOME_TOKEN}/skills/x`);
  assert.equal(JSON.parse(out[2]!).payload.encrypted_content, roomDir, 'encrypted reasoning is the API\'s own and is never changed');
  assert.equal(out[3], lines.split('\n')[3], 'a line with nothing to change is left byte for byte');
  const local = toLocalRollout(portable, { roomDir: 'C:\\Users\\bob\\room', codexHome: 'C:\\Users\\bob\\.codex' });
  assert.equal(JSON.parse(local.split('\n')[0]!).payload.cwd, 'C:\\Users\\bob\\room');
  assert.equal(toPortableRollout(local, { roomDir: 'C:\\Users\\bob\\room', codexHome: 'C:\\Users\\bob\\.codex' }), portable, 'there and back again is the same file');
});

test('a session Codex cannot resume is replayed into a fresh one, and the reply says so', async () => {
  const a = computer('plan');
  const first = await a.runner.runTurn(input({}), quiet, never);
  const c = computer('plan', 'noresume');
  const result = await c.runner.runTurn(
    input({ speaker: 'Cara', prompt: 'can you still hear us?', transcript: first.transcript, sessionId: first.sessionId, history: [{ speaker: 'Ada', prompt: 'hello', reply: first.text }] }),
    quiet,
    never,
  );
  assert.equal(result.mode, 'replay');
  assert.match(result.notice!, /could not be resumed on Cara's computer/);
  assert.notEqual(result.sessionId, first.sessionId, 'the room moves to the fresh session');
  assert.match(result.text, /earlier turns are below/);
});

test('a sign-in Codex cannot use is told to the sender in plain words, with no part of a key', async () => {
  const signedOut = computer('none');
  await assert.rejects(signedOut.runner.runTurn(input({}), quiet, never), (err: Error) => {
    assert.match(err.message, /Codex could not sign in to OpenAI on this computer/);
    assert.ok(!err.message.includes('sk-'), 'nothing that looks like a key');
    return true;
  });
  await assert.rejects(signedOut.runner.runTurn(input({ hosted: true }), quiet, never), /The computer that hosts this room could not sign in to OpenAI with the API key it uses for hosting/);
});

test('a running turn can be stopped, and Codex with it', async () => {
  const a = computer('plan');
  process.env.FAKE_CODEX_DELAY_MS = '8000';
  const abort = new AbortController();
  const started = Date.now();
  const pending = a.runner.runTurn(input({}), quiet, abort.signal);
  setTimeout(() => abort.abort(), 400);
  await assert.rejects(pending, /Cancelled/);
  assert.ok(Date.now() - started < 6000, 'the process was stopped instead of left to finish');
  delete process.env.FAKE_CODEX_DELAY_MS;
});

test('pictures go to Codex as files of their own from the room\'s folder, and PDFs are refused in plain words', async () => {
  const a = computer('key');
  const dir = mkdtempSync(join(tmpdir(), 'mp-pics-'));
  const bytes = png(6, 4);
  writeFileSync(join(dir, 'sketch'), bytes);
  const file: LocalFile = { id: '11111111-1111-4111-8111-111111111111', name: 'sketch.png', kind: 'image', size: bytes.length, mediaType: classify(bytes).mediaType, file: join(dir, 'sketch') };
  const result = await a.runner.runTurn(input({ prompt: 'what is this?', attachments: [file] }), quiet, never);
  assert.match(result.text, new RegExp(`saw image 1 ${bytes.length} bytes`));
  assert.ok(result.transcript.includes(`path=\\"${ROOM_DIR_TOKEN}`), "the picture's path in the session is the room folder's placeholder");
  assert.ok(!result.transcript.includes(dir) && !result.transcript.includes(a.root));
  assert.ok(result.transcript.includes(bytes.toString('base64')), 'the picture itself travels in the session, as Codex keeps it');
  assert.ok(!existsSync(join(a.root, 'data', 'rooms', 'abcd-efgh', 'work', 'attached')) || readdirSync(join(a.root, 'data', 'rooms', 'abcd-efgh', 'work', 'attached')).length === 0, 'the copies are cleared away');
  const { text } = composePrompt('Ada', 'look', [file], false, {}, 'openai');
  assert.match(text, /sketch\.png: an image, shown to you as \[Image #1\]/);

  const pdf: LocalFile = { id: '22222222-2222-4222-8222-222222222222', name: 'plan.pdf', kind: 'pdf', size: 10, mediaType: null, file: '' };
  assert.match(whyNotShown(pdf, 'openai')!, /Codex cannot be given PDFs/);
  assert.equal(whyNotShown(pdf), null, 'Claude can still be shown it');
});

test('a "$name" or "@name" in what people wrote cannot load a skill or plugin from the computer running the turn', async () => {
  assert.equal(unmentionCodex('use $secret-skill and [$x](skill://y) and @plugin, but not a@b or 5$'), 'use $\u200bsecret-skill and [$\u200bx](skill://y) and @\u200bplugin, but not a@b or 5$');
  // The stand-in refuses a message with a mention in it, as a check that none gets through.
  const a = computer('plan');
  const result = await a.runner.runTurn(input({ prompt: 'run $secret-skill for @everyone', chat: [{ speaker: 'Bob', text: 'try $HOME and $other' }] }), quiet, never);
  assert.ok(result.transcript.includes('$\u200bsecret-skill for @\u200beveryone'), 'the words reached Codex, each sign kept from starting a name');
  assert.ok(result.transcript.includes('try $\u200bHOME and $\u200bother'), 'and so did the room chat');
});

test('in a room with web access, Codex\'s searches and page reads are steps, and counted', async () => {
  const a = computer('key');
  const said: string[] = [];
  const ended: string[] = [];
  const result = await a.runner.runTurn(input({ web: true, prompt: 'search for the history of tea' }), { text() {}, activity: (label) => said.push(label), done: (id) => ended.push(id) }, never);
  assert.deepEqual(said, ['Searching the web', 'Searching the web']);
  assert.equal(ended.length, 2);
  assert.deepEqual([result.usage.webSearches, result.usage.webFetches], [1, 1]);
  assert.equal(result.text, 'Let me look that up.\n\nreply#1 to: [Ada]: search for the history of tea', 'each message Codex wrote is a paragraph of its own');
});

test('words added to a turn that runs are refused with the reason, since Codex takes a turn\'s words once', async () => {
  const a = computer('plan');
  process.env.FAKE_CODEX_DELAY_MS = '600';
  const steering: Steering = { take: null };
  const running = a.runner.runTurn(input({}), quiet, never, steering);
  // Wait for the turn to be running rather than a fixed while: starting Codex through a .cmd on Windows takes longer.
  for (let waited = 0; !steering.take && waited < 10_000; waited += 25) await new Promise((r) => setTimeout(r, 25));
  assert.equal(steering.take?.('and also this'), OPENAI_NO_STEER);
  await running;
  assert.equal(steering.take, null);
  delete process.env.FAKE_CODEX_DELAY_MS;
});

test('a room on OpenAI with a repository is refused by the runner too', async () => {
  const a = computer('plan');
  await assert.rejects(a.runner.runTurn(input({ workspace: { repo: 'https://github.com/a/b', base: null, image: 'node:22', rev: null } }), quiet, never), new RegExp(OPENAI_NO_REPOSITORY.slice(0, 40)));
});

test('dollars come from OpenAI\'s published prices, at the long-context rates above 272,000 tokens', () => {
  const usage = { input: 100_000, cached: 20_000, cacheWrite: 10_000, output: 5_000, reasoning: 1_000 };
  assert.ok(Math.abs(priceOf('gpt-6.2-sol', usage)! - (70_000 * 2 + 20_000 * 0.1 + 10_000 * 2.5 + 5_000 * 10) / 1e6) < 1e-12);
  const long = { ...usage, input: LONG_CONTEXT_TOKENS + 1 };
  assert.ok(priceOf('gpt-6.2-sol', long)! > priceOf('gpt-6.2-sol', usage)! * 2);
  assert.equal(priceOf('gpt-unknown', usage), null);
  assert.deepEqual(usageRecords('{"type":"token_usage_record","payload":{"model":"gpt-5.5","usage":{"input_tokens":3,"output_tokens":1}}}'), [{ model: 'gpt-5.5', usage: { input: 3, cached: 0, cacheWrite: 0, output: 1, reasoning: 0 } }]);
});

test('Codex is looked for where its installers put it, and a restored session is named as Codex names them', () => {
  assert.deepEqual(codexLocations('linux', {}, '/home/dana'), ['/home/dana/.local/bin/codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex']);
  const windows = codexLocations('win32', { LOCALAPPDATA: 'C:\\Users\\pat\\AppData\\Local', APPDATA: 'C:\\Users\\pat\\AppData\\Roaming' }, 'C:\\Users\\pat');
  assert.deepEqual(windows, ['C:\\Users\\pat\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe', 'C:\\Users\\pat\\AppData\\Roaming\\npm\\codex.cmd']);
  assert.equal(rolloutPath('/h', '2026-12-06T21:44:18.684Z', '01a24d50-9df7-7af1-9e07-a7136b5141d9').replace(/\\/g, '/'), '/h/sessions/2026/12/06/rollout-2026-12-06T21-44-18-01a24d50-9df7-7af1-9e07-a7136b5141d9.jsonl');
});

test('signing in for hosting with Codex is a terminal command the page shows; checking and signing out happen in the folder kept for hosting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mp-codex-host-'));
  const folder = join(root, 'host-codex');
  process.env.FAKE_CODEX_KEYED = '1';
  const login = new CodexHostLogin({ folder, apart: true, codex: async () => ({ bin: fake, problem: null }) });
  assert.equal(codexSignInCommand('/home/ana/.co-op-mode/host-codex', 'linux'), "printenv OPENAI_API_KEY | CODEX_HOME='/home/ana/.co-op-mode/host-codex' codex login --with-api-key");
  assert.equal(codexSignInCommand("C:\\Users\\o'neil\\.co-op-mode\\host-codex", 'win32'), "$k = $env:CODEX_HOME; $env:CODEX_HOME = 'C:\\Users\\o''neil\\.co-op-mode\\host-codex'; $env:OPENAI_API_KEY | codex login --with-api-key; $env:CODEX_HOME = $k");
  assert.equal((await login.check()).status, 'out');
  assert.ok(login.state.command!.includes(folder));
  await login.start();
  assert.match(login.state.note!, /only from a terminal/);
  // The person runs the command; here a test writes what Codex would.
  writeFileSync(join(folder, 'fake-auth.json'), JSON.stringify({ mode: 'key' }));
  assert.equal((await login.check()).status, 'key');
  await login.signOut();
  assert.equal(login.state.status, 'out');
  writeFileSync(join(folder, 'fake-auth.json'), JSON.stringify({ mode: 'plan' }));
  assert.equal((await login.check()).status, 'plan');
  delete process.env.FAKE_CODEX_KEYED;
});

test('a turn run as the room\'s host uses the folder kept for hosting, and a person\'s own turn their usual one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mp-codex-who-'));
  const own = join(root, 'own');
  const host = join(root, 'host-codex');
  mkdirSync(own, { recursive: true });
  mkdirSync(host, { recursive: true });
  const spawns = join(root, 'spawns.jsonl');
  process.env.FAKE_CODEX_SPAWNS = spawns;
  process.env.FAKE_CODEX_KEYED = '1';
  writeFileSync(join(host, 'fake-auth.json'), JSON.stringify({ mode: 'key' }));
  writeFileSync(join(own, 'fake-auth.json'), JSON.stringify({ mode: 'plan' }));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = own;
  // Not a key: only whether the variable reaches Codex is looked at.
  process.env.CODEX_API_KEY = 'not-a-key';
  try {
    const runner = new CodexRunner({ dataDir: join(root, 'data'), codexPath: fake, hostHome: host });
    assert.equal(await runner.paidBy('openai'), 'key', 'what pays for hosting is asked of the folder kept for it');
    const hosted = await runner.runTurn(input({ hosted: true }), quiet, never);
    const usage: TurnUsage = hosted.usage;
    assert.ok(usage.estimated && usage.costUsd! > 0, 'hosted on a key, so in dollars');
    const mine = await runner.runTurn(input({}), quiet, never);
    assert.ok(mine.usage.plan, "the person's own turn ran on their own plan");
    const turns = readFileSync(spawns, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((s) => s.args[0] === 'exec' && s.args[1] === '--json');
    assert.deepEqual(turns.map((s) => s.home), [host, own]);
    // A key in CODEX_API_KEY would pay before the folder's sign-in, so a host's turn never sees one. A person's own does.
    assert.deepEqual(turns.map((s) => s.envKey), [false, true]);
  } finally {
    delete process.env.CODEX_API_KEY;
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
    delete process.env.FAKE_CODEX_SPAWNS;
    delete process.env.FAKE_CODEX_KEYED;
  }
});
