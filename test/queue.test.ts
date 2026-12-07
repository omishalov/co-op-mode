import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { TurnEmitter, TurnInput, TurnResult } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { DEFAULT_SETTINGS, LIMITS, PROTOCOL_VERSION, type QueueEntry, type RelayMessage, type RoomEvent, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot } from '../src/roomState.ts';
import { lineUpHtml, moveTarget, movedSaid, type LineUpContext } from '../src/ui/queue.ts';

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
const lastLine = (conn: FakeConn): QueueEntry[] => all(conn, 'turn.state').at(-1)!.queue;
const events = <T extends RoomEvent['type']>(room: Room, type: T) => room.snapshot().events.filter((e) => e.type === type) as Extract<RoomEvent, { type: T }>[];
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==', 'base64');
const fileId = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(12)}`;
const WORKSPACE = { repo: 'https://github.com/acme/app.git', base: null, image: 'node:22' };
const BUTTON = { page: '/cart', selector: 'main > button.buy', tag: 'button', text: 'Buy now', html: '<button class="buy">Buy now</button>', box: [1, 2, 3, 4], at: [2, 3], view: [800, 600] };

/** Why the room said no, as its code and words. */
function refusal(fn: () => void): [string, string] {
  try {
    fn();
  } catch (err) {
    return err instanceof RelayError ? [err.code, err.message] : ['thrown', String(err)];
  }
  return ['allowed', ''];
}

/** Ada has the turn; Sam and Lin are in the room. `settings` lets a test give the room a repository. */
function room4(settings = { ...DEFAULT_SETTINGS }) {
  const clock = { now: 1_000_000 };
  const room = new Room('k7m2-x9qd', settings, () => clock.now, () => {}, new MemoryFileStore());
  const [ada, sam, lin, bo] = [fakeConn(), fakeConn(), fakeConn(), fakeConn()];
  const a = room.join('key-ada', 'Ada', ada);
  const s = room.join('key-sam', 'Sam', sam);
  const l = room.join('key-lin', 'Lin', lin);
  const b = room.join('key-bo', 'Bo', bo);
  const ask = (memberId: string, requestId: string, text = 'hello', more: object = {}) => room.handle(memberId, { type: 'turn.request', requestId, text, ...more } as never);
  const move = (memberId: string, requestId: string, before: string | null) => room.handle(memberId, { type: 'queue.move', requestId, before });
  const plus = (memberId: string, requestId: string, on = true) => room.handle(memberId, { type: 'queue.plus', requestId, on });
  const order = () => room.snapshot().queue.map((q) => q.requestId);
  const commit = (turnId: string, by = a) => room.handle(by, { type: 'turn.commit', turnId, text: 'Done.', transcript: '{}', sessionId: 's1', usage, model: null, mode: 'simulated' });
  // Ada's turn runs first, so everything after it waits.
  ask(a, 'ra', 'think about it');
  return { clock, room, ada, sam, lin, bo, a, s, l, b, ask, move, plus, order, commit };
}

test('everyone in the room, and anyone watching, reads a waiting message whole, with its files and what it asks for', () => {
  const { room, ada, sam, a, s, l, b, ask } = room4({ ...DEFAULT_SETTINGS, workspace: WORKSPACE });
  room.handle(a, { type: 'watch.set', on: true });
  const phone = fakeConn();
  room.addWatcher(phone);

  room.handle(s, { type: 'file.put', fileId: fileId('f'), name: 'sketch.png', kind: 'image', data: PNG.toString('base64') });
  ask(s, 'rs', 'Make the buy button\nbigger, please.', { attachments: [fileId('f')], pointed: [BUTTON] });
  ask(l, 'rl', 'Merge the base branch in.', { merge: true });
  ask(b, 'rb', '', { pushed: true, sync: true });

  const expected: QueueEntry[] = [
    {
      requestId: 'rs',
      memberId: s,
      queuedAt: 1_000_000,
      text: 'Make the buy button\nbigger, please.',
      attachments: [{ id: fileId('f'), name: 'sketch.png', kind: 'image', size: PNG.length }],
      pointed: room.snapshot().queue[0]!.pointed!,
      plus: [],
    },
    { requestId: 'rl', memberId: l, queuedAt: 1_000_000, text: 'Merge the base branch in.', merge: true, plus: [] },
    { requestId: 'rb', memberId: b, queuedAt: 1_000_000, text: '', pushed: true, sync: true, plus: [] },
  ];
  assert.equal(expected[0]!.pointed![0]!.selector, 'main > button.buy', 'what was pointed at is in the line, as the prompt will carry it');
  assert.deepEqual(lastLine(ada), expected, 'someone else in the room is sent all of it');
  assert.deepEqual(lastLine(sam), expected, 'and so is the sender');
  assert.deepEqual(lastLine(phone), expected, 'and so is someone watching');
  assert.deepEqual(room.snapshot().queue, expected, 'and it is in the room as anyone coming in gets it');
  const late = fakeConn();
  room.addWatcher(late);
  assert.deepEqual(all(late, 'welcome')[0]!.room.queue, expected, 'a watcher who arrives later reads it at once');

  // What the line showed is exactly what the prompt carries when it runs.
  room.handle(a, { type: 'turn.commit', turnId: room.snapshot().turn!.turnId, text: 'Done.', transcript: '{}', sessionId: 's1', usage, model: null, mode: 'simulated' });
  const prompt = events(room, 'prompt').at(-1)!;
  assert.deepEqual([prompt.memberId, prompt.text, prompt.attachments, prompt.pointed], [s, expected[0]!.text, expected[0]!.attachments, expected[0]!.pointed]);
  // A message with nothing more to it carries no empty fields.
  ask(a, 'ra2', 'plain');
  assert.deepEqual(Object.keys(room.snapshot().queue.at(-1)!).sort(), ['memberId', 'plus', 'queuedAt', 'requestId', 'text']);
});

test('anyone in the room can move any waiting message, and the log says who moved whose, and where to, without its text', () => {
  const { room, sam, a, s, l, b, ask, move, order } = room4();
  ask(s, 'rs', 'secret plan from Sam');
  ask(l, 'rl', 'from Lin');
  ask(b, 'rb', 'from Bo');
  assert.deepEqual(order(), ['rs', 'rl', 'rb'], 'first come, first served');

  // Lin moves her own message up, ahead of Sam's.
  const told = all(sam, 'turn.state').length;
  move(l, 'rl', 'rs');
  assert.deepEqual(order(), ['rl', 'rs', 'rb']);
  assert.equal(all(sam, 'turn.state').length, told + 1, 'everyone is sent the new line');
  assert.deepEqual(lastLine(sam).map((q) => q.requestId), ['rl', 'rs', 'rb']);
  // Ada, whose turn is running, moves someone else's message to the end.
  move(a, 'rs', null);
  assert.deepEqual(order(), ['rl', 'rb', 'rs']);
  // Two moves in a row: Bo's to the front, then Sam's just ahead of Lin's.
  move(s, 'rb', 'rl');
  move(b, 'rs', 'rl');
  assert.deepEqual(order(), ['rb', 'rs', 'rl']);

  const moved = events(room, 'moved').map(({ memberId, owner, place, ahead }) => ({ memberId, owner, place, ahead }));
  assert.deepEqual(moved, [
    { memberId: l, owner: l, place: 1, ahead: s },
    { memberId: a, owner: s, place: 3, ahead: null },
    { memberId: s, owner: b, place: 1, ahead: l },
    { memberId: b, owner: s, place: 2, ahead: l },
  ]);
  const said = JSON.stringify(events(room, 'moved'));
  assert.ok(!said.includes('secret plan') && !said.includes('from Lin'), 'the log of a move never carries the message');

  // Moving something to where it already is changes nothing, says nothing, and is not refused.
  const before = [room.snapshot().events.length, all(sam, 'turn.state').length];
  move(l, 'rl', null);
  move(s, 'rs', 'rl');
  move(s, 'rs', 'rs');
  assert.deepEqual(order(), ['rb', 'rs', 'rl']);
  assert.deepEqual([room.snapshot().events.length, all(sam, 'turn.state').length], before);
});

test('a move that names a message no longer waiting is refused in plain words, and the line is always whole', () => {
  const { room, s, l, b, ask, move, order, commit } = room4();
  ask(s, 'rs');
  ask(l, 'rl');
  ask(b, 'rb');
  const NOT_WAITING = 'That message is no longer waiting: it has started, or was withdrawn.';
  // The running turn cannot be moved, nor put anything ahead of it.
  assert.deepEqual(refusal(() => move(s, 'ra', null)), ['not_waiting', NOT_WAITING]);
  assert.deepEqual(refusal(() => move(s, 'rs', 'ra')), ['not_waiting', 'The message you moved it next to is no longer waiting. Look at the line again and move it once more.']);
  assert.deepEqual(refusal(() => move(s, 'nothing', null))[0], 'not_waiting');
  // Lin withdraws while Bo, looking at the line as it was, moves his message ahead of hers.
  room.handle(l, { type: 'turn.cancel', requestId: 'rl' });
  assert.deepEqual(refusal(() => move(b, 'rb', 'rl'))[0], 'not_waiting');
  assert.deepEqual(refusal(() => move(b, 'rl', null))[0], 'not_waiting');
  assert.deepEqual(order(), ['rs', 'rb']);
  // Two people move the same message at once from the same view of the line: each lands, one after the other.
  ask(l, 'rl2');
  move(s, 'rb', 'rs');
  move(l, 'rb', null);
  assert.deepEqual(order(), ['rs', 'rl2', 'rb']);
  assert.equal(new Set(order()).size, 3, 'every message is in the line once');
  // A message that has started is no longer waiting.
  commit(room.snapshot().turn!.turnId);
  assert.deepEqual(refusal(() => move(l, 'rs', null))[0], 'not_waiting');
  assert.deepEqual(order(), ['rl2', 'rb']);
});

test('a +1 is given and taken back, once per person, never on one\'s own message, and moves nothing', () => {
  const { room, sam, a, s, l, b, ask, plus, order } = room4();
  ask(s, 'rs');
  ask(l, 'rl');
  const eventsBefore = room.snapshot().events.length;
  plus(l, 'rs');
  assert.deepEqual(lastLine(sam)[0]!.plus, [l], 'everyone is sent it');
  const told = all(sam, 'turn.state').length;
  plus(l, 'rs');
  assert.equal(all(sam, 'turn.state').length, told, 'twice is the same as once');
  plus(a, 'rs');
  plus(b, 'rs');
  assert.deepEqual(room.snapshot().queue[0]!.plus, [l, a, b], 'in the order they were given');
  plus(l, 'rs', false);
  plus(l, 'rs', false);
  assert.deepEqual(room.snapshot().queue[0]!.plus, [a, b]);
  plus(s, 'rl');
  assert.deepEqual(order(), ['rs', 'rl'], 'a +1 moves nothing');
  assert.equal(room.snapshot().events.length, eventsBefore, 'and is not written into the log');
  assert.deepEqual(refusal(() => plus(s, 'rs')), ['own_plus', "A +1 is for someone else's message. Yours is in the line already."]);
  assert.deepEqual(refusal(() => plus(s, 'rs', false))[0], 'own_plus');
  assert.deepEqual(refusal(() => plus(s, 'ra'))[0], 'not_waiting', 'the running turn is not in the line');
  assert.deepEqual(refusal(() => plus(s, 'gone'))[0], 'not_waiting');
});

test('everything about a waiting message goes with it: when it starts, is withdrawn, or its sender is removed or, without a host, leaves', () => {
  const { room, ada, sam, lin, a, s, l, b, ask, move, plus, order, commit } = room4();
  room.handle(s, { type: 'file.put', fileId: fileId('e'), name: 'notes.txt', kind: 'text', data: Buffer.from('notes').toString('base64') });
  ask(s, 'rs', 'with a file', { attachments: [fileId('e')] });
  ask(l, 'rl');
  ask(b, 'rb');
  plus(l, 'rs');
  plus(b, 'rl');
  move(b, 'rb', 'rs');
  assert.deepEqual(order(), ['rb', 'rs', 'rl']);

  // It starts: Bo's message runs and leaves the line, and what is left keeps its order and +1s.
  commit(room.snapshot().turn!.turnId);
  assert.equal(room.snapshot().turn!.memberId, b);
  assert.deepEqual(lastLine(ada).map((q) => [q.requestId, q.plus]), [['rs', [l]], ['rl', [b]]]);

  // Withdrawn: it goes, with its +1, and its file.
  room.handle(s, { type: 'turn.cancel', requestId: 'rs' });
  assert.deepEqual(lastLine(lin).map((q) => q.requestId), ['rl']);
  room.handle(s, { type: 'file.get', fileId: fileId('e') });
  assert.equal(all(sam, 'file.error').at(-1)!.fileId, fileId('e'), 'the file of a withdrawn message is gone from the relay');
  // Someone else cannot withdraw it.
  room.handle(s, { type: 'turn.cancel', requestId: 'rl' });
  assert.deepEqual(order(), ['rl']);

  // The sender is removed: their message goes, with its +1s.
  ask(s, 'rs2');
  plus(l, 'rs2');
  room.handle(a, { type: 'member.remove', memberId: s });
  assert.deepEqual(lastLine(ada).map((q) => q.requestId), ['rl']);

  // The sender's app disconnects, in a room without a host: it goes too.
  room.disconnect(l, lin);
  assert.deepEqual(lastLine(ada), []);
});

test("a +1 from someone who is removed is dropped; from someone who only disconnects, it stays", () => {
  const { room, ada, bo, a, s, l, b, ask, plus } = room4();
  ask(s, 'rs');
  plus(l, 'rs');
  plus(b, 'rs');
  room.disconnect(b, bo);
  assert.deepEqual(room.snapshot().queue[0]!.plus, [l, b], 'Bo is away, and still supports it');
  room.handle(a, { type: 'member.remove', memberId: l });
  assert.deepEqual(lastLine(ada)[0]!.plus, [b], "Lin's +1 left with her");
});

test('the relay grants the turn to whatever is at the front of the line as the room left it', () => {
  const { room, sam, lin, bo, s, l, b, ask, move, commit } = room4();
  ask(s, 'rs');
  ask(l, 'rl');
  ask(b, 'rb');
  move(s, 'rb', 'rs');
  move(s, 'rl', 'rb');
  commit(room.snapshot().turn!.turnId);
  assert.equal(all(lin, 'turn.granted').length, 1, "Lin's runs first");
  assert.equal(all(sam, 'turn.granted').length + all(bo, 'turn.granted').length, 0);
  commit(all(lin, 'turn.granted')[0]!.turnId, l);
  assert.equal(all(bo, 'turn.granted').length, 1, "then Bo's");
  commit(all(bo, 'turn.granted')[0]!.turnId, b);
  assert.equal(all(sam, 'turn.granted').length, 1, "and Sam's last");
  assert.deepEqual(events(room, 'prompt').map((e) => e.memberId).slice(1), [l, b, s]);
});

test('one message per person, a line of at most so many, and a request id that names one message', () => {
  const { room, s, l, ask } = room4();
  ask(s, 'rs');
  assert.deepEqual(refusal(() => ask(s, 'rs-again')), ['already_waiting', 'You already have a message running or waiting.']);
  assert.deepEqual(refusal(() => ask(l, 'rs'))[0], 'bad_request', "an id already in the line is not taken for another message");
  assert.deepEqual(refusal(() => ask(l, 'x'.repeat(201)))[0], 'bad_request');
  assert.deepEqual(refusal(() => room.handle(l, { type: 'turn.request', requestId: 42 as never, text: 'hi' }))[0], 'bad_request');

  // A crowd: the line holds LIMITS.waiting, and the next is refused with the reason.
  const crowd = Array.from({ length: LIMITS.waiting + 1 }, (_, i) => room.join(`key-crowd-${i}`, `Guest ${i}`, fakeConn()));
  const room2 = room.snapshot().queue.length;
  for (const id of crowd.slice(0, LIMITS.waiting - room2)) ask(id, `r-${id}`);
  assert.equal(room.snapshot().queue.length, LIMITS.waiting);
  const [code, message] = refusal(() => ask(crowd.at(-1)!, 'one-too-many'));
  assert.equal(code, 'queue_full');
  assert.match(message, /^20 messages are already waiting/);
});

test('with a host, a waiting message whose sender has gone keeps its place and its +1s across a relay restart', () => {
  const clock = { now: 1_000_000 };
  const store = new MemoryFileStore();
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => clock.now, () => {}, store);
  const [boat, sam, lin] = [fakeConn(), fakeConn(), fakeConn()];
  const h = room.join('key-boat', 'Boat', boat);
  const s = room.join('key-sam', 'Sam', sam);
  const l = room.join('key-lin', 'Lin', lin);
  room.handle(h, { type: 'host.set', on: true });
  room.disconnect(h, boat);
  room.handle(s, { type: 'file.put', fileId: fileId('f'), name: 'sketch.png', kind: 'image', data: PNG.toString('base64') });
  room.handle(s, { type: 'turn.request', requestId: 'rs', text: 'from Sam', attachments: [fileId('f')] });
  room.handle(l, { type: 'turn.request', requestId: 'rl', text: 'from Lin' });
  room.handle(l, { type: 'queue.plus', requestId: 'rs', on: true });
  room.handle(s, { type: 'queue.plus', requestId: 'rl', on: true });
  room.handle(s, { type: 'queue.move', requestId: 'rl', before: 'rs' });
  // Sam closes his laptop. With a host his message needs nothing more from him.
  room.disconnect(s, sam);
  const line = room.snapshot().queue;
  assert.deepEqual(line.map((q) => [q.requestId, q.plus]), [['rl', [s]], ['rs', [l]]]);

  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())), () => clock.now, () => {}, store);
  assert.deepEqual(restored.snapshot().queue, line, 'the same line, in the same order, with the same +1s and files');
  const boat2 = fakeConn();
  restored.join('key-boat', 'Boat', boat2);
  restored.handle(h, { type: 'host.set', on: true });
  assert.deepEqual([all(boat2, 'turn.granted')[0]!.requestId, all(boat2, 'turn.granted')[0]!.for], ['rl', l], 'and it runs in that order');
  restored.handle(h, { type: 'turn.commit', turnId: all(boat2, 'turn.granted')[0]!.turnId, text: 'Done.', transcript: '{}', sessionId: 's1', usage, model: null, mode: 'simulated' });
  assert.equal(all(boat2, 'turn.granted')[1]!.requestId, 'rs');
  assert.deepEqual(events(restored, 'prompt').at(-1)!.attachments?.map((f) => f.name), ['sketch.png']);

  // Without a host, a restart leaves nobody connected, so the line is dropped, and with it the files it held.
  const plain = new Room('p7m2-x9qd', { ...DEFAULT_SETTINGS }, () => clock.now, () => {}, store);
  const ana = fakeConn();
  const p = plain.join('key-ana', 'Ana', ana);
  plain.handle(p, { type: 'turn.request', requestId: 'p1', text: 'first' });
  plain.handle(p, { type: 'file.put', fileId: fileId('d'), name: 'd.png', kind: 'image', data: PNG.toString('base64') });
  const other = plain.join('key-ben', 'Ben', fakeConn());
  plain.handle(other, { type: 'file.put', fileId: fileId('c'), name: 'c.png', kind: 'image', data: PNG.toString('base64') });
  plain.handle(other, { type: 'turn.request', requestId: 'p2', text: 'second', attachments: [fileId('c')] });
  assert.equal(plain.snapshot().queue.length, 1);
  const back = Room.fromJSON(JSON.parse(JSON.stringify(plain.toJSON())), () => clock.now, () => {}, store);
  assert.deepEqual(back.snapshot().queue, []);
  assert.equal(store.get('p7m2-x9qd', fileId('c')), null, "the waiting message's file is let go");
});

test('a copy of the room takes the whole line from the relay, and the room is told its order', () => {
  const { room, ada, s, l, ask, move, plus } = room4();
  const view = viewFromSnapshot(room.snapshot());
  assert.deepEqual(view.queue, []);
  ask(s, 'rs', 'from Sam');
  ask(l, 'rl', 'from Lin');
  plus(l, 'rs');
  move(l, 'rl', 'rs');
  for (const msg of ada.sent.filter((m) => m.type === 'turn.state' || m.type === 'event')) applyMessage(view, msg);
  assert.deepEqual(view.queue, room.snapshot().queue);
  assert.deepEqual(view.queue.map((q: QueueEntry) => [q.text, q.plus]), [['from Lin', []], ['from Sam', [l]]]);
  assert.equal(view.events.at(-1)!.type, 'moved');
  // A copy made from a snapshot is its own: changing it leaves the snapshot alone.
  const again = viewFromSnapshot(room.snapshot());
  again.queue.pop();
  assert.equal(room.snapshot().queue.length, 2);
});

/* ---------- how the page draws the line ---------- */

const NAMES: Record<string, string> = { a: 'Ada', s: 'Sam <b>', l: 'Lin' };
const ctx = (me: string | null, opened: string[] = []): LineUpContext => ({ me, name: (id) => NAMES[id] ?? 'Someone', seat: (id) => Object.keys(NAMES).indexOf(id), opened: new Set(opened) });
const entry = (over: Partial<QueueEntry>): QueueEntry => ({ requestId: 'r', memberId: 's', queuedAt: 5000, text: 'hello', plus: [], ...over });
/** The HTML of one entry in the line, by its request id. */
const one = (html: string, requestId: string) => html.match(new RegExp(`<li class="line-up-entry[^"]*" data-request="${requestId}"[\\s\\S]*?</li>`))![0];

test('the page draws the line in order, with place, name, clock, text, files, +1s and buttons that fit who is looking', () => {
  assert.equal(lineUpHtml([], ctx('a')), '', 'nothing is drawn when nothing waits');
  const line = [
    entry({ requestId: 'rs', memberId: 's', text: 'Sam <script>', attachments: [{ id: fileId('f'), name: 'sketch.png', kind: 'image', size: 10 }, { id: fileId('e'), name: 'notes.txt', kind: 'text', size: 5 }], plus: ['l', 'a'] }),
    entry({ requestId: 'ra', memberId: 'a', text: 'Mine', plus: ['l'] }),
    entry({ requestId: 'rl', memberId: 'l', text: '', fresh: 'summary' }),
  ];
  const html = lineUpHtml(line, ctx('a'));
  assert.match(html, /3 messages waiting their turn/);
  assert.match(html, /Anyone here can change the order/);
  const sam = one(html, 'rs');
  assert.match(sam, /<span class="line-up-place">1<\/span>/);
  assert.match(sam, /seat-1/);
  assert.match(sam, /<strong>Sam &lt;b&gt;<\/strong>/, 'names are escaped');
  assert.match(sam, /waiting <span class="took" data-since="5000"><\/span>/, 'the clock is left for tickClocks');
  assert.match(sam, /Sam &lt;script&gt;/, 'the text is escaped');
  assert.match(sam, /2 files: sketch\.png, notes\.txt/);
  assert.match(sam, /data-action="line-up-plus" data-request="rs" aria-pressed="true" title="\+1 from Lin and you">\+1 <span aria-hidden="true">·<\/span> 2<span class="sr">, \+1 from Lin and you<\/span>/, 'my +1 shows pressed, with who gave it, for a screen reader too');
  assert.match(sam, /data-dir="up" data-request="rs" disabled>Move up/, 'the first cannot go up');
  assert.match(sam, /data-dir="down" data-request="rs">Move down<span class="sr"> Sam &lt;b&gt;&#39;s message<\/span>/);
  assert.ok(!sam.includes('line-up-withdraw'), "someone else's message cannot be withdrawn here");

  const mine = one(html, 'ra');
  assert.match(mine, /<strong>You<\/strong>/);
  assert.match(mine, /data-mine="true"/);
  assert.ok(!mine.includes('data-action="line-up-plus"'), 'no +1 on one\'s own message');
  assert.match(mine, /class="line-up-count" title="\+1 from Lin">/, 'but the count others gave it shows');
  assert.match(mine, /data-action="line-up-withdraw" data-request="ra">Withdraw/);
  assert.match(mine, /data-dir="up" data-request="ra">Move up<span class="sr"> your message/);

  const lin = one(html, 'rl');
  assert.match(lin, /Compacts the conversation\. Claude writes a note to carry on from\./);
  assert.ok(!lin.includes('line-up-text'), 'an empty text draws no text');
  assert.match(lin, /aria-pressed="false" title="No \+1 yet">\+1<span class="sr">, No \+1 yet/);
  assert.match(lin, /data-dir="down" data-request="rl" disabled>/, 'the last cannot go down');

  // Someone watching reads the same line, with no buttons, and is never "you".
  const watched = lineUpHtml(line, ctx(null));
  assert.ok(!watched.includes('<button type="button" class="quiet"'), 'a watcher has nothing to press');
  assert.ok(!watched.includes('change the order'));
  assert.match(one(watched, 'ra'), /<strong>Ada<\/strong>/);
  assert.match(one(watched, 'rs'), /class="line-up-count" title="\+1 from Lin and Ada">/);
  assert.ok(!one(watched, 'rl').includes('line-up-count'), 'no count where there is none');

  // A long text is folded until it is opened, and stays as the reader left it when the line is drawn again.
  const folded = one(lineUpHtml(line, ctx('a')), 'rs');
  assert.match(folded, /class="line-up-text" id="line-up-text-rs" data-open="false"/);
  assert.match(folded, /aria-expanded="false" aria-controls="line-up-text-rs" hidden>Show all</);
  const opened = one(lineUpHtml(line, ctx('a', ['rs'])), 'rs');
  assert.match(opened, /data-open="true"/);
  assert.match(opened, /aria-expanded="true" aria-controls="line-up-text-rs">Show less</);

  // What else a message asks for is said plainly.
  const kinds = lineUpHtml(
    [
      entry({ requestId: 'k1', fresh: 'empty', text: 'Our note' }),
      entry({ requestId: 'k2', pushed: true, text: '' }),
      entry({ requestId: 'k3', pushed: true, sync: true, text: '' }),
      entry({ requestId: 'k4', merge: true }),
      entry({ requestId: 'k5', pointed: [{ ...BUTTON, box: [1, 2, 3, 4], at: [2, 3], view: [800, 600] } as never] }),
    ],
    ctx('s'),
  );
  assert.match(one(kinds, 'k1'), /Starts the conversation afresh from this note, without asking Claude:/);
  assert.match(one(kinds, 'k2'), /Brings in your own commits from the room's branch\. Claude is not called\./);
  assert.match(one(kinds, 'k3'), /Catches the room's branch up with the branch it started from/);
  assert.match(one(kinds, 'k4'), /Asks Claude to merge the branch the room started from/);
  assert.match(one(kinds, 'k5'), /Points at <code>button\.buy<\/code> “Buy now” on \/cart/);
});

test('moving up or down one place asks the relay for the right neighbour, and the log line reads plainly', () => {
  const line = ['r1', 'r2', 'r3', 'r4'].map((requestId) => entry({ requestId }));
  assert.equal(moveTarget(line, 'r1', 'up'), null);
  assert.deepEqual(moveTarget(line, 'r2', 'up'), { before: 'r1' });
  assert.deepEqual(moveTarget(line, 'r2', 'down'), { before: 'r4' });
  assert.deepEqual(moveTarget(line, 'r3', 'down'), { before: null }, 'one down from second to last is the end');
  assert.equal(moveTarget(line, 'r4', 'down'), null);
  assert.equal(moveTarget(line, 'gone', 'up'), null);

  const name = (id: string) => NAMES[id] ?? 'Someone';
  const moved = (memberId: string, owner: string, place: number, ahead: string | null) => ({ type: 'moved' as const, seq: 1, ts: 1, memberId, owner, place, ahead });
  assert.equal(movedSaid(moved('l', 's', 2, 'a'), name, 'a'), "Lin moved Sam <b>'s message ahead of yours.");
  assert.equal(movedSaid(moved('a', 'a', 3, null), name, 'a'), 'You moved your message to the end of the line.');
  assert.equal(movedSaid(moved('l', 'a', 1, 's'), name, 'a'), 'Lin moved your message to the front of the line.');
  assert.equal(movedSaid(moved('l', 'l', 2, 's'), name, 'a'), "Lin moved their own message ahead of Sam <b>'s.");
  assert.equal(movedSaid(moved('s', 'a', 2, 's'), name, null), "Sam <b> moved Ada's message ahead of their own.");
  assert.equal(movedSaid(moved('l', 'a', 2, 's'), name, null), "Lin moved Ada's message ahead of Sam <b>'s.", 'someone watching is never "you"');
});

/* ---------- through the relay ---------- */

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A simulated runner that holds a message mentioning "hold" until it is let go. */
class HeldRunner extends SimulatedRunner {
  private gates: (() => void)[] = [];
  holding = 0;
  letGo(): void {
    for (const open of this.gates.splice(0)) open();
  }
  override async runTurn(input: TurnInput, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    if (/\bhold\b/.test(input.prompt)) {
      this.holding += 1;
      await new Promise<void>((open) => this.gates.push(open));
    }
    return super.runTurn(input, emit, signal);
  }
}

function person(url: string, name: string, target: { create: true } | { join: string }) {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-queue-${name}-`));
  const runner = new HeldRunner({ dataDir, wordDelayMs: 1 });
  const messages: SessionMessage[] = [];
  const session = new RoomSession({ relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m) });
  return { session, runner, messages };
}

test('through the relay: people line up behind a turn, read and reorder the line, and it runs in the new order', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const ada = person(url, 'Ada', { create: true });
  const room = await ada.session.start();
  const sam = person(url, 'Sam', { join: room.code! });
  const lin = person(url, 'Lin', { join: room.code! });
  await sam.session.start();
  await lin.session.start();
  t.after(async () => {
    for (const p of [ada, sam, lin]) p.session.close();
    await relay.close();
  });
  await until(() => ada.session.view!.members.length === 3, 'everyone to be in');

  ada.session.sendPrompt('hold the turn for a while');
  await until(() => ada.runner.holding === 1, "Ada's turn to start");
  sam.session.sendPrompt('from Sam, a long one');
  await until(() => lin.session.view!.queue.length === 1, "Lin to see Sam's message");
  assert.equal(lin.session.view!.queue[0]!.text, 'from Sam, a long one', 'the others read it before it runs');
  lin.session.sendPrompt('from Lin');
  await until(() => sam.session.view!.queue.length === 2, "Sam to see Lin's");

  lin.session.plusQueued(sam.session.pending!.requestId, true);
  await until(() => ada.session.view!.queue[0]!.plus.length === 1, 'the +1 to reach Ada');
  // A +1 on one's own message is refused, in words the person sees.
  sam.session.plusQueued(sam.session.pending!.requestId, true);
  await until(() => sam.messages.some((m) => m.type === 'local.error' && /someone else's message/.test(m.message)), 'Sam to be told');
  assert.ok(sam.session.pending, "and Sam's message is still waiting");

  ada.session.moveQueued(lin.session.pending!.requestId, sam.session.pending!.requestId);
  await until(() => sam.session.view!.queue[0]!.memberId === lin.session.memberId, 'the new order to reach Sam');
  await until(() => lin.session.view!.events.some((e) => e.type === 'moved'), 'the move to be in the log');
  const moved = lin.session.view!.events.find((e) => e.type === 'moved')!;
  assert.deepEqual(moved.type === 'moved' && [moved.memberId, moved.owner, moved.place, moved.ahead], [ada.session.memberId, lin.session.memberId, 1, sam.session.memberId]);

  ada.runner.letGo();
  await until(() => ada.session.view!.events.filter((e) => e.type === 'reply').length === 3, 'all three replies');
  const asked = ada.session.view!.events.filter((e) => e.type === 'prompt').map((e) => e.type === 'prompt' && e.text);
  assert.deepEqual(asked, ['hold the turn for a while', 'from Lin', 'from Sam, a long one'], 'Lin\'s ran before Sam\'s');
  assert.deepEqual(ada.session.view!.queue, []);
});

test('through the relay: a watcher reads the line and cannot move it or +1 anything; a member withdraws from the line by id', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const ada = person(url, 'Ada', { create: true });
  const room = await ada.session.start();
  const sam = person(url, 'Sam', { join: room.code! });
  const lin = person(url, 'Lin', { join: room.code! });
  await sam.session.start();
  await lin.session.start();
  ada.session.setWatch(true);
  await until(() => !!ada.session.view!.watch?.key, 'the watch link');
  const phone = new WebSocket(url);
  const seen: RelayMessage[] = [];
  phone.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => phone.once('open', resolve));
  phone.send(JSON.stringify({ type: 'watch', v: PROTOCOL_VERSION, key: ada.session.view!.watch!.key }));
  t.after(async () => {
    phone.close();
    for (const p of [ada, sam, lin]) p.session.close();
    await relay.close();
  });
  await until(() => seen.some((m) => m.type === 'welcome'), 'the watcher to be let in');

  ada.session.sendPrompt('hold on');
  await until(() => ada.runner.holding === 1, "Ada's turn");
  sam.session.sendPrompt('from Sam');
  lin.session.sendPrompt('from Lin');
  const line = () => (seen.filter((m) => m.type === 'turn.state').at(-1) as Extract<RelayMessage, { type: 'turn.state' }> | undefined)?.queue ?? [];
  await until(() => line().length === 2, 'the watcher to read both');
  assert.deepEqual(line().map((q) => q.text), ['from Sam', 'from Lin']);

  // Whatever a watcher sends about the line is not acted on.
  const [rs, rl] = line().map((q) => q.requestId);
  phone.send(JSON.stringify({ type: 'queue.move', requestId: rl, before: rs }));
  phone.send(JSON.stringify({ type: 'queue.plus', requestId: rs, on: true }));
  phone.send(JSON.stringify({ type: 'turn.cancel', requestId: rs }));
  // A member's +1 after them, so the test knows the watcher's messages were handled first.
  ada.session.plusQueued(rl!, true);
  await until(() => line()[1]?.plus.length === 1, "Ada's +1");
  assert.deepEqual(line().map((q) => [q.requestId, q.plus.length]), [[rs, 0], [rl, 1]], 'nothing the watcher sent changed the line');
  assert.ok(!seen.some((m) => m.type === 'event' && m.event.type === 'moved'));

  // Sam withdraws from the line by its id. His text comes back to him, as with the old Withdraw.
  sam.session.withdraw(rs!);
  await until(() => line().length === 1, 'the watcher to see it go');
  assert.ok(sam.messages.some((m) => m.type === 'local.dropped' && m.text === 'from Sam' && m.reason === 'Withdrawn.'));
  // A move of what is no longer there is answered in words, and nothing breaks.
  lin.session.moveQueued(rs!, null);
  await until(() => lin.messages.some((m) => m.type === 'local.error' && /no longer waiting/.test(m.message)), 'Lin to be told');
  assert.ok(lin.session.pending, "Lin's own message is not touched by that error");
  ada.runner.letGo();
  await until(() => ada.session.view!.events.filter((e) => e.type === 'reply').length === 2, 'the replies');
});

test('a simulated message that mentions "linger" holds its turn open long enough to line up behind', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-linger-'));
  const runner = new SimulatedRunner({ dataDir, wordDelayMs: 1 });
  const input = (prompt: string): TurnInput => ({ roomId: 'r', speaker: 'Ada', prompt, model: 'm', effort: 'low', web: false, workspace: null, transcript: null, sessionId: null, history: [] });
  const emit: TurnEmitter = { text: () => {}, activity: () => {} } as unknown as TurnEmitter;
  const timed = async (prompt: string) => {
    const started = Date.now();
    await runner.runTurn(input(prompt), emit, new AbortController().signal);
    return Date.now() - started;
  };
  // The first turn also pays for starting up, which on Windows can be slower than the wait itself.
  await timed('hello');
  const quick = await timed('hello');
  const slow = await timed('please linger');
  assert.ok(slow >= 60 * 20, `it waited sixty beats (${slow} ms)`);
  assert.ok(slow > quick * 3);
});
