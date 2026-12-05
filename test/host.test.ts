import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classify, FileCache, type LocalFile } from '../src/client/attachments.ts';
import { ClaudeCodeRunner, paidByMethod } from '../src/client/runners/claudeCode.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { PaidBy, TurnEmitter, TurnInput, TurnResult, TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { DEFAULT_SETTINGS, hostSpent, type RelayMessage, type RoomEvent, type RoomSettings, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { viewFromSnapshot } from '../src/roomState.ts';
import { tab } from '../src/ui/roomData.ts';

/* ---------- the relay: who asked, and who runs ---------- */

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const all = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => conn.sent.filter((m) => m.type === type) as Extract<RelayMessage, { type: T }>[];
const usage = (costUsd: number | null = null): TurnUsage => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd, durationMs: 1, webSearches: 0, webFetches: 0 });
const events = <T extends RoomEvent['type']>(room: Room, type: T) => room.snapshot().events.filter((e) => e.type === type) as Extract<RoomEvent, { type: T }>[];

function threeInARoom() {
  const clock = { now: 1_000_000 };
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => clock.now, () => {}, new MemoryFileStore());
  const [alice, bob, boat] = [fakeConn(), fakeConn(), fakeConn()];
  return { clock, room, alice, bob, boat, a: room.join('key-alice', 'Alice', alice), b: room.join('key-bob', 'Bob', bob), h: room.join('key-boat', 'Boat', boat) };
}
const ask = (room: Room, memberId: string, requestId: string, text = 'hello') => room.handle(memberId, { type: 'turn.request', requestId, text, attachments: [] });
const commit = (room: Room, memberId: string, turnId: string, text = 'A reply.', cost: number | null = null) =>
  room.handle(memberId, { type: 'turn.commit', turnId, text, transcript: '{}', sessionId: 's1', usage: usage(cost), model: null, mode: 'simulated' });

test('a room gets a host, and from then on the host is given every turn, whoever asked', () => {
  const { clock, room, alice, bob, boat, a, b, h } = threeInARoom();
  assert.equal(room.snapshot().host, null, 'a room starts without one');

  room.handle(h, { type: 'host.set', on: true, limitUsd: 10 });
  assert.deepEqual(room.snapshot().host, { memberId: h, limitUsd: 10, since: 1_000_000 });
  assert.deepEqual(all(alice, 'host').at(-1)!.host, { memberId: h, limitUsd: 10, since: 1_000_000 }, 'and everyone is told');
  assert.deepEqual(events(room, 'host').map((e) => [e.memberId, e.on, e.limitUsd]), [[h, true, 10]]);
  // One at a time.
  assert.throws(() => room.handle(a, { type: 'host.set', on: true }), /Boat is already this room's host/);
  // Saying so again, as a host does when it reconnects, is not news. A new limit is.
  room.handle(h, { type: 'host.set', on: true, limitUsd: 10 });
  assert.equal(events(room, 'host').length, 1);
  room.handle(h, { type: 'host.set', on: true, limitUsd: 25 });
  assert.deepEqual([events(room, 'host').length, room.snapshot().host!.limitUsd, room.snapshot().host!.since], [2, 25, 1_000_000]);
  // Nonsense for a limit means none.
  room.handle(h, { type: 'host.set', on: true, limitUsd: -3 as never });
  assert.equal(room.snapshot().host!.limitUsd, null);

  // Bob asks. The host is told to run it and for whom; Bob is told it has been taken; Bob's own app is granted nothing.
  ask(room, b, 'r1', 'what is the plan?');
  const grant = all(boat, 'turn.granted')[0]!;
  assert.deepEqual([grant.requestId, grant.for], ['r1', b]);
  assert.deepEqual(all(bob, 'turn.taken'), [{ type: 'turn.taken', requestId: 'r1', turnId: grant.turnId }]);
  assert.equal(all(bob, 'turn.granted').length, 0);
  const turn = room.snapshot().turn!;
  assert.deepEqual([turn.memberId, turn.runnerId], [b, h], 'the turn is Bob\'s question, run by the host');
  assert.deepEqual(events(room, 'prompt').map((e) => [e.memberId, e.text]), [[b, 'what is the plan?']]);

  // Only the host speaks for the turn. What Bob's app sends for it is not taken.
  room.handle(b, { type: 'turn.delta', turnId: grant.turnId, text: 'not from the host' });
  room.handle(b, { type: 'turn.progress', turnId: grant.turnId, step: { id: 'x', label: 'Pretending' } });
  assert.throws(() => commit(room, b, grant.turnId), /no longer active/);
  room.handle(h, { type: 'turn.delta', turnId: grant.turnId, text: 'The plan' });
  room.handle(h, { type: 'turn.progress', turnId: grant.turnId, step: { id: 's1', label: 'Reading notes' } });
  assert.deepEqual([room.snapshot().turn!.partial, room.snapshot().turn!.steps!.map((s) => s.label)], ['The plan', ['Reading notes']]);
  assert.equal(all(bob, 'turn.delta').at(-1)!.text, 'The plan');

  // Whoever asked can stop it at once. Anyone else waits two minutes, as for any turn. The word goes to the host.
  assert.throws(() => room.handle(a, { type: 'turn.stop', turnId: grant.turnId }), /two minutes/);
  room.handle(b, { type: 'turn.stop', turnId: grant.turnId });
  assert.deepEqual(all(boat, 'turn.stop'), [{ type: 'turn.stop', turnId: grant.turnId, by: 'Bob' }]);
  clock.now += 121_000;
  room.handle(a, { type: 'turn.stop', turnId: grant.turnId });
  assert.equal(all(boat, 'turn.stop').at(-1)!.by, 'Alice');
  room.handle(h, { type: 'turn.heartbeat', turnId: grant.turnId });

  // The reply is Bob's, and says the host ran it.
  commit(room, h, grant.turnId, 'Here is the plan.', 0.42);
  const reply = events(room, 'reply')[0]!;
  assert.deepEqual([reply.memberId, reply.host, reply.text, reply.usage.costUsd], [b, h, 'Here is the plan.', 0.42]);
  assert.equal(all(boat, 'turn.committed').length, 1);
  assert.equal(room.snapshot().turn, null);

  // The host's own message is run by the host as any message of its own would be, and counts as hosted too.
  ask(room, h, 'r2');
  const own = all(boat, 'turn.granted').at(-1)!;
  assert.deepEqual([own.requestId, own.for], ['r2', undefined]);
  assert.equal(all(boat, 'turn.taken').length, 0);
  commit(room, h, own.turnId, 'Mine.', 0.1);
  assert.deepEqual([events(room, 'reply').at(-1)!.memberId, events(room, 'reply').at(-1)!.host], [h, h]);
  assert.ok(Math.abs(hostSpent(room.snapshot().events, h, clock.now) - 0.52) < 1e-9);
  assert.equal(hostSpent(room.snapshot().events, h, clock.now + 86_400_001), 0, 'what was spent more than a day ago no longer counts');
});

test('messages wait for a host that is away, and outlast their sender', () => {
  const { room, alice, bob, boat, a, b, h } = threeInARoom();
  room.handle(h, { type: 'host.set', on: true, limitUsd: 5 });

  // The host goes away. The room is told, and what is sent meanwhile waits instead of running anywhere else.
  room.disconnect(h, boat);
  assert.deepEqual(all(alice, 'host').at(-1)!.host, { memberId: h, limitUsd: 5, since: 1_000_000, away: true });
  ask(room, b, 'r1', 'first');
  ask(room, a, 'r2', 'second');
  assert.equal(room.snapshot().turn, null);
  assert.deepEqual(room.snapshot().queue.map((q) => q.requestId), ['r1', 'r2']);
  assert.equal(all(bob, 'turn.granted').length + all(alice, 'turn.granted').length, 0);

  // Bob closes his laptop. In a room without a host his message would be dropped; here it needs nothing more from him.
  room.disconnect(b, bob);
  assert.deepEqual(room.snapshot().queue.map((q) => q.requestId), ['r1', 'r2']);

  // The host's app comes back. Nothing is sent to it until it says it is hosting: what came back might not be a host.
  const boat2 = fakeConn();
  room.join('key-boat', 'Boat', boat2);
  assert.equal(all(boat2, 'welcome')[0]!.room.host!.away, true);
  assert.equal(all(boat2, 'turn.granted').length, 0);
  room.handle(h, { type: 'host.set', on: true, limitUsd: 5 });
  assert.ok(!('away' in all(alice, 'host').at(-1)!.host!));
  assert.equal(events(room, 'host').length, 1, 'coming back is not a change of host');
  const first = all(boat2, 'turn.granted')[0]!;
  assert.deepEqual([first.requestId, first.for], ['r1', b]);
  commit(room, h, first.turnId, 'For Bob, who is away.');
  assert.deepEqual([events(room, 'reply')[0]!.memberId, events(room, 'reply')[0]!.host], [b, h]);
  const second = all(boat2, 'turn.granted')[1]!;
  assert.deepEqual([second.requestId, second.for], ['r2', a]);

  // A host that vanishes in the middle of a turn: the relay ends the turn after half a minute of silence, and says which it was.
  room.disconnect(h, boat2);
  (room as unknown as { now: () => number }).now = () => 1_000_000 + 31_000;
  room.tick();
  assert.match(events(room, 'turn_failed')[0]!.reason, /the host stopped responding/);
});

test('anyone can put a room back to each on their own, and what was waiting goes to its senders', () => {
  const { room, alice, bob, boat, a, b, h } = threeInARoom();
  room.handle(h, { type: 'host.set', on: true });
  room.disconnect(h, boat);
  ask(room, b, 'r1');
  ask(room, a, 'r2');

  room.handle(a, { type: 'host.set', on: false });
  assert.equal(room.snapshot().host, null);
  assert.deepEqual(events(room, 'host').map((e) => [e.memberId, e.on, e.by]), [[h, true, undefined], [h, false, a]]);
  assert.equal(all(bob, 'host').at(-1)!.host, null);
  // Bob's message is granted to Bob's own app, as before there was a host, and Alice's waits its turn.
  const grant = all(bob, 'turn.granted')[0]!;
  assert.deepEqual([grant.requestId, grant.for], ['r1', undefined]);
  assert.equal(room.snapshot().turn!.runnerId, undefined);
  commit(room, b, grant.turnId);
  assert.ok(!('host' in events(room, 'reply')[0]!));
  assert.equal(all(alice, 'turn.granted')[0]!.requestId, 'r2');
  // With no host, saying "no host" changes nothing.
  room.handle(b, { type: 'host.set', on: false });
  assert.equal(events(room, 'host').length, 2);
});

test('a relay that restarts still knows the room has a host, and waits for it to say it is back', () => {
  const { room, h, b } = threeInARoom();
  room.handle(h, { type: 'host.set', on: true, limitUsd: 7.5 });
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  assert.deepEqual(restored.snapshot().host, { memberId: h, limitUsd: 7.5, since: 1_000_000, away: true });
  const [bob, boat] = [fakeConn(), fakeConn()];
  restored.join('key-bob', 'Bob', bob);
  ask(restored, b, 'r1');
  assert.equal(restored.snapshot().turn, null);
  restored.join('key-boat', 'Boat', boat);
  restored.handle(h, { type: 'host.set', on: true, limitUsd: 7.5 });
  assert.equal(all(boat, 'turn.granted')[0]!.for, b);
});

test('the tab keeps what a host paid apart from what each person paid themselves', () => {
  const { room, alice, bob, a, b, h } = threeInARoom();
  // Alice, on her own account, before there is a host.
  ask(room, a, 'r0');
  commit(room, a, all(alice, 'turn.granted')[0]!.turnId, 'On my own.', 0.05);
  room.handle(h, { type: 'host.set', on: true });
  for (const [who, id, cost] of [[b, 'r1', 0.4], [b, 'r2', 0.3], [a, 'r3', 0.2]] as const) {
    ask(room, who, id);
    commit(room, h, room.snapshot().turn!.turnId, 'Hosted.', cost);
  }
  void bob;
  const sums = tab(viewFromSnapshot(room.snapshot()));
  assert.deepEqual([...sums.rows].map(([id, row]) => [id, row.turns, row.cost]), [[a, 1, 0.05]], "only Alice's own turn is on Alice's own account");
  assert.deepEqual([...sums.hosted.rows].map(([id, row]) => [id, row.turns, Math.round(row.cost * 100)]), [[b, 2, 70], [a, 1, 20]], 'what the host ran is listed by who asked');
  assert.deepEqual([sums.hosted.total.turns, Math.round(sums.hosted.total.cost * 100), sums.total.turns, Math.round(sums.total.cost * 100)], [3, 90, 4, 95]);
});

/* ---------- which sign-ins may host ---------- */

test('only a key may run other people\'s turns; a plan may not, and neither may a sign-in nobody can name', () => {
  assert.equal(paidByMethod(true, 'api_key'), 'key');
  assert.equal(paidByMethod(true, 'api_key_helper'), 'key');
  assert.equal(paidByMethod(true, 'third_party'), 'key');
  assert.equal(paidByMethod(true, 'claude.ai'), 'plan');
  assert.equal(paidByMethod(true, 'oauth_token'), 'plan', 'a token made from a plan is still that plan');
  assert.equal(paidByMethod(true, 'something new'), 'unknown');
  assert.equal(paidByMethod(true, null), 'unknown');
  assert.equal(paidByMethod(false, 'api_key'), 'unknown', 'not signed in is not a key');
  assert.equal(paidByMethod(null, 'api_key'), 'unknown');
});

test('Claude Code is asked how it is signed in each time, not once', async () => {
  const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.mjs');
  const root = mkdtempSync(join(tmpdir(), 'mp-host-'));
  process.env.FAKE_CLAUDE_PROJECTS = join(root, 'claude-projects');
  process.env.FAKE_CLAUDE_MODE = 'ok';
  delete process.env.FAKE_CLAUDE_AUTH;
  const runner = new ClaudeCodeRunner({ dataDir: join(root, 'data'), claudePath: fake });
  assert.equal((await runner.info()).paidBy, 'plan');
  assert.equal(await runner.paidBy(), 'plan');
  process.env.FAKE_CLAUDE_AUTH = 'api_key';
  assert.equal(await runner.paidBy(), 'key', 'a sign-in changed while the app runs is seen');
  process.env.FAKE_CLAUDE_AUTH = 'oauth_token';
  assert.equal(await runner.paidBy(), 'plan');
  delete process.env.FAKE_CLAUDE_AUTH;
});

/* ---------- from one app to another ---------- */

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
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

/** A simulated runner whose sign-in the test can change while it runs. */
class SignedIn extends SimulatedRunner {
  as: PaidBy = 'key';
  override async paidBy(): Promise<PaidBy> {
    return this.as;
  }
}

function seat<R extends TurnRunner>(relayUrl: string, name: string, target: { create: true; settings?: Partial<RoomSettings> } | { join: string }, runner: (dataDir: string) => R, more: { host?: { limitUsd: number | null } } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const messages: SessionMessage[] = [];
  const made = runner(dataDir);
  const files = new FileCache(dataDir);
  const session = new RoomSession({ files, relayUrl, name, memberKey: `${name}-secret-key-0123456789`, target, runner: made, client: 'test', onMessage: (m) => messages.push(m), ...more });
  return { session, messages, runner: made, files, dataDir };
}
const replies = (s: { session: RoomSession }) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');
const failures = (s: { session: RoomSession }) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'turn_failed' }> => e.type === 'turn_failed');
const errors = (s: { messages: SessionMessage[] }) => s.messages.filter((m): m is Extract<SessionMessage, { type: 'local.error' }> => m.type === 'local.error').map((m) => m.message);

test('a host runs what the others send, on its own sign-in, and stops at its limit', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // Each simulated reply is said to cost forty cents. The host will spend a dollar in a day and no more.
  const boat = seat(url, 'Boat', { create: true }, (dataDir) => new SignedIn({ dataDir, wordDelayMs: 1, costUsd: 0.4 }));
  const room = await boat.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, () => new NeverRuns());
  await bob.session.start();
  t.after(async () => {
    boat.session.close();
    bob.session.close();
    await relay.close();
  });

  await boat.session.setHost(true, 1);
  await until(() => bob.session.view!.host?.memberId === boat.session.memberId, 'Bob to hear of the host');
  assert.deepEqual([bob.session.view!.host!.limitUsd, bob.session.view!.host!.away], [1, undefined]);

  // Bob sends a picture with his message. His own computer has nothing that could run a turn, and is not asked to.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const path = join(bob.dataDir, 'dot.png');
  writeFileSync(path, png);
  const picture: LocalFile = { id: '11111111-1111-4111-8111-111111111111', name: 'dot.png', kind: 'image', size: png.length, file: path, mediaType: classify(png).mediaType };
  bob.session.sendPrompt('what do you make of this?', [picture]);
  await until(() => replies(bob).length === 1, 'the reply');
  const reply = replies(bob)[0]!;
  assert.deepEqual([reply.memberId, reply.host, reply.usage.costUsd], [bob.session.memberId, boat.session.memberId, 0.4]);
  assert.match(reply.text, /^Simulated reply to Bob: "what do you make of this\?"/, 'Claude is told who asked');
  assert.match(reply.text, /It came with dot\.png \(shown to Claude as an image\)/, 'and is given what they attached, fetched by the host');
  assert.equal(bob.runner.ran, 0);
  assert.equal(bob.session.pending, null, "Bob's app is not left waiting for a turn of its own");
  assert.ok(bob.messages.some((m) => m.type === 'local.taken'));
  // While it ran, the room saw whose question it was and who was running it.
  const seen = bob.messages.filter((m): m is Extract<SessionMessage, { type: 'turn.state' }> => m.type === 'turn.state').map((m) => m.turn).find((turn) => turn !== null)!;
  assert.deepEqual([seen.memberId, seen.runnerId], [bob.session.memberId, boat.session.memberId]);

  // Two more, and the dollar is spent. The fourth is turned down, and the reason is for everyone to read.
  for (const n of [2, 3]) {
    bob.session.sendPrompt(`message ${n}`);
    await until(() => replies(bob).length === n, `reply ${n}`);
  }
  bob.session.sendPrompt('one too many');
  await until(() => failures(bob).length === 1, 'the refusal');
  assert.match(failures(bob)[0]!.reason, /The host has spent \$1\.20 in this room in the last 24 hours, and its limit is \$1\.00/);
  assert.equal(replies(bob).length, 3);
  // The host's owner raises the limit, and the room carries on.
  await boat.session.setHost(true, 5);
  await until(() => bob.session.view!.host?.limitUsd === 5, 'the new limit');
  bob.session.sendPrompt('and now?');
  await until(() => replies(bob).length === 4, 'the reply after the limit was raised');
});

test('a computer signed in with a plan cannot host, and a host whose sign-in turns into a plan stops', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const ana = seat(url, 'Ana', { create: true }, (dataDir) => new SignedIn({ dataDir, wordDelayMs: 1 }));
  const room = await ana.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, (dataDir) => new SimulatedRunner({ dataDir, wordDelayMs: 1 }));
  await bob.session.start();
  t.after(async () => {
    ana.session.close();
    bob.session.close();
    await relay.close();
  });

  // On her plan, Ana's computer is for Ana's own turns. Offering to host is refused before the room hears of it.
  ana.runner.as = 'plan';
  await ana.session.setHost(true, 10);
  assert.match(errors(ana).at(-1)!, /signed in with a Claude plan, and a plan is for its own subscriber/);
  assert.match(errors(ana).at(-1)!, /claude auth login --console/);
  assert.equal(ana.session.hosting, null);
  ana.runner.as = 'unknown';
  await ana.session.setHost(true, 10);
  assert.match(errors(ana).at(-1)!, /did not say how it is signed in/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bob.session.view!.host, null);
  assert.equal(bob.session.view!.events.filter((e) => e.type === 'host').length, 0);

  // With a key she hosts. Then the sign-in changes under the running app, as when someone signs in again.
  ana.runner.as = 'key';
  await ana.session.setHost(true, 10);
  await until(() => bob.session.view!.host !== null, 'the host');
  bob.session.sendPrompt('first');
  await until(() => replies(bob).length === 1, 'the hosted reply');
  assert.equal(replies(bob)[0]!.host, ana.session.memberId);
  ana.runner.as = 'plan';
  bob.session.sendPrompt('second');
  await until(() => failures(bob).length === 1, 'the refusal');
  assert.match(failures(bob)[0]!.reason, /no longer signed in with an API key, so it has stopped hosting\. Send again to run on your own account/);
  await until(() => bob.session.view!.host === null, 'the room to lose its host');
  assert.equal(ana.session.hosting, null);
  assert.equal(replies(bob).length, 1, 'nothing of Bob\'s ran on Ana\'s plan');
  // Bob sends again, and it runs where it always did: on Bob's own computer and account.
  bob.session.sendPrompt('second, again');
  await until(() => replies(bob).length === 2, "Bob's own reply");
  assert.ok(!('host' in replies(bob)[1]!));
});

test('whoever asked can stop a hosted turn, the host\'s owner can stop any, and an app started as a host offers by itself', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // Slow replies, so there is something to stop.
  const boat = seat(url, 'Boat', { create: true }, (dataDir) => new SimulatedRunner({ dataDir, wordDelayMs: 40 }), { host: { limitUsd: null } });
  const room = await boat.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, () => new NeverRuns());
  await bob.session.start();
  t.after(async () => {
    boat.session.close();
    bob.session.close();
    await relay.close();
  });
  // Started as a host, it offered as soon as it was in the room.
  await until(() => bob.session.view!.host?.memberId === boat.session.memberId, 'the host');

  bob.session.sendPrompt('a long one');
  await until(() => (bob.session.view!.turn?.partial.length ?? 0) > 0, 'the reply to begin');
  bob.session.cancel();
  await until(() => failures(bob).length === 1, 'the turn to stop');
  assert.equal(failures(bob)[0]!.reason, 'Stopped by Bob.');

  bob.session.sendPrompt('another long one');
  await until(() => (boat.session.view!.turn?.partial.length ?? 0) > 0, 'the second reply to begin');
  boat.session.stopOther();
  await until(() => failures(bob).length === 2, 'the host to stop it');
  assert.equal(failures(bob)[1]!.reason, 'Stopped by Boat, whose computer is the host.');

  // After two stopped turns the host is still the host, and the next message runs.
  bob.session.sendPrompt('are you there?');
  await until(() => replies(bob).length === 1, 'a reply', 20_000);
  assert.equal(replies(bob)[0]!.host, boat.session.memberId);
  assert.equal(bob.session.view!.events.filter((e) => e.type === 'host').length, 1);
});
