import assert from 'node:assert/strict';
import test from 'node:test';
import { TIMING, type RelayMessage, type TurnUsage } from '../src/protocol.ts';
import { RelayError, Room, type Conn } from '../src/relay/room.ts';

type FakeConn = Conn & { sent: RelayMessage[]; closed: boolean };

function fakeConn(): FakeConn {
  return {
    sent: [],
    closed: false,
    send(msg) {
      this.sent.push(msg);
    },
    close() {
      this.closed = true;
    },
  };
}

const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };

function lastOf<T extends RelayMessage['type']>(conn: FakeConn, type: T): Extract<RelayMessage, { type: T }> | undefined {
  return [...conn.sent].reverse().find((m) => m.type === type) as Extract<RelayMessage, { type: T }> | undefined;
}

function setup() {
  let clock = 1_000;
  const room = new Room('test-room', { model: 'claude-haiku-5-5', effort: 'low', web: false }, () => clock);
  const alice = fakeConn();
  const bob = fakeConn();
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', bob);
  return { room, alice, bob, a, b, advance: (ms: number) => (clock += ms) };
}

const commit = (room: Room, memberId: string, turnId: string, text: string, transcript: string) =>
  room.handle(memberId, { type: 'turn.commit', turnId, text, transcript, sessionId: 's1', usage, model: null, mode: 'simulated' });

test('only one turn runs at a time, and waiting people are served in order', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'first' });
  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'second' });

  const grantA = lastOf(alice, 'turn.granted');
  assert.equal(grantA?.requestId, 'r1');
  assert.equal(lastOf(bob, 'turn.granted'), undefined, 'Bob must wait while Alice holds the lock');
  assert.deepEqual(room.snapshot().queue.map((q) => q.memberId), [b]);

  commit(room, a, grantA!.turnId, 'reply one', 'T1');
  const grantB = lastOf(bob, 'turn.granted');
  assert.equal(grantB?.requestId, 'r2');
  assert.equal(grantB?.transcriptRev, 1, 'Bob starts from the transcript Alice committed');

  commit(room, b, grantB!.turnId, 'reply two', 'T2');
  const kinds = room.snapshot().events.map((e) => e.type);
  assert.deepEqual(kinds, ['joined', 'joined', 'prompt', 'reply', 'prompt', 'reply']);
  assert.equal(room.snapshot().turn, null);
});

test('only the lock holder can commit, and a commit publishes the new transcript', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  const grant = lastOf(alice, 'turn.granted')!;

  assert.throws(() => commit(room, b, grant.turnId, 'hijack', 'BAD'), (err) => err instanceof RelayError && err.code === 'not_holder');
  assert.equal(room.snapshot().transcriptRev, 0);

  commit(room, a, grant.turnId, 'hi', 'GOOD');
  assert.equal(lastOf(alice, 'turn.committed')?.transcriptRev, 1);
  room.handle(b, { type: 'transcript.get' });
  assert.deepEqual(lastOf(bob, 'transcript'), { type: 'transcript', rev: 1, sessionId: 's1', content: 'GOOD' });
});

test('a holder who goes silent times out, the transcript rolls back, and the next person gets the lock', () => {
  const { room, alice, bob, a, b, advance } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'first' });
  const grant = lastOf(alice, 'turn.granted')!;
  commit(room, a, grant.turnId, 'ok', 'T1');

  room.handle(a, { type: 'turn.request', requestId: 'r2', text: 'will hang' });
  room.handle(b, { type: 'turn.request', requestId: 'r3', text: 'after the hang' });
  const hung = lastOf(alice, 'turn.granted')!;
  room.handle(a, { type: 'turn.delta', turnId: hung.turnId, text: 'partial rep' });

  advance(TIMING.turnTimeoutMs - 1);
  room.tick();
  assert.ok(room.snapshot().turn, 'still within the timeout');

  advance(2);
  room.tick();
  const failed = room.snapshot().events.find((e) => e.type === 'turn_failed');
  assert.ok(failed && failed.type === 'turn_failed' && failed.turnId === hung.turnId);
  assert.equal(room.snapshot().transcriptRev, 1, 'the abandoned turn left the transcript untouched');
  assert.equal(lastOf(bob, 'turn.granted')?.requestId, 'r3');

  assert.throws(() => commit(room, a, hung.turnId, 'too late', 'LATE'), (err) => err instanceof RelayError && err.code === 'not_holder');
});

test('heartbeats keep a long turn alive', () => {
  const { room, alice, a, advance } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'slow one' });
  const grant = lastOf(alice, 'turn.granted')!;
  for (let i = 0; i < 10; i++) {
    advance(TIMING.turnTimeoutMs - 1000);
    room.handle(a, { type: 'turn.heartbeat', turnId: grant.turnId });
    room.tick();
  }
  assert.equal(room.snapshot().turn?.turnId, grant.turnId);
});

test('the same key keeps the same seat, and a second window replaces the first', () => {
  const { room, alice, a } = setup();
  const second = fakeConn();
  const again = room.join('key-alice', 'Alice B.', second);
  assert.equal(again, a);
  assert.equal(alice.closed, true);
  assert.equal(room.memberCount, 2);
  assert.equal(room.snapshot().members.find((m) => m.id === a)?.name, 'Alice B.');
});

test('a waiting message stays private, and is dropped if its sender disconnects', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'running' });
  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'secret draft' });
  assert.ok(!JSON.stringify(alice.sent).includes('secret draft'));
  assert.throws(() => room.handle(b, { type: 'turn.request', requestId: 'r3', text: 'again' }), (err) => err instanceof RelayError && err.code === 'already_waiting');

  room.disconnect(b, bob);
  assert.deepEqual(room.snapshot().queue, []);
  assert.equal(room.snapshot().members.find((m) => m.id === b)?.online, false);
});

test('a room survives being saved and restored', () => {
  const { room, alice, a } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'persist me' });
  commit(room, a, lastOf(alice, 'turn.granted')!.turnId, 'saved', 'TRANSCRIPT');

  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  const back = fakeConn();
  assert.equal(restored.join('key-alice', 'Alice', back), a, 'the seat is recognised after a restart');
  const snapshot = lastOf(back, 'welcome')!.room;
  assert.equal(snapshot.transcriptRev, 1);
  assert.deepEqual(snapshot.events.map((e) => e.type), ['joined', 'joined', 'prompt', 'reply']);
  restored.handle(a, { type: 'transcript.get' });
  assert.equal(lastOf(back, 'transcript')?.content, 'TRANSCRIPT');
});

test('a room keeps the model and effort it was created with', () => {
  const { room, alice, a } = setup();
  assert.deepEqual(room.snapshot().settings, { model: 'claude-haiku-5-5', effort: 'low', web: false });
  assert.deepEqual(lastOf(alice, 'welcome')!.room.settings, { model: 'claude-haiku-5-5', effort: 'low', web: false });

  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  assert.deepEqual(restored.snapshot().settings, { model: 'claude-haiku-5-5', effort: 'low', web: false }, 'settings survive a relay restart');
  assert.equal(restored.join('key-alice', 'Alice', fakeConn()), a);

  const { settings: _dropped, ...legacy } = room.toJSON();
  assert.deepEqual(Room.fromJSON(legacy).snapshot().settings, { model: 'claude-opus-5-5', effort: 'medium', web: true }, 'rooms saved before settings existed get the defaults');
});

test('what Claude is doing is passed to the room and cleared when text resumes', () => {
  const { room, alice, bob, a } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'look it up' });
  const { turnId } = lastOf(alice, 'turn.granted')!;

  room.handle(a, { type: 'turn.activity', turnId, text: 'Searching the web for "tea"' });
  assert.equal(lastOf(bob, 'turn.activity')?.text, 'Searching the web for "tea"');
  assert.equal(room.snapshot().turn?.activity, 'Searching the web for "tea"', 'someone joining mid-turn sees it too');

  room.handle(a, { type: 'turn.delta', turnId, text: 'Tea began' });
  assert.equal(room.snapshot().turn?.activity, null);
  room.handle(a, { type: 'turn.activity', turnId: 'not-the-turn', text: 'ignored' });
  assert.equal(room.snapshot().turn?.activity, null);
});
