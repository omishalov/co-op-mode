import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { FileCache } from '../src/client/attachments.ts';
import { startClient, type UiCommand, type UiMessage } from '../src/client/app.ts';
import { ClaudeCodeRunner } from '../src/client/runners/claudeCode.ts';
import { SIGN_IN_HOSTS, readStatus, signInLink } from '../src/client/runners/hostLogin.ts';
import type { HostSignIn, TurnEmitter, TurnInput, TurnResult, TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { DEFAULT_SETTINGS, OPENAI_DEFAULT_SETTINGS, type RoomEvent, type RoomSettings } from '../src/protocol.ts';
import { startRelay } from '../src/relay/server.ts';
import type { RoomView } from '../src/roomState.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const fake = join(ROOT, 'test', 'fixtures', process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.mjs');
if (process.platform !== 'win32') chmodSync(fake, 0o755);
const fakeCodex = join(ROOT, 'test', 'fixtures', process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex.mjs');
if (process.platform !== 'win32') chmodSync(fakeCodex, 0o755);

/** One start of the stand-in for Claude Code, as it wrote it down: its first arguments, the folder it was given, and where it ran. */
type Started = { args: string[]; folder: string | null; cwd: string };

/**
 * A computer with the stand-in for Claude Code. Its person's own sign-in is a plan, as most people's is, with sessions
 * in a folder of its own. The folder kept for hosting is in the app's data folder, and is signed out until signed in.
 */
function computer(more: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mp-hostsetup-'));
  const dataDir = join(root, 'data');
  const hostFolder = join(dataDir, 'host-claude');
  const spawns = join(root, 'spawns.jsonl');
  for (const name of Object.keys(process.env)) if (name.startsWith('FAKE_CLAUDE_')) delete process.env[name];
  // The tests may be run from inside a Claude Code session, which names its own folder. This person's own turns
  // here are to use none.
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, { FAKE_CLAUDE_KEYED: '1', FAKE_CLAUDE_PROJECTS: join(root, 'own-projects'), FAKE_CLAUDE_SPAWNS: spawns, ...more });
  const started = (): Started[] => (existsSync(spawns) ? readFileSync(spawns, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Started) : []);
  return { root, dataDir, hostFolder, started };
}

/** Signs a folder in, as Claude Code's own sign-in would have, without the app: as when someone did it in a terminal. */
function signedIn(folder: string, authMethod = 'api_key'): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'fake-sign-in.json'), JSON.stringify({ authMethod, email: 'host@example.com', orgName: 'Example Org' }));
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const loginPid = (folder: string): number => Number(readFileSync(join(folder, 'fake-login-pid'), 'utf8'));

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The app on a computer, with its page's socket open, as the browser has it. */
async function page(t: { after(fn: () => unknown): void }, runner: TurnRunner, relayUrl: string, dataDir: string) {
  const running = await startClient({ relayUrl, port: 0, dataDir, runner, version: 'test', open: false, log: () => {} });
  const token = new URL(running.url).searchParams.get('t')!;
  const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ui?t=${token}`, { origin: `http://127.0.0.1:${running.port}` });
  const messages: UiMessage[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString()) as UiMessage));
  await new Promise((resolve) => ws.once('open', resolve));
  t.after(async () => {
    ws.close();
    await running.close();
  });
  const send = (cmd: UiCommand) => ws.send(JSON.stringify(cmd));
  /** What the page was last told about signing in for hosting. */
  const auth = (): HostSignIn | null => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.type === 'local.hostAuth') return m.hostAuth;
      if (m.type === 'local.init') return m.hostAuth;
    }
    return null;
  };
  const errors = () => messages.flatMap((m) => (m.type === 'local.error' ? [m.message] : []));
  send({ type: 'ui.hello' });
  return { running, messages, send, auth, errors };
}

/** A runner for a computer that must never run anything: the test fails if it is asked to. */
class NeverRuns implements TurnRunner {
  ran = 0;
  async info() {
    return { kind: 'simulated' as const, ready: false, summary: 'nothing here can run a turn', problems: ['No Claude Code on this computer.'], workspace: { ready: false, problems: [] }, details: {} };
  }
  async runTurn(_input: TurnInput, _emit: TurnEmitter, _signal: AbortSignal): Promise<TurnResult> {
    this.ran += 1;
    throw new Error('This computer was not meant to run anything.');
  }
}

function seat<R extends TurnRunner>(relayUrl: string, name: string, target: { create: true; settings?: Partial<RoomSettings> } | { join: string }, runner: R, more: { host?: { limitUsd: number | null } } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const messages: SessionMessage[] = [];
  const session = new RoomSession({ files: new FileCache(dataDir), relayUrl, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m), ...more });
  return { session, messages, runner };
}
const replies = (s: { session: RoomSession }) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');

/* ---------- the sign-in page's address ---------- */

test("only a sign-in page on Anthropic's own sites is linked from the page", () => {
  assert.deepEqual(SIGN_IN_HOSTS, ['platform.claude.com', 'console.anthropic.com', 'claude.ai', 'claude.com']);
  for (const host of SIGN_IN_HOSTS) {
    assert.deepEqual(signInLink(`https://${host}/oauth/authorize?code=true&state=x`), { link: `https://${host}/oauth/authorize?code=true&state=x`, refused: false });
  }
  assert.deepEqual(signInLink('Paste code here if prompted > '), null, 'a line with no address says nothing');
  assert.equal(signInLink('  https://PLATFORM.claude.com/oauth/authorize?x=1  ')!.link, 'https://platform.claude.com/oauth/authorize?x=1', 'found inside a line, by its name in any case');
  for (const elsewhere of [
    'http://platform.claude.com/oauth/authorize?x=1',
    'https://platform.claude.com.evil.example/oauth?x=1',
    'https://evil.example/?next=https://claude.ai/',
    'https://www.claude.ai/oauth',
    'https://user:pass@claude.ai/oauth',
    'https://claude.ai:8443/oauth',
    'https://anthropic.com/oauth',
  ]) {
    assert.deepEqual(signInLink(elsewhere), { link: null, refused: true }, elsewhere);
  }
});

test('what Claude Code says about a sign-in is read for its plain parts, and never for anything shaped like a key', () => {
  assert.deepEqual(readStatus({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', configDirectory: '/x/host-claude', loginExpiresAt: null }), {
    loggedIn: false,
    method: 'none',
    email: null,
    organization: null,
    projectsDir: null,
  });
  const said = readStatus({ loggedIn: true, authMethod: 'api_key', email: 'ana@example.com', orgName: 'Example Org', projectsDirectory: '/p', apiKey: 'sk-ant-api03-secret' });
  assert.deepEqual(said, { loggedIn: true, method: 'api_key', email: 'ana@example.com', organization: 'Example Org', projectsDir: '/p' });
  const odd = readStatus({ loggedIn: true, authMethod: 'api_key', email: 'sk-ant-api03-abcdefghijklmnop@x', orgName: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' });
  assert.deepEqual([odd.email, odd.organization], [null, null], 'a key in a field where a name was expected is not taken');
});

/* ---------- signing in from the page ---------- */

test('signing in for hosting from the page: Claude Code signs in, in the folder kept for hosting, and the room is hosted on it', async (t) => {
  const pc = computer({ FAKE_CLAUDE_LOGIN_MS: '400' });
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  const ana = await page(t, runner, relayUrl, pc.dataDir);
  await until(() => ana.auth()?.status === 'out', 'the page to hear that this computer is not signed in for hosting');
  assert.equal(ana.auth()!.apart, true, 'the folder is for hosting alone');
  ana.send({ type: 'ui.create', name: 'Ana' });
  await until(() => ana.messages.some((m) => m.type === 'local.init' && m.room !== null), 'the room');
  const init = [...ana.messages].reverse().find((m): m is Extract<UiMessage, { type: 'local.init' }> => m.type === 'local.init' && m.room !== null)!;

  // Hosting is refused before signing in, and says where to sign in.
  ana.send({ type: 'ui.host', on: true, limitUsd: 5 });
  await until(() => ana.errors().length === 1, 'the refusal');
  assert.match(ana.errors()[0]!, /not signed in for hosting\. Sign in with an API key in Settings, under "Where turns run"/);

  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => !!ana.auth()?.signingIn?.link, 'the sign-in page');
  assert.equal(
    ana.auth()!.signingIn!.link,
    'https://platform.claude.com/oauth/authorize?code=true&client_id=fake-client&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&scope=org%3Acreate_api_key&state=fake-state',
  );
  const pid = loginPid(pc.hostFolder);
  // Pressed again while it is under way, nothing more is started.
  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => ana.auth()?.status === 'key' && ana.auth()?.signingIn === null, 'the sign-in to finish');
  const now = ana.auth()!;
  assert.deepEqual([now.method, now.email, now.organization, now.note, now.problem], ['api_key', 'host@example.com', 'Example Org', null, null]);
  await until(() => !alive(pid), 'Claude Code\'s sign-in to be over');

  // One sign-in, in the folder kept for hosting. Claude Code was asked about this person's own sign-in only in its usual place.
  const auth = pc.started().filter((s) => s.args[0] === 'auth');
  assert.deepEqual(auth.filter((s) => s.args[1] === 'login').map((s) => [s.args, s.folder]), [[['auth', 'login', '--console'], pc.hostFolder]]);
  assert.ok(auth.every((s) => s.folder === pc.hostFolder || (s.args[1] === 'status' && s.folder === null)), JSON.stringify(auth));
  // Nothing was written to its input, and its input was not closed while it waited.
  assert.equal(existsSync(join(pc.hostFolder, 'fake-login-stdin')), false);
  // What reached the page of what it printed is the page's address, and no more.
  const told = JSON.stringify(ana.messages);
  assert.ok(!/Paste code|Opening browser|Login successful/.test(told));

  // Hosted on that sign-in: Bob's message runs here, in the folder kept for hosting, and its session is kept there.
  const bob = seat(relayUrl, 'Bob', { join: init.room!.snapshot.code! }, new NeverRuns());
  await bob.session.start();
  t.after(() => bob.session.close());
  ana.send({ type: 'ui.host', on: true, limitUsd: 5 });
  await until(() => bob.session.view!.host?.limitUsd === 5, 'Bob to hear of the host');
  bob.session.sendPrompt('hello from Bob');
  await until(() => replies(bob).length === 1, 'the reply', 20_000);
  assert.deepEqual([replies(bob)[0]!.host, replies(bob)[0]!.text], [init.room!.memberId, 'reply#1 to: [Bob]: hello from Bob']);
  assert.equal(bob.runner.ran, 0);
  assert.deepEqual(pc.started().filter((s) => s.args[0] === '-p').map((s) => s.folder), [pc.hostFolder]);
  assert.equal(readdirSync(join(pc.hostFolder, 'projects')).length, 1, "the hosted turn's session is in the folder kept for hosting");
  assert.equal(existsSync(join(pc.root, 'own-projects')), false, "and none is in this person's own");
});

test('a sign-in can be cancelled, which ends Claude Code\'s sign-in, and nothing is ever written to it', async (t) => {
  // The browser never finishes it.
  const pc = computer();
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  const ana = await page(t, runner, 'ws://127.0.0.1:1/ws', pc.dataDir);
  await until(() => ana.auth()?.status === 'out', 'the first answer');
  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => !!ana.auth()?.signingIn?.link, 'the sign-in page');
  const pid = loginPid(pc.hostFolder);
  assert.ok(alive(pid));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(alive(pid), 'it waits for the browser for as long as it takes');
  ana.send({ type: 'ui.hostAuth.cancel' });
  await until(() => ana.auth()?.signingIn === null, 'the page to hear it was cancelled');
  await until(() => !alive(pid), 'the sign-in to be ended');
  assert.deepEqual([ana.auth()!.status, ana.auth()!.note], ['out', null]);
  assert.equal(existsSync(join(pc.hostFolder, 'fake-login-stdin')), false);
  // It can be started again afterwards.
  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => !!ana.auth()?.signingIn?.link && loginPid(pc.hostFolder) !== pid, 'a second sign-in');
  ana.send({ type: 'ui.hostAuth.cancel' });
  await until(() => ana.auth()?.signingIn === null && !alive(loginPid(pc.hostFolder)), 'the second to be ended');
});

test('a sign-in that is not finished in time is stopped, and the page says so plainly', async (t) => {
  const pc = computer();
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50, limitMs: 1500 } });
  const ana = await page(t, runner, 'ws://127.0.0.1:1/ws', pc.dataDir);
  await until(() => ana.auth()?.status === 'out', 'the first answer');
  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => !!ana.auth()?.signingIn?.link, 'the sign-in page');
  const pid = loginPid(pc.hostFolder);
  await until(() => ana.auth()?.signingIn === null, 'the time to run out');
  assert.equal(ana.auth()!.note, 'The sign-in was not finished within 2 seconds, so it was stopped. Press Sign in for hosting to try again.');
  assert.equal(ana.auth()!.status, 'out');
  await until(() => !alive(pid), 'the sign-in to be ended');
  assert.equal(existsSync(join(pc.hostFolder, 'fake-login-stdin')), false);
});

test("a sign-in that fails says so in a sentence of the app's own, and nothing of what Claude Code printed", async (t) => {
  const pc = computer({ FAKE_CLAUDE_LOGIN_FAIL: '1' });
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  const ana = await page(t, runner, 'ws://127.0.0.1:1/ws', pc.dataDir);
  await until(() => ana.auth()?.status === 'out', 'the first answer');
  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => ana.auth()?.note !== null && ana.auth()?.signingIn === null, 'the failure');
  assert.equal(
    ana.auth()!.note,
    'Claude Code stopped before the sign-in was finished, so this computer is not signed in for hosting. Try again, or sign in from a terminal as the README says.',
  );
  const told = JSON.stringify(ana.messages);
  assert.ok(!told.includes('sk-ant') && !told.includes('access_denied') && !told.includes('Login failed'), 'its last line, with an address and a token in it, is not shown');
});

test('a Claude plan signed in for hosting is refused for hosting, and can be signed out of', async (t) => {
  const pc = computer({ FAKE_CLAUDE_LOGIN_MS: '200', FAKE_CLAUDE_LOGIN_AS: 'claude.ai' });
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  const ana = await page(t, runner, `ws://127.0.0.1:${relay.port}/ws`, pc.dataDir);
  await until(() => ana.auth()?.status === 'out', 'the first answer');
  ana.send({ type: 'ui.create', name: 'Ana' });
  await until(() => ana.messages.some((m) => m.type === 'local.init' && m.room !== null), 'the room');
  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => ana.auth()?.status === 'plan' && ana.auth()?.signingIn === null, 'the sign-in');
  assert.equal(ana.auth()!.method, 'claude.ai');

  ana.send({ type: 'ui.host', on: true, limitUsd: 5 });
  await until(() => ana.errors().length === 1, 'the refusal');
  assert.match(ana.errors()[0]!, /signed in with a Claude plan, and a plan is for its own subscriber/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal([...relay.rooms.values()][0]!.snapshot().host, null, 'the room never heard of it');
  assert.equal(pc.started().filter((s) => s.args[0] === '-p').length, 0);

  ana.send({ type: 'ui.hostAuth.signOut' });
  await until(() => ana.auth()?.status === 'out', 'the sign-out');
  assert.equal(existsSync(join(pc.hostFolder, 'fake-sign-in.json')), false);
  assert.deepEqual(pc.started().filter((s) => s.args[1] === 'logout').map((s) => s.folder), [pc.hostFolder], 'signed out there, and nowhere else');
});

test('signing out of hosting waits for hosting to stop, and a sign-in made in a terminal is seen when Settings asks', async (t) => {
  const pc = computer();
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  const ana = await page(t, runner, `ws://127.0.0.1:${relay.port}/ws`, pc.dataDir);
  await until(() => ana.auth()?.status === 'out', 'the first answer');
  // Signed in from a terminal while the app runs. Opening Settings asks again.
  signedIn(pc.hostFolder);
  ana.send({ type: 'ui.hostAuth.status' });
  await until(() => ana.auth()?.status === 'key', 'the new sign-in to be seen');

  ana.send({ type: 'ui.create', name: 'Ana' });
  await until(() => ana.messages.some((m) => m.type === 'local.init' && m.room !== null), 'the room');
  ana.send({ type: 'ui.host', on: true, limitUsd: 5 });
  const room = () => [...relay.rooms.values()][0]!.snapshot();
  await until(() => room().host !== null, 'the room to be hosted');
  ana.send({ type: 'ui.hostAuth.signOut' });
  await until(() => ana.errors().length === 1, 'the refusal');
  assert.equal(ana.errors()[0], 'This computer is hosting the room. Stop hosting first, then sign out.');
  assert.equal(ana.auth()!.status, 'key');
  assert.equal(pc.started().filter((s) => s.args[1] === 'logout').length, 0);

  ana.send({ type: 'ui.host', on: false });
  await until(() => room().host === null, 'hosting to stop');
  ana.send({ type: 'ui.hostAuth.signOut' });
  await until(() => ana.auth()?.status === 'out', 'the sign-out');
  assert.deepEqual(pc.started().filter((s) => s.args[1] === 'logout').map((s) => s.folder), [pc.hostFolder]);
});

test('someone with no Claude sign-in of their own can host on a key, and their own messages in that room run on it', async (t) => {
  // This person's own Claude Code is not signed in at all. Only the folder kept for hosting is.
  const pc = computer({ FAKE_CLAUDE_MODE: 'auth' });
  signedIn(pc.hostFolder);
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  assert.equal((await runner.info()).ready, false);
  const ana = await page(t, runner, `ws://127.0.0.1:${relay.port}/ws`, pc.dataDir);
  await until(() => ana.auth()?.status === 'key', 'the sign-in for hosting');
  ana.send({ type: 'ui.create', name: 'Ana' });
  await until(() => ana.messages.some((m) => m.type === 'local.init' && m.room !== null), 'the room');
  const room = () => [...relay.rooms.values()][0]!.snapshot();
  // Before hosting, a message of her own is refused: it would run on her own sign-in, which there is none of.
  ana.send({ type: 'ui.send', text: 'on my own' });
  await until(() => ana.errors().length === 1, 'the refusal');
  assert.match(ana.errors()[0]!, /not signed in/);
  ana.send({ type: 'ui.host', on: true, limitUsd: 5 });
  await until(() => room().host !== null, 'the room to be hosted');
  ana.send({ type: 'ui.send', text: 'on the key' });
  await until(() => room().events.some((e) => e.type === 'reply'), 'the reply', 20_000);
  const reply = room().events.find((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply')!;
  assert.equal(reply.text, 'reply#1 to: [Ana]: on the key');
  assert.deepEqual(pc.started().filter((s) => s.args[0] === '-p').map((s) => s.folder), [pc.hostFolder]);
});

test("a sign-in page somewhere other than Anthropic's own sites is not linked, and the page says why", async (t) => {
  const pc = computer({ FAKE_CLAUDE_LOGIN_URL: 'https://platform.claude.com.evil.example/oauth/authorize?state=x' });
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  const ana = await page(t, runner, 'ws://127.0.0.1:1/ws', pc.dataDir);
  await until(() => ana.auth()?.status === 'out', 'the first answer');
  ana.send({ type: 'ui.hostAuth.start' });
  await until(() => ana.auth()?.signingIn?.refused === true, 'the address to be refused');
  assert.equal(ana.auth()!.signingIn!.link, null);
  assert.ok(!JSON.stringify(ana.messages).includes('evil.example'), 'the address never reaches the page');
  const html = settingsHtml({ ...ana.auth()! });
  assert.ok(!html.includes('<a class="quiet" href='), 'nothing is linked');
  assert.match(html, /not on one of Anthropic's own sites, so it is not linked here/);
  ana.send({ type: 'ui.hostAuth.cancel' });
  await until(() => ana.auth()?.signingIn === null, 'the cancel');
});

/* ---------- which folder each turn runs on ---------- */

test("a turn run as the room's host uses the folder kept for hosting, while the same person's own turns in another room use their usual sign-in", async (t) => {
  const pc = computer();
  signedIn(pc.hostFolder);
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  // One computer, one Claude Code. It hosts room A, and its person also sits in room B on their own account.
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  const hostA = seat(relayUrl, 'Ana', { create: true }, runner, { host: { limitUsd: null } });
  const roomA = await hostA.session.start();
  const bob = seat(relayUrl, 'Bob', { join: roomA.code! }, new NeverRuns());
  await bob.session.start();
  const ownB = seat(relayUrl, 'Ana2', { create: true }, runner);
  const roomB = await ownB.session.start();
  t.after(async () => {
    for (const s of [hostA, bob, ownB]) s.session.close();
    await relay.close();
  });
  await until(() => bob.session.view!.host !== null, 'room A to be hosted');

  bob.session.sendPrompt('for the host');
  ownB.session.sendPrompt('on my own account');
  await until(() => replies(bob).length === 1 && replies(ownB).length === 1, 'both replies', 20_000);
  assert.equal(replies(bob)[0]!.host, hostA.session.memberId);
  assert.ok(!('host' in replies(ownB)[0]!));

  const turns = pc.started().filter((s) => s.args[0] === '-p');
  const inRoom = (id: string) => turns.filter((s) => s.cwd.includes(id)).map((s) => s.folder);
  assert.deepEqual(inRoom(roomA.id), [pc.hostFolder], "Bob's message in room A ran on the sign-in kept for hosting");
  assert.deepEqual(inRoom(roomB.id), [null], 'the same person\'s own message in room B ran on their usual sign-in');
  // Each session is where its own folder keeps them.
  assert.equal(readdirSync(join(pc.hostFolder, 'projects')).length, 1);
  assert.equal(readdirSync(join(pc.root, 'own-projects')).length, 1);
});

test('a hosted turn finds its session in the folder it was given, even when Claude Code does not say where that is', async () => {
  const pc = computer({ FAKE_CLAUDE_STATUS_BARE: '1' });
  signedIn(pc.hostFolder);
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder });
  const input: TurnInput = { roomId: 'abcd-efgh', speaker: 'Bob', prompt: 'hi', model: 'claude-sonnet-5-5', effort: 'high', web: false, workspace: null, transcript: null, sessionId: null, history: [], hosted: true };
  const first = await runner.runTurn(input, { text() {}, activity() {} }, new AbortController().signal);
  assert.equal(first.text, 'reply#1 to: [Bob]: hi');
  // And carries on from it: the room's transcript is put back where that folder keeps sessions.
  const second = await runner.runTurn({ ...input, prompt: 'again', transcript: first.transcript, sessionId: first.sessionId }, { text() {}, activity() {} }, new AbortController().signal);
  assert.equal(second.text, 'reply#2 to: [Bob]: again');
  assert.deepEqual([...new Set(pc.started().filter((s) => s.args[0] === '-p').map((s) => s.folder))], [pc.hostFolder]);
});

test("a hosted turn whose key has gone says so as the host's problem", async () => {
  const pc = computer();
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, hostConfig: pc.hostFolder });
  const input: TurnInput = { roomId: 'abcd-efgh', speaker: 'Bob', prompt: 'hi', model: 'claude-sonnet-5-5', effort: 'high', web: false, workspace: null, transcript: null, sessionId: null, history: [], hosted: true };
  await assert.rejects(runner.runTurn(input, { text() {}, activity() {} }, new AbortController().signal), /The computer that hosts this room could not sign in with the API key it is set up with for hosting/);
});

test('--claude-config still names one folder for everything: own turns, hosted turns, and signing in', async () => {
  const pc = computer({ FAKE_CLAUDE_LOGIN_MS: '200' });
  const chosen = join(pc.root, 'chosen');
  const runner = new ClaudeCodeRunner({ dataDir: pc.dataDir, claudePath: fake, claudeConfig: chosen, hostConfig: pc.hostFolder, hostSignIn: { pollMs: 50 } });
  assert.equal(runner.hostSignIn!.state.apart, false);
  assert.equal((await runner.hostSignIn!.check()).status, 'out');
  const info = await runner.info();
  assert.equal(info.ready, false);
  assert.match(info.problems[0]!, new RegExp(`not signed in, in ${chosen.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}, the folder this app gives it`));
  await runner.hostSignIn!.start();
  await until(() => runner.hostSignIn!.state.status === 'key' && runner.hostSignIn!.state.signingIn === null, 'the sign-in');
  assert.ok(existsSync(join(chosen, 'fake-sign-in.json')));
  assert.equal(existsSync(pc.hostFolder), false, 'the folder for hosting alone is not used');
  const input: TurnInput = { roomId: 'abcd-efgh', speaker: 'Ana', prompt: 'hi', model: 'claude-sonnet-5-5', effort: 'high', web: false, workspace: null, transcript: null, sessionId: null, history: [] };
  await runner.runTurn(input, { text() {}, activity() {} }, new AbortController().signal);
  await runner.runTurn({ ...input, roomId: 'ijkl-mnop', hosted: true }, { text() {}, activity() {} }, new AbortController().signal);
  assert.deepEqual([...new Set(pc.started().map((s) => s.folder))], [chosen], 'every start of Claude Code was given that folder');
});

/* ---------- the app started to host ---------- */

const BUILT = join(ROOT, 'dist/co-op-mode.cjs');

/** Starts the built app. `ready` is what it prints once it is going; without one it is run to its end. */
function built(args: string[], ready?: RegExp) {
  const env = { ...process.env };
  delete env.PORT;
  const child = spawn(process.execPath, [BUILT, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let out = '';
  const done = new Promise<{ code: number | null; out: string }>((resolve) => child.on('close', (code) => resolve({ code, out })));
  const going = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the built app did not get going:\n${out}`)), 30_000);
    const look = (part: Buffer) => {
      out += part.toString();
      if (ready?.test(out)) {
        clearTimeout(timer);
        resolve(out);
      }
    };
    child.stdout.on('data', look);
    child.stderr.on('data', look);
    void done.then(() => (clearTimeout(timer), ready ? reject(new Error(`the built app stopped:\n${out}`)) : resolve(out)));
  });
  // A run that is only waited to its end never gets going, and that is no failure of its own.
  going.catch(() => {});
  return { child, going, done };
}

test(
  'co-op-mode host uses the folder kept for hosting, or the one --claude-config names',
  { skip: existsSync(BUILT) ? false : 'needs the built app: run npm run build', timeout: 120_000 },
  async (t) => {
    const pc = computer();
    const relay = await startRelay({ port: 0, host: '127.0.0.1' });
    const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
    const bob = seat(relayUrl, 'Bob', { create: true }, new NeverRuns());
    const room = await bob.session.start();
    t.after(async () => {
      bob.session.close();
      await relay.close();
    });
    const boatData = join(pc.root, 'boat');
    const boatFolder = join(boatData, 'host-claude');
    const host = (...more: string[]) =>
      built(['host', '--relay', relayUrl, '--room', room.code!, '--name', 'Boat', '--claude', fake, '--data', boatData, '--port', '0', '--docker', process.platform === 'win32' ? 'no-docker-here' : '/bin/false', ...more], /Host: {3}every turn/);

    // Not signed in there: it refuses to start, says how to sign in, and asked nowhere but that folder.
    const refused = host();
    const ended = await refused.done;
    assert.equal(ended.code, 1);
    assert.match(ended.out, /Claude Code is not signed in for hosting on this computer\. Sign in with an API key in the app's Settings, under "Where turns run", or run "claude auth login --console" with CLAUDE_CONFIG_DIR set to /);
    assert.ok(ended.out.includes(boatFolder));
    const asked = pc.started();
    assert.ok(asked.length > 0 && asked.every((s) => s.folder === boatFolder), JSON.stringify(asked));

    // Signed in there with a key: it hosts, and Bob's message runs on it.
    signedIn(boatFolder);
    const first = host();
    t.after(() => first.child.kill());
    await first.going;
    await until(() => bob.session.view!.host !== null && !bob.session.view!.host.away, 'Boat to host', 20_000);
    bob.session.sendPrompt('one for Boat');
    await until(() => replies(bob).length === 1, 'the reply', 20_000);
    const turns = () => pc.started().filter((s) => s.args[0] === '-p');
    assert.deepEqual(turns().map((s) => s.folder), [boatFolder]);
    first.child.kill();
    await first.done;
    await until(() => bob.session.view!.host?.away === true, 'Boat to be away');

    // --claude-config names another folder, which is then the one it uses.
    const chosen = join(pc.root, 'chosen');
    signedIn(chosen);
    const second = host('--claude-config', chosen);
    t.after(() => second.child.kill());
    await second.going;
    await until(() => bob.session.view!.host?.away === undefined, 'Boat to be back', 20_000);
    bob.session.sendPrompt('one more for Boat');
    await until(() => replies(bob).length === 2, 'the second reply', 20_000);
    assert.deepEqual(turns().map((s) => s.folder), [boatFolder, chosen]);
    second.child.kill();
    await second.done;
  },
);

test(
  'co-op-mode host hosts a room on OpenAI only with Codex signed in with a key in host-codex, and never on a ChatGPT plan',
  { skip: existsSync(BUILT) ? false : 'needs the built app: run npm run build', timeout: 120_000 },
  async (t) => {
    const pc = computer();
    const relay = await startRelay({ port: 0, host: '127.0.0.1' });
    const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
    const bob = seat(relayUrl, 'Bob', { create: true, settings: OPENAI_DEFAULT_SETTINGS }, new NeverRuns());
    const room = await bob.session.start();
    const codexSpawns = join(pc.root, 'codex-spawns.jsonl');
    // Codex's sign-in is in the folder it is given, as fake-auth.json, so that each folder can be signed in apart.
    process.env.FAKE_CODEX_KEYED = '1';
    process.env.FAKE_CODEX_SPAWNS = codexSpawns;
    t.after(async () => {
      delete process.env.FAKE_CODEX_KEYED;
      delete process.env.FAKE_CODEX_SPAWNS;
      bob.session.close();
      await relay.close();
    });
    const boatData = join(pc.root, 'boat');
    const codexFolder = join(boatData, 'host-codex');
    const codexSignedIn = (mode: 'plan' | 'key') => {
      mkdirSync(codexFolder, { recursive: true });
      writeFileSync(join(codexFolder, 'fake-auth.json'), JSON.stringify({ mode }));
    };
    const host = () =>
      built(['host', '--relay', relayUrl, '--room', room.code!, '--name', 'Boat', '--claude', fake, '--codex', fakeCodex, '--data', boatData, '--port', '0', '--docker', process.platform === 'win32' ? 'no-docker-here' : '/bin/false'], /Host: {3}every turn/);

    // Neither program can host: it refuses before it joins, and says what Codex would need for a room on OpenAI.
    codexSignedIn('plan');
    const refused = await host().done;
    assert.equal(refused.code, 1);
    assert.match(refused.out, /For a room on OpenAI, Codex has to be signed in with an API key in .*host-codex, and it is signed in there with a ChatGPT plan, which cannot host/);

    // Claude Code can host, but this room runs on OpenAI and Codex is on a plan: it joins, sees that, and refuses.
    signedIn(join(boatData, 'host-claude'));
    const planned = await host().done;
    assert.equal(planned.code, 1);
    assert.match(planned.out, /Codex on this computer is signed in for hosting with a ChatGPT plan, and a plan is for its own subscriber\./);
    assert.equal(bob.session.view!.host, null, 'the room never had it as its host');

    // Codex signed in there with a key: it hosts, and Bob's message runs on Codex, in the folder kept for hosting.
    codexSignedIn('key');
    const hosting = host();
    t.after(() => hosting.child.kill());
    await hosting.going;
    await until(() => bob.session.view!.host !== null && !bob.session.view!.host.away, 'Boat to host', 20_000);
    bob.session.sendPrompt('one for Boat, on OpenAI');
    await until(() => replies(bob).length === 1, 'the reply', 20_000);
    const reply = replies(bob)[0]!;
    assert.match(reply.text, /^reply#1 to: \[Bob\]: one for Boat, on OpenAI/);
    assert.ok(reply.usage.estimated && (reply.usage.costUsd ?? 0) > 0, "paid by the host's key, by OpenAI's prices");
    const turns = readFileSync(codexSpawns, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((s) => s.args[0] === 'exec' && s.args[1] === '--json');
    assert.deepEqual(turns.map((s) => s.home), [codexFolder]);
    assert.deepEqual(pc.started().filter((s) => s.args[0] === '-p'), [], 'Claude Code ran nothing');
    hosting.child.kill();
    await hosting.done;
  },
);

/* ---------- what Settings says ---------- */

function settingsHtml(hostAuth: HostSignIn | null, more: { host?: RoomView['host']; onThisComputer?: boolean } = {}): string {
  const view: RoomView = {
    id: 'k7m2-x9qd',
    code: 'k7m2-x9qd-4hwn',
    settings: { ...DEFAULT_SETTINGS },
    members: [{ id: 'a', name: 'Ana', online: true }],
    events: [],
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
    tasks: [],
    host: more.host ?? null,
  } as RoomView;
  const ctx: ToolContext = {
    view,
    me: 'a',
    preview: { state: 'off' },
    previewLoads: 0,
    visualPick: null,
    visualKey: 'key',
    changes: newChangesState(),
    freshAsk: false,
    setup: { repoAsk: false, note: null },
    workspaceProblem: null,
    shell: { running: false, used: false },
    onThisComputer: more.onThisComputer ?? true,
    hostAuth,
    now: 0,
    fileUrl: (id) => `/file/${id}`,
    seat: () => 0,
  };
  const body = toolById('settings')!.body(ctx);
  return body.slice(body.indexOf('Where turns run'), body.indexOf('<h3 class="set-head">Watching'));
}
const base: HostSignIn = { status: 'out', method: null, email: null, organization: null, problem: null, apart: true, signingIn: null, note: null };
const words = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('Settings says where hosting stands, in each of its states', () => {
  const out = words(settingsHtml(base));
  assert.match(out, /Hosting is paid by an API key from Anthropic's Console, for every message anyone sends, and not by a Claude plan\. Set a spend limit for the key in the Console first\./);
  assert.match(settingsHtml(base), /data-action="host-signin">Sign in for hosting</);
  assert.match(out, /kept apart from your own Claude Code sign-in/);
  assert.ok(!settingsHtml(base).includes('host-form'), 'nothing to host with yet');
  assert.ok(!words(settingsHtml({ ...base, apart: false })).includes('kept apart'), 'not said when one folder is used for everything');
  assert.match(words(settingsHtml({ ...base, note: 'The sign-in was not finished within ten minutes, so it was stopped.' })), /within ten minutes, so it was stopped/);

  const link = 'https://platform.claude.com/oauth/authorize?code=true&state=a"b';
  const signing = settingsHtml({ ...base, signingIn: { since: 0, link, refused: false } });
  assert.match(words(signing), /^Where turns run On each sender's own computer, on their own Claude account\. Finish signing in on the page that opened in your browser\. Open the sign-in page/);
  assert.ok(signing.includes('href="https://platform.claude.com/oauth/authorize?code=true&amp;state=a&quot;b" target="_blank" rel="noopener noreferrer">Open the sign-in page</a>'));
  assert.match(signing, /data-action="host-signin-cancel">Cancel</);
  assert.match(words(settingsHtml({ ...base, signingIn: { since: 0, link: null, refused: false } }, { onThisComputer: false })), /The page opens on the computer this app runs on\./);

  const key = settingsHtml({ ...base, status: 'key', method: 'api_key', email: 'host@example.com', organization: 'Example Org' });
  assert.match(words(key), /Signed in for hosting with an API key\. as host@example\.com, in Example Org/);
  assert.match(key, /<input id="host-limit" value="10"/);
  assert.match(key, /<button class="quiet">Host this room on this computer<\/button>/);
  assert.match(key, /data-action="host-signout">Sign out of hosting</);

  const plan = words(settingsHtml({ ...base, status: 'plan', method: 'claude.ai' }));
  assert.match(plan, /Signed in for hosting with a Claude plan\. Hosting needs an API key, not a plan\./);
  assert.ok(!settingsHtml({ ...base, status: 'plan', method: 'claude.ai' }).includes('host-form'), 'a plan is never offered the button to host');

  assert.match(words(settingsHtml({ ...base, status: 'unknown', method: 'console_oauth' })), /Claude Code does not say that this is an API key, so this computer cannot host on it/);
  assert.match(words(settingsHtml({ ...base, problem: 'Claude Code was not found on this computer.' })), /This computer cannot host: Claude Code was not found on this computer\./);
  assert.match(words(settingsHtml({ ...base, status: 'checking' })), /Checking how this computer is signed in for hosting/);

  const hosting = words(settingsHtml({ ...base, status: 'key', method: 'api_key' }, { host: { memberId: 'a', limitUsd: 10, since: 0 } }));
  assert.match(hosting, /On this computer, which is the room's host\. Every message to Claude runs here, whoever sends it, and is paid by the API key this computer uses for hosting\./);
  assert.match(hosting, /Hosting stops while the app is closed, and messages to Claude wait until it is back\./);
  assert.match(hosting, /Change the limit Stop hosting/);
});
