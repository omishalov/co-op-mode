import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CodexRunner } from '../src/client/runners/codex.ts';
import { ProviderRunners } from '../src/client/runners/providers.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { HostSignIn, TurnEmitter, TurnInput, TurnResult, TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import {
  DEFAULT_SETTINGS,
  OPENAI_MODELS,
  OPENAI_NO_HELPERS,
  OPENAI_NO_REPOSITORY,
  OPENAI_NO_STEER,
  PROTOCOL_VERSION,
  assistantName,
  effortsFor,
  hostSpent,
  modelsFor,
  nearestEffort,
  parseSettings,
  parseSettingsChange,
  type RelayMessage,
  type RoomEvent,
  type RoomSettings,
  type TurnUsage,
} from '../src/protocol.ts';
import { MemoryFileStore, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { viewFromSnapshot } from '../src/roomState.ts';
import { tab } from '../src/ui/roomData.ts';
import { canSteer } from '../src/ui/steer.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';

/*
  Rooms on OpenAI: the provider is picked when a room is made and kept for its life, the relay keeps each room's
  model and effort to its provider's, and turns run on each person's own Codex, or on a host's, with the stand-in
  for Codex (fixtures/fake-codex.mjs) in place of the real program.
*/

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex.mjs');
if (process.platform !== 'win32') chmodSync(fake, 0o755);

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const lastOf = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => [...conn.sent].reverse().find((m) => m.type === type) as Extract<RelayMessage, { type: T }> | undefined;
const OPENAI: RoomSettings = parseSettings({ provider: 'openai' });
const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0, ...over });

/* ---------- the provider, and what it allows ---------- */

test('a room on OpenAI starts on the model Codex offers first, and a Claude room is written exactly as before', () => {
  assert.deepEqual(OPENAI, { provider: 'openai', model: 'gpt-6.2-sol', effort: 'low', web: true, workspace: null });
  assert.deepEqual(parseSettings({}), { model: 'claude-opus-5-5', effort: 'medium', web: true, workspace: null }, 'no provider is written for Claude, which is what a room says nothing means');
  assert.deepEqual(parseSettings({ provider: 'claude' }), parseSettings({}));
  assert.equal(assistantName(OPENAI), 'Codex');
  assert.equal(assistantName(DEFAULT_SETTINGS), 'Claude');
  assert.throws(() => parseSettings({ provider: 'gemini' }), /runs on Claude or on OpenAI/);
});

test('the relay takes only the room\'s own provider\'s models, at an effort the model takes', () => {
  assert.throws(() => parseSettings({ provider: 'openai', model: 'claude-opus-5-5' }), /not one of the models Codex offers/);
  assert.throws(() => parseSettings({ provider: 'openai', model: 'gpt-5.5', effort: 'max' }), /GPT-5\.5 does not take max effort/);
  assert.throws(() => parseSettings({ model: 'gpt-6.2-sol' }), /one of OpenAI's models, and this room runs on Claude/);
  assert.throws(() => parseSettings({ model: 'o3' }), /one of OpenAI's models/);
  assert.equal(parseSettings({ model: 'claude-next-9' }).model, 'claude-next-9', 'a Claude model this relay has not heard of is still taken');
  assert.throws(() => parseSettings({ provider: 'openai', workspace: { repo: 'https://github.com/a/b' } }), new RegExp(OPENAI_NO_REPOSITORY.slice(0, 30)));
  assert.throws(() => parseSettings({ provider: 'openai', agents: 'subagents' }), new RegExp(OPENAI_NO_HELPERS.slice(0, 30)));
  for (const m of OPENAI_MODELS) assert.ok(m.efforts.length >= 4 && !m.efforts.includes('ultra' as never), `${m.id} takes Codex's levels, without ultra`);
  assert.deepEqual(effortsFor('openai', 'gpt-5.5'), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(nearestEffort('openai', 'gpt-5.5', 'max'), 'xhigh');
  assert.equal(modelsFor('openai')[0]!.id, 'gpt-6.2-sol');
});

function openaiRoom() {
  const room = new Room('k7m2-x9qd', OPENAI, Date.now, () => {}, new MemoryFileStore());
  const [alice, bob] = [fakeConn(), fakeConn()];
  return { room, alice, bob, a: room.join('key-alice', 'Alice', alice), b: room.join('key-bob', 'Bob', bob) };
}

test('the provider cannot be changed, a new model keeps the nearest effort it takes, and a named effort it does not take is refused', () => {
  const { room, alice, a } = openaiRoom();
  const refusal = (change: Partial<RoomSettings>) => {
    const before = alice.sent.length;
    try {
      room.handle(a, { type: 'settings.change', change });
    } catch (err) {
      return (err as Error & { code: string }).code;
    }
    return alice.sent.length > before ? null : 'nothing';
  };
  assert.equal(refusal({ provider: 'claude' } as never), 'bad_settings');
  assert.equal(refusal({ model: 'claude-opus-5-5' }), 'bad_settings');
  assert.equal(refusal({ agents: 'workflows' }), 'bad_settings');
  assert.equal(refusal({ workspace: { repo: 'https://github.com/a/b', base: null, image: 'node:22-bookworm' } }), 'bad_settings');
  room.handle(a, { type: 'settings.change', change: { effort: 'max' } });
  room.handle(a, { type: 'settings.change', change: { model: 'gpt-5.5' } });
  assert.deepEqual([room.snapshot().settings.model, room.snapshot().settings.effort, room.snapshot().settings.provider], ['gpt-5.5', 'xhigh', 'openai']);
  const last = room.snapshot().events.filter((e): e is Extract<RoomEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!;
  assert.deepEqual([last.after.model, last.after.effort], ['gpt-5.5', 'xhigh'], 'both changes are in the log');
  assert.equal(refusal({ effort: 'max' }), 'bad_settings');
  // In a Claude room the same changes go the other way.
  const claude = new Room('abcd-efgh');
  const c = claude.join('key-carl', 'Carl', fakeConn());
  assert.throws(() => claude.handle(c, { type: 'settings.change', change: { provider: 'openai' } as never }), /cannot be changed/);
  assert.throws(() => claude.handle(c, { type: 'settings.change', change: { model: 'gpt-6.2-sol' } }), /runs on Claude/);
});

test('the provider is kept when the relay saves the room and when it starts again, and everyone, the watch page too, is told it', async () => {
  const { room } = openaiRoom();
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  assert.equal(restored.snapshot().settings.provider, 'openai');
  // A room saved before there was a provider is a Claude room.
  const old = room.toJSON();
  old.settings = { model: 'claude-sonnet-5-5', effort: 'high', web: true, workspace: null };
  assert.equal(Room.fromJSON(JSON.parse(JSON.stringify(old))).snapshot().settings.provider, undefined);
  room.handle(room.join('key-w', 'W', fakeConn()), { type: 'watch.set', on: true });
  const phone = fakeConn();
  room.addWatcher(phone);
  assert.equal(lastOf(phone, 'welcome')!.room.settings.provider, 'openai');

  // Through a relay that saves its rooms to disk and is started again.
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-relay-openai-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const ana = seat(url, 'Ana', { create: true, settings: { provider: 'openai', model: 'gpt-6-luna', effort: 'max' } }, () => new SimulatedRunner({ dataDir: mkdtempSync(join(tmpdir(), 'mp-')), wordDelayMs: 1 }));
  const made = await ana.session.start();
  assert.deepEqual([made.protocol, made.settings.provider, made.settings.model, made.settings.effort], [PROTOCOL_VERSION, 'openai', 'gpt-6-luna', 'max']);
  ana.session.close();
  await relay.close();
  const again = await startRelay({ port: 0, host: '127.0.0.1', dataDir });
  try {
    const back = again.rooms.get(made.id)!;
    assert.deepEqual([back.snapshot().settings.provider, back.snapshot().settings.model], ['openai', 'gpt-6-luna']);
  } finally {
    await again.close();
  }
});

test('the relay refuses words added to a running turn in a room on OpenAI, and the page offers no steer there', () => {
  const { room, alice, a } = openaiRoom();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  const turnId = lastOf(alice, 'turn.granted')!.turnId;
  room.handle(a, { type: 'turn.steer', turnId, steerId: 's1', text: 'and this' });
  assert.deepEqual(lastOf(alice, 'steer.refused'), { type: 'steer.refused', steerId: 's1', text: 'and this', reason: OPENAI_NO_STEER });
  assert.equal(lastOf(alice, 'turn.steer'), undefined, 'nothing went to the app running the turn');
  const view = viewFromSnapshot(room.snapshot());
  assert.equal(canSteer(view, a), false);
  // In a Claude room the same turn can be steered, as before.
  const claude = new Room('abcd-efgh');
  const carl = fakeConn();
  const c = claude.join('key-carl', 'Carl', carl);
  claude.handle(c, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  assert.equal(canSteer(viewFromSnapshot(claude.snapshot()), c), true);
});

/* ---------- through the relay, with the stand-in for Codex ---------- */

async function until(check: () => boolean, what: string, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A runner for Claude rooms that must never run anything here. */
class NoClaude implements TurnRunner {
  ran = 0;
  async info() {
    return { kind: 'claude' as const, ready: false, summary: 'Claude Code not found', problems: ['Claude Code was not found on this computer.'], workspace: { ready: false, problems: [] }, details: {} };
  }
  async runTurn(_input: TurnInput, _emit: TurnEmitter, _signal: AbortSignal): Promise<TurnResult> {
    this.ran += 1;
    throw new Error('Claude Code was asked to run a turn in a room on OpenAI.');
  }
}

/** One person's computer: its own app folder, its own Codex folder signed in as said, and a folder kept for hosting. */
function computer(name: string, own: 'plan' | 'key' | 'none', hosting: 'plan' | 'key' | 'none' = 'none') {
  const root = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const home = join(root, 'codex');
  const host = join(root, 'host-codex');
  for (const [folder, mode] of [[home, own], [host, hosting]] as const) {
    mkdirSync(folder, { recursive: true });
    if (mode !== 'none') writeFileSync(join(folder, 'fake-auth.json'), JSON.stringify({ mode }));
  }
  const claude = new NoClaude();
  // A person's own turns run in their usual Codex folder, which the app leaves to CODEX_HOME, and hosted turns in the
  // folder kept for hosting. The tests set CODEX_HOME to each computer's own folder before its turn, so that two
  // computers can share one process.
  const runner = new ProviderRunners(claude, new CodexRunner({ dataDir: join(root, 'data'), codexPath: fake, hostHome: host }));
  return { root, home, host, claude, runner };
}

function seat<R extends TurnRunner>(relayUrl: string, name: string, target: { create: true; settings?: Partial<RoomSettings> } | { join: string }, runner: () => R, more: { host?: { limitUsd: number | null } } = {}) {
  const messages: SessionMessage[] = [];
  const made = runner();
  const session = new RoomSession({ relayUrl, name, memberKey: `${name}-secret-key-0123456789`, target, runner: made, client: 'test', onMessage: (m) => messages.push(m), ...more });
  return { session, messages, runner: made };
}
const replies = (s: { session: RoomSession }) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');
const failures = (s: { session: RoomSession }) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'turn_failed' }> => e.type === 'turn_failed');
const errors = (s: { messages: SessionMessage[] }) => s.messages.filter((m): m is Extract<SessionMessage, { type: 'local.error' }> => m.type === 'local.error').map((m) => m.message);

test('two people take turns in a room on OpenAI, each on their own Codex, and the conversation goes from one computer to the other', async (t) => {
  process.env.FAKE_CODEX_KEYED = '1';
  delete process.env.FAKE_CODEX_DELAY_MS;
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const adaPc = computer('ada', 'plan');
  const bobPc = computer('bob', 'key');
  // Each person's CODEX_HOME is their own. The runner reads it when a turn starts, so each turn is run under its own.
  const ada = seat(url, 'Ada', { create: true, settings: { provider: 'openai', model: 'gpt-6-astra', effort: 'medium' } }, () => adaPc.runner);
  const room = await ada.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, () => bobPc.runner);
  await bob.session.start();
  t.after(async () => {
    ada.session.close();
    bob.session.close();
    await relay.close();
    delete process.env.FAKE_CODEX_KEYED;
  });
  assert.equal(bob.session.view!.settings.provider, 'openai', 'the one who joins is told where the room runs');

  process.env.CODEX_HOME = adaPc.home;
  ada.session.sendPrompt('Plan a picnic for Saturday.');
  await until(() => replies(ada).length === 1, "Ada's reply");
  process.env.CODEX_HOME = bobPc.home;
  bob.session.sendPrompt('Add a rain plan.');
  await until(() => replies(bob).length === 2, "Bob's reply");
  delete process.env.CODEX_HOME;
  const [first, second] = replies(bob);
  assert.equal(first!.text, 'reply#1 to: [Ada]: Plan a picnic for Saturday.');
  assert.equal(second!.text, 'reply#2 to: [Bob]: Add a rain plan.', "Bob's Codex carried on the conversation Ada's started");
  assert.equal(second!.model, 'gpt-6-astra');
  // Ada is on a ChatGPT plan, so her turn has no dollars. Bob is on a key, so his is in dollars, worked out from OpenAI's prices.
  assert.deepEqual([first!.usage.costUsd, first!.usage.plan], [null, true]);
  assert.ok(second!.usage.estimated && second!.usage.costUsd! > 0);
  assert.equal(adaPc.claude.ran + bobPc.claude.ran, 0, 'Claude Code was never asked');
  const sums = tab(viewFromSnapshot({ ...room, ...bob.session.view!, protocol: PROTOCOL_VERSION, createdAt: 0, sessionId: null, workspaceRev: null }));
  const adaRow = sums.rows.get(ada.session.memberId!)!;
  const bobRow = sums.rows.get(bob.session.memberId!)!;
  assert.deepEqual([adaRow.plan, adaRow.priced, bobRow.estimated, bobRow.priced], [1, false, true, true]);

  // A steer from Bob while his own turn runs comes back to him with the reason.
  process.env.FAKE_CODEX_DELAY_MS = '1500';
  process.env.CODEX_HOME = bobPc.home;
  bob.session.sendPrompt('A long one.');
  await until(() => bob.session.view!.turn?.memberId === bob.session.memberId, "Bob's turn to start");
  bob.session.steer('and bring a kite');
  await until(() => bob.messages.some((m) => m.type === 'local.dropped' && m.steer === true), 'the steer to come back');
  const back = bob.messages.find((m): m is Extract<SessionMessage, { type: 'local.dropped' }> => m.type === 'local.dropped' && m.steer === true)!;
  assert.deepEqual([back.text, back.reason], ['and bring a kite', OPENAI_NO_STEER]);
  // And he can stop it.
  bob.session.cancel();
  await until(() => failures(bob).length === 1, 'the turn to stop');
  assert.equal(failures(bob)[0]!.reason, 'Cancelled by the sender.');
  delete process.env.FAKE_CODEX_DELAY_MS;
  delete process.env.CODEX_HOME;
});

test('a host runs a room on OpenAI on its key and within its limit; a ChatGPT plan cannot host', async (t) => {
  process.env.FAKE_CODEX_KEYED = '1';
  delete process.env.FAKE_CODEX_DELAY_MS;
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const boatPc = computer('boat', 'none', 'key');
  const cyPc = computer('cy', 'plan', 'plan');
  // gpt-6-astra, so that one turn costs about a cent at OpenAI's prices.
  const boat = seat(url, 'Boat', { create: true, settings: { provider: 'openai', model: 'gpt-6-astra' } }, () => boatPc.runner);
  const room = await boat.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, () => new NoClaude());
  await bob.session.start();
  const cy = seat(url, 'Cy', { join: room.code! }, () => cyPc.runner);
  await cy.session.start();
  t.after(async () => {
    for (const s of [boat, bob, cy]) s.session.close();
    await relay.close();
    delete process.env.FAKE_CODEX_KEYED;
  });

  // Cy's folder for hosting is signed in with a ChatGPT plan. Offering to host is refused before the room hears of it.
  await cy.session.setHost(true, 10);
  assert.match(errors(cy).at(-1)!, /Codex on this computer is signed in for hosting with a ChatGPT plan, and a plan is for its own subscriber/);
  assert.equal(cy.session.hosting, null);

  // Boat's is signed in with a key, and Boat hosts, with a limit of a cent a day.
  await boat.session.setHost(true, 0.01);
  await until(() => bob.session.view!.host?.memberId === boat.session.memberId, 'Bob to hear of the host');
  bob.session.sendPrompt('What should we cook?');
  await until(() => replies(bob).length === 1, 'the hosted reply');
  const hosted = replies(bob)[0]!;
  assert.deepEqual([hosted.memberId, hosted.host], [bob.session.memberId, boat.session.memberId]);
  assert.ok(hosted.usage.estimated && hosted.usage.costUsd! > 0.009 && hosted.usage.costUsd! < 0.01, `about a cent: ${hosted.usage.costUsd}`);
  assert.ok(!hosted.usage.plan);
  // Where it ran: in Boat's folder kept for hosting, not in Boat's own, which is not even signed in.
  assert.ok(readFileSync(join(boatPc.host, 'fake-auth.json'), 'utf8').includes('key'));
  bob.session.sendPrompt('And for pudding?');
  await until(() => replies(bob).length === 2, 'the second hosted reply');
  const spent = hostSpent(bob.session.view!.events, boat.session.memberId!, Date.now());
  assert.ok(spent > 0.01, 'the estimates count against the limit');
  bob.session.sendPrompt('And drinks?');
  await until(() => failures(bob).length === 1, 'the refusal');
  assert.match(failures(bob)[0]!.reason, /The host has spent \$0\.03 in this room in the last 24 hours, and its limit is \$0\.01/);

  // The tab says what the host's key paid, and that it is an estimate.
  const view = bob.session.view!;
  const ctx = toolContext(view, bob.session.memberId!);
  const body = toolById('tab')!.body(ctx);
  assert.match(body, /<strong>About \$0\.03<\/strong> in all, worked out from OpenAI's published prices for the tokens Codex reported\./);
  assert.match(body, /an estimate this app works out from OpenAI's published prices/);
});

/* ---------- the page ---------- */

function toolContext(view: ReturnType<typeof viewFromSnapshot>, me: string, more: Partial<ToolContext> = {}): ToolContext {
  return {
    view, me, preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
    setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0, ...more,
  };
}

test('Settings in a room on OpenAI offers only its models, each with the efforts it takes, and says what is not built', () => {
  const { room, a } = openaiRoom();
  room.handle(a, { type: 'settings.change', change: { model: 'gpt-5.5', effort: 'high' } });
  const view = viewFromSnapshot(room.snapshot());
  const body = toolById('settings')!.body(toolContext(view, a));
  for (const m of OPENAI_MODELS) assert.match(body, new RegExp(`<option value="${m.id.replace('.', '\\.')}"`));
  assert.ok(!body.includes('claude-opus-5-5'), 'no Claude model is offered');
  assert.match(body, /<option value="xhigh">xhigh<\/option><\/select>/, 'GPT-5.5 goes up to xhigh');
  assert.ok(!body.includes('<option value="max"'));
  assert.ok(!body.includes('id="set-agents"'), 'no helpers to pick');
  assert.ok(body.includes(OPENAI_NO_HELPERS));
  assert.ok(body.includes(OPENAI_NO_REPOSITORY));
  assert.ok(!body.includes('data-action="repo-ask"'));
  assert.match(body, /Runs on <strong>OpenAI, with Codex<\/strong>, for the life of the room\./);
  assert.match(body, /Let Codex search and read the web/);
  assert.match(body, /Codex searches and reads the web on OpenAI's side/);
  assert.equal(toolById('settings')!.badge(toolContext(view, a)), 'GPT-5.5');

  // Where turns run: the one terminal command, until Codex says it is signed in with a key; a plan is turned away.
  const auth = (over: Partial<HostSignIn>): HostSignIn => ({ status: 'out', method: null, email: null, organization: null, problem: null, apart: true, signingIn: null, note: null, command: "printenv OPENAI_API_KEY | CODEX_HOME='/h/host-codex' codex login --with-api-key", ...over });
  const out = toolById('settings')!.body(toolContext(view, a, { hostAuth: auth({}) }));
  assert.match(out, /Codex signs in with a key only from a terminal, where it reads the key itself\./);
  assert.ok(out.includes("printenv OPENAI_API_KEY | CODEX_HOME=&#39;/h/host-codex&#39; codex login --with-api-key") || out.includes("printenv OPENAI_API_KEY | CODEX_HOME='/h/host-codex' codex login --with-api-key"));
  assert.match(out, /data-action="host-check">Check again/);
  assert.ok(!out.includes('id="host-form"') && !out.includes('data-action="host-signin"'), 'no button that starts a sign-in, and none to host yet');
  const key = toolById('settings')!.body(toolContext(view, a, { hostAuth: auth({ status: 'key', method: 'api_key' }) }));
  assert.match(key, /Signed in for hosting<\/strong> with an API key/);
  assert.match(key, /id="host-form"/);
  const plan = toolById('settings')!.body(toolContext(view, a, { hostAuth: auth({ status: 'plan', method: 'chatgpt' }) }));
  assert.match(plan, /Hosting needs an API key, not a plan\./);
  assert.ok(!plan.includes('id="host-form"'));
});

test('the tab shows a ChatGPT plan\'s turns without dollars, and an estimate as an estimate', () => {
  const { room, alice, bob, a, b } = openaiRoom();
  const turn = (who: string, conn: FakeConn, u: TurnUsage) => {
    room.handle(who, { type: 'turn.request', requestId: `r-${who}-${Math.random()}`, text: 'hi' });
    room.handle(who, { type: 'turn.commit', turnId: lastOf(conn, 'turn.granted')!.turnId, text: 'ok', transcript: '{}', sessionId: 's', usage: u, model: 'gpt-6.2-sol', mode: 'native' });
  };
  turn(a, alice, usage({ inputTokens: 100, outputTokens: 20, plan: true }));
  turn(b, bob, usage({ inputTokens: 100, outputTokens: 20, costUsd: 0.12, estimated: true }));
  const view = viewFromSnapshot(room.snapshot());
  const body = toolById('tab')!.body(toolContext(view, a));
  assert.match(body, /1 message, 120 tokens, on a ChatGPT plan/);
  assert.match(body, /1 message, 120 tokens, about \$0\.12 by OpenAI's prices/);
  assert.match(body, /A turn on a ChatGPT plan shows no dollars: it counts against that plan's limits, by the tokens shown\./);
  assert.match(body, /Codex reports tokens, not dollars/);
  assert.ok(!body.includes("Claude Code's own estimate"), 'no word of Claude Code in a room on OpenAI');
});
