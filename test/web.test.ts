import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import type { UiCommand, UiMessage } from '../src/client/app.ts';
import { ClaudeCodeRunner } from '../src/client/runners/claudeCode.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { DEFAULT_SETTINGS, PROTOCOL_VERSION, type RelayMessage, type RoomEvent, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn } from '../src/relay/room.ts';
import { PASSWORD_NEEDED, PASSWORD_WRONG, sameSite, startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot, type RoomView } from '../src/roomState.ts';
import { KEYS, type KeptStore } from '../src/ui/kept.ts';
import { lineUpHtml } from '../src/ui/queue.ts';
import { newChangesState, toolById, toolsFor, type ToolContext } from '../src/ui/tools.ts';
import { BrowserSeat, NEEDS_APP, codeFromHash, fromBase64, toBase64, type SeatSocket } from '../src/web/seat.ts';

/*
  A seat in a browser, with nothing installed: the seat itself is run here as the page runs it, with a socket and a
  store of the test's own, against a real relay, and the host is an app on the stand-in for Claude Code.
*/

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.mjs');
if (process.platform !== 'win32') chmodSync(fake, 0o755);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==', 'base64');
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };
const ASSETS = { html: '<!doctype html><title>Room</title><div id="app"></div><script src="/room-app.js"></script>', css: 'body{margin:0}', js: 'console.log("seat")' };
const WATCH = { html: '<!doctype html><title>Watching</title><div id="app"></div><script src="/watch-app.js"></script>', css: 'body{margin:0}', js: 'console.log("watching")' };
const WITH_VISUAL = 'Here it is.\n\n```visual\n<p id="hello">A chart would go here</p>\n```\n\nThat is all.';

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The browser's storage, as far as a page sees it. */
class MemoryStore implements KeptStore {
  map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/**
 * A seat in a browser, with the room as its page would have it: a copy made from what the seat tells the page. Every
 * message from the relay is kept too, to see that nothing meant for a computer that runs turns ever reaches it.
 */
function browser(url: string, opts: { store?: KeptStore | null; invited?: string | null; asks?: () => Promise<boolean | null> } = {}) {
  const messages: UiMessage[] = [];
  const fromRelay: RelayMessage[] = [];
  const toRelay: Record<string, unknown>[] = [];
  const sockets: WebSocket[] = [];
  const urls: { type: string; size: number }[] = [];
  const store = opts.store === undefined ? new MemoryStore() : opts.store;
  const page = { view: null as RoomView | null, me: null as string | null };
  const seat = new BrowserSeat({
    relayUrl: url,
    base: 'http://relay.test',
    store,
    socket: (address) => {
      const socket = new WebSocket(address);
      sockets.push(socket);
      socket.on('message', (raw) => fromRelay.push(JSON.parse(raw.toString()) as RelayMessage));
      const send = socket.send.bind(socket);
      socket.send = ((data: string) => (toRelay.push(JSON.parse(data) as Record<string, unknown>), send(data))) as typeof socket.send;
      return socket as unknown as SeatSocket;
    },
    asksPassword: opts.asks ?? (async () => false),
    invited: opts.invited ?? null,
    random: (bytes) => webcrypto.getRandomValues(bytes),
    objectUrl: (bytes, type) => {
      urls.push({ type, size: bytes.length });
      return `blob:http://relay.test/${urls.length}`;
    },
    retryMs: () => 30,
    reload: () => false,
  });
  seat.connect({
    open: () => seat.send({ type: 'ui.hello' }),
    message: (msg) => {
      messages.push(msg);
      if (msg.type === 'local.init') {
        page.view = msg.room ? viewFromSnapshot(msg.room.snapshot) : null;
        page.me = msg.room?.memberId ?? null;
      } else if (msg.type === 'welcome') {
        page.view = viewFromSnapshot(msg.room);
        page.me = msg.memberId;
      } else if (msg.type === 'local.left') {
        page.view = null;
        page.me = null;
      } else if (page.view && !msg.type.startsWith('local.')) {
        applyMessage(page.view, msg as RelayMessage);
      }
    },
    close: () => {},
  });
  const say = (cmd: UiCommand) => seat.send(cmd);
  const of = <T extends UiMessage['type']>(type: T) => messages.filter((m) => m.type === type) as Extract<UiMessage, { type: T }>[];
  const events = <T extends RoomEvent['type']>(type: T) => (page.view?.events.filter((e) => e.type === type) ?? []) as Extract<RoomEvent, { type: T }>[];
  const lastSocket = () => sockets.at(-1)!;
  return { seat, messages, fromRelay, toRelay, page, say, of, events, store, urls, lastSocket, close: () => (seat.send({ type: 'ui.leave' }), sockets.forEach((s) => s.terminate())) };
}
type Browser = ReturnType<typeof browser>;
const errors = (b: Browser) => b.of('local.error').map((m) => m.message);
const inRoom = (b: Browser) => until(() => b.page.view !== null && b.page.me !== null, 'the page to be in the room');

/** Everyone in a test uses the stand-in for Claude Code, sharing one folder for its sessions. */
function claude(root: string, auth?: string): ClaudeCodeRunner {
  process.env.FAKE_CLAUDE_PROJECTS = join(root, 'claude-projects');
  process.env.FAKE_CLAUDE_MODE = 'ok';
  delete process.env.FAKE_CLAUDE_DELAY_MS;
  delete process.env.FAKE_CLAUDE_NO_UUIDS;
  delete process.env.FAKE_CLAUDE_TEXT_ONLY;
  delete process.env.FAKE_CLAUDE_KEYED;
  if (auth) process.env.FAKE_CLAUDE_AUTH = auth;
  else delete process.env.FAKE_CLAUDE_AUTH;
  return new ClaudeCodeRunner({ dataDir: mkdtempSync(join(root, 'data-')), claudePath: fake });
}

/** Someone with the app. With `host`, an app that hosts the room it makes or joins. */
function app(url: string, name: string, target: { create: true; password?: string } | { join: string }, runner: TurnRunner, host?: { limitUsd: number | null }) {
  const messages: SessionMessage[] = [];
  const session = new RoomSession({ relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m), ...(host ? { host } : {}) });
  return { session, messages };
}

/* ---------- through the relay, with a host on the stand-in for Claude Code ---------- */

test('a seat in a browser joins a hosted room, sends, and its message runs on the host, never on the browser', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mp-web-host-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const boat = app(url, 'Boat', { create: true }, claude(root, 'api_key'), { limitUsd: null });
  const room = await boat.session.start();
  const sam = browser(url);
  t.after(async () => {
    sam.close();
    boat.session.close();
    delete process.env.FAKE_CLAUDE_AUTH;
    await relay.close();
  });
  await until(() => boat.session.view!.host?.memberId === boat.session.memberId && !boat.session.view!.host?.away, 'the host');

  sam.say({ type: 'ui.join', code: room.code!.toUpperCase().replace(/-/g, ' '), name: '  Sam  ' });
  await inRoom(sam);
  const init = sam.of('local.init').at(-1)!;
  assert.equal(init.browser?.storage, true);
  assert.equal(init.inviteBase, 'http://relay.test', 'invitations and watch links start with the relay the page came from');
  assert.equal(init.runner.ready, false, 'nothing here can run a turn');
  const welcome = sam.fromRelay.find((m) => m.type === 'welcome')!;
  assert.match(welcome.type === 'welcome' ? welcome.room.visuals! : '', /^[a-f0-9]{32}$/, 'the page is given a key for visuals of its own');
  assert.equal(boat.session.view!.members.find((m) => m.name === 'Sam')!.browser, true, 'the room knows Sam is in a browser');
  assert.equal(boat.session.view!.members.find((m) => m.name === 'Boat')!.browser, undefined);
  assert.equal(sam.seat.visualUrl(4, 0), `/room-visual/${welcome.type === 'welcome' ? welcome.room.visuals : ''}/4/0`);

  sam.say({ type: 'ui.send', text: 'what is the plan?' });
  await until(() => sam.events('reply').length === 1, 'the reply');
  const reply = sam.events('reply')[0]!;
  assert.deepEqual([reply.memberId, reply.host], [sam.page.me, boat.session.memberId], "it is Sam's question, run by the host");
  assert.match(reply.text, /what is the plan\?/, 'and the stand-in for Claude Code answered it');
  assert.ok(sam.of('local.pending').length === 1 && sam.of('local.taken').length === 1, 'the page was told it was sent, then that the host took it');
  assert.ok(!sam.fromRelay.some((m) => m.type === 'turn.granted' || m.type === 'turn.steer' || m.type === 'transcript'), 'nothing meant for a computer that runs turns reached the browser');

  // A browser never hosts, at the page or at the relay, and the parts that need a computer of one's own say so.
  sam.say({ type: 'ui.host', on: true, limitUsd: 5 });
  assert.match(errors(sam).at(-1)!, /A page in a browser cannot host/);
  for (const cmd of [{ type: 'ui.preview', on: true }, { type: 'ui.shell', command: 'ls' }, { type: 'ui.pickup' }, { type: 'ui.hostAuth.start' }, { type: 'ui.queue.take', requestId: 'x' }] as UiCommand[]) {
    sam.say(cmd);
    assert.equal(errors(sam).at(-1), NEEDS_APP, cmd.type);
  }
  const raw = sam.lastSocket();
  raw.send(JSON.stringify({ type: 'host.set', on: true, limitUsd: 1 }));
  await until(() => sam.fromRelay.some((m) => m.type === 'error' && m.code === 'host_browser'), 'the relay to refuse');
  assert.equal(boat.session.view!.host!.memberId, boat.session.memberId);
});

test('with no host, a message from a browser waits for one, lets the rest of the line run past, and outlasts its page', () => {
  const conn = (): Conn & { sent: RelayMessage[] } => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
  const all = <T extends RelayMessage['type']>(c: { sent: RelayMessage[] }, type: T) => c.sent.filter((m) => m.type === type) as Extract<RelayMessage, { type: T }>[];
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => 1_000_000, () => {}, new MemoryFileStore());
  const [ana, sam, lee] = [conn(), conn(), conn()];
  const a = room.join('key-ana', 'Ana', ana);
  const s = room.join('key-sam', 'Sam', sam, true);
  const l = room.join('key-lee', 'Lee', lee, true);
  assert.deepEqual(room.snapshot().members.map((m) => [m.name, m.browser ?? false]), [['Ana', false], ['Sam', true], ['Lee', true]]);
  assert.equal(all(sam, 'welcome')[0]!.room.visuals, createHash('sha256').update('seat-visuals:key-sam').digest('hex').slice(0, 32));
  assert.equal(all(ana, 'welcome')[0]!.room.visuals, undefined, 'the app is given no key for visuals: it serves them itself');

  room.handle(s, { type: 'turn.request', requestId: 'r-sam', text: 'from the browser' });
  assert.equal(room.snapshot().turn, null, 'nothing can run it');
  assert.equal(all(sam, 'turn.granted').length, 0);
  room.handle(a, { type: 'turn.request', requestId: 'r-ana', text: 'from the app' });
  assert.deepEqual([room.snapshot().turn?.memberId, all(ana, 'turn.granted').length], [a, 1], "Ana's runs on her own computer, past Sam's");
  assert.deepEqual(room.snapshot().queue.map((q) => q.requestId), ['r-sam'], "Sam's keeps its place");
  room.handle(a, { type: 'turn.commit', turnId: all(ana, 'turn.granted')[0]!.turnId, text: 'Done.', transcript: '{}', sessionId: 's', usage, model: null, mode: 'simulated' });
  assert.deepEqual(room.snapshot().queue.map((q) => q.requestId), ['r-sam'], 'and still waits when the turn is free');

  // Sam closes the page. Without a host a message from an app would go with its sender; one from a browser needed nothing from it.
  room.disconnect(s, sam);
  room.handle(l, { type: 'turn.request', requestId: 'r-lee', text: 'me too' });
  room.handle(l, { type: 'queue.plus', requestId: 'r-sam', on: true });
  assert.deepEqual(room.snapshot().queue.map((q) => q.requestId), ['r-sam', 'r-lee']);
  // A relay that restarts keeps it, and who was in a browser.
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())), () => 1_000_000);
  assert.deepEqual(restored.snapshot().queue.map((q) => [q.requestId, q.plus]), [['r-sam', [l]], ['r-lee', []]]);
  assert.deepEqual(restored.snapshot().members.map((m) => m.browser ?? false), [false, true, true]);
  const sam2 = conn();
  restored.join('key-sam', 'Sam', sam2, true);
  assert.equal(all(sam2, 'welcome')[0]!.room.visuals, all(sam, 'welcome')[0]!.room.visuals, 'the key for visuals is the seat\'s own, the same each time');

  // A browser cannot host. A host that comes runs what waited, in its order, for whoever asked.
  assert.throws(() => restored.handle(s, { type: 'host.set', on: true }), (err) => err instanceof RelayError && err.code === 'host_browser');
  const boat = conn();
  const h = restored.join('key-boat', 'Boat', boat);
  restored.handle(h, { type: 'host.set', on: true, limitUsd: null });
  const grant = all(boat, 'turn.granted')[0]!;
  assert.deepEqual([grant.requestId, grant.for], ['r-sam', s]);
  assert.deepEqual(all(sam2, 'turn.taken').map((m) => m.requestId), ['r-sam']);
  // The host goes, put back by Sam, as anyone in the room may: Lee's message waits again, for the next host.
  restored.handle(s, { type: 'host.set', on: false });
  assert.deepEqual(restored.snapshot().queue.map((q) => q.requestId), ['r-lee']);
  restored.handle(h, { type: 'turn.commit', turnId: grant.turnId, text: 'For Sam.', transcript: '{}', sessionId: 's', usage, model: null, mode: 'simulated' });
  assert.deepEqual([restored.snapshot().turn, restored.snapshot().queue.map((q) => q.requestId)], [null, ['r-lee']]);

  // Removed, a browser seat's key for visuals goes with it.
  const key = all(lee, 'welcome')[0]!.room.visuals!;
  assert.ok(restored.seatVisuals(key));
  restored.join('key-ana', 'Ana', conn());
  restored.handle(a, { type: 'member.remove', memberId: l });
  assert.ok(!restored.seatVisuals(key));
  assert.deepEqual(restored.snapshot().queue, []);
});

test('someone with the app can send a message that waits for a host from their own computer, as their own', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const cy = app(url, 'Cy', { create: true }, new SimulatedRunner({ dataDir: mkdtempSync(join(tmpdir(), 'mp-web-cy-')), wordDelayMs: 1 }));
  const room = await cy.session.start();
  const sam = browser(url);
  t.after(async () => {
    sam.close();
    cy.session.close();
    await relay.close();
  });
  sam.say({ type: 'ui.join', code: room.code!, name: 'Sam' });
  await inRoom(sam);
  sam.say({ type: 'ui.send', text: 'what is the capital of Peru?' });
  await until(() => cy.session.view!.queue.length === 1, 'Sam\'s message in line');
  const waiting = cy.session.view!.queue[0]!;
  assert.equal(sam.page.view!.queue[0]!.memberId, sam.page.me);
  assert.equal(cy.session.view!.turn, null, 'it waits for a host');

  // The relay refuses a take from the browser itself, and of a message that does not wait for a host.
  sam.lastSocket().send(JSON.stringify({ type: 'queue.take', requestId: waiting.requestId }));
  await until(() => sam.fromRelay.some((m) => m.type === 'error' && m.code === 'take_browser'), 'the browser to be refused');

  cy.session.takeQueued(waiting.requestId);
  await until(() => sam.events('reply').length === 1, 'the reply');
  const taken = sam.events('taken')[0]!;
  assert.deepEqual([taken.memberId, taken.from], [cy.session.memberId, sam.page.me]);
  const prompt = sam.events('prompt')[0]!;
  assert.deepEqual([prompt.memberId, prompt.text], [cy.session.memberId, 'what is the capital of Peru?'], "it is Cy's own message now, in Sam's words");
  const reply = sam.events('reply')[0]!;
  assert.deepEqual([reply.memberId, reply.host], [cy.session.memberId, undefined], "and ran on Cy's own computer and account");
  assert.match(reply.text, /Simulated reply to Cy/);
  assert.ok(sam.of('local.taken').length === 1, "Sam's page no longer holds it as waiting");

  // Someone with a message of their own running or waiting cannot take one too: each person has one at a time.
  cy.session.sendPrompt('linger here a while');
  await until(() => cy.session.view!.turn?.memberId === cy.session.memberId, "Cy's turn");
  sam.say({ type: 'ui.send', text: 'and another' });
  await until(() => cy.session.view!.queue.length === 1, "Sam's second message in line");
  const sams = cy.session.view!.queue[0]!;
  cy.session.takeQueued(sams.requestId);
  await until(() => cy.messages.some((m) => m.type === 'local.error' && /already have a message running/.test(m.message)), 'Cy to be told he is busy');
  cy.session.cancel();
  await until(() => cy.session.view!.turn === null, "Cy's turn to stop");
  assert.deepEqual(cy.session.view!.queue.map((q) => [q.requestId, q.memberId]), [[sams.requestId, sam.page.me]], "Sam's is still Sam's, and waits");
});

test('the relay lets only someone with the app take a message, only one sent from a browser, only with no host, and one at a time', () => {
  const conn = (): Conn => ({ send() {}, close() {} });
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => 1_000_000, () => {}, new MemoryFileStore());
  const a = room.join('key-ana', 'Ana', conn());
  const b = room.join('key-bob', 'Bob', conn());
  const s = room.join('key-sam', 'Sam', conn(), true);
  const l = room.join('key-lee', 'Lee', conn(), true);
  const code = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      return err instanceof RelayError ? err.code : 'other';
    }
    return 'none';
  };
  room.handle(a, { type: 'turn.request', requestId: 'r-ana', text: 'running' });
  room.handle(b, { type: 'turn.request', requestId: 'r-bob', text: 'from an app' });
  room.handle(s, { type: 'turn.request', requestId: 'r-sam', text: 'from a browser' });
  room.handle(l, { type: 'queue.plus', requestId: 'r-sam', on: true });
  assert.equal(code(() => room.handle(l, { type: 'queue.take', requestId: 'r-sam' })), 'take_browser');
  assert.equal(code(() => room.handle(a, { type: 'queue.take', requestId: 'r-bob' })), 'take_not_waiting');
  assert.equal(code(() => room.handle(a, { type: 'queue.take', requestId: 'r-sam' })), 'take_busy');
  assert.equal(code(() => room.handle(b, { type: 'queue.take', requestId: 'r-sam' })), 'take_busy', 'Bob has one waiting');
  assert.equal(code(() => room.handle(b, { type: 'queue.take', requestId: 'nothing' })), 'not_waiting');
  room.handle(b, { type: 'turn.cancel', requestId: 'r-bob' });
  room.handle(b, { type: 'queue.plus', requestId: 'r-sam', on: true });
  assert.equal(code(() => room.handle(b, { type: 'queue.take', requestId: 'r-sam' })), 'none');
  const entry = room.snapshot().queue[0]!;
  assert.deepEqual([entry.requestId, entry.memberId, entry.text, entry.plus], ['r-sam', b, 'from a browser', [l]], "it is Bob's now, in Sam's words, with Lee's +1 and without his own");
  const taken = room.snapshot().events.at(-1)!;
  assert.deepEqual([taken.type, (taken as { memberId: string }).memberId, (taken as { from: string }).from], ['taken', b, s]);
  room.handle(s, { type: 'turn.request', requestId: 'r-sam2', text: 'again' });
  const h = room.join('key-boat', 'Boat', conn());
  room.handle(h, { type: 'host.set', on: true });
  assert.equal(code(() => room.handle(a, { type: 'queue.take', requestId: 'r-sam2' })), 'take_hosted');
});

test('from a browser: line up, edit, +1, withdraw, steer one\'s own turn on the host, talk in the room chat, attach files', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mp-web-line-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const boat = app(url, 'Boat', { create: true }, claude(root, 'api_key'), { limitUsd: null });
  const room = await boat.session.start();
  const sam = browser(url);
  const lee = browser(url);
  t.after(async () => {
    sam.close();
    lee.close();
    boat.session.close();
    delete process.env.FAKE_CLAUDE_AUTH;
    await relay.close();
  });
  await until(() => !!boat.session.view!.host && !boat.session.view!.host.away, 'the host');
  sam.say({ type: 'ui.join', code: room.code!, name: 'Sam' });
  lee.say({ type: 'ui.join', code: room.code!, name: 'Lee' });
  await inRoom(sam);
  await inRoom(lee);

  // Sam's message holds its turn until he adds to it.
  sam.say({ type: 'ui.send', text: 'wait for a steer, then answer' });
  await until(() => sam.page.view!.turn?.memberId === sam.page.me, "Sam's turn on the host");
  assert.equal(sam.page.view!.turn!.runnerId, boat.session.memberId);

  // Lee lines up behind it, changes the words, and Sam gives it a +1.
  lee.say({ type: 'ui.send', text: 'and then the weather' });
  await until(() => lee.page.view!.queue.length === 1, "Lee's message in line");
  const leeAsked = lee.page.view!.queue[0]!.requestId;
  lee.say({ type: 'ui.queue.edit', requestId: leeAsked, text: 'and then the weather in Lima' });
  await until(() => lee.of('local.edit').some((m) => m.ok), 'the change to be taken');
  assert.deepEqual([sam.page.view!.queue[0]!.text, typeof sam.page.view!.queue[0]!.edited], ['and then the weather in Lima', 'number']);
  sam.say({ type: 'ui.queue.plus', requestId: leeAsked, on: true });
  await until(() => lee.page.view!.queue[0]?.plus.includes(sam.page.me!) === true, 'the +1');
  // Lee withdraws it, and the words come back to the box.
  lee.say({ type: 'ui.withdraw', requestId: leeAsked });
  await until(() => lee.page.view!.queue.length === 0, 'the line to empty');
  assert.deepEqual(lee.of('local.dropped').map((m) => [m.text, m.reason]), [['and then the weather in Lima', 'Withdrawn.']]);

  // Lee sends again, with a picture and a text file, which the browser sends to the relay ahead of the message.
  const picture = await lee.seat.attach(new Blob([PNG]), 'dot.png');
  const notes = await lee.seat.attach(new Blob(['the plan, in brief']), '../notes.md');
  assert.deepEqual([picture.kind, notes.kind, notes.name], ['image', 'text', 'notes.md'], 'what a file is comes from its bytes, and its name is tidied');
  await assert.rejects(lee.seat.attach(new Blob([new Uint8Array([0, 1, 2, 0, 255])]), 'thing.bin'), /cannot be attached here because Claude can only be shown images, PDFs and text files/);
  lee.say({ type: 'ui.send', text: 'what do you make of these?', attachments: [picture.id, notes.id] });
  await until(() => lee.page.view!.queue.length === 1, "Lee's message with its files in line");
  assert.deepEqual(lee.page.view!.queue[0]!.attachments!.map((f) => [f.name, f.kind]), [['dot.png', 'image'], ['notes.md', 'text']]);
  // A file the page sent itself is shown from what it holds; the others ask the relay for it over their connection.
  assert.match(lee.seat.fileUrl(picture.id), /^blob:/);
  assert.equal(sam.seat.fileUrl(picture.id), '', 'not here yet, so the page draws it without an address');
  assert.match(await sam.seat.show(picture.id), /^blob:/);
  assert.match(await sam.seat.show(notes.id), /^blob:/);
  assert.deepEqual(sam.urls, [{ type: 'image/png', size: PNG.length }, { type: 'application/octet-stream', size: 18 }], 'only a real picture is given a picture\'s type');

  // Room chat, which calls nobody.
  sam.say({ type: 'ui.chat', text: 'hello from the bus' });
  await until(() => lee.page.view!.events.some((e) => e.type === 'chat' && e.text === 'hello from the bus'), 'the chat');

  // Sam steers his own turn on the host. Lee cannot.
  lee.say({ type: 'ui.steer', text: 'from Lee' });
  assert.match(lee.of('local.dropped').at(-1)!.reason, /only while your own is running/);
  for (let i = 0; i < 100 && !sam.events('steer').length; i++) {
    const before = sam.of('local.dropped').length;
    sam.say({ type: 'ui.steer', text: 'keep it short' });
    await until(() => sam.events('steer').length > 0 || sam.of('local.dropped').length > before, 'an answer to the steer');
    if (!sam.events('steer').length) await new Promise((r) => setTimeout(r, 50));
  }
  await until(() => sam.events('reply').length >= 1, "Sam's reply");
  assert.match(sam.events('reply')[0]!.text, /took in: \[Sam\] \(added while you were working\): keep it short$/);
  await until(() => sam.events('reply').length === 2, "Lee's reply");
  const leeReply = sam.events('reply')[1]!;
  assert.equal(leeReply.memberId, lee.page.me);
  assert.match(leeReply.text, /saw image image\/png \d+ bytes/, 'the host fetched the picture and Claude saw it');
});

test('a seat comes back to itself after the connection drops, and from the key the browser kept; a lost key is a new seat', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const store = new MemoryStore();
  const sam = browser(url, { store });
  t.after(async () => {
    sam.close();
    await relay.close();
  });
  sam.say({ type: 'ui.create', name: 'Sam' });
  await inRoom(sam);
  const me = sam.page.me!;
  const code = sam.page.view!.code!;
  const kept = JSON.parse(store.getItem(KEYS.seats)!) as { name: string; rooms: Record<string, { key: string; code: string }> };
  assert.equal(kept.name, 'Sam');
  assert.deepEqual(Object.keys(kept.rooms), [sam.page.view!.id]);
  assert.match(kept.rooms[sam.page.view!.id]!.key, /^[0-9a-f]{48}$/);
  sam.say({ type: 'ui.send', text: 'waiting for a host' });
  await until(() => sam.page.view!.queue.length === 1, 'the message in line');

  // The connection drops. The page says so, the seat comes back by itself, as the same person, and the message waited.
  sam.lastSocket().terminate();
  await until(() => sam.of('local.status').some((m) => m.status === 'offline'), 'the page to be told');
  await until(() => sam.of('welcome').length === 1 && sam.of('local.status').at(-1)!.status === 'online', 'the seat to come back');
  assert.equal(sam.page.me, me);
  assert.deepEqual(sam.page.view!.queue.map((q) => q.memberId), [me]);
  assert.equal(relay.rooms.get(sam.page.view!.id)!.memberCount, 1);
  assert.equal(sam.of('local.dropped').length, 0, 'nothing was lost');

  // The page is loaded again, from the room's address: the browser kept the key, so it is the same seat.
  sam.close();
  const again = browser(url, { store, invited: codeFromHash(`#${code}`) });
  t.after(() => again.close());
  await inRoom(again);
  assert.equal(again.page.me, me, 'the same seat');
  assert.deepEqual(again.page.view!.queue.map((q) => q.memberId), [me], 'with the message still in line');
  // Withdrawn from this page, which did not send it: the words still come back to the box.
  again.say({ type: 'ui.withdraw', requestId: again.page.view!.queue[0]!.requestId });
  await until(() => again.of('local.dropped').length === 1, 'the words back');
  assert.equal(again.of('local.dropped')[0]!.text, 'waiting for a host');

  // Another browser, or one whose saved data was cleared, has no key: it joins as someone new.
  const elsewhere = browser(url);
  t.after(() => elsewhere.close());
  elsewhere.say({ type: 'ui.join', code, name: 'Sam' });
  await inRoom(elsewhere);
  assert.notEqual(elsewhere.page.me, me);
  assert.equal(elsewhere.page.view!.members.filter((m) => m.name === 'Sam').length, 2);
  // A browser that keeps nothing says so, and still works for as long as the page is open.
  const forgetful = browser(url, { store: null });
  t.after(() => forgetful.close());
  await until(() => forgetful.of('local.init').length > 0, 'the start page');
  assert.equal(forgetful.of('local.init')[0]!.browser?.storage, false);
  forgetful.say({ type: 'ui.join', code, name: 'Lin' });
  await inRoom(forgetful);
  // The same seat in a second window: the first is told, and stops, as the app is.
  const twin = browser(url, { store, invited: code });
  t.after(() => twin.close());
  await inRoom(twin);
  await until(() => again.of('local.error').some((m) => /another window/.test(m.message)), 'the first window to be told');
  // Leaving forgets nothing; forgetting the room gives the seat up.
  twin.say({ type: 'ui.leave' });
  await until(() => twin.page.view === null, 'the start page');
  assert.deepEqual(twin.of('local.init').at(-1)!.rooms.map((r) => r.code), [code]);
  twin.say({ type: 'ui.forget', codes: [code] });
  assert.deepEqual(twin.of('local.init').at(-1)!.rooms, []);
  assert.deepEqual((JSON.parse(store.getItem(KEYS.seats)!) as { rooms: object }).rooms, {});
});

test('making a room from a browser follows the same rule as the app: the relay\'s password when it has one, and kept nowhere', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: 'tide pool lantern' });
  const base = `http://127.0.0.1:${relay.port}`;
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const asks = () =>
    fetch(`${base}/app/version`)
      .then((r) => r.json() as Promise<{ makeRoomPassword?: boolean }>)
      .then((said) => said.makeRoomPassword === true);
  const store = new MemoryStore();
  const sam = browser(url, { store, asks });
  t.after(async () => {
    sam.close();
    await relay.close();
  });
  await until(() => sam.of('local.init').some((m) => m.relayPassword === 'needed'), 'the page to ask for the password');

  sam.say({ type: 'ui.create', name: 'Sam' });
  await until(() => errors(sam).length === 1, 'the refusal');
  assert.deepEqual(sam.of('local.error').map((m) => [m.message, m.form, m.field]), [[PASSWORD_NEEDED, 'create', 'password']]);
  sam.say({ type: 'ui.create', name: 'Sam', password: 'tide pool' });
  await until(() => errors(sam).length === 2, 'the second refusal');
  assert.deepEqual([sam.of('local.error')[1]!.message, sam.of('local.error')[1]!.field], [PASSWORD_WRONG, 'password']);
  sam.say({ type: 'ui.create', name: 'Sam', password: 'tide pool lantern', model: 'claude-sonnet-5-5', effort: 'high', web: false });
  await inRoom(sam);
  assert.deepEqual([sam.page.view!.settings.model, sam.page.view!.settings.effort, sam.page.view!.settings.web], ['claude-sonnet-5-5', 'high', false]);
  assert.equal(sam.page.view!.host, null, 'a room made from a browser has no host');
  assert.ok(![...store.map.values()].some((v) => v.includes('tide pool')), 'the password is kept nowhere in the browser');
  // Coming back after the connection dropped is joining, by the room's id, with no password.
  sam.lastSocket().terminate();
  await until(() => sam.of('welcome').length === 1, 'the seat to come back');
  const hellos = sam.toRelay.filter((m) => m.type === 'hello');
  assert.deepEqual(hellos.map((h) => [JSON.stringify(h.room).includes('password'), h.browser]), [[false, true], [true, true], [true, true], [false, true]]);
  assert.deepEqual(hellos.at(-1)!.room, { join: sam.page.view!.id });
  // Joining needs only the code, as for the app.
  const lee = browser(url, { asks });
  t.after(() => lee.close());
  lee.say({ type: 'ui.join', code: sam.page.view!.code!, name: 'Lee' });
  await inRoom(lee);
  assert.ok(!lee.toRelay.some((m) => JSON.stringify(m).includes('password')));

  // A relay with no password: anyone may make a room, from a browser as from the app.
  const open = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => open.close());
  const ana = browser(`ws://127.0.0.1:${open.port}/ws`, { asks: () => fetch(`http://127.0.0.1:${open.port}/app/version`).then((r) => r.json() as Promise<{ makeRoomPassword?: boolean }>).then((s) => s.makeRoomPassword === true) });
  t.after(() => ana.close());
  await until(() => ana.of('local.init').length > 0, 'the start page');
  assert.equal(ana.of('local.init').at(-1)!.relayPassword, 'none');
  ana.say({ type: 'ui.create', name: 'Ana' });
  await inRoom(ana);
  assert.equal(errors(ana).length, 0);
});

/* ---------- what the relay serves a browser ---------- */

test('the seat page: one policy, nothing from elsewhere, and visuals sealed under a key of the seat\'s own', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', seatAssets: ASSETS, watchAssets: WATCH });
  const base = `http://127.0.0.1:${relay.port}`;
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  t.after(() => relay.close());
  const page = await fetch(`${base}/room`);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), ASSETS.html, 'the page is the same for every room, and holds nothing of one');
  assert.equal(
    page.headers.get('content-security-policy'),
    `default-src 'none'; script-src 'self'; style-src 'self'; img-src blob: ${base}/favicon.svg; connect-src 'self' ws://127.0.0.1:${relay.port}/ws; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.match(page.headers.get('x-robots-tag')!, /noindex/);
  assert.equal(await (await fetch(`${base}/room-app.js`)).text(), ASSETS.js);
  assert.match((await fetch(`${base}/room-app.css`)).headers.get('content-type')!, /text\/css/);
  for (const bad of ['/room/', '/room/k7m2-x9qd-4hwn', '/rooms', '/room-visual/', '/room-visual/abc/1/0']) assert.equal((await fetch(`${base}${bad}`)).status, 404, bad);

  // A reply with a visual, from someone with the app, and a seat in a browser.
  const ana = new WebSocket(url);
  const anaGot: RelayMessage[] = [];
  ana.on('message', (raw) => anaGot.push(JSON.parse(raw.toString()) as RelayMessage));
  await new Promise((r) => ana.once('open', r));
  t.after(() => ana.close());
  ana.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, name: 'Ana', memberKey: 'ana-secret-key-0123456789', client: 'test', room: { create: true } }));
  await until(() => anaGot.some((m) => m.type === 'welcome'), 'the room');
  ana.send(JSON.stringify({ type: 'turn.request', requestId: 'r1', text: 'draw it' }));
  await until(() => anaGot.some((m) => m.type === 'turn.granted'), 'the turn');
  const granted = anaGot.find((m) => m.type === 'turn.granted')!;
  ana.send(JSON.stringify({ type: 'turn.commit', turnId: granted.type === 'turn.granted' ? granted.turnId : '', text: WITH_VISUAL, transcript: '{}', sessionId: 's', usage, model: null, mode: 'simulated' }));
  await until(() => anaGot.some((m) => m.type === 'event' && m.event.type === 'reply'), 'the reply');
  const code = (anaGot.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }>).room.code!;
  const reply = (anaGot.find((m) => m.type === 'event' && m.event.type === 'reply') as Extract<RelayMessage, { type: 'event' }>).event;
  const sam = browser(url);
  t.after(() => sam.close());
  sam.say({ type: 'ui.join', code, name: 'Sam' });
  await inRoom(sam);
  const key = (sam.fromRelay.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }>).room.visuals!;

  const shown = await fetch(`${base}${sam.seat.visualUrl(reply.seq, 0)}`);
  assert.equal(shown.status, 200);
  assert.ok((await shown.text()).includes('A chart would go here'));
  assert.match(shown.headers.get('content-security-policy')!, /^sandbox allow-scripts; default-src 'none';/);
  assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(`${base}/room-visual/${key}/${reply.seq}/1`)).status, 404, 'only a visual that is there');
  assert.equal((await fetch(`${base}/watch-visual/${key}/${reply.seq}/0`)).status, 404, "a seat's key is not a watcher's");
  // Wrong keys count as guesses, as for watch links: after ten, the address waits, right key or not.
  let refusedAt = -1;
  for (let i = 0; i < 12 && refusedAt < 0; i++) {
    const status = (await fetch(`${base}/room-visual/${String(i % 10).repeat(31)}${i < 10 ? 'a' : 'b'}/${reply.seq}/0`)).status;
    if (status === 429) refusedAt = i;
    else assert.equal(status, 404);
  }
  assert.ok(refusedAt > 0, 'the address was made to wait');
  const waiting = await fetch(`${base}/room-visual/${key}/${reply.seq}/0`);
  assert.equal(waiting.status, 429);
  assert.ok(waiting.headers.get('retry-after'));
});

test('the relay takes a connection from a page in a browser only from its own pages; the app, which is no browser, as before', async (t) => {
  const lines: string[] = [];
  const relay = await startRelay({ port: 0, host: '127.0.0.1', log: (line) => lines.push(line) });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  t.after(() => relay.close());
  const tryOpen = (headers: { origin?: string; extra?: Record<string, string> }) =>
    new Promise<number>((resolve) => {
      const socket = new WebSocket(url, { ...(headers.origin ? { origin: headers.origin } : {}), headers: headers.extra ?? {} });
      socket.on('open', () => (socket.close(), resolve(101)));
      socket.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      socket.on('error', () => resolve(-1));
    });
  assert.equal(await tryOpen({}), 101, 'the app and a host send no origin');
  assert.equal(await tryOpen({ origin: `http://127.0.0.1:${relay.port}` }), 101, "the relay's own pages");
  assert.equal(await tryOpen({ origin: 'https://evil.example' }), 403, 'a page on another site');
  assert.equal(await tryOpen({ origin: `http://127.0.0.1:${relay.port + 1}` }), 403, 'another port is another site');
  assert.equal(await tryOpen({ origin: 'null' }), 403, 'a sealed frame, such as a visual');
  assert.equal(await tryOpen({ origin: 'https://relay.example', extra: { 'x-forwarded-host': 'relay.example' } }), 101, 'behind a proxy that says what it was asked for');
  assert.equal(lines.filter((l) => /turned away because the site it is on is not this relay/.test(l)).length, 1, 'said once in the log');

  const req = (headers: Record<string, string>) => ({ headers }) as never;
  assert.ok(sameSite(req({ host: 'relay.example', origin: 'https://relay.example' })));
  assert.ok(sameSite(req({ host: 'relay.example:443', origin: 'https://relay.example' })), 'the usual port, said or not');
  assert.ok(!sameSite(req({ host: 'relay.example', origin: 'https://relay.example.evil.test' })));
  assert.ok(!sameSite(req({ host: 'relay.example', origin: 'file://relay.example' })));
  assert.ok(!sameSite(req({ origin: 'https://relay.example' })), 'no address asked for, nothing to match');
});

test('the invitation page offers two ways in, and asks the relay over its connection whether the room has a host', async (t) => {
  const appFile = join(mkdtempSync(join(tmpdir(), 'mp-web-app-')), 'co-op-mode.cjs');
  writeFileSync(appFile, '#!/usr/bin/env node\n');
  const relay = await startRelay({ port: 0, host: '127.0.0.1', seatAssets: ASSETS, watchAssets: WATCH, appFile });
  const base = `http://127.0.0.1:${relay.port}`;
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  t.after(() => relay.close());
  const invitation = await fetch(`${base}/join`);
  const invite = await invitation.text();
  const landing = await fetch(`${base}/`);
  const front = await landing.text();
  const policy = invitation.headers.get('content-security-policy')!;
  assert.equal(policy, landing.headers.get('content-security-policy'));
  assert.ok(policy.includes(`connect-src ws://127.0.0.1:${relay.port}/ws;`), 'it may ask this relay, and nothing else');
  const script = /<script>([\s\S]*?)<\/script>/.exec(invite)![1]!;
  assert.ok(policy.includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`));
  assert.ok(script.includes(`type: 'peek', v: ${PROTOCOL_VERSION}`));
  assert.match(invite, /<div id="way-app">\n<h2>With the app<\/h2>/);
  assert.match(invite, /<div id="way-browser">\n<h2>In this browser, with nothing installed<\/h2>/);
  assert.match(invite, /<a class="go second" id="open-here" href="\/room">Open the room here<\/a>/);
  assert.match(invite, /If its saved data is cleared, or you come back from another browser, you join again as someone new\./);
  assert.ok(invite.includes(`curl -fsSL '${base}/install.sh' | sh`), 'the app, as before');
  assert.doesNotMatch(invite, /k7m2|x9qd|4hwn/, 'the page holds no room code');
  assert.match(front, /From a browser, with nothing installed/);
  assert.match(front, /<a class="go second" href="\/room">Open a room in this browser<\/a>/);
  // A relay without the seat page offers only the app, as before.
  const plain = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => plain.close());
  const one = await (await fetch(`http://127.0.0.1:${plain.port}/join`)).text();
  assert.ok(!one.includes('id="way-browser"') && !one.includes('href="/room"'), 'its script and styles still know the way, and the page offers none');
  assert.doesNotMatch(await (await fetch(`http://127.0.0.1:${plain.port}/`)).text(), /From a browser/);
  assert.match(await (await fetch(`http://127.0.0.1:${plain.port}/room`)).text(), /no page for taking part from a browser/);

  // What the page asks, as its script asks it. Nobody is seated, and the connection ends with the answer.
  const peek = (room: string, v = PROTOCOL_VERSION) =>
    new Promise<RelayMessage[]>((resolve) => {
      const socket = new WebSocket(url, { origin: base });
      const got: RelayMessage[] = [];
      socket.on('message', (raw) => got.push(JSON.parse(raw.toString()) as RelayMessage));
      socket.on('open', () => socket.send(JSON.stringify({ type: 'peek', v, room })));
      socket.on('close', () => resolve(got));
    });
  const ana = app(url, 'Ana', { create: true }, new SimulatedRunner({ dataDir: mkdtempSync(join(tmpdir(), 'mp-web-ana-')), wordDelayMs: 1 }));
  const room = await ana.session.start();
  t.after(() => ana.session.close());
  assert.deepEqual(await peek(room.code!), [{ type: 'peeked', host: 'none' }]);
  assert.deepEqual(await peek(room.code!.toUpperCase()), [{ type: 'peeked', host: 'none' }], 'the code tidied as the app tidies it');
  await ana.session.setHost(true, 5);
  await until(() => ana.session.view!.host !== null, 'the host');
  assert.deepEqual(await peek(room.code!), [{ type: 'peeked', host: 'here' }]);
  assert.equal(relay.rooms.get(room.id)!.memberCount, 1, 'asking seats nobody');
  assert.deepEqual((await peek(room.id)).map((m) => (m.type === 'error' ? m.code : m.type)), ['no_room'], "the room's id is not its code");
  assert.deepEqual((await peek(room.code!, PROTOCOL_VERSION - 1)).map((m) => (m.type === 'error' ? m.code : m.type)), ['version']);
  ana.session.close();
  await until(() => relay.rooms.get(room.id)!.snapshot().host?.away === true, 'the host to be away');
  assert.deepEqual(await peek(room.code!), [{ type: 'peeked', host: 'away' }]);
  // A code that opens nothing is a wrong guess, as it is for joining: ten, and the address waits, right code or not.
  for (let i = 0; i < 9; i++) assert.equal((await peek(`zzzz-zzzz-zz${String(i).padStart(2, '0')}`))[0]!.type, 'error');
  assert.deepEqual((await peek(room.code!)).map((m) => (m.type === 'error' ? m.code : m.type)), ['slow_down']);
});

/* ---------- what the page says ---------- */

test('the page leaves out what needs a computer of one\'s own, and says so in one sentence', () => {
  const view: RoomView = {
    id: 'k7m2-x9qd',
    code: 'k7m2-x9qd-4hwn',
    settings: { ...DEFAULT_SETTINGS, workspace: { repo: 'https://github.com/you/project', base: null, image: 'node:22-bookworm' } },
    members: [
      { id: 'a', name: 'Ana', online: true },
      { id: 's', name: '<img src=x onerror=alert(1)>', online: true, browser: true },
    ],
    events: [],
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
    tasks: [],
    host: null,
  };
  assert.deepEqual(toolsFor(view).map((t) => t.id), ['preview', 'changes', 'terminal', 'tasks', 'files', 'visuals', 'tab', 'settings']);
  assert.deepEqual(toolsFor(view, true).map((t) => t.id), ['tasks', 'files', 'visuals', 'tab', 'settings']);
  const ctx = (browser: boolean, fileUrl = (id: string) => `/file/${id}`): ToolContext => ({
    view, me: browser ? 's' : 'a', preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'k', changes: newChangesState(), freshAsk: false,
    setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: !browser, fileUrl, seat: () => 0, browser,
  });
  const settings = toolById('settings')!;
  const none = settings.body(ctx(true));
  assert.match(none, /This page is a seat in a browser: it sends messages and never runs them\. Hosting, the preview of the project, the terminal and the Changes tool need the app, on a computer of your own\./);
  assert.match(none, /Your messages to Claude wait in line until a host joins, or until someone with the app sends them from their own computer, as their own\./);
  assert.ok(!none.includes('host-form') && !none.includes('host-signin'), 'nothing that would host from here');
  view.host = { memberId: 's', limitUsd: null, since: 0 };
  const hosted = settings.body(ctx(true));
  assert.ok(hosted.includes("On the room's host, &lt;img src=x onerror=alert(1)&gt;."), 'a name is shown as text');
  assert.ok(!hosted.includes('<img src=x'));
  assert.ok(settings.body(ctx(false)).includes('Stop using the host'), "the app's own Settings as before");
  view.host = null;

  // A file not yet fetched is drawn with no address at all: an empty one would point back at the page.
  view.events = [{ seq: 1, ts: 0, type: 'prompt', turnId: 't', memberId: 's', text: 'see', attachments: [{ id: 'f1', name: 'a.png', kind: 'image', size: 3 }, { id: 'f2', name: 'b.txt', kind: 'text', size: 3 }] }];
  const files = toolById('files')!.body(ctx(true, () => ''));
  assert.ok(!/href=""|src=""/.test(files), files);
  assert.match(files, /<a class="thumb" data-file="f1"[^>]*><img data-file="f1"/);
  assert.match(toolById('files')!.body(ctx(false)), /<a class="thumb" href="\/file\/f1" data-file="f1"/, "the app's own addresses, as before");
  assert.match(toolById('visuals')!.body({ ...ctx(true), visualUrl: () => '/room-visual/abc/1/0' }), /No visuals yet/);

  // The line: a message from a browser waits for a host, and someone with the app may send it as their own.
  const queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: '<script>x</script>', plus: [] }];
  const name = (id: string) => view.members.find((m) => m.id === id)!.name;
  const forApp = lineUpHtml(queue, { me: 'a', name, seat: () => 0, opened: new Set(), waits: () => true, take: () => true });
  assert.match(forApp, /Sent from a browser, so it waits until the room has a host, or until someone with the app sends it from their own computer\./);
  assert.match(forApp, /data-action="line-up-take" data-request="r1"[^>]*>Send it from my computer/);
  assert.ok(forApp.includes('&lt;script&gt;x&lt;/script&gt;') && forApp.includes('&lt;img src=x onerror=alert(1)&gt;') && !forApp.includes('<script>'));
  const forSender = lineUpHtml(queue, { me: 's', name, seat: () => 0, opened: new Set(), waits: () => true, take: () => false });
  assert.match(forSender, /Sent from this browser, so it waits/);
  assert.ok(!forSender.includes('line-up-take'));
  assert.ok(!lineUpHtml(queue, { me: 'a', name, seat: () => 0, opened: new Set() }).includes('waits until'), 'without a host or a browser, nothing more is said');
});

test('the seat keeps its files and codes tidy: base64 both ways, and only a room code from the address', () => {
  const bytes = new Uint8Array(200_000).map((_, i) => (i * 7) % 256);
  assert.deepEqual(fromBase64(toBase64(bytes)), bytes);
  assert.equal(toBase64(new Uint8Array(PNG)), PNG.toString('base64'));
  assert.equal(codeFromHash('#K7M2 X9QD 4HWN'), 'k7m2-x9qd-4hwn');
  assert.equal(codeFromHash('#k7m2-x9qd'), 'k7m2-x9qd');
  for (const bad of ['', '#', '#abc', '#%E0%A4%A', '#k7m2-x9qd-4hwn-zzzz', '#<script>']) assert.equal(codeFromHash(bad), null, bad);
});
