import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { DEFAULT_SETTINGS, PROTOCOL_VERSION, TIMING, type RelayMessage, type RoomEvent, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn, type PersistedRoom } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot, type RoomView } from '../src/roomState.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';
import { roomBranch } from '../src/protocol.ts';

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

/* ---------- the room itself ---------- */

type FakeConn = Conn & { sent: RelayMessage[]; closed: boolean };
const fakeConn = (): FakeConn => ({
  sent: [],
  closed: false,
  send(msg) {
    this.sent.push(msg);
  },
  close() {
    this.closed = true;
  },
});
const all = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => conn.sent.filter((m) => m.type === type) as Extract<RelayMessage, { type: T }>[];
const events = <T extends RoomEvent['type']>(room: Room, type: T) => room.snapshot().events.filter((e) => e.type === type) as Extract<RoomEvent, { type: T }>[];
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };
const DAY = 24 * 60 * 60_000;

/** Why the room said no, as its code and words. */
function refusal(fn: () => void): [string, string] {
  try {
    fn();
  } catch (err) {
    return err instanceof RelayError ? [err.code, err.message] : ['thrown', String(err)];
  }
  return ['allowed', ''];
}

function threeInARoom() {
  const clock = { now: 1_000_000 };
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => clock.now, () => {}, new MemoryFileStore(), 'abcd-efgh');
  const [alice, bob, carol] = [fakeConn(), fakeConn(), fakeConn()];
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', bob);
  const c = room.join('key-carol', 'Carol', carol);
  return { clock, room, alice, bob, carol, a, b, c };
}

test('a room has a code apart from its id, and the member who made it owns it', () => {
  const { room, alice, a } = threeInARoom();
  assert.equal(room.code, 'abcd-efgh');
  assert.ok(room.admits('abcd-efgh') && !room.admits('k7m2-x9qd'), 'the id is not a code');
  const welcome = all(alice, 'welcome')[0]!.room;
  assert.deepEqual([welcome.id, welcome.code, welcome.ownerId], ['k7m2-x9qd', 'abcd-efgh', a]);
  assert.ok(room.seated('key-bob') && !room.seated('key-nobody'));
  // A room made without a code of its own, as before codes existed, lets people in with its id.
  assert.equal(new Room('zzzz-zzzz').code, 'zzzz-zzzz');
});

test('only the owner may remove people, change the code or hand the room over', () => {
  const { room, b, c, a } = threeInARoom();
  assert.deepEqual(refusal(() => room.handle(b, { type: 'member.remove', memberId: c })), ['not_owner', "Only the room's owner, Alice, can remove people."]);
  assert.deepEqual(refusal(() => room.handle(b, { type: 'member.remove', memberId: a })), ['not_owner', "Only the room's owner, Alice, can remove people."]);
  assert.deepEqual(refusal(() => room.handle(b, { type: 'code.change' })), ['not_owner', "Only the room's owner, Alice, can change the code."]);
  assert.deepEqual(refusal(() => room.handle(b, { type: 'owner.set', memberId: c })), ['not_owner', "Only the room's owner, Alice, can hand the room over."]);
  // Naming oneself is taking over, which waits for an owner who has been away a week. Alice is here.
  assert.match(refusal(() => room.handle(b, { type: 'owner.set', memberId: b }))[1], /Alice is the room's owner\. Once Alice has been away for seven days, anyone who was in the room with Alice can become the owner/);
  assert.equal(room.code, 'abcd-efgh');
  assert.equal(room.snapshot().ownerId, a);
  assert.equal(room.snapshot().members.filter((m) => m.gone).length, 0);
  // The owner cannot remove themselves, nor anyone who is not there.
  assert.equal(refusal(() => room.handle(a, { type: 'member.remove', memberId: a }))[0], 'no_member');
  assert.equal(refusal(() => room.handle(a, { type: 'member.remove', memberId: 'nobody' }))[0], 'no_member');
  assert.equal(refusal(() => room.handle(a, { type: 'member.remove', memberId: { not: 'a string' } as never }))[0], 'no_member');
  assert.equal(refusal(() => room.handle(a, { type: 'owner.set', memberId: 'nobody' }))[0], 'no_member');
});

test('a new code: the old one stops working, members are told the new one, and the log only says it changed', () => {
  const { room, alice, bob, a } = threeInARoom();
  const watcher = fakeConn();
  room.handle(a, { type: 'watch.set', on: true });
  room.addWatcher(watcher);
  room.handle(a, { type: 'code.change' });
  const code = room.code;
  assert.match(code, /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/, 'a code is twelve characters');
  assert.notEqual(code, 'abcd-efgh');
  assert.ok(room.admits(code) && !room.admits('abcd-efgh'));
  assert.deepEqual(all(alice, 'code'), [{ type: 'code', code }]);
  assert.deepEqual(all(bob, 'code'), [{ type: 'code', code }]);
  assert.deepEqual(events(room, 'code').map((e) => e.memberId), [a]);
  assert.ok(!JSON.stringify(room.snapshot().events).includes(code), 'the code is never in the log');
  // Someone watching hears that it changed, and nothing of either code.
  assert.equal(all(watcher, 'code').length, 0);
  assert.ok(all(watcher, 'event').some((m) => m.event.type === 'code'));
  const seen = JSON.stringify(watcher.sent);
  assert.ok(!seen.includes(code) && !seen.includes('abcd-efgh') && !seen.includes('k7m2-x9qd'), 'a watcher is never sent the code or the id');
  assert.deepEqual([all(watcher, 'welcome')[0]!.room.code, all(watcher, 'welcome')[0]!.room.id], ['', '']);
  // Members' own copies follow.
  const view = viewFromSnapshot(all(bob, 'welcome')[0]!.room);
  for (const msg of bob.sent) applyMessage(view, msg);
  assert.equal(view.code, code);
  // A new code is never one another room on the relay has as its id or code.
  let tries = 0;
  room.codeTaken = () => ++tries < 5;
  room.handle(a, { type: 'code.change' });
  assert.equal(tries, 5);
});

test('removing someone ends what they had going, keeps their name, and never gives their seat back', () => {
  const { clock, room, alice, bob, carol, a, b, c } = threeInARoom();
  // Carol is the room's host, running a turn Bob asked for. Alice has a message waiting.
  room.handle(c, { type: 'host.set', on: true });
  room.handle(b, { type: 'turn.request', requestId: 'rb', text: 'from Bob' });
  room.handle(a, { type: 'turn.request', requestId: 'ra', text: 'from Alice' });
  const turnId = all(carol, 'turn.granted')[0]!.turnId;
  assert.equal(room.snapshot().turn!.memberId, b);

  // Bob is removed, and the code with him.
  clock.now += 5000;
  room.handle(a, { type: 'member.remove', memberId: b, newCode: true });
  assert.deepEqual(all(bob, 'error').at(-1), { type: 'error', code: 'removed', message: 'Alice removed you from the room.' });
  assert.ok(bob.closed);
  assert.ok(!room.seated('key-bob'), 'his key no longer holds a seat');
  const gone = room.snapshot().members.find((m) => m.id === b)!;
  assert.deepEqual([gone.name, gone.gone, gone.online, gone.seen], ['Bob', true, false, 1_005_000], 'his name stays, marked as gone');
  assert.deepEqual(events(room, 'removed').map((e) => [e.memberId, e.by]), [[b, a]]);
  // The turn he asked for ended, with the reason, and its runner was told to stop it.
  assert.deepEqual(events(room, 'turn_failed').map((e) => [e.turnId, e.memberId, e.reason]), [[turnId, b, 'Stopped: Bob was removed from the room.']]);
  assert.deepEqual(all(carol, 'turn.stop').at(-1), { type: 'turn.stop', turnId, by: 'Alice' });
  assert.throws(() => room.handle(c, { type: 'turn.commit', turnId, text: 'late', transcript: '{}', sessionId: 's', usage, model: null, mode: 'simulated' }), /no longer active/);
  // The code changed in the same step, after the removal.
  assert.notEqual(room.code, 'abcd-efgh');
  assert.equal(events(room, 'code').length, 1);
  assert.ok(events(room, 'code')[0]!.seq > events(room, 'removed')[0]!.seq, 'the log says who was removed, then that the code changed');
  assert.equal(all(bob, 'code').length, 0, 'the person removed is not told the new code');
  // Nothing more reaches him, and nothing he sends counts.
  const heard = bob.sent.length;
  room.handle(b, { type: 'chat.send', text: 'still here?' });
  assert.equal(bob.sent.length, heard);
  assert.equal(events(room, 'chat').length, 0);
  // Coming back with his old key makes a new person, never Bob's seat. (The relay only lets that key in with the current code.)
  const back = fakeConn();
  const again = room.join('key-bob', 'Bob', back);
  assert.notEqual(again, b);
  assert.equal(room.snapshot().members.filter((m) => m.name === 'Bob').length, 2);

  // Alice's waiting message went to the host next. Removing the host ends the hosting, and the turn it was running.
  const hosted = all(carol, 'turn.granted').at(-1)!;
  assert.equal(hosted.for, a);
  room.handle(a, { type: 'member.remove', memberId: c });
  assert.equal(room.snapshot().host, null);
  assert.deepEqual(events(room, 'host').map((e) => [e.memberId, e.on, e.by]), [[c, true, undefined], [c, false, a]]);
  assert.deepEqual(events(room, 'turn_failed').at(-1)!.reason, 'Stopped: Carol was removed from the room.');
  assert.equal(room.snapshot().turn, null);
  // With no host, Alice's next message runs on her own computer.
  room.handle(a, { type: 'turn.request', requestId: 'ra2', text: 'again' });
  assert.equal(all(alice, 'turn.granted').at(-1)!.for, undefined);
  assert.equal(events(room, 'code').length, 1, 'without newCode the code stays');
  // A person already removed cannot be removed again.
  assert.equal(refusal(() => room.handle(a, { type: 'member.remove', memberId: c }))[0], 'no_member');
  void carol;
});

test("a removed person's queued message is dropped, and a turn running on their own computer ends", () => {
  const { room, bob, a, b, c } = threeInARoom();
  room.handle(b, { type: 'turn.request', requestId: 'rb', text: 'mine' });
  room.handle(c, { type: 'turn.request', requestId: 'rc', text: 'queued' });
  assert.equal(room.snapshot().turn!.memberId, b);
  room.handle(a, { type: 'member.remove', memberId: c });
  assert.deepEqual(room.snapshot().queue, [], "Carol's waiting message is gone");
  room.handle(a, { type: 'member.remove', memberId: b });
  assert.equal(room.snapshot().turn, null);
  assert.equal(events(room, 'turn_failed')[0]!.reason, 'Stopped: Bob was removed from the room.');
  assert.equal(events(room, 'prompt').length, 1, "Carol's message never ran");
  void bob;
});

test('the owner hands the room over, and anyone may take a room whose owner has been away a week', () => {
  const { clock, room, bob, a, b, c } = threeInARoom();
  room.handle(a, { type: 'owner.set', memberId: b });
  assert.equal(room.snapshot().ownerId, b);
  assert.deepEqual(events(room, 'owner').map((e) => [e.memberId, e.from, e.taken]), [[b, a, undefined]]);
  // Alice is no longer the owner, and can do none of it.
  assert.equal(refusal(() => room.handle(a, { type: 'code.change' }))[0], 'not_owner');
  // Bob goes away. Six days on, nobody may take it. After seven, someone who is here may.
  room.disconnect(b, bob);
  assert.equal(room.snapshot().members.find((m) => m.id === b)!.seen, 1_000_000);
  clock.now += 6 * DAY;
  assert.match(refusal(() => room.handle(c, { type: 'owner.set', memberId: c }))[1], /Bob is the room's owner/);
  clock.now += DAY;
  // Someone who walks in now with the code was never in the room with Bob, and cannot take it.
  const d = room.join('key-dave', 'Dave', fakeConn());
  assert.deepEqual(refusal(() => room.handle(d, { type: 'owner.set', memberId: d })), ['not_owner', "Bob is the room's owner, and was last here before you came in. Only someone who was in the room with Bob can become its owner."]);
  assert.equal(room.snapshot().ownerId, b);
  // A restart does not turn a newcomer into someone who was there.
  const again = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())), () => clock.now, () => {}, new MemoryFileStore());
  const dAgain = again.join('key-dave', 'Dave', fakeConn());
  assert.equal(dAgain, d);
  assert.equal(refusal(() => again.handle(dAgain, { type: 'owner.set', memberId: dAgain }))[0], 'not_owner');
  room.handle(c, { type: 'owner.set', memberId: c });
  assert.equal(room.snapshot().ownerId, c);
  const taken = events(room, 'owner').at(-1)!;
  assert.deepEqual([taken.memberId, taken.from, taken.taken], [c, b, true]);
  assert.equal(TIMING.ownerAwayMs, 7 * DAY);
});

test('a relay restart keeps the code, the owner, who was removed and when each was last here', () => {
  const { clock, room, a, b, c } = threeInARoom();
  room.handle(a, { type: 'member.remove', memberId: c });
  room.handle(a, { type: 'owner.set', memberId: b });
  room.handle(b, { type: 'code.change' });
  clock.now += 1000;
  const saved = JSON.parse(JSON.stringify(room.toJSON())) as PersistedRoom;
  assert.ok(!JSON.stringify(saved.members).includes('key-carol'), 'the removed seat keeps no key');
  const restored = Room.fromJSON(saved, () => clock.now);
  assert.equal(restored.code, room.code);
  assert.ok(restored.admits(room.code) && !restored.admits('abcd-efgh'));
  assert.equal(restored.snapshot().ownerId, b);
  // Alice and Bob were connected when the room was saved, so they count as seen when it comes back; Carol left earlier.
  assert.deepEqual(
    restored.snapshot().members.map((m) => [m.id, m.gone ?? false, m.seen]),
    [
      [a, false, 1_001_000],
      [b, false, 1_001_000],
      [c, true, 1_000_000],
    ],
  );
  assert.ok(restored.seated('key-alice') && !restored.seated('key-carol'));
  // Carol's old key gets a new seat, never hers.
  const back = fakeConn();
  assert.notEqual(restored.join('key-carol', 'Carol', back), c);
});

test('a room saved before codes and owners: its id is its code, its first member owns it, and nobody has been away', () => {
  const old = {
    id: 'k7m2-x9qd',
    createdAt: 1,
    seq: 2,
    members: [
      { id: 'm1', name: 'Alice', keyHash: 'key-alice' },
      { id: 'm2', name: 'Bob', keyHash: 'key-bob' },
    ],
    events: [],
    transcript: null,
    transcriptRev: 0,
    sessionId: null,
  } as PersistedRoom;
  const now = 50 * DAY;
  const room = Room.fromJSON(old, () => now);
  assert.equal(room.code, 'k7m2-x9qd');
  assert.ok(room.admits('k7m2-x9qd'));
  assert.equal(room.snapshot().ownerId, 'm1');
  assert.deepEqual(room.snapshot().members.map((m) => m.seen), [now, now], 'last here counts from the restart, so nobody can take over at once');
  const bob = fakeConn();
  const b = room.join('key-bob', 'Bob', bob);
  assert.match(refusal(() => room.handle(b, { type: 'owner.set', memberId: b }))[1], /Alice is the room's owner/);
  // The owner changes the code, and from then on the id no longer lets strangers in.
  const alice = fakeConn();
  room.join('key-alice', 'Alice', alice);
  room.handle('m1', { type: 'code.change' });
  assert.ok(!room.admits('k7m2-x9qd'));
});

/* ---------- what the people in the room see ---------- */

test('Settings shows the code and the owner, offers the owner its buttons, and warns when the branch gives the code away', () => {
  const now = 100 * DAY;
  const view = (over: Partial<RoomView>): RoomView => ({
    id: 'k7m2-x9qd',
    code: 'abcd-efgh',
    ownerId: 'a',
    settings: { ...DEFAULT_SETTINGS },
    members: [
      { id: 'a', name: 'Oleg', online: true },
      { id: 'b', name: 'Hunter <b>', online: true },
      { id: 'c', name: 'Gone', online: false, seen: 1, gone: true },
    ],
    events: [],
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
    tasks: [],
    host: null,
    ...over,
  });
  const body = (v: RoomView, me: string, ask: NonNullable<ToolContext['access']>['ask'] = null) =>
    toolById('settings')!.body({
      view: v, me, preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
      setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0,
      now, access: { ask, remove: null, removeAsk: () => '' },
    });
  const owner = body(view({}), 'a');
  assert.match(owner, /Who can come in/);
  assert.match(owner, /The room's code is <strong class="code">abcd-efgh<\/strong>/);
  assert.match(owner, /You are the room's owner/);
  assert.match(owner, /data-action="code-ask">Change the code</);
  assert.match(owner, /Hunter &lt;b&gt;/, 'names are escaped');
  assert.ok(!owner.includes('Gone'), 'someone removed is not offered anything');
  assert.ok(!owner.includes('k7m2-x9qd'), 'the id is not shown as a code');
  assert.match(body(view({}), 'a', { what: 'code' }), /the old one stops letting anyone in at once/);
  assert.match(body(view({}), 'a', { what: 'owner', id: 'b' }), /data-action="owner-go" data-member="b"/);

  const member = body(view({}), 'b');
  assert.match(member, /<strong>Oleg<\/strong> is the room's owner/);
  assert.ok(!member.includes('code-ask') && !member.includes('owner-take') && !member.includes('remove-ask'));
  // Six days away is not enough; seven is.
  const away = (days: number) => view({ members: [{ id: 'a', name: 'Oleg', online: false, seen: now - days * DAY }, { id: 'b', name: 'Hunter', online: true }] });
  assert.ok(!body(away(6), 'b').includes('owner-take'));
  assert.match(body(away(7), 'b'), /Oleg has not been here for seven days, so anyone who was in the room with Oleg can become the owner[\s\S]*data-action="owner-take"/);
  // Someone who came in after the owner was last here is told why they cannot.
  const late = view({ members: [{ id: 'a', name: 'Oleg', online: false, seen: now - 7 * DAY }, { id: 'b', name: 'Hunter', online: true, joined: now - DAY }] });
  assert.ok(!body(late, 'b').includes('owner-take'));
  assert.match(body(late, 'b'), /you came in after Oleg was last here/);

  // A room with a repository whose code is still its id: the branch's name gives the code away.
  const workspace = { repo: 'https://github.com/acme/app.git', base: null, image: 'node:22' };
  const exposed = body(view({ code: 'k7m2-x9qd', settings: { ...DEFAULT_SETTINGS, workspace } }), 'a');
  assert.match(exposed, new RegExp(`also in the name of its branch in the repository, <code>${roomBranch('k7m2-x9qd')}</code>, which anyone who can see the repository can read\\. Changing the code fixes that`));
  assert.match(body(view({ code: 'k7m2-x9qd', settings: { ...DEFAULT_SETTINGS, workspace } }), 'b'), /only the owner can/);
  assert.ok(!body(view({ settings: { ...DEFAULT_SETTINGS, workspace } }), 'a').includes('name of its branch'), 'not once the code is its own');
  assert.ok(!body(view({ code: 'k7m2-x9qd' }), 'a').includes('name of its branch'), 'nor in a room with no repository');
});

/* ---------- through the relay ---------- */

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Opens a raw connection and says hello. Resolves with everything the relay sent, once it welcomed or refused. */
async function hello(url: string, join: string | null, key: string, name = 'Someone') {
  const socket = new WebSocket(url);
  const got: RelayMessage[] = [];
  socket.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room: join === null ? { create: true } : { join }, name, memberKey: key, client: 'test' }));
  await until(() => got.some((m) => m.type === 'welcome' || m.type === 'error'), 'an answer');
  const welcome = got.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }> | undefined;
  const error = got.find((m) => m.type === 'error') as Extract<RelayMessage, { type: 'error' }> | undefined;
  return { socket, got, welcome, error, send: (msg: unknown) => socket.send(JSON.stringify(msg)) };
}

const NO_ROOM = { type: 'error', code: 'no_room', message: 'No room with that code exists on this relay.' };

test('through the relay: the code lets anyone in, the id only someone who already has a seat', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = await hello(url, null, 'alice-key-0123456789abcdef', 'Alice');
  t.after(async () => {
    alice.socket.close();
    await relay.close();
  });
  const { id, code, ownerId } = alice.welcome!.room;
  assert.match(id, /^[a-z0-9]{4}-[a-z0-9]{4}$/);
  assert.match(code!, /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/, 'the code is longer than the id: it is what keeps strangers out');
  assert.notEqual(code, id, 'a new room has a code apart from its id');
  assert.equal(ownerId, alice.welcome!.memberId);

  // A stranger with the id is answered exactly as with a code that does not exist.
  const stranger = await hello(url, id, 'stranger-key-0123456789');
  assert.deepEqual(stranger.error, NO_ROOM);
  const nothing = await hello(url, 'zzzz-zzzz', 'stranger-key-0123456789');
  assert.deepEqual(nothing.error, stranger.error);
  // With the code, they come in; typed loosely, too.
  const bob = await hello(url, code!.toUpperCase().replace('-', ' '), 'bob-key-0123456789abcdef', 'Bob');
  assert.ok(bob.welcome);
  assert.equal(bob.welcome.room.code, code);
  bob.socket.close();
  // Bob comes back by the id, with his key: that is his seat.
  await until(() => relay.rooms.get(id)!.snapshot().members.find((m) => m.name === 'Bob')!.online === false, 'Bob to be away');
  const bobBack = await hello(url, id, 'bob-key-0123456789abcdef', 'Bob');
  assert.equal(bobBack.welcome!.memberId, bob.welcome.memberId);

  // Alice changes the code. The old one turns everyone away; the people in the room are told the new one.
  alice.send({ type: 'code.change' });
  await until(() => bobBack.got.some((m) => m.type === 'code'), 'Bob to hear the new code');
  const fresh = (bobBack.got.find((m) => m.type === 'code') as { code: string }).code;
  assert.equal(relay.rooms.get(id)!.code, fresh);
  assert.deepEqual((await hello(url, code!, 'carol-key-0123456789abcdef')).error, NO_ROOM);
  // Bob, still here, is unaffected, and can still come back by the id.
  bobBack.socket.close();
  await until(() => relay.rooms.get(id)!.snapshot().members.find((m) => m.name === 'Bob')!.online === false, 'Bob to be away');
  assert.ok((await hello(url, id, 'bob-key-0123456789abcdef', 'Bob')).welcome);

  // Someone who is not the owner is refused, and nothing changes.
  const carol = await hello(url, fresh, 'carol-key-0123456789abcdef', 'Carol');
  carol.send({ type: 'code.change' });
  carol.send({ type: 'member.remove', memberId: alice.welcome!.memberId });
  carol.send({ type: 'owner.set', memberId: carol.welcome!.memberId });
  await until(() => carol.got.filter((m) => m.type === 'error').length === 3, 'three refusals');
  assert.deepEqual(carol.got.filter((m) => m.type === 'error').map((m) => (m as { code: string }).code), ['not_owner', 'not_owner', 'not_owner']);
  assert.equal(relay.rooms.get(id)!.code, fresh);
  carol.socket.close();
});

test('through the relay: someone removed cannot come back with their old key, by the id or by the old code', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = await hello(url, null, 'alice-key-0123456789abcdef', 'Alice');
  const { id, code } = alice.welcome!.room;
  const bob = await hello(url, code!, 'bob-key-0123456789abcdef', 'Bob');
  t.after(async () => {
    alice.socket.close();
    await relay.close();
  });
  const closed = new Promise((resolve) => bob.socket.once('close', resolve));
  alice.send({ type: 'member.remove', memberId: bob.welcome!.memberId, newCode: true });
  await closed;
  assert.deepEqual(bob.got.at(-1), { type: 'error', code: 'removed', message: 'Alice removed you from the room.' });
  await until(() => alice.got.some((m) => m.type === 'code'), 'the new code');
  const fresh = (alice.got.find((m) => m.type === 'code') as { code: string }).code;

  assert.deepEqual((await hello(url, id, 'bob-key-0123456789abcdef', 'Bob')).error, NO_ROOM, 'not by the id');
  assert.deepEqual((await hello(url, code!, 'bob-key-0123456789abcdef', 'Bob')).error, NO_ROOM, 'not by the old code');
  // With the new code, someone new can come in.
  const dana = await hello(url, fresh, 'dana-key-0123456789abcdef', 'Dana');
  assert.ok(dana.welcome);
  assert.deepEqual(dana.welcome.room.members.map((m) => [m.name, m.gone ?? false]), [['Alice', false], ['Bob', true], ['Dana', false]]);
  // Nothing anyone was sent but the members' own welcome and code messages ever held the code.
  for (const m of alice.got) if (m.type !== 'welcome' && m.type !== 'code') assert.ok(!JSON.stringify(m).includes(fresh) && !JSON.stringify(m).includes(code!), m.type);
  dana.socket.close();
});

test('through the relay: a watcher is never sent the code, before or after it changes', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = await hello(url, null, 'alice-key-0123456789abcdef', 'Alice');
  const { id, code } = alice.welcome!.room;
  alice.send({ type: 'watch.set', on: true });
  await until(() => alice.got.some((m) => m.type === 'watch.state' && m.key), 'the watch link');
  const key = (alice.got.find((m) => m.type === 'watch.state' && m.key) as { key: string }).key;
  const phone = new WebSocket(url);
  const seen: RelayMessage[] = [];
  phone.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => phone.once('open', resolve));
  phone.send(JSON.stringify({ type: 'watch', v: PROTOCOL_VERSION, key }));
  t.after(async () => {
    phone.close();
    alice.socket.close();
    await relay.close();
  });
  await until(() => seen.some((m) => m.type === 'welcome'), 'the watcher to be let in');
  const room = (seen.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }>).room;
  assert.deepEqual([room.id, room.code], ['', '']);
  const bob = await hello(url, code!, 'bob-key-0123456789abcdef', 'Bob');
  alice.send({ type: 'member.remove', memberId: bob.welcome!.memberId, newCode: true });
  alice.send({ type: 'owner.set', memberId: alice.welcome!.memberId });
  await until(() => seen.some((m) => m.type === 'event' && m.event.type === 'code'), 'the watcher to read that the code changed');
  const fresh = relay.rooms.get(id)!.code;
  const text = JSON.stringify(seen);
  assert.ok(!text.includes(code!) && !text.includes(fresh) && !text.includes(id), 'neither code, nor the id, ever reached the watcher');
  assert.ok(seen.some((m) => m.type === 'event' && m.event.type === 'removed'));
  assert.equal(seen.filter((m) => m.type === 'code').length, 0);
});

test('through the relay: a restart keeps the code, the owner and last-connected times; an old saved room lets its id in', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-access-'));
  let relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir });
  const port = relay.port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const alice = await hello(url, null, 'alice-key-0123456789abcdef', 'Alice');
  const { id, code } = alice.welcome!.room;
  const bob = await hello(url, code!, 'bob-key-0123456789abcdef', 'Bob');
  alice.send({ type: 'owner.set', memberId: bob.welcome!.memberId });
  await until(() => bob.got.some((m) => m.type === 'event' && m.event.type === 'owner'), 'the handover');
  bob.socket.close();
  alice.socket.close();
  await until(() => !relay.rooms.get(id)!.occupied, 'both to leave');
  await relay.close();

  // An old saved room, from before codes and owners, sits beside it in the data folder.
  const hash = (key: string) => createHash('sha256').update(key).digest('hex');
  const saved = JSON.parse(readFileSync(join(dataDir, `${id}.json`), 'utf8')) as PersistedRoom;
  assert.deepEqual([saved.code, saved.owner], [code, bob.welcome!.memberId]);
  assert.ok(saved.members.every((m) => typeof m.seen === 'number'));
  writeFileSync(
    join(dataDir, 'oldr-room.json'),
    JSON.stringify({ id: 'oldr-room', createdAt: Date.now(), seq: 1, members: [{ id: 'm1', name: 'Olga', keyHash: hash('olga-key-0123456789abcdef') }], events: [], transcript: null, transcriptRev: 0, sessionId: null }),
  );

  relay = await startRelay({ port, host: '127.0.0.1', dataDir });
  t.after(() => relay.close());
  const back = await hello(url, code!, 'carol-key-0123456789abcdef', 'Carol');
  assert.ok(back.welcome, JSON.stringify(back.error));
  assert.equal(back.welcome!.room.ownerId, bob.welcome!.memberId);
  assert.equal(back.welcome!.room.code, code);
  const before = saved.members.map((m) => m.seen);
  assert.deepEqual(back.welcome!.room.members.filter((m) => m.name !== 'Carol').map((m) => m.seen), before, 'the times they were last here survive the restart');
  back.socket.close();
  // The old room: its id is still its code, so anyone with it comes in, and its first member is its owner.
  const newcomer = await hello(url, 'oldr-room', 'newcomer-key-0123456789ab', 'Nina');
  assert.ok(newcomer.welcome, JSON.stringify(newcomer.got));
  assert.deepEqual([newcomer.welcome!.room.code, newcomer.welcome!.room.ownerId], ['oldr-room', 'm1']);
  newcomer.socket.close();
});

/* ---------- the app on each computer ---------- */

function session(url: string, name: string, target: { create: true } | { join: string }) {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const messages: SessionMessage[] = [];
  const s = new RoomSession({ relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner: new SimulatedRunner({ dataDir, wordDelayMs: 30 }), client: 'test', onMessage: (m) => messages.push(m) });
  return { session: s, messages };
}

test('a removed person\'s app stops, says who removed them, does not reconnect, and their running turn ends with a reason', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = session(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = session(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });
  bob.session.sendPrompt('a long story please, with many words in it');
  await until(() => (alice.session.view!.turn?.partial.length ?? 0) > 0, "Bob's reply to begin");
  alice.session.removeMember(bob.session.memberId!, true);
  await until(() => bob.messages.some((m) => m.type === 'local.gone'), 'Bob to be told');
  assert.deepEqual(bob.messages.find((m) => m.type === 'local.gone'), { type: 'local.gone', removed: true, message: 'Alice removed you from the room.' });
  await until(() => alice.session.view!.events.some((e) => e.type === 'turn_failed'), 'the turn to end');
  assert.equal((alice.session.view!.events.find((e) => e.type === 'turn_failed') as { reason: string }).reason, 'Stopped: Bob was removed from the room.');
  await until(() => alice.session.view!.code !== room.code, 'Alice to hear the new code');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(bob.session.status, 'offline');
  assert.equal(relay.rooms.get(room.id)!.snapshot().members.filter((m) => m.name === 'Bob').length, 1, 'his app did not try to come back');
  // Bob's computer did not go on to save anything of the turn.
  assert.equal(relay.rooms.get(room.id)!.snapshot().events.filter((e) => e.type === 'reply').length, 0);
});

/** An app on one computer, with its page's socket open. */
async function app(t: { after(fn: () => unknown): void }, relayUrl: string, name: string) {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-app-${name}-`));
  const running = await startClient({ relayUrl, port: 0, dataDir, runner: new SimulatedRunner({ dataDir, wordDelayMs: 1 }), version: 'test', open: false, log: () => {}, name });
  const origin = `http://127.0.0.1:${running.port}`;
  const token = new URL(running.url).searchParams.get('t')!;
  const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ui?t=${token}`, { origin });
  const messages: { type: string; [key: string]: unknown }[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => ws.once('open', resolve));
  t.after(async () => {
    ws.close();
    await running.close();
  });
  type Init = { room: { memberId: string; snapshot: { id: string; code: string } } | null; rooms: { id: string; code: string }[] };
  const init = () => messages.filter((m) => m.type === 'local.init').at(-1) as unknown as Init | undefined;
  const send = (cmd: unknown) => ws.send(JSON.stringify(cmd));
  return { messages, init, send, dataDir };
}

test('the app: shows and lists the code, finds its own seat by the code, and is taken out of a room it was removed from', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = await app(t, url, 'Alice');
  const bob = await app(t, url, 'Bob');
  alice.send({ type: 'ui.create', name: 'Alice' });
  await until(() => !!alice.init()?.room, 'the room');
  const { id, code } = alice.init()!.room!.snapshot;
  assert.notEqual(code, id);
  assert.deepEqual(alice.init()!.rooms.map((r) => [r.id, r.code]), [[id, code]]);

  bob.send({ type: 'ui.join', code, name: 'Bob' });
  await until(() => !!bob.init()?.room, 'Bob in the room');
  const seat = bob.init()!.room!.memberId;
  // Bob leaves and types the code again: the same seat, not a second one.
  bob.send({ type: 'ui.leave' });
  await until(() => bob.init()?.room === null, 'Bob on the start page');
  bob.send({ type: 'ui.join', code, name: 'Bob' });
  await until(() => !!bob.init()?.room, 'Bob back');
  assert.equal(bob.init()!.room!.memberId, seat);
  assert.equal(relay.rooms.get(id)!.snapshot().members.length, 2);

  // The code changes while Bob is in: his app remembers the new one, and the new one finds his seat too.
  alice.send({ type: 'ui.code' });
  await until(() => relay.rooms.get(id)!.code !== code, 'the new code');
  const fresh = relay.rooms.get(id)!.code;
  await until(() => JSON.parse(readFileSync(join(bob.dataDir, 'config.json'), 'utf8')).rooms[id].code === fresh, "Bob's app to note it");
  bob.send({ type: 'ui.leave' });
  await until(() => bob.init()?.room === null, 'Bob on the start page');
  assert.deepEqual(bob.init()!.rooms.map((r) => [r.id, r.code]), [[id, fresh]], 'the start page shows the code, not the id');
  bob.send({ type: 'ui.join', code: fresh, name: 'Bob' });
  await until(() => !!bob.init()?.room, 'Bob back again');
  assert.equal(bob.init()!.room!.memberId, seat);

  // Alice removes Bob. His page goes back to the start, says so, and the room is off his list.
  alice.send({ type: 'ui.remove', memberId: seat, newCode: true });
  await until(() => bob.messages.some((m) => m.type === 'local.error' && /removed you/.test(String(m.message))), "Bob's note");
  assert.equal(bob.messages.filter((m) => m.type === 'local.error').at(-1)!.message, 'Alice removed you from the room. It was taken off your list of rooms.');
  assert.ok(bob.messages.some((m) => m.type === 'local.left'));
  assert.equal(bob.init()!.room, null);
  assert.deepEqual(bob.init()!.rooms, []);
  // Neither old code lets him back.
  bob.send({ type: 'ui.join', code: fresh, name: 'Bob' });
  await until(() => bob.messages.filter((m) => m.type === 'local.error').length >= 2, 'the refusal');
  assert.match(String(bob.messages.filter((m) => m.type === 'local.error').at(-1)!.message), /No room with that code/);
});
