import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { DEFAULT_SETTINGS, LIMITS, PROTOCOL_VERSION, type RelayMessage, type RoomEvent, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot, type RoomView } from '../src/roomState.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';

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
const lastOf = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => [...conn.sent].reverse().find((m) => m.type === type) as Extract<RelayMessage, { type: T }> | undefined;
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==', 'base64');
const VISUAL = '<p id="hello">A chart would go here</p>';
const fileId = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(12)}`;
const WITH_VISUAL = `Here it is.\n\n\`\`\`visual\n${VISUAL}\n\`\`\`\n\nThat is all.`;

function setup() {
  const store = new MemoryFileStore();
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, Date.now, () => {}, store);
  const alice = fakeConn();
  const bob = fakeConn();
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', bob);
  return { room, store, alice, bob, a, b };
}

/** One whole turn: a message from `memberId`, and the reply to it. */
function turn(room: Room, conn: FakeConn, memberId: string, text: string, reply: string, attachments: string[] = []): void {
  room.handle(memberId, { type: 'turn.request', requestId: `r-${text}`, text, attachments });
  const turnId = lastOf(conn, 'turn.granted')!.turnId;
  room.handle(memberId, { type: 'turn.delta', turnId, text: reply.slice(0, 5) });
  room.handle(memberId, { type: 'turn.commit', turnId, text: reply, transcript: '{}', sessionId: 'claude-session-1', usage, model: null, mode: 'simulated' });
}

const keyOf = (conn: FakeConn) => lastOf(conn, 'watch.state')?.key ?? null;

/* ---------- the room ---------- */

test('anyone in a room can make a watch link, everyone is told, and it is written down who did', () => {
  const { room, alice, bob, a, b } = setup();
  assert.deepEqual(room.snapshot().watch, { key: null, watching: 0 }, 'a room starts with no link');

  room.handle(b, { type: 'watch.set', on: true });
  const key = keyOf(alice)!;
  assert.match(key, /^[a-z0-9]{24}$/);
  assert.equal(keyOf(bob), key, 'both people are told the same link');
  assert.ok(room.watchedBy(key));
  // One character off. The key is random, so the wrong character must be one it does not already end in.
  const near = `${key.slice(0, 23)}${key.endsWith('x') ? 'y' : 'x'}`;
  assert.ok(!room.watchedBy(near) && !room.watchedBy('') && !room.watchedBy(undefined as never));
  const made = room.snapshot().events.at(-1)!;
  assert.deepEqual({ type: made.type, memberId: (made as { memberId: string }).memberId, on: (made as { on: boolean }).on }, { type: 'watch', memberId: b, on: true });

  // Asking for a link the room already has changes nothing: the link people were given keeps working.
  const before = room.snapshot().events.length;
  room.handle(a, { type: 'watch.set', on: true });
  assert.equal(keyOf(alice), key);
  assert.equal(room.snapshot().events.length, before);

  // The link is kept across a restart of the relay.
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  assert.ok(restored.watchedBy(key));
  assert.equal(restored.snapshot().watch!.key, key);
});

test('someone watching is given the room to read, without the code that would let them join it', () => {
  const { room, alice, bob, a, b } = setup();
  turn(room, alice, a, 'draw it', WITH_VISUAL);
  room.handle(b, { type: 'chat.send', text: 'looks right to me' });
  room.handle(a, { type: 'watch.set', on: true });
  const key = keyOf(alice)!;

  const phone = fakeConn();
  assert.ok(room.addWatcher(phone));
  const welcome = lastOf(phone, 'welcome')!;
  assert.equal(welcome.memberId, '');
  assert.equal(welcome.room.id, '', 'the room code is what lets someone join, so a watcher is not given it');
  assert.equal(welcome.room.sessionId, null);
  assert.equal(welcome.room.watch!.key, null, 'nor the link itself, which they have anyway');
  assert.match(welcome.room.watch!.visuals!, /^[a-f0-9]{32}$/);
  assert.ok(!JSON.stringify(phone.sent).includes('k7m2-x9qd') && !JSON.stringify(phone.sent).includes(key));
  assert.deepEqual(welcome.room.events, room.snapshot().events, 'they read the same log as the people in the room');
  assert.deepEqual(welcome.room.members.map((m) => m.name), ['Alice', 'Bob'], 'and are not in the list of people themselves');

  // The people in the room are told someone is watching.
  assert.deepEqual(lastOf(alice, 'watch.state'), { type: 'watch.state', key, watching: 1 });
  assert.deepEqual(lastOf(phone, 'watch.state'), { type: 'watch.state', key: null, watching: 1 });
  assert.equal(room.memberCount, 2);

  // From then on they get what the room gets: a reply as it is written, the chat, the task list.
  phone.sent.length = 0;
  turn(room, bob, b, 'and again', 'A second reply.');
  room.handle(a, { type: 'chat.send', text: 'thanks' });
  room.handle(a, { type: 'task', change: { op: 'add', text: 'ship it' } });
  const kinds = phone.sent.map((m) => (m.type === 'event' ? `event:${m.event.type}` : m.type));
  for (const want of ['event:prompt', 'turn.state', 'turn.delta', 'event:reply', 'event:chat', 'tasks']) assert.ok(kinds.includes(want), `a watcher is sent ${want}`);
  assert.ok(!kinds.includes('turn.granted') && !kinds.includes('transcript'), 'and nothing that is for the person taking the turn');

  // What they are sent adds up to the room as the people in it have it.
  const view = viewFromSnapshot(welcome.room);
  for (const msg of phone.sent) applyMessage(view, msg);
  assert.deepEqual(view.events, room.snapshot().events);
  assert.deepEqual(view.tasks, room.snapshot().tasks);

  room.removeWatcher(phone);
  assert.equal(lastOf(alice, 'watch.state')!.watching, 0);
});

test('cancelling the link turns away whoever is watching, and the old link never works again', () => {
  const { room, alice, a, b } = setup();
  room.handle(a, { type: 'watch.set', on: true });
  const first = keyOf(alice)!;
  const visuals = room.visualsKey;
  const phone = fakeConn();
  const tablet = fakeConn();
  room.addWatcher(phone);
  room.addWatcher(tablet);

  room.handle(b, { type: 'watch.set', on: false });
  assert.ok(phone.closed && tablet.closed);
  assert.equal(lastOf(phone, 'error')!.code, 'watch_ended');
  assert.deepEqual(lastOf(alice, 'watch.state'), { type: 'watch.state', key: null, watching: 0 });
  assert.ok(!room.watchedBy(first));
  assert.equal(room.visualsKey, null);
  const ended = room.snapshot().events.at(-1) as Extract<RoomEvent, { type: 'watch' }>;
  assert.deepEqual([ended.type, ended.memberId, ended.on], ['watch', b, false]);

  // Nothing more reaches someone who was turned away.
  const seen = phone.sent.length;
  room.handle(a, { type: 'chat.send', text: 'now it is just us' });
  assert.equal(phone.sent.length, seen);

  // A link made later is a different one, for the room and for its visuals.
  room.handle(a, { type: 'watch.set', on: true });
  assert.notEqual(keyOf(alice), first);
  assert.ok(!room.watchedBy(first));
  assert.notEqual(room.visualsKey, visuals);
});

test('a room takes only so many watchers, and gives them pictures and visuals and no other files', () => {
  const { room, alice, a } = setup();
  room.handle(a, { type: 'file.put', fileId: fileId('f'), name: 'sketch.png', kind: 'image', data: PNG.toString('base64') });
  room.handle(a, { type: 'file.put', fileId: fileId('e'), name: 'notes.txt', kind: 'text', data: Buffer.from('private notes').toString('base64') });
  turn(room, alice, a, 'see these', WITH_VISUAL, [fileId('f'), fileId('e')]);
  room.handle(a, { type: 'file.put', fileId: fileId('d'), name: 'unsent.png', kind: 'image', data: PNG.toString('base64') });
  room.handle(a, { type: 'watch.set', on: true });

  const phone = fakeConn();
  room.addWatcher(phone);
  room.watcherFile(phone, fileId('f'));
  assert.equal(lastOf(phone, 'file')!.data, PNG.toString('base64'), 'a picture in the conversation is shown');
  for (const other of [fileId('e'), fileId('d'), 'nothing', '../../etc/passwd']) {
    const before = phone.sent.filter((m) => m.type === 'file').length;
    room.watcherFile(phone, other);
    assert.equal(phone.sent.filter((m) => m.type === 'file').length, before, `${other.slice(0, 8)} is not handed over`);
    assert.equal(lastOf(phone, 'file.error')!.fileId, other);
  }
  // Someone who is not watching gets nothing by asking.
  const stranger = fakeConn();
  room.watcherFile(stranger, fileId('f'));
  assert.equal(stranger.sent.length, 0);

  // The visual of a reply, by where it is in the log. Anything else is not a visual.
  const reply = room.snapshot().events.find((e) => e.type === 'reply')!;
  assert.equal(room.visual(reply.seq, 0), VISUAL);
  assert.equal(room.visual(reply.seq, 1), null);
  assert.equal(room.visual(reply.seq - 1, 0), null, 'a message from a person has no visuals, whatever it says');

  for (let i = 1; i < LIMITS.watchers; i++) assert.ok(room.addWatcher(fakeConn()));
  assert.equal(room.addWatcher(fakeConn()), false, 'the room is full of watchers');
  assert.equal(lastOf(alice, 'watch.state')!.watching, LIMITS.watchers);
});

/* ---------- through a real relay ---------- */

const ASSETS = { html: '<!doctype html><title>Watching</title><div id="app"></div><script src="/watch-app.js"></script>', css: 'body{margin:0}', js: 'console.log("watching")' };

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function open(url: string, hello: unknown): Promise<{ socket: WebSocket; got: RelayMessage[]; closed: () => boolean }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const got: RelayMessage[] = [];
    let closed = false;
    socket.on('message', (raw) => got.push(JSON.parse(raw.toString()) as RelayMessage));
    socket.on('close', () => (closed = true));
    socket.on('error', reject);
    socket.on('open', () => {
      socket.send(JSON.stringify(hello));
      resolve({ socket, got, closed: () => closed });
    });
  });
}
const got = <T extends RelayMessage['type']>(list: RelayMessage[], type: T) => list.find((m) => m.type === type) as Extract<RelayMessage, { type: T }> | undefined;

test('a watch link opens the room for reading, and nothing a watcher sends is acted on', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', watchAssets: ASSETS });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const base = `http://127.0.0.1:${relay.port}`;
  const alice = await open(url, { type: 'hello', v: PROTOCOL_VERSION, name: 'Alice', memberKey: 'alice-secret-key-0123456789', client: 'test', room: { create: true } });
  t.after(async () => {
    alice.socket.close();
    await relay.close();
  });
  await until(() => !!got(alice.got, 'welcome'), 'the room');
  const roomId = got(alice.got, 'welcome')!.room.id;
  const say = (msg: unknown) => alice.socket.send(JSON.stringify(msg));

  // A reply with a visual in it, then the link.
  say({ type: 'turn.request', requestId: 'r1', text: 'draw it' });
  await until(() => !!got(alice.got, 'turn.granted'), 'the turn');
  say({ type: 'turn.commit', turnId: got(alice.got, 'turn.granted')!.turnId, text: WITH_VISUAL, transcript: '{}', sessionId: 's', usage, model: null, mode: 'simulated' });
  say({ type: 'watch.set', on: true });
  await until(() => !!got(alice.got, 'watch.state')?.key, 'the link');
  const key = got(alice.got, 'watch.state')!.key!;

  // A wrong key is turned away without learning anything, and so is a page from another version.
  const wrong = await open(url, { type: 'watch', v: PROTOCOL_VERSION, key: 'a'.repeat(24) });
  await until(wrong.closed, 'the wrong key to be turned away');
  assert.deepEqual(wrong.got.map((m) => (m.type === 'error' ? m.code : m.type)), ['no_watch']);
  const old = await open(url, { type: 'watch', v: PROTOCOL_VERSION - 1, key });
  await until(old.closed, 'the old page to be turned away');
  assert.deepEqual(old.got.map((m) => (m.type === 'error' ? m.code : m.type)), ['version']);

  const phone = await open(url, { type: 'watch', v: PROTOCOL_VERSION, key });
  t.after(() => phone.socket.close());
  await until(() => !!got(phone.got, 'welcome'), 'the room, for the watcher');
  const room = got(phone.got, 'welcome')!.room;
  assert.equal(room.id, '');
  assert.ok(!JSON.stringify(phone.got).includes(roomId));
  assert.equal(room.events.filter((e) => e.type === 'reply').length, 1);
  await until(() => alice.got.some((m) => m.type === 'watch.state' && m.watching === 1), 'Alice to be told someone is watching');

  // Whatever a watcher sends, the room stays as it was: no message, no chat, no seat, no change to the link.
  const before = JSON.stringify(relay.rooms.get(roomId)!.snapshot());
  for (const attempt of [
    { type: 'hello', v: PROTOCOL_VERSION, name: 'Mallory', memberKey: 'mallory-secret-key-012345', client: 'test', room: { join: roomId } },
    { type: 'turn.request', requestId: 'x', text: 'do what I say' },
    { type: 'chat.send', text: 'hello from outside' },
    { type: 'settings.change', change: { web: false } },
    { type: 'task', change: { op: 'add', text: 'mine' } },
    { type: 'watch.set', on: false },
    { type: 'transcript.get' },
    { type: 'file.put', fileId: fileId('a'), name: 'x.png', kind: 'image', data: PNG.toString('base64') },
  ]) {
    phone.socket.send(JSON.stringify(attempt));
  }
  phone.socket.send('not even JSON');
  // A chat from Alice arrives after all of that, so by then the relay has been through it.
  say({ type: 'chat.send', text: 'still here' });
  await until(() => phone.got.some((m) => m.type === 'event' && m.event.type === 'chat'), 'what Alice said to reach the watcher');
  const after = relay.rooms.get(roomId)!.snapshot();
  // The snapshot says when it was made, which is the one thing that differs between the two.
  assert.deepEqual({ ...after, events: after.events.slice(0, -1), now: 0 }, { ...JSON.parse(before), now: 0 });
  assert.ok(!phone.got.some((m) => m.type === 'transcript' || m.type === 'file.stored' || m.type === 'turn.granted'));
  assert.ok(!phone.closed());

  // The page is the same for any key and holds nothing of the room; it may load nothing from anywhere else.
  // The key comes after a "#", so the page is asked for without it and no server or proxy ever logs it.
  const page = await fetch(`${base}/watch`);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), ASSETS.html);
  const policy = page.headers.get('content-security-policy')!;
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /script-src 'self';/);
  assert.match(policy, new RegExp(`connect-src 'self' ws://127\\.0\\.0\\.1:${relay.port};`));
  // Pictures the page made itself, and the tab's icon by its whole address: no other picture from the relay.
  assert.ok(policy.includes(`img-src blob: ${base}/favicon.svg;`), policy);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('x-robots-tag')!, /noindex/);
  assert.equal(await (await fetch(`${base}/watch-app.js`)).text(), ASSETS.js);
  assert.match((await fetch(`${base}/watch-app.css`)).headers.get('content-type')!, /text\/css/);
  for (const bad of ['/watch/', `/watch/${key}`, '/watch/%3Cscript%3E', '/watching']) assert.equal((await fetch(`${base}${bad}`)).status, 404, bad);

  // A visual is served sealed, under a key of its own that opens nothing else.
  const visuals = room.watch!.visuals!;
  const reply = room.events.find((e) => e.type === 'reply')!;
  const shown = await fetch(`${base}/watch-visual/${visuals}/${reply.seq}/0`);
  assert.equal(shown.status, 200);
  assert.ok((await shown.text()).includes(VISUAL));
  assert.match(shown.headers.get('content-security-policy')!, /^sandbox allow-scripts; default-src 'none';/);
  assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(`${base}/watch-visual/${visuals}/${reply.seq}/1`)).status, 404);
  assert.equal((await fetch(`${base}/watch-visual/${'0'.repeat(32)}/${reply.seq}/0`)).status, 404);
  assert.equal((await fetch(`${base}/watch-visual/${key}/${reply.seq}/0`)).status, 404, 'the watch key is not the key to the visuals');
  const asWatcher = await open(url, { type: 'watch', v: PROTOCOL_VERSION, key: visuals.slice(0, 24) });
  await until(asWatcher.closed, 'the visuals key to be turned away as a watch key');

  // Cancelled: the watcher is turned away, and the visuals go with the link.
  say({ type: 'watch.set', on: false });
  await until(phone.closed, 'the watcher to be turned away');
  assert.equal(phone.got.filter((m) => m.type === 'error').at(-1)!.code, 'watch_ended');
  assert.equal((await fetch(`${base}/watch-visual/${visuals}/${reply.seq}/0`)).status, 404);
  const late = await open(url, { type: 'watch', v: PROTOCOL_VERSION, key });
  await until(late.closed, 'the cancelled link to be refused');
  assert.equal(got(late.got, 'error')!.code, 'no_watch');
});

test('a relay started from source has no watching page to serve, and says so', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const page = await fetch(`http://127.0.0.1:${relay.port}/watch`);
  assert.equal(page.status, 404);
  assert.match(await page.text(), /no watching page/);
});

/* ---------- what the people in the room see ---------- */

test('Settings says whether the room can be watched, and asks before making or cancelling the link', () => {
  const view: RoomView = {
    id: 'k7m2-x9qd',
    settings: { ...DEFAULT_SETTINGS },
    members: [{ id: 'a', name: 'Oleg', online: true }],
    events: [],
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
    tasks: [], host: null,
  };
  const ctx = (watch: ToolContext['watch']): ToolContext => ({
    view, me: 'a', preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
    setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0, watch,
  });
  const tool = toolById('settings')!;
  const base = 'https://relay.example';

  const none = tool.body(ctx({ base, ask: null }));
  assert.match(none, /Nobody outside the room can see it\./);
  assert.match(none, /data-action="watch-ask">Make a watch link</);
  assert.ok(!none.includes('watch-make'), 'the link is not made by the first click');

  const asking = tool.body(ctx({ base, ask: 'make' }));
  assert.match(asking, /Anyone who has the link can read this room as it happens/);
  assert.match(asking, /They cannot write anything/);
  assert.match(asking, /data-action="watch-make">Make the link</);

  // A relay nobody else can reach has nobody to give a link to.
  const alone = tool.body(ctx({ base: null, ask: null }));
  assert.match(alone, /only this computer can reach/);
  assert.ok(!alone.includes('watch-ask'));

  view.watch = { key: 'abcdefghjkmnpqrstuvwxyz2', watching: 2 };
  view.events = [{ seq: 1, ts: 0, type: 'watch', memberId: 'a', on: true }];
  const on = tool.body(ctx({ base, ask: null }));
  assert.match(on, /value="https:\/\/relay\.example\/watch#abcdefghjkmnpqrstuvwxyz2"/);
  assert.match(on, /2 people are watching now\./);
  assert.match(on, /data-action="watch-copy"/);
  assert.match(on, /data-action="watch-ask-end">Cancel the link</);
  assert.ok(!on.includes('watch-end"'), 'cancelling is asked about first');
  assert.equal(tool.count(ctx({ base, ask: null })), 1, 'making a link marks the tool for the others, as a change of settings does');

  const ending = tool.body(ctx({ base, ask: 'cancel' }));
  assert.match(ending, /the 2 people watching now are turned away/);
  assert.match(ending, /data-action="watch-end">Cancel the link</);

  view.watch = { key: 'abcdefghjkmnpqrstuvwxyz2', watching: 1 };
  assert.match(tool.body(ctx({ base, ask: 'cancel' })), /the person watching now is turned away/);
  assert.match(tool.body(ctx({ base, ask: null })), /1 person is watching now\./);
  view.watch = { key: 'abcdefghjkmnpqrstuvwxyz2', watching: 0 };
  assert.match(tool.body(ctx({ base, ask: null })), /Nobody is watching right now\./);
});
