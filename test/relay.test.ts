import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_IMAGE, LIMITS, TIMING, parseSettings, roomBranch, type RelayMessage, type TurnUsage } from '../src/protocol.ts';
import { randomUUID } from 'node:crypto';
import { MemoryFileStore, RelayError, Room, type Conn } from '../src/relay/room.ts';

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
  const room = new Room('test-room', { model: 'claude-haiku-5-5', effort: 'low', web: false, workspace: null }, () => clock);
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

test('a waiting message is read by the room as soon as it is sent, and is dropped if its sender disconnects', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'running' });
  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'next draft' });
  // Since protocol 14 the line is shown whole: everyone can read what is waiting, and change its order.
  assert.equal(lastOf(alice, 'turn.state')!.queue[0]!.text, 'next draft');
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
  assert.deepEqual(room.snapshot().settings, { model: 'claude-haiku-5-5', effort: 'low', web: false, workspace: null });
  assert.deepEqual(lastOf(alice, 'welcome')!.room.settings, { model: 'claude-haiku-5-5', effort: 'low', web: false, workspace: null });

  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  assert.deepEqual(restored.snapshot().settings, { model: 'claude-haiku-5-5', effort: 'low', web: false, workspace: null }, 'settings survive a relay restart');
  assert.equal(restored.join('key-alice', 'Alice', fakeConn()), a);

  const { settings: _dropped, ...legacy } = room.toJSON();
  assert.deepEqual(Room.fromJSON(legacy).snapshot().settings, { model: 'claude-opus-5-5', effort: 'medium', web: true, workspace: null }, 'rooms saved before settings existed get the defaults');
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

test('a turn can add to the session instead of sending all of it again', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'one' });
  commit(room, a, lastOf(alice, 'turn.granted')!.turnId, 'reply one', 'line1\n');

  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'two' });
  const grant = lastOf(bob, 'turn.granted')!;
  room.handle(b, { type: 'turn.commit', turnId: grant.turnId, text: 'reply two', transcriptAppend: { baseRev: 1, text: 'line2\n' }, sessionId: 's1', usage, model: null, mode: 'simulated' });
  assert.equal(room.toJSON().transcript, 'line1\nline2\n');
  assert.equal(lastOf(bob, 'turn.committed')?.transcriptRev, 2);

  // Alice holds revision 1 and is sent only what was added since.
  room.handle(a, { type: 'transcript.get', have: { rev: 1, length: 'line1\n'.length } });
  const partial = lastOf(alice, 'transcript')!;
  assert.equal(partial.content, null);
  assert.deepEqual(partial.append, { baseRev: 1, text: 'line2\n' });
  assert.equal(partial.rev, 2);

  // A copy the relay cannot vouch for gets the whole session.
  room.handle(a, { type: 'transcript.get', have: { rev: 1, length: 3 } });
  assert.equal(lastOf(alice, 'transcript')!.content, 'line1\nline2\n');
  room.handle(a, { type: 'transcript.get' });
  assert.equal(lastOf(alice, 'transcript')!.content, 'line1\nline2\n');
});

test('an addition made against an out-of-date session is refused, and a rewrite ends partial downloads', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'one' });
  commit(room, a, lastOf(alice, 'turn.granted')!.turnId, 'reply one', 'line1\n');

  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'two' });
  const stale = lastOf(bob, 'turn.granted')!;
  assert.throws(
    () => room.handle(b, { type: 'turn.commit', turnId: stale.turnId, text: 'x', transcriptAppend: { baseRev: 0, text: 'line2\n' }, sessionId: 's1', usage, model: null, mode: 'simulated' }),
    (err: unknown) => err instanceof RelayError && err.code === 'stale_transcript',
  );
  assert.equal(room.toJSON().transcript, 'line1\n', 'nothing was saved');
  assert.equal(room.snapshot().turn?.turnId, stale.turnId, 'the turn is still open, so the sender can send the whole session instead');

  // A replayed session replaces the transcript. Earlier copies are no longer a beginning of it.
  commit(room, b, stale.turnId, 'reply two', 'rewritten\n');
  room.handle(a, { type: 'transcript.get', have: { rev: 1, length: 'line1\n'.length } });
  const full = lastOf(alice, 'transcript')!;
  assert.equal(full.content, 'rewritten\n');
  assert.equal(full.append, undefined);

  assert.throws(
    () => {
      room.handle(a, { type: 'turn.request', requestId: 'r3', text: 'three' });
      room.handle(a, { type: 'turn.commit', turnId: lastOf(alice, 'turn.granted')!.turnId, text: 'x', sessionId: 's1', usage, model: null, mode: 'simulated' });
    },
    (err: unknown) => err instanceof RelayError && err.code === 'bad_commit',
  );
});

test('someone else can stop a turn, but only after it has run for two minutes', () => {
  const { room, alice, bob, a, b, advance } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'a long job' });
  const turnId = lastOf(alice, 'turn.granted')!.turnId;

  advance(60_000);
  room.handle(a, { type: 'turn.heartbeat', turnId });
  assert.throws(
    () => room.handle(b, { type: 'turn.stop', turnId }),
    (err: unknown) => err instanceof RelayError && err.code === 'too_soon',
  );
  assert.equal(lastOf(alice, 'turn.stop'), undefined);

  advance(TIMING.stopByOthersAfterMs - 60_000);
  room.handle(a, { type: 'turn.heartbeat', turnId });
  room.handle(b, { type: 'turn.stop', turnId });
  assert.deepEqual(lastOf(alice, 'turn.stop'), { type: 'turn.stop', turnId, by: 'Bob' }, 'the request goes to the computer running the turn');
  assert.equal(room.snapshot().turn?.turnId, turnId, 'the relay waits for that computer to end the turn');

  // A stop for a turn that is already over does nothing.
  room.handle(a, { type: 'turn.fail', turnId, reason: 'Stopped by Bob.' });
  room.handle(b, { type: 'turn.stop', turnId });
  const failure = room.snapshot().events.find((e) => e.type === 'turn_failed');
  assert.ok(failure?.type === 'turn_failed' && failure.reason === 'Stopped by Bob.');
});

test("the relay keeps track of which commit the room's files are at", () => {
  const { room, alice, bob, a, b } = setup();
  const rev = 'a'.repeat(40);
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'edit' });
  const first = lastOf(alice, 'turn.granted')!;
  assert.equal(first.workspaceRev, null, 'the first turn starts from the base branch');
  room.handle(a, { type: 'turn.commit', turnId: first.turnId, text: 'done', transcript: 'T1', sessionId: 's1', usage, model: null, mode: 'simulated', workspace: { rev, filesChanged: 3 } });

  const reply = room.snapshot().events.find((e) => e.type === 'reply');
  assert.ok(reply?.type === 'reply');
  assert.deepEqual(reply.workspace, { rev, filesChanged: 3 });
  assert.equal(room.snapshot().workspaceRev, rev);

  // A turn that changed no files leaves the commit where it was, and something that is not a commit ID is ignored.
  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'look' });
  const second = lastOf(bob, 'turn.granted')!;
  assert.equal(second.workspaceRev, rev, 'the next turn is told where the files are');
  room.handle(b, { type: 'turn.commit', turnId: second.turnId, text: 'looked', transcript: 'T2', sessionId: 's1', usage, model: null, mode: 'simulated', workspace: { rev: 'main; rm -rf /', filesChanged: 1 } });
  assert.equal(room.snapshot().workspaceRev, rev);
  assert.equal(Room.fromJSON(room.toJSON(), () => 0).snapshot().workspaceRev, rev, 'it survives a relay restart');
});

test('a shared repository is accepted only in a form that is safe to hand to git', () => {
  const ok = parseSettings({ workspace: { repo: ' https://github.com/acme/project.git ' } }).workspace;
  assert.deepEqual(ok, { repo: 'https://github.com/acme/project.git', base: null, image: DEFAULT_IMAGE });
  assert.deepEqual(parseSettings({ workspace: { repo: 'git@github.com:acme/project.git', base: 'feature/login', image: 'python:3.12' } }).workspace, {
    repo: 'git@github.com:acme/project.git',
    base: 'feature/login',
    image: 'python:3.12',
  });
  assert.equal(parseSettings({ workspace: { repo: '' } }).workspace, null, 'no repository means a room that only talks');
  // A room made before protocol 16 has no branch on record and keeps the old name; one made since has the new one.
  assert.equal(roomBranch('abcd-efgh'), 'multiplayer/abcd-efgh');
  assert.equal(roomBranch({ id: 'abcd-efgh', branch: 'co-op-mode/abcd-efgh' }), 'co-op-mode/abcd-efgh');

  assert.throws(() => parseSettings({ workspace: { repo: '--upload-pack=evil' } }), /must start with/);
  assert.throws(() => parseSettings({ workspace: { repo: 'http://example.com/x.git' } }), /must start with/);
  assert.throws(() => parseSettings({ workspace: { repo: 'https://oleg:token123@github.com/acme/project.git' } }), /username and password/);
  assert.throws(() => parseSettings({ workspace: { repo: 'https://github.com/a/b', base: '-delete' } }), /branch name/);
  assert.throws(() => parseSettings({ workspace: { repo: 'https://github.com/a/b', base: 'a..b' } }), /branch name/);
  assert.throws(() => parseSettings({ workspace: { repo: 'https://github.com/a/b', image: 'node; rm -rf /' } }), /image name/);
});

/** Sends a file to the room the way a client does and returns its ID. */
function put(room: Room, memberId: string, bytes: Buffer, name = 'notes.txt', fileId: string = randomUUID()): string {
  room.handle(memberId, { type: 'file.put', fileId, name, kind: 'text', data: bytes.toString('base64') });
  return fileId;
}
const fileErrors = (conn: FakeConn) => conn.sent.filter((m) => m.type === 'file.error').map((m) => (m.type === 'file.error' ? m.message : ''));

test('files sent ahead of a message appear with it, and anyone in the room can fetch them', () => {
  const { room, alice, bob, a, b } = setup();
  const bytes = Buffer.from('hello from a file\n');
  const id = put(room, a, bytes, '../My Notes (v2).txt');
  assert.deepEqual(lastOf(alice, 'file.stored'), { type: 'file.stored', fileId: id });

  room.handle(a, { type: 'turn.request', requestId: 'r1', text: '', attachments: [id] });
  const prompt = room.snapshot().events.find((e) => e.type === 'prompt');
  assert.ok(prompt?.type === 'prompt');
  assert.equal(prompt.text, '', 'a message may be only files');
  assert.deepEqual(prompt.attachments, [{ id, name: 'My_Notes_v2_.txt', kind: 'text', size: bytes.length }], 'the name is made safe by the relay');
  assert.deepEqual((lastOf(bob, 'event') as { event: { attachments?: unknown } }).event.attachments, prompt.attachments);

  room.handle(b, { type: 'file.get', fileId: id });
  assert.equal(Buffer.from(lastOf(bob, 'file')!.data, 'base64').toString(), 'hello from a file\n');
  room.handle(b, { type: 'file.get', fileId: randomUUID() });
  assert.match(fileErrors(bob).at(-1)!, /no longer on the relay/);
});

test('a message can only name files its own sender sent, once', () => {
  const { room, alice, bob, a, b } = setup();
  const mine = put(room, a, Buffer.from('mine'));
  const refused = (memberId: string, attachments: string[]) =>
    assert.throws(
      () => room.handle(memberId, { type: 'turn.request', requestId: randomUUID(), text: 'look', attachments }),
      (err: unknown) => err instanceof RelayError && /did not reach the relay/.test(err.message),
    );
  refused(b, [mine]);
  refused(a, [randomUUID()]);
  refused(a, [mine, mine]);
  assert.equal(room.snapshot().queue.length, 0);

  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'look', attachments: [mine] });
  commit(room, a, lastOf(alice, 'turn.granted')!.turnId, 'ok', 'T1');
  refused(a, [mine]);
  assert.equal(lastOf(bob, 'turn.granted'), undefined);
});

test('file limits are enforced by the relay', () => {
  const { room, alice, a } = setup();
  put(room, a, Buffer.alloc(0));
  assert.match(fileErrors(alice).at(-1)!, /empty/);
  put(room, a, Buffer.alloc(LIMITS.fileBytes + 1));
  assert.match(fileErrors(alice).at(-1)!, /larger than 10 MB/);
  room.handle(a, { type: 'file.put', fileId: '../../etc/passwd', name: 'x', kind: 'text', data: 'aGk=' });
  assert.match(fileErrors(alice).at(-1)!, /not sent correctly/);

  const ids = Array.from({ length: LIMITS.filesPerMessage }, () => put(room, a, Buffer.from('x')));
  put(room, a, Buffer.from('one too many'));
  assert.match(fileErrors(alice).at(-1)!, /at most 10 files/);
  assert.throws(() => room.handle(a, { type: 'turn.request', requestId: 'r0', text: 'x', attachments: [...ids, randomUUID()] }), /at most 10 files/);

  // The room's total. Each message carries what it may, until the room is full.
  const full = new Room('full-room', undefined, () => 0);
  const conn = fakeConn();
  const member = full.join('key-carol', 'Carol', conn);
  for (let sent = 0; sent + LIMITS.fileBytes <= LIMITS.roomFilesBytes; sent += LIMITS.fileBytes) {
    const id = put(full, member, Buffer.alloc(LIMITS.fileBytes));
    full.handle(member, { type: 'turn.request', requestId: randomUUID(), text: 'big', attachments: [id] });
    commit(full, member, lastOf(conn, 'turn.granted')!.turnId, 'ok', 'T');
  }
  put(full, member, Buffer.from('x'));
  assert.match(fileErrors(conn).at(-1)!, /reached its limit of 100 MB/);
});

test('files whose message never runs are thrown away', () => {
  const store = new MemoryFileStore();
  let clock = 0;
  const room = new Room('tidy-room', undefined, () => clock, () => {}, store);
  const alice = fakeConn();
  const bob = fakeConn();
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', bob);

  // Bob's message waits behind Alice's turn, then he withdraws it.
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'first' });
  const waiting = put(room, b, Buffer.from('waiting'));
  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'second', attachments: [waiting] });
  room.handle(b, { type: 'turn.cancel', requestId: 'r2' });
  assert.equal(store.get('tidy-room', waiting), null);

  // A file sent again after its message failed to go through is accepted as already there.
  const again = put(room, b, Buffer.from('again'));
  put(room, b, Buffer.from('again'), 'notes.txt', again);
  assert.equal(bob.sent.filter((m) => m.type === 'file.stored' && m.fileId === again).length, 2);
  assert.deepEqual(fileErrors(bob), []);

  // Bob disconnects with that file still unsent.
  room.disconnect(b, bob);
  assert.equal(store.get('tidy-room', again), null);

  // A file that did go out with a message outlives a relay restart; one that did not is dropped.
  const kept = put(room, a, Buffer.from('kept'));
  commit(room, a, lastOf(alice, 'turn.granted')!.turnId, 'ok', 'T1');
  room.handle(a, { type: 'turn.request', requestId: 'r3', text: 'with a file', attachments: [kept] });
  const stray = put(room, a, Buffer.from('stray'));
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())), () => clock, () => {}, store);
  assert.equal(store.get('tidy-room', kept)?.toString(), 'kept');
  assert.equal(store.get('tidy-room', stray), null);
  const carol = fakeConn();
  const c = restored.join('key-carol', 'Carol', carol);
  restored.handle(c, { type: 'file.get', fileId: kept });
  assert.equal(Buffer.from(lastOf(carol, 'file')!.data, 'base64').toString(), 'kept');
});

test("a reply can carry files from the computer that ran the turn, and only that computer's own", () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'make a chart' });
  const turnId = lastOf(alice, 'turn.granted')!.turnId;
  const chart = put(room, a, Buffer.from('chart bytes'), 'chart.png');
  const notMine = put(room, b, Buffer.from('bob file'), 'bob.txt');

  room.handle(a, { type: 'turn.commit', turnId, text: 'done', transcript: 'T1', sessionId: 's1', usage, model: null, mode: 'simulated', attachments: [chart] });
  const reply = room.snapshot().events.find((e) => e.type === 'reply');
  assert.ok(reply?.type === 'reply');
  assert.deepEqual(reply.attachments, [{ id: chart, name: 'chart.png', kind: 'text', size: 11 }]);
  room.handle(b, { type: 'file.get', fileId: chart });
  assert.equal(Buffer.from(lastOf(bob, 'file')!.data, 'base64').toString(), 'chart bytes');

  // A reply that names a file it may not use is still saved, without the file.
  room.handle(a, { type: 'turn.request', requestId: 'r2', text: 'again' });
  room.handle(a, { type: 'turn.commit', turnId: lastOf(alice, 'turn.granted')!.turnId, text: 'done again', transcript: 'T2', sessionId: 's1', usage, model: null, mode: 'simulated', attachments: [notMine] });
  const second = room.snapshot().events.filter((e) => e.type === 'reply')[1]!;
  assert.ok(second.type === 'reply' && second.text === 'done again' && second.attachments === undefined);
});
