import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { TurnEmitter, TurnInput, TurnResult } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { DEFAULT_SETTINGS, LIMITS, PROTOCOL_VERSION, TIMING, type QueueEntry, type RelayMessage, type RoomEvent, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot, writersNow } from '../src/roomState.ts';
import { DEFAULT_NOTIFY } from '../src/ui/notify.ts';
import { editable, lineUpHtml, shownOrder, type LineUpContext, type LineUpEdit } from '../src/ui/queue.ts';
import { talkNews } from '../src/ui/talkFold.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';
import { TypingSignal, writingHtml, writingSaid } from '../src/ui/typing.ts';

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

function refusal(fn: () => void): [string, string] {
  try {
    fn();
  } catch (err) {
    return err instanceof RelayError ? [err.code, err.message] : ['thrown', String(err)];
  }
  return ['allowed', ''];
}

/** Ada has the turn; Sam, Lin and Bo are in the room. */
function room4(settings = { ...DEFAULT_SETTINGS }) {
  const clock = { now: 1_000_000 };
  const room = new Room('k7m2-x9qd', settings, () => clock.now, () => {}, new MemoryFileStore());
  const [ada, sam, lin, bo] = [fakeConn(), fakeConn(), fakeConn(), fakeConn()];
  const a = room.join('key-ada', 'Ada', ada);
  const s = room.join('key-sam', 'Sam', sam);
  const l = room.join('key-lin', 'Lin', lin);
  const b = room.join('key-bo', 'Bo', bo);
  const ask = (memberId: string, requestId: string, text = 'hello', more: object = {}) => room.handle(memberId, { type: 'turn.request', requestId, text, ...more } as never);
  const edit = (memberId: string, requestId: string, text: unknown) => room.handle(memberId, { type: 'queue.edit', requestId, text } as never);
  const commit = (turnId: string, by = a) => room.handle(by, { type: 'turn.commit', turnId, text: 'Done.', transcript: '{}', sessionId: 's1', usage, model: null, mode: 'simulated' });
  ask(a, 'ra', 'think about it');
  return { clock, room, ada, sam, lin, bo, a, s, l, b, ask, edit, commit };
}

test('the sender changes the words of their waiting message; its files, pointing, place and +1s stay, and everyone, watchers too, reads the new words marked edited', () => {
  const { clock, room, ada, sam, lin, a, s, l, b, ask, edit, commit } = room4({ ...DEFAULT_SETTINGS, workspace: WORKSPACE });
  room.handle(a, { type: 'watch.set', on: true });
  const phone = fakeConn();
  room.addWatcher(phone);
  room.handle(s, { type: 'file.put', fileId: fileId('f'), name: 'sketch.png', kind: 'image', data: PNG.toString('base64') });
  ask(l, 'rl', 'from Lin');
  ask(s, 'rs', 'make the button bigger', { attachments: [fileId('f')], pointed: [BUTTON] });
  ask(b, 'rb', 'from Bo');
  room.handle(l, { type: 'queue.plus', requestId: 'rs', on: true });
  room.handle(b, { type: 'queue.plus', requestId: 'rs', on: true });
  room.handle(a, { type: 'queue.move', requestId: 'rs', before: 'rl' });
  const before = room.snapshot().queue[0]!;
  const logged = room.snapshot().events.length;
  const told = all(lin, 'turn.state').length;

  clock.now += 5_000;
  edit(s, 'rs', '  make the button bigger and green  ');
  const after = room.snapshot().queue;
  assert.deepEqual(after.map((q) => q.requestId), ['rs', 'rl', 'rb'], 'its place stays');
  assert.deepEqual(after[0], { ...before, text: 'make the button bigger and green', edited: 1_005_000 }, 'only the words change, trimmed as a new message is, and it is marked with when');
  assert.deepEqual(after[0]!.plus, [l, b], 'its +1s stay');
  assert.equal(after[0]!.attachments![0]!.name, 'sketch.png');
  assert.equal(after[0]!.pointed![0]!.selector, 'main > button.buy');
  assert.equal(all(lin, 'turn.state').length, told + 1, 'the room is sent the line, as for a +1');
  for (const conn of [ada, sam, lin, phone]) assert.deepEqual(lastLine(conn)[0], after[0], 'everyone reads the new words, watchers too');
  assert.equal(room.snapshot().events.length, logged, 'nothing is written in the log');

  // The same words again change nothing, and say nothing.
  edit(s, 'rs', 'make the button bigger and green');
  assert.equal(all(lin, 'turn.state').length, told + 1);
  assert.equal(room.snapshot().queue[0]!.edited, 1_005_000);
  // A message never edited carries no mark.
  assert.ok(!('edited' in room.snapshot().queue[1]!));

  // It runs with the new words: the prompt the room reads is what the sender's app is given.
  commit(room.snapshot().turn!.turnId);
  const prompt = events(room, 'prompt').at(-1)!;
  assert.deepEqual([prompt.memberId, prompt.text, prompt.attachments?.[0]?.name, prompt.pointed?.[0]?.selector], [s, 'make the button bigger and green', 'sketch.png', 'main > button.buy']);
  assert.equal(all(sam, 'turn.granted').length, 1);
  assert.ok(!('edited' in prompt), 'the prompt is a prompt like any other');
});

test('only the sender, only while it waits, only an ordinary message, and only words that would pass as a new message', () => {
  const { room, sam, a, s, l, b, ask, edit, commit } = room4({ ...DEFAULT_SETTINGS, workspace: WORKSPACE });
  ask(s, 'rs', 'from Sam');
  ask(l, 'rl', 'Merge the base branch in.', { merge: true });
  ask(b, 'rb', '', { pushed: true });
  const line = () => JSON.stringify(room.snapshot().queue);
  const was = line();

  assert.deepEqual(refusal(() => edit(l, 'rs', 'from Lin, really')), ['edit_not_yours', 'Only the person who sent a message can change its words.']);
  assert.deepEqual(refusal(() => edit(a, 'ra', 'something else')), ['edit_not_waiting', 'Your message had already started, or was withdrawn, so the change was not made.'], 'the running turn is not waiting');
  assert.deepEqual(refusal(() => edit(s, 'rs', '   ')), ['edit_empty', 'The message would be empty. Write something, or withdraw it instead.']);
  assert.deepEqual(refusal(() => edit(s, 'rs', 42)), ['edit_empty', 'The message would be empty. Write something, or withdraw it instead.']);
  assert.deepEqual(refusal(() => edit(s, 'rs', 'x'.repeat(LIMITS.promptChars + 1)))[0], 'edit_too_long');
  assert.equal(refusal(() => edit(s, 'rs', 'x'.repeat(LIMITS.promptChars)))[0], 'allowed', 'up to the same limit as a new message');
  edit(s, 'rs', 'from Sam');
  assert.deepEqual(refusal(() => edit(l, 'rl', 'Merge it, please.')), ['edit_not_editable', 'Only a message that asks Claude something can be changed. Withdraw this one and ask again instead.']);
  assert.deepEqual(refusal(() => edit(b, 'rb', 'my commits'))[0], 'edit_not_editable');
  assert.equal(line(), was.replace(/"text":"from Sam","plus":\[\]/, `"text":"from Sam","plus":[],"edited":1000000`), 'nothing refused changed anything');

  // A message with files may be left with no words, as a new one may.
  const { room: room2, s: s2, ask: ask2, edit: edit2 } = room4();
  room2.handle(s2, { type: 'file.put', fileId: fileId('e'), name: 'notes.txt', kind: 'text', data: Buffer.from('notes').toString('base64') });
  ask2(s2, 'rs', 'read this', { attachments: [fileId('e')] });
  edit2(s2, 'rs', '');
  assert.equal(room2.snapshot().queue[0]!.text, '');

  // Withdrawn, or started: too late.
  room.handle(s, { type: 'turn.cancel', requestId: 'rs' });
  assert.deepEqual(refusal(() => edit(s, 'rs', 'after all'))[0], 'edit_not_waiting');
  ask(s, 'rs2', 'second try');
  room.handle(a, { type: 'queue.move', requestId: 'rs2', before: 'rl' });
  commit(room.snapshot().turn!.turnId);
  assert.equal(all(sam, 'turn.granted').at(-1)!.requestId, 'rs2');
  assert.deepEqual(refusal(() => edit(s, 'rs2', 'too late'))[0], 'edit_not_waiting');
  assert.equal(events(room, 'prompt').at(-1)!.text, 'second try');
});

test('Save as the message starts: the relay is the judge, and the prompt always has the words the turn is given', () => {
  // The edit reaches the relay just after the turn it was for began: it is refused, and the prompt keeps the old words.
  const late = room4();
  late.ask(late.s, 'rs', 'old words');
  late.commit(late.room.snapshot().turn!.turnId);
  const granted = all(late.sam, 'turn.granted').at(-1)!;
  assert.equal(late.room.snapshot().turn!.turnId, granted.turnId);
  assert.deepEqual(refusal(() => late.edit(late.s, 'rs', 'new words'))[0], 'edit_not_waiting');
  assert.equal(events(late.room, 'prompt').at(-1)!.text, 'old words');

  // Just before: taken, and the turn that starts next is written with the new words.
  const early = room4();
  early.ask(early.s, 'rs', 'old words');
  early.edit(early.s, 'rs', 'new words');
  early.commit(early.room.snapshot().turn!.turnId);
  assert.equal(events(early.room, 'prompt').at(-1)!.text, 'new words');
  // The sender's app hears of the change before its grant, so its copy can follow.
  const order = early.sam.sent.map((m) => m.type).filter((t) => t === 'turn.state' || t === 'turn.granted');
  const changed = early.sam.sent.findIndex((m) => m.type === 'turn.state' && m.queue[0]?.text === 'new words');
  assert.ok(changed >= 0 && changed < early.sam.sent.findIndex((m) => m.type === 'turn.granted'), `the line with the new words comes first (${order.join(', ')})`);
});

test('with a host, an edited message that outlasts a restart keeps its words and its mark, and the host runs those words', () => {
  const clock = { now: 1_000_000 };
  const store = new MemoryFileStore();
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => clock.now, () => {}, store);
  const [boat, sam] = [fakeConn(), fakeConn()];
  const h = room.join('key-boat', 'Boat', boat);
  const s = room.join('key-sam', 'Sam', sam);
  room.handle(h, { type: 'host.set', on: true });
  room.disconnect(h, boat);
  room.handle(s, { type: 'turn.request', requestId: 'rs', text: 'old words' });
  clock.now += 1000;
  room.handle(s, { type: 'queue.edit', requestId: 'rs', text: 'new words' });
  room.disconnect(s, sam);
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())), () => clock.now, () => {}, store);
  assert.deepEqual(restored.snapshot().queue.map((q) => [q.text, q.edited]), [['new words', 1_001_000]]);
  const boat2 = fakeConn();
  restored.join('key-boat', 'Boat', boat2);
  restored.handle(h, { type: 'host.set', on: true });
  const grant = all(boat2, 'turn.granted')[0]!;
  assert.equal(grant.for, s);
  const prompt = events(restored, 'prompt').find((e) => e.turnId === grant.turnId)!;
  assert.equal(prompt.text, 'new words', 'the host runs from the prompt in the log, which has the new words');
});

/* ---------- the sign that someone is writing, at the relay ---------- */

test('someone writing is told to the others in the room, not to themselves, not to watchers, and is kept nowhere', () => {
  const { room, ada, sam, lin, a, s } = room4();
  room.handle(a, { type: 'watch.set', on: true });
  const phone = fakeConn();
  room.addWatcher(phone);
  const saved = JSON.stringify(room.toJSON());
  const logged = room.snapshot().events.length;
  room.handle(s, { type: 'typing', to: 'claude', on: true });
  assert.deepEqual(all(ada, 'typing'), [{ type: 'typing', memberId: s, to: 'claude', on: true }]);
  assert.deepEqual(all(lin, 'typing'), [{ type: 'typing', memberId: s, to: 'claude', on: true }]);
  assert.deepEqual(all(sam, 'typing'), [], 'not back to the one writing');
  assert.deepEqual(all(phone, 'typing'), [], 'never to a watcher');
  assert.equal(room.snapshot().events.length, logged, 'not in the log');
  assert.equal(JSON.stringify(room.toJSON()), saved, 'not saved with the room');
  assert.ok(!JSON.stringify(room.snapshot()).includes('typing'), 'not in what someone coming in is given');
  // Nothing but the two boxes is passed on.
  room.handle(s, { type: 'typing', to: 'everyone', on: true } as never);
  room.handle(s, { type: 'typing', on: true } as never);
  assert.equal(all(ada, 'typing').length, 1);
});

test('the relay passes on a sign that someone is still writing at most once in a while, starting again within limits, and stopping always', () => {
  const { clock, room, ada, s } = room4();
  const said = () => all(ada, 'typing').map((m) => `${m.to}:${m.on}`);
  room.handle(s, { type: 'typing', to: 'claude', on: true });
  room.handle(s, { type: 'typing', to: 'claude', on: true });
  clock.now += TIMING.typingRelayGapMs - 1;
  room.handle(s, { type: 'typing', to: 'claude', on: true });
  assert.deepEqual(said(), ['claude:true'], 'still writing, said again too soon: dropped');
  clock.now += 1;
  room.handle(s, { type: 'typing', to: 'claude', on: true });
  assert.deepEqual(said(), ['claude:true', 'claude:true'], 'a refresh after the gap goes through');
  room.handle(s, { type: 'typing', to: 'chat', on: true });
  assert.deepEqual(said().at(-1), 'chat:true', 'each box counts on its own');
  room.handle(s, { type: 'typing', to: 'claude', on: false });
  room.handle(s, { type: 'typing', to: 'claude', on: false });
  assert.deepEqual(said().filter((x) => x === 'claude:false'), ['claude:false'], 'stopped is said once, at once');
  // Starting again straight after stopping, as after sending, is passed on at once.
  room.handle(s, { type: 'typing', to: 'claude', on: true });
  assert.deepEqual(said().at(-1), 'claude:true');
  room.handle(s, { type: 'typing', to: 'claude', on: false });
  // Someone flicking it on and off as fast as they can gets only so many through, and then one a while.
  const before = said().length;
  for (let i = 0; i < 100; i++) room.handle(s, { type: 'typing', to: 'claude', on: i % 2 === 0 });
  const burst = said().slice(before);
  assert.ok(burst.length <= 2 * LIMITS.typingBurst, `at most so many (${burst.length})`);
  assert.equal(burst.at(-1), 'claude:false', 'and the last word is that they stopped');
  const spent = said().length;
  for (let i = 0; i < 100; i++) room.handle(s, { type: 'typing', to: 'claude', on: i % 2 === 0 });
  assert.equal(said().length, spent, 'nothing more for now');
  clock.now += TIMING.typingRelayGapMs;
  for (let i = 0; i < 100; i++) room.handle(s, { type: 'typing', to: 'claude', on: i % 2 === 0 });
  assert.deepEqual(said().slice(spent), ['claude:true', 'claude:false'], 'one more a while later');
});

test('the sign is taken down when the message is queued, the chat is sent, and the person disconnects or is removed', () => {
  const { room, ada, sam, lin, bo, a, s, l, b, ask } = room4();
  const last = (conn: FakeConn) => all(conn, 'typing').at(-1);
  room.handle(s, { type: 'typing', to: 'claude', on: true });
  ask(s, 'rs', 'from Sam');
  assert.deepEqual(last(lin), { type: 'typing', memberId: s, to: 'claude', on: false }, 'queued: no longer writing it');
  room.handle(l, { type: 'typing', to: 'chat', on: true });
  room.handle(l, { type: 'chat.send', text: 'hi all' });
  assert.deepEqual(last(ada), { type: 'typing', memberId: l, to: 'chat', on: false });
  const quiet = all(ada, 'typing').length;
  room.handle(l, { type: 'chat.send', text: 'again' });
  ask(l, 'rl', 'from Lin');
  assert.equal(all(ada, 'typing').length, quiet, 'nothing to take down, nothing said');
  room.handle(b, { type: 'typing', to: 'claude', on: true });
  room.handle(b, { type: 'typing', to: 'chat', on: true });
  room.disconnect(b, bo);
  assert.deepEqual(all(ada, 'typing').slice(-2).map((m) => [m.memberId, m.to, m.on]), [[b, 'claude', false], [b, 'chat', false]]);
  room.handle(l, { type: 'typing', to: 'claude', on: true });
  room.handle(a, { type: 'member.remove', memberId: l });
  assert.deepEqual(last(sam), { type: 'typing', memberId: l, to: 'claude', on: false });
});

/* ---------- each page's copy of the room ---------- */

test("a page's copy of the room knows who else is writing where, keeps the order they began in, and lets a sign lapse", () => {
  const { room, a, s, l } = room4();
  const view = viewFromSnapshot(room.snapshot());
  const t0 = Date.now();
  applyMessage(view, { type: 'typing', memberId: s, to: 'claude', on: true });
  applyMessage(view, { type: 'typing', memberId: l, to: 'claude', on: true });
  applyMessage(view, { type: 'typing', memberId: a, to: 'claude', on: true });
  applyMessage(view, { type: 'typing', memberId: l, to: 'chat', on: true });
  assert.deepEqual(writersNow(view, 'claude', a), [s, l], 'never oneself');
  assert.deepEqual(writersNow(view, 'chat', a), [l]);
  applyMessage(view, { type: 'typing', memberId: s, to: 'claude', on: true });
  assert.deepEqual(writersNow(view, 'claude', a), [s, l], 'a refresh keeps its place');
  applyMessage(view, { type: 'typing', memberId: s, to: 'claude', on: false });
  assert.deepEqual(writersNow(view, 'claude', a), [l]);
  assert.deepEqual(writersNow(view, 'claude', a, t0 + TIMING.typingExpireMs + 50), [], 'a sign not heard again goes by itself');
  // Someone who is no longer connected is not writing.
  applyMessage(view, { type: 'members', members: view.members.map((m) => (m.id === l ? { ...m, online: false } : m)) });
  assert.deepEqual(writersNow(view, 'chat', a), []);
  // An edited line is the line the copy keeps.
  const entry: QueueEntry = { requestId: 'rx', memberId: s, queuedAt: 1, text: 'new', plus: [], edited: 2 };
  applyMessage(view, { type: 'turn.state', turn: null, queue: [entry] });
  assert.deepEqual(view.queue, [entry]);
});

/* ---------- how the pages draw it ---------- */

const NAMES: Record<string, string> = { a: 'Ada', s: 'Sam <b>', l: 'Lin' };
const ctx = (me: string | null, editing: LineUpEdit | null = null): LineUpContext => ({ me, name: (id) => NAMES[id] ?? 'Someone', seat: (id) => Object.keys(NAMES).indexOf(id), opened: new Set(), editing });
const entry = (over: Partial<QueueEntry>): QueueEntry => ({ requestId: 'r', memberId: 's', queuedAt: 5000, text: 'hello', plus: [], ...over });
const one = (html: string, requestId: string) => html.match(new RegExp(`<li class="line-up-entry[^"]*" data-request="${requestId}"[\\s\\S]*?</li>`))![0];
const order = (html: string) => [...html.matchAll(/<li class="line-up-entry[^"]*" data-request="([^"]+)"/g)].map((m) => m[1]);

test('the page offers Edit on one\'s own ordinary waiting message only, and marks an edited message for everyone, watchers too', () => {
  const edited = Date.UTC(2026, 11, 5, 15, 41);
  const line = [
    entry({ requestId: 'ra', memberId: 'a', text: 'Mine', edited }),
    entry({ requestId: 'rs', memberId: 's', text: 'Sam' }),
    entry({ requestId: 'rf', memberId: 'a', text: '', fresh: 'summary' }),
  ];
  const html = lineUpHtml(line, ctx('a'));
  assert.match(one(html, 'ra'), /data-action="line-up-edit" data-request="ra">Edit<span class="sr"> your message<\/span><\/button><button type="button" class="quiet" data-action="line-up-withdraw"/, 'Edit, beside Withdraw');
  assert.ok(!one(html, 'rs').includes('line-up-edit'), "not on someone else's");
  assert.ok(!one(html, 'rf').includes('line-up-edit'), 'not on one that compacts');
  for (const kind of [{ fresh: 'empty' as const }, { pushed: true as const }, { pushed: true as const, sync: true as const }, { merge: true as const }]) {
    assert.equal(editable(entry(kind)), false);
    assert.ok(!lineUpHtml([entry({ memberId: 'a', ...kind })], ctx('a')).includes('line-up-edit'));
  }
  assert.equal(editable(entry({})), true);
  const when = new Date(edited).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  assert.match(one(html, 'ra'), new RegExp(`<strong>You</strong><span class="line-up-edited" title="Edited at ${when}">edited</span>`));
  assert.ok(!one(html, 'rs').includes('line-up-edited'), 'only an edited one is marked');
  const watched = lineUpHtml(line, ctx(null));
  assert.match(one(watched, 'ra'), /<strong>Ada<\/strong><span class="line-up-edited" title="Edited at /, 'a watcher sees the mark');
  assert.ok(!watched.includes('line-up-edit"'), 'and has nothing to press');
  assert.deepEqual([...lineUpHtml(line, ctx('s')).matchAll(/data-action="line-up-edit" data-request="(\w+)"/g)].map((m) => m[1]), ['rs'], 'Sam has Edit on his own only');
});

test('while the words are being changed, the entry is a box with Save and Cancel, and it stays where it was whatever the order does', () => {
  const line = [entry({ requestId: 'rl', memberId: 'l', plus: [] }), entry({ requestId: 'rs', memberId: 's', text: 'Sam <i>', plus: ['l'] }), entry({ requestId: 'ra', memberId: 'a' })];
  const editing: LineUpEdit = { requestId: 'rs', draft: 'Sam </textarea><b>', saving: false, at: 1, note: null };
  const html = lineUpHtml(line, ctx('s', editing));
  const mine = one(html, 'rs');
  assert.match(mine, /data-mine="true" data-editing="true"/);
  assert.match(mine, /<textarea id="line-up-draft" rows="3" maxlength="100000">Sam &lt;\/textarea&gt;&lt;b&gt;<\/textarea>/, 'the words, escaped, in a box with a lasting id');
  assert.ok(!mine.includes('class="line-up-text"'), 'in place of the text');
  assert.match(mine, /Ctrl\+Enter saves, Escape cancels\./);
  assert.match(lineUpHtml(line, ctx('s', { ...editing, mac: true })), /Command\+Enter saves/);
  assert.match(mine, /data-action="line-up-save" data-request="rs">Save<\/button><button type="button" class="quiet" data-action="line-up-cancel" data-request="rs">Cancel</);
  assert.match(mine, /class="line-up-count" title="\+1 from Lin">/, 'its +1s still show');
  assert.ok(!/line-up-(move|withdraw|edit")/.test(mine), 'nothing else to press on it while the box is open');
  assert.match(one(html, 'rl'), /data-action="line-up-plus"/, 'the others are drawn as always');

  const saving = one(lineUpHtml(line, ctx('s', { ...editing, saving: true, note: null })), 'rs');
  assert.match(saving, /data-saving="true"/);
  assert.match(saving, / readonly>/);
  assert.match(saving, /data-action="line-up-save" data-request="rs" disabled>Saving</);
  assert.match(one(lineUpHtml(line, ctx('s', { ...editing, note: 'The message is too long.' })), 'rs'), /<p class="line-up-edit-note" role="alert">The message is too long\.<\/p>/);

  // Ada moves Sam's message to the end and Lin's after it: his box stays second, and the places say where each really is.
  const moved = [line[2]!, line[0]!, line[1]!];
  const drawn = lineUpHtml(moved, ctx('s', editing));
  assert.deepEqual(order(drawn), ['ra', 'rs', 'rl']);
  assert.match(one(drawn, 'rs'), /<span class="line-up-place">3<\/span>/);
  assert.match(one(drawn, 'rl'), /<span class="line-up-place">2<\/span>/);
  assert.deepEqual(shownOrder(moved, { me: 's', editing: null }).map((q) => q.requestId), ['ra', 'rl', 'rs'], 'with the box closed, the room\'s order');
  assert.deepEqual(shownOrder([line[1]!], { me: 's', editing: { ...editing, at: 5 } }).map((q) => q.requestId), ['rs'], 'a place past the end is the end');
  assert.deepEqual(order(lineUpHtml(moved, ctx('a', editing))), ['ra', 'rl', 'rs'], "someone else's box is never drawn");
});

test('the writing sign reads plainly, names one, two or more, and never treats a name as markup', () => {
  assert.equal(writingSaid([], 'claude'), '');
  assert.equal(writingSaid(['Sam'], 'claude'), 'Sam is writing to Claude…');
  assert.equal(writingSaid(['Sam', 'Lin'], 'claude'), 'Sam and Lin are writing to Claude…');
  assert.equal(writingSaid(['Sam', 'Lin', 'Bo'], 'claude'), 'Sam, Lin and Bo are writing to Claude…');
  assert.equal(writingSaid(['Sam'], 'chat'), 'Sam is writing…');
  assert.equal(writingHtml([], 'chat'), '');
  assert.equal(writingHtml(['<b>Sam</b>'], 'claude'), '<span class="typing-sign-dots" aria-hidden="true"></span>&lt;b&gt;Sam&lt;/b&gt; is writing to Claude…');
});

test('a page says the person is writing at most every few seconds while they type, and once that they stopped', () => {
  let now = 0;
  const said: boolean[] = [];
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let ids = 0;
  const signal = new TypingSignal((on) => said.push(on), () => now, {
    set: (fn, ms) => {
      timers.push({ at: now + ms, fn, id: ++ids });
      return ids as never;
    },
    clear: (id) => {
      const at = timers.findIndex((t) => t.id === (id as never));
      if (at >= 0) timers.splice(at, 1);
    },
  });
  const pass = (ms: number) => {
    now += ms;
    for (const t of timers.filter((x) => x.at <= now)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
  };
  // A key every 200 ms for 6 seconds: "writing" three times, at 0, 2.5 and 5 seconds.
  for (let i = 0; i < 30; i++) {
    signal.input(true, true);
    pass(200);
  }
  assert.deepEqual(said, [true, true, true]);
  pass(TIMING.typingIdleMs);
  assert.deepEqual(said, [true, true, true, false], 'stopped, once they have not typed for a while');
  pass(10_000);
  assert.equal(said.length, 4, 'and nothing more');
  signal.input(true, true);
  signal.input(false, true);
  assert.deepEqual(said.slice(4), [true, false], 'emptying the box is stopping');
  signal.stop();
  assert.equal(said.length, 6, 'stopped is said only after writing was');
  signal.input(true, false);
  pass(10_000);
  assert.equal(said.length, 6, 'switched off, it says nothing at all');
  signal.input(true, true);
  signal.input(true, false);
  assert.deepEqual(said.slice(6), [true, false], 'switching it off while writing says stopped');
});

test('the folded conversation is not marked by a writing sign, nor by a change of words in the line', () => {
  assert.equal(talkNews({ type: 'typing', memberId: 's', to: 'claude', on: true }, 'a', null), null);
  assert.equal(talkNews({ type: 'typing', memberId: 's', to: 'chat', on: false }, 'a', null), null);
  assert.equal(talkNews({ type: 'turn.state', turn: null, queue: [entry({ requestId: 'r', edited: 2, text: 'new' })] }, 'a', null, ['r']), null);
  assert.equal(talkNews({ type: 'local.edit', requestId: 'r', ok: false, text: 'x', reason: 'late' }, 'a', null), null);
});

test('Settings has a switch, just for you, to show the others when you are writing; it is on to begin with', () => {
  assert.equal(DEFAULT_NOTIFY.typing, true);
  const { room } = room4();
  const view = viewFromSnapshot(room.snapshot());
  const tool = toolById('settings')!;
  const body = (typing: boolean) =>
    tool.body({
      view, me: view.members[0]!.id, preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
      setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0,
      notify: { ...DEFAULT_NOTIFY, typing, blocked: false },
    } as ToolContext);
  const on = body(true);
  const own = on.slice(on.indexOf('Just for you'));
  assert.match(own, /<input type="checkbox" id="own-typing" data-own="typing" checked \/> Show the others when I am writing<\/label>/);
  assert.match(own, /the others see that you are writing, never what/);
  assert.match(body(false), /id="own-typing" data-own="typing" \/> Show the others when I am writing/);
});

/* ---------- through the relay ---------- */

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A simulated runner that holds a message mentioning "hold" until it is let go, and keeps what it was given. */
class HeldRunner extends SimulatedRunner {
  private gates: (() => void)[] = [];
  holding = 0;
  given: string[] = [];
  letGo(): void {
    for (const open of this.gates.splice(0)) open();
  }
  override async runTurn(input: TurnInput, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    this.given.push(input.prompt);
    if (/\bhold\b/.test(input.prompt)) {
      this.holding += 1;
      await new Promise<void>((open) => this.gates.push(open));
    }
    return super.runTurn(input, emit, signal);
  }
}

function person(url: string, name: string, target: { create: true } | { join: string }, host?: { limitUsd: number | null }) {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-edit-${name}-`));
  const runner = new HeldRunner({ dataDir, wordDelayMs: 1 });
  const messages: SessionMessage[] = [];
  const session = new RoomSession({ relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m), ...(host ? { host } : {}) });
  return { session, runner, messages };
}
type Person = ReturnType<typeof person>;
const prompts = (p: Person) => p.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'prompt' }> => e.type === 'prompt');
const replies = (p: Person) => p.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');
const edits = (p: Person) => p.messages.filter((m): m is Extract<SessionMessage, { type: 'local.edit' }> => m.type === 'local.edit');

async function threeOf(t: { after: (fn: () => Promise<void>) => void }, hosted = false) {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const ada = person(url, 'Ada', { create: true }, hosted ? { limitUsd: null } : undefined);
  const room = await ada.session.start();
  const sam = person(url, 'Sam', { join: room.code! });
  const lin = person(url, 'Lin', { join: room.code! });
  await sam.session.start();
  await lin.session.start();
  t.after(async () => {
    for (const p of [ada, sam, lin]) p.session.close();
    await relay.close();
  });
  await until(() => ada.session.view!.members.filter((m) => m.online).length === 3 && (!hosted || (!!ada.session.view!.host && !ada.session.view!.host.away)), 'everyone to be in');
  return { relay, url, ada, sam, lin };
}

test('through the relay, without a host: the sender\'s own app runs the edited words, which are the words the room read', async (t) => {
  const { ada, sam, lin } = await threeOf(t);
  ada.session.sendPrompt('hold the turn for a while');
  await until(() => ada.runner.holding === 1, "Ada's turn to start");
  sam.session.sendPrompt('make it blue');
  await until(() => lin.session.view!.queue.length === 1, "Sam's message in the line");
  const requestId = sam.session.pending!.requestId;
  lin.session.plusQueued(requestId, true);
  await until(() => sam.session.view!.queue[0]?.plus.length === 1, 'the +1');

  // A change the relay refuses changes nothing in the copy the app runs from.
  sam.session.editQueued(requestId, '   ');
  await until(() => edits(sam).length === 1, 'the refusal');
  assert.deepEqual(edits(sam)[0], { type: 'local.edit', requestId, ok: false, text: '   ', reason: 'The message would be empty. Write something, or withdraw it instead.' });
  assert.equal(sam.session.pending!.text, 'make it blue');

  sam.session.editQueued(requestId, 'make it green');
  await until(() => edits(sam).length === 2, 'the change to be taken');
  assert.deepEqual(edits(sam)[1], { type: 'local.edit', requestId, ok: true, text: 'make it green' });
  assert.equal(sam.session.pending!.text, 'make it green', "the app's own copy has the new words");
  await until(() => lin.session.view!.queue[0]?.text === 'make it green', 'Lin to read the new words');
  assert.ok(lin.session.view!.queue[0]!.edited, 'marked edited');
  assert.deepEqual(lin.session.view!.queue[0]!.plus, [lin.session.memberId], 'the +1 stays');

  ada.runner.letGo();
  await until(() => replies(lin).length === 2, 'both replies');
  assert.deepEqual(sam.runner.given, ['make it green'], 'Claude was given the new words, and only them');
  assert.equal(prompts(lin).at(-1)!.text, 'make it green', 'the prompt the room reads is what Claude was given');
  assert.match(replies(lin).at(-1)!.text, /^Simulated reply to Sam: "make it green"/);

  // A withdrawn message gives back its words as they were last saved.
  ada.session.sendPrompt('hold again');
  await until(() => ada.runner.holding === 2, "Ada's second turn");
  sam.session.sendPrompt('first words');
  await until(() => sam.session.view!.queue.length === 1, 'in line');
  sam.session.editQueued(sam.session.pending!.requestId, 'second words');
  await until(() => edits(sam).length === 3, 'taken');
  sam.session.withdraw(sam.session.pending!.requestId);
  assert.ok(sam.messages.some((m) => m.type === 'local.dropped' && m.text === 'second words' && m.reason === 'Withdrawn.'));
  ada.runner.letGo();
  await until(() => replies(lin).length === 3, "Ada's reply");
});

test('through the relay, with a host: the host runs the edited words from the log', async (t) => {
  const { ada, sam, lin } = await threeOf(t, true);
  lin.session.sendPrompt('hold the turn for a while');
  await until(() => ada.runner.holding === 1, "Lin's turn to start on the host");
  sam.session.sendPrompt('make it blue');
  await until(() => ada.session.view!.queue.length === 1, "Sam's message in the line");
  sam.session.editQueued(sam.session.view!.queue[0]!.requestId, 'make it green');
  await until(() => edits(sam).length === 1, 'the change to be taken');
  assert.equal(edits(sam)[0]!.ok, true);
  ada.runner.letGo();
  await until(() => replies(sam).length === 2, 'both replies');
  assert.equal(ada.runner.given.at(-1), 'make it green', 'the host gave Claude the new words');
  assert.equal(sam.runner.given.length, 0, "Sam's computer ran nothing");
  assert.equal(prompts(sam).at(-1)!.text, 'make it green');
  assert.match(replies(sam).at(-1)!.text, /^Simulated reply to Sam: "make it green"/);
});

test('through the relay: Save as the message starts is refused if it came too late, the person is told, and the old words run, as the room read them', async (t) => {
  const { ada, sam, lin } = await threeOf(t);
  // Sam's own message holds its turn, so it can be looked at while it runs.
  ada.session.sendPrompt('hold the turn for a while');
  await until(() => ada.runner.holding === 1, "Ada's turn");
  sam.session.sendPrompt('hold, old words');
  await until(() => sam.session.view!.queue.length === 1, 'in line');
  const waiting = structuredClone(sam.session.view!.queue[0]!);
  ada.runner.letGo();
  await until(() => sam.runner.holding === 1, "Sam's turn to start");
  // His app has not yet heard, as far as he can tell: he presses Save on the line as it was.
  sam.session.view!.queue.push(waiting);
  sam.session.editQueued(waiting.requestId, 'hold, new words');
  await until(() => edits(sam).length === 1, 'the answer');
  assert.deepEqual(edits(sam)[0], { type: 'local.edit', requestId: waiting.requestId, ok: false, text: 'hold, new words', reason: 'Your message had already started, so the change was not made.' });
  sam.runner.letGo();
  await until(() => replies(lin).length === 2, "Sam's reply");
  assert.deepEqual(sam.runner.given, ['hold, old words']);
  assert.equal(prompts(lin).at(-1)!.text, 'hold, old words');
  // Asked once the app has heard it left the line, it is answered at once, without asking the relay.
  await until(() => !sam.session.view!.queue.length, 'the line as the relay has it');
  sam.session.editQueued(waiting.requestId, 'too late');
  assert.equal(edits(sam)[1]!.ok, false);

  // And the real race, a few times over: whichever way it goes, Claude is given what the room reads.
  for (let round = 0; round < 4; round++) {
    ada.session.sendPrompt('hold once more');
    await until(() => ada.runner.holding === round + 2, `Ada's turn ${round}`);
    sam.session.sendPrompt(`old ${round}`);
    await until(() => sam.session.view!.queue.length === 1, 'in line');
    const told = edits(sam).length;
    ada.runner.letGo();
    sam.session.editQueued(sam.session.view!.queue[0]!.requestId, `new ${round}`);
    await until(() => edits(sam).length === told + 1 && replies(lin).length === 4 + round * 2, `round ${round}`);
    const answer = edits(sam).at(-1)!;
    const ran = sam.runner.given.at(-1)!;
    assert.equal(prompts(lin).at(-1)!.text, ran, 'the room reads what Claude was given');
    assert.equal(ran, answer.ok ? `new ${round}` : `old ${round}`, 'the new words if, and only if, the change was taken');
    if (!answer.ok) assert.equal(answer.reason, 'Your message had already started, so the change was not made.');
  }
});

test('through the relay: the others see someone writing; the writer and a watcher never do', async (t) => {
  const { url, ada, sam, lin } = await threeOf(t);
  ada.session.setWatch(true);
  await until(() => !!ada.session.view!.watch?.key, 'the watch link');
  const phone = new WebSocket(url);
  const seen: RelayMessage[] = [];
  phone.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => phone.once('open', resolve));
  phone.send(JSON.stringify({ type: 'watch', v: PROTOCOL_VERSION, key: ada.session.view!.watch!.key }));
  t.after(() => phone.close());
  await until(() => seen.some((m) => m.type === 'welcome'), 'the watcher to be let in');
  // A watcher that says it is writing is not heard.
  phone.send(JSON.stringify({ type: 'typing', to: 'claude', on: true }));

  sam.session.typing('claude', true);
  lin.session.typing('chat', true);
  await until(() => writersNow(ada.session.view!, 'claude', ada.session.memberId).length === 1 && writersNow(ada.session.view!, 'chat', ada.session.memberId).length === 1, 'Ada to see both');
  assert.deepEqual(writersNow(ada.session.view!, 'claude', ada.session.memberId), [sam.session.memberId]);
  await until(() => writersNow(lin.session.view!, 'claude', lin.session.memberId).length === 1, 'Lin to see Sam');
  assert.deepEqual(writersNow(sam.session.view!, 'claude', sam.session.memberId), [], 'Sam does not see himself');
  sam.session.sendPrompt('from Sam');
  await until(() => writersNow(ada.session.view!, 'claude', ada.session.memberId).length === 0, 'the sign to go when he sends');
  lin.session.close();
  await until(() => writersNow(ada.session.view!, 'chat', ada.session.memberId).length === 0, "Lin's sign to go when she leaves");
  await until(() => replies(ada).length === 1, 'the reply');
  assert.ok(!seen.some((m) => m.type === 'typing'), 'a watcher is never told');
  assert.ok(!ada.session.view!.events.some((e) => JSON.stringify(e).includes('typing')), 'nothing in the log');
});
