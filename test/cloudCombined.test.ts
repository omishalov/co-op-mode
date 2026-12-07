import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import type { UiCommand, UiMessage } from '../src/client/app.ts';
import { BoatProvider } from '../src/cloud/boat.ts';
import { startCloud, type RunningCloud } from '../src/cloud/service.ts';
import { NotHere, ProviderRunners } from '../src/client/runners/providers.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { CLOUD_NO_REPOSITORY, DEFAULT_SETTINGS, OPENAI_NO_CLOUD, OPENAI_NO_REPOSITORY, PROTOCOL_VERSION, type RelayMessage, type RoomEvent } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot, type RoomView } from '../src/roomState.ts';
import { CLOUD_HOST, CLOUD_LINE_WAKING, cloudAwaySaid, cloudChoiceHtml, cloudHostEventSaid, cloudNow, cloudRefused, cloudTag, hostNamed, isCloudSeat, repositoryRefused, type CloudNow } from '../src/ui/cloud.ts';
import type { KeptStore } from '../src/ui/kept.ts';
import { escapeHtml } from '../src/ui/markdown.ts';
import { lineUpHtml, waitsForHost } from '../src/ui/queue.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';
import { BrowserSeat, type SeatSocket } from '../src/web/seat.ts';
import { startFakeBoat } from './fixtures/fakeBoat.ts';
import { startFakeModel } from './fixtures/fakeModel.ts';

/*
  Rooms hosted in the cloud together with the two other features of this version: a seat in a browser, with nothing
  installed, and rooms on OpenAI. What is said of a cloud room's machine is said in one place (src/ui/cloud.ts), for the
  room's page in the app and in a browser, and for the watch page.
*/

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A cloud room as a page holds it: Ada with the app, Sam in a browser, and the Cloud seat as its host. */
function cloudView(): RoomView {
  const on: RoomEvent = { seq: 2, ts: 0, type: 'host', memberId: 'c', on: true, limitUsd: 5, cloud: true };
  return {
    id: 'k7m2-x9qd',
    code: 'k7m2-x9qd-4hwn',
    settings: { ...DEFAULT_SETTINGS },
    members: [
      { id: 'c', name: 'Cloud', online: false },
      { id: 'a', name: 'Ada', online: true },
      { id: 's', name: 'Sam', online: true, browser: true },
    ],
    events: [{ seq: 1, ts: 0, type: 'joined', memberId: 'c', name: 'Cloud' }, on],
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
    tasks: [],
    host: { memberId: 'c', limitUsd: 5, since: 0, cloud: true, away: true },
  };
}

const ctxFor = (view: RoomView, me: string, browser: boolean): ToolContext => ({
  view, me, preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'k', changes: newChangesState(), freshAsk: false,
  setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: !browser, fileUrl: (id) => `/file/${id}`, seat: () => 0, browser,
});

test("a cloud room's machine is asleep, waking up or awake, in the same words for the app, a browser and the watch page", () => {
  const view = cloudView();
  const name = (id: string) => view.members.find((m) => m.id === id)!.name;

  // Asleep is its usual state: away, with nothing waiting.
  assert.equal(cloudNow(view), 'asleep');
  assert.equal(cloudTag(view), 'asleep');
  assert.equal(cloudAwaySaid(view), 'It is asleep, and the next message wakes it.');
  // A message waiting is what wakes it.
  view.queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: 'hello', plus: [] }];
  assert.equal(cloudNow(view), 'waking');
  assert.equal(cloudTag(view), 'waking up');
  assert.match(cloudAwaySaid(view), /^It is waking up for the message waiting, in a few seconds, or a minute or so the first time/);
  // Awake: nothing to tag.
  view.host = { ...view.host!, away: undefined };
  delete view.host.away;
  assert.equal(cloudNow(view), 'awake');
  assert.equal(cloudTag(view), null);
  // Not a cloud room: nothing of this is said.
  assert.equal(cloudNow({ ...view, host: { memberId: 'a', limitUsd: 5, since: 0, away: true } }), null);

  // The Cloud seat is the room's machine in the cloud, also once the room has stopped being hosted there, so that its
  // replies still say where they ran.
  assert.equal(hostNamed(view, 'c', 'Cloud'), CLOUD_HOST);
  const ended: RoomView = { ...view, host: null };
  assert.ok(isCloudSeat(ended, 'c'));
  assert.equal(hostNamed(ended, 'c', 'Cloud'), "the room's machine in the cloud");
  assert.equal(hostNamed(ended, 'a', 'Ada'), "the room's host, Ada");

  // The log's lines, to someone in the room and to someone watching, who is never "you".
  const on = view.events[1] as Extract<RoomEvent, { type: 'host' }>;
  assert.equal(
    cloudHostEventSaid(on, name, 'a'),
    "This room is hosted in the cloud. Every message to Claude runs on the room's own machine there, whoever sends it, and is paid by whoever runs the relay, up to $5.00 in any 24 hours. The machine sleeps when the room is quiet, and a message wakes it.",
  );
  const off: Extract<RoomEvent, { type: 'host' }> = { seq: 3, ts: 0, type: 'host', memberId: 'c', on: false, by: 'a', cloud: true };
  assert.equal(cloudHostEventSaid(off, name, 'a'), "You stopped hosting the room in the cloud. Each message to Claude runs on its sender's own computer and account again.");
  assert.equal(cloudHostEventSaid(off, name, null), "Ada stopped hosting the room in the cloud. Each message to Claude runs on its sender's own computer and account again.");

  // The watch page and the room's page draw these from the same place.
  const watch = readFileSync(join(ROOT, 'src', 'watch', 'app.ts'), 'utf8').replace(/\r\n/g, '\n');
  const page = readFileSync(join(ROOT, 'src', 'ui', 'app.ts'), 'utf8').replace(/\r\n/g, '\n');
  for (const used of ['cloudHostEventSaid(event, nameOf, ', 'hostNamed(', 'cloudTag(view)', 'CLOUD_HOST', 'cloud: cloudNow(view)']) {
    assert.ok(watch.includes(used), `the watch page uses ${used}`);
    assert.ok(page.includes(used) || used === 'hostNamed(', `the room's page uses ${used}`);
  }
});

test('in a cloud room a message from a browser wakes the machine, and nobody is offered to send it from their own computer', () => {
  const view = cloudView();
  const name = (id: string) => view.members.find((m) => m.id === id)!.name;
  view.queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: 'hello from a phone', plus: [] }];
  // The room has a host, so a browser's message does not wait for one: it waits for the machine, which it wakes.
  assert.equal(waitsForHost(view, 's'), false);
  const forApp = lineUpHtml(view.queue, { me: 'a', name, seat: () => 0, opened: new Set(), waits: (e) => waitsForHost(view, e.memberId), take: (e) => waitsForHost(view, e.memberId), cloud: cloudNow(view) });
  assert.ok(forApp.includes(escapeHtml(CLOUD_LINE_WAKING)), 'the line says it is waking the machine');
  assert.ok(!forApp.includes('line-up-take') && !forApp.includes('Send it from my computer'), 'no take: the machine runs it');
  assert.ok(!forApp.includes('waits until the room has a host'));
  const forWatcher = lineUpHtml(view.queue, { me: null, name, seat: () => 0, opened: new Set(), waits: (e) => waitsForHost(view, e.memberId), cloud: cloudNow(view) });
  assert.ok(forWatcher.includes(escapeHtml(CLOUD_LINE_WAKING)), 'and so does the watch page');
  // Nothing waits: the line is not drawn, and there is nothing to wake.
  assert.equal(lineUpHtml([], { me: 'a', name, seat: () => 0, opened: new Set(), cloud: 'asleep' }), '');

  // The relay agrees: a cloud room runs its line in order, a browser's message too, and refuses a take there.
  const conn = (): Conn & { sent: RelayMessage[] } => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, Date.now, () => {}, new MemoryFileStore(), 'k7m2-x9qd-4hwn');
  room.makeCloud('c'.repeat(48), 5);
  const ada = room.join('key-ada', 'Ada', conn());
  const sam = room.join('key-sam', 'Sam', conn(), true);
  room.handle(sam, { type: 'turn.request', requestId: 'r-sam', text: 'from a phone' });
  const refused = (() => {
    try {
      room.handle(ada, { type: 'queue.take', requestId: 'r-sam' });
    } catch (err) {
      return err instanceof RelayError ? err.code : 'other';
    }
    return 'none';
  })();
  assert.equal(refused, 'take_hosted');
  assert.equal(room.cloudState()!.waiting, 1, "the browser's message is what the cloud service wakes the machine for");
  assert.equal(room.snapshot().queue[0]!.memberId, sam, 'and it is still its sender\'s');
});

test('Settings says where turns run in a cloud room the same way in the app and in a browser', () => {
  const view = cloudView();
  const settings = toolById('settings')!;
  const browser = settings.body(ctxFor(view, 's', true));
  assert.match(browser, /<strong>On the room's own machine in the cloud\.<\/strong> It is asleep, and the next message wakes it\./);
  assert.match(browser, /Every message to Claude runs there, whoever sends it, yours too, and is paid by whoever runs the relay, through its cloud service\./);
  assert.match(browser, /Nothing needs installing anywhere while the room is hosted in the cloud\./);
  assert.match(browser, /Your messages would then wait until someone hosts the room from the app\./);
  assert.ok(!browser.includes("the room's host, Cloud"), 'never "the room\'s host, Cloud"');
  assert.ok(!browser.includes('co-op-mode host --room'), 'nobody is told to host a room that has its machine');
  const app = settings.body(ctxFor(view, 'a', false));
  assert.match(app, /<strong>On the room's own machine in the cloud\.<\/strong> It is asleep, and the next message wakes it\./);
  assert.ok(app.includes('Stop hosting in the cloud') && browser.includes('Stop hosting in the cloud'));
  assert.ok(!app.includes('yours too') && !app.includes('seat in a browser'));
  view.queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: 'hello', plus: [] }];
  assert.match(settings.body(ctxFor(view, 's', true)), /It is waking up for the message waiting/);
  // The tab: what the machine ran is on the relay operator's key, and the machine is nobody's own account.
  const tabBody = toolById('tab')!.body(ctxFor(view, 's', true));
  assert.match(tabBody, /While the room is hosted in the cloud, every message is charged to whoever runs the relay, by its cloud service\./);
  assert.ok(tabBody.includes('<strong>Sam</strong>') && !tabBody.includes('<strong>Cloud</strong>'), 'the Cloud seat is not listed as a person paying');
});

/* ---------- making a cloud room from a browser ---------- */

async function until(check: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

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
 * A seat in a browser, run as its page runs it (src/web/main.ts) against a real relay: it asks the relay's /app/version
 * whether making a room needs the password and whether a room can be hosted in the cloud. `states` is how the page saw
 * the room's machine in the cloud after each thing the relay said.
 */
function browser(relayPort: number) {
  const url = `ws://127.0.0.1:${relayPort}/ws`;
  const messages: UiMessage[] = [];
  const fromRelay: RelayMessage[] = [];
  const toRelay: Record<string, unknown>[] = [];
  const sockets: WebSocket[] = [];
  const states: (CloudNow | null)[] = [];
  const page = { view: null as RoomView | null, me: null as string | null };
  const store = new MemoryStore();
  const version = () => fetch(`http://127.0.0.1:${relayPort}/app/version`, { cache: 'no-store' }).then((r) => r.json() as Promise<{ makeRoomPassword?: unknown; cloud?: unknown }>);
  const seat = new BrowserSeat({
    relayUrl: url,
    base: `http://127.0.0.1:${relayPort}`,
    store,
    socket: (address) => {
      const socket = new WebSocket(address);
      sockets.push(socket);
      socket.on('message', (raw) => fromRelay.push(JSON.parse(raw.toString()) as RelayMessage));
      const send = socket.send.bind(socket);
      socket.send = ((data: string) => (toRelay.push(JSON.parse(data) as Record<string, unknown>), send(data))) as typeof socket.send;
      return socket as unknown as SeatSocket;
    },
    asksPassword: () => version().then((said) => said.makeRoomPassword === true),
    cloudRooms: () => version().then((said) => said.cloud === true),
    random: (bytes) => webcrypto.getRandomValues(bytes),
    objectUrl: () => 'blob:http://relay.test/1',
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
      if (page.view) states.push(cloudNow(page.view));
    },
    close: () => {},
  });
  const of = <T extends UiMessage['type']>(type: T) => messages.filter((m) => m.type === type) as Extract<UiMessage, { type: T }>[];
  const lastInit = () => of('local.init').at(-1)!;
  const events = <T extends RoomEvent['type']>(type: T) => (page.view?.events.filter((e) => e.type === type) ?? []) as Extract<RoomEvent, { type: T }>[];
  return { seat, store, messages, fromRelay, toRelay, page, states, of, lastInit, events, say: (cmd: UiCommand) => seat.send(cmd), close: () => (seat.send({ type: 'ui.leave' }), sockets.forEach((s) => s.terminate())) };
}

/** The cloud service's connection to the relay, as the relay's own tests make it. */
async function cloudLink(url: string, secret: string) {
  const ws = new WebSocket(url);
  const got: RelayMessage[] = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString()) as RelayMessage));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'cloud.hello', v: PROTOCOL_VERSION, secret, roomLimitUsd: 5 }));
  return { ws, got };
}

test("a browser's New room offers the cloud when the relay can host one, and makes a cloud room behind the relay's password", async (t) => {
  const secret = 'a-secret-of-thirty-two-characters';
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: 'make-rooms-here', cloudSecret: secret });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;

  // No cloud service yet: the page is told the relay asks for its password, and offers no cloud.
  const sam = browser(relay.port);
  t.after(() => sam.close());
  await until(() => sam.lastInit()?.relayPassword === 'needed', 'the page to know the relay asks for its password');
  assert.equal(sam.lastInit().relayCloud, false);
  // What the relay tells a page that asks, with no password: whether making a room needs one, and whether a room can be
  // hosted in the cloud now. Nothing about the cloud service beyond that: no rooms, machines, limits or spending. From
  // protocol 18 it also says whether a room's repository can go through the GitHub App, which it cannot here: with no
  // cloud service connected, `github` is false.
  const said = (await (await fetch(`http://127.0.0.1:${relay.port}/app/version`)).json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(said).sort(), ['cloud', 'error', 'github', 'makeRoomPassword']);
  assert.equal(said.github, false);

  // The cloud service connects. The start page asks again when it is drawn again, and now offers the cloud.
  const cloud = await cloudLink(url, secret);
  await until(() => cloud.got.some((m) => m.type === 'cloud.welcome'), 'the cloud service to be welcomed');
  sam.say({ type: 'ui.hello' });
  await until(() => sam.lastInit().relayCloud === true, 'the page to offer the cloud');

  // Without the password nothing is made, cloud or not, and the page asks for it.
  sam.say({ type: 'ui.create', name: 'Sam', cloud: true });
  await until(() => sam.of('local.error').length === 1, 'the refusal');
  assert.deepEqual([sam.of('local.error')[0]!.form, sam.of('local.error')[0]!.field], ['create', 'password']);
  // With it, the room is made hosted in the cloud: its machine is its host from the start, asleep until a message.
  sam.say({ type: 'ui.create', name: 'Sam', cloud: true, password: 'make-rooms-here' });
  await until(() => sam.page.view !== null && sam.page.me !== null, 'the page to be in the room');
  const hello = sam.toRelay.filter((m) => m.type === 'hello').at(-1) as { browser?: boolean; room: { create?: boolean; cloud?: boolean; password?: string } };
  assert.equal(hello.browser, true);
  assert.deepEqual([hello.room.create, hello.room.cloud, hello.room.password], [true, true, 'make-rooms-here']);
  const view = sam.page.view!;
  assert.equal(view.host?.cloud, true);
  assert.equal(view.ownerId, sam.page.me, 'the browser that made it owns it');
  assert.equal(cloudNow(view), 'asleep');
  assert.equal(hostNamed(view, view.host!.memberId, 'Cloud'), CLOUD_HOST);
  await until(() => cloud.got.some((m) => m.type === 'cloud.room'), 'the cloud service to be told of the room');
  assert.ok(!JSON.stringify(sam.fromRelay).includes('make-rooms-here'), 'the password never comes back');
  assert.ok(![...sam.store.map.values()].some((v) => v.includes('make-rooms-here')), 'nor is it kept in the browser');
  sam.close();

  // The cloud service goes. A page that still offers it is refused in the relay's words, and asks again how things stand.
  cloud.ws.close();
  await until(() => !relay.cloudConnected(), 'the cloud service to be gone');
  const lee = browser(relay.port);
  t.after(() => lee.close());
  await until(() => lee.lastInit()?.relayPassword === 'needed', 'the page to be drawn');
  assert.equal(lee.lastInit().relayCloud, false);
  lee.say({ type: 'ui.create', name: 'Lee', cloud: true, password: 'make-rooms-here' });
  await until(() => lee.of('local.error').length === 1, 'the refusal');
  assert.match(lee.of('local.error')[0]!.message, /not connected to a cloud service/);
  assert.equal(lee.page.view, null);
});

test('a cloud room is Claude only: the relay refuses OpenAI in the cloud in one sentence, and the start pages do not offer it', async (t) => {
  assert.equal(OPENAI_NO_CLOUD, 'A room on OpenAI cannot be hosted in the cloud yet: the cloud runs Claude rooms only, for now.');
  assert.equal(cloudRefused('openai'), OPENAI_NO_CLOUD);
  assert.equal(cloudRefused('claude'), null);
  // Both start pages have the input that asks for the cloud and the line that says why it is off; picking OpenAI turns
  // it off there, and picking Claude puts it back (src/ui/app.ts, fitCloudToProvider, run when the provider changes).
  const inApp = cloudChoiceHtml(false);
  assert.match(inApp, /<input type="checkbox" id="cloud" \/> Host it in the cloud/);
  assert.match(inApp, /Claude rooms only, for now\./);
  const inBrowser = cloudChoiceHtml(true);
  assert.match(inBrowser, /<input type="radio" name="where" id="cloud" value="cloud" checked \/>/);
  assert.match(inBrowser, /<input type="radio" name="where" id="cloud-not" value="host" \/>/);
  for (const html of [inApp, inBrowser]) assert.match(html, /<p class="hint trouble" id="cloud-why" hidden><\/p>/);
  const page = readFileSync(join(ROOT, 'src', 'ui', 'app.ts'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(page, /for \(const name of document\.querySelectorAll\('#create \.ai-name'\)\) name\.textContent = PROVIDER_NAMES\[provider\]\.assistant;\n\s*fitCreate\(\);/, 'the provider picked decides it');
  assert.match(page, /function fitCreate\(\): void \{\n\s*fitCloudToProvider\(\);\n\s*fitRepository\(\);\n\}/);
  assert.match(page, /const why = cloudRefused\(pickedProvider\(\)\);/);

  // The relay: the password is right and the cloud service is there, but a room on OpenAI is not made in the cloud.
  const secret = 'a-secret-of-thirty-two-characters';
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: 'make-rooms-here', cloudSecret: secret });
  t.after(() => relay.close());
  const cloud = await cloudLink(`ws://127.0.0.1:${relay.port}/ws`, secret);
  t.after(() => cloud.ws.close());
  await until(() => cloud.got.some((m) => m.type === 'cloud.welcome'), 'the cloud service to be welcomed');
  const sam = browser(relay.port);
  t.after(() => sam.close());
  await until(() => sam.lastInit()?.relayCloud === true, 'the page to offer the cloud');
  sam.say({ type: 'ui.create', name: 'Sam', provider: 'openai', cloud: true, password: 'make-rooms-here' });
  await until(() => sam.of('local.error').length === 1, 'the refusal');
  assert.equal(sam.of('local.error')[0]!.message, OPENAI_NO_CLOUD);
  assert.equal(sam.of('local.error')[0]!.form, 'create');
  assert.equal((sam.fromRelay.find((m) => m.type === 'error') as { code: string }).code, 'bad_settings');
  assert.equal(relay.rooms.size, 0, 'nothing was made');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!cloud.got.some((m) => m.type === 'cloud.room'), 'and the cloud service heard of nothing');
  // The same browser makes a room on OpenAI without the cloud, and a Claude room in it, as the relay allows.
  sam.say({ type: 'ui.create', name: 'Sam', provider: 'openai', password: 'make-rooms-here' });
  await until(() => sam.page.view !== null, 'the room on OpenAI');
  assert.equal(sam.page.view!.settings.provider, 'openai');
  assert.equal(sam.page.view!.host, null);
  sam.say({ type: 'ui.leave' });
  await until(() => sam.page.view === null, 'the page to leave');
  sam.say({ type: 'ui.create', name: 'Sam', cloud: true, password: 'make-rooms-here' });
  await until(() => sam.page.view !== null, 'the Claude room in the cloud');
  const inCloud = sam.page.view as RoomView | null;
  assert.equal(inCloud?.host?.cloud, true);

  // On a room's machine the app does not run Codex at all, and its host refuses a room on OpenAI.
  const there = new ProviderRunners(new SimulatedRunner({ dataDir: mkdtempSync(join(tmpdir(), 'mp-cw-nothere-')) }), new NotHere('codex', "A room's machine in the cloud runs Claude only, so it cannot host a room on OpenAI."));
  const info = await there.info();
  assert.equal(info.providers!.openai!.ready, false);
  assert.match(info.providers!.openai!.summary, /runs Claude only/);
  assert.equal(await there.paidBy('openai'), 'unknown');
  await assert.rejects(() => there.runTurn({ provider: 'openai' } as never, { text() {}, activity() {} }, new AbortController().signal), /runs Claude only/);
});

test('a room hosted in the cloud only talks, for now: the relay refuses it a repository, when it is made and later, whoever asks', async (t) => {
  assert.equal(CLOUD_NO_REPOSITORY, 'A room hosted in the cloud cannot work in a shared repository yet: its machine cannot push, so it only talks, for now.');
  // The start pages and Settings say why a room cannot have a repository from one place, and the relay in the same words.
  assert.equal(repositoryRefused('claude', true), CLOUD_NO_REPOSITORY);
  assert.equal(repositoryRefused('claude', false), null);
  assert.equal(repositoryRefused('openai', false), OPENAI_NO_REPOSITORY);
  assert.equal(repositoryRefused('openai', true), OPENAI_NO_REPOSITORY, 'a room on OpenAI is not hosted in the cloud anyway, and says its own reason');

  // Made with a repository: refused in that sentence, after the password, with nothing made and nothing told the cloud service.
  const secret = 'a-secret-of-thirty-two-characters';
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: 'make-rooms-here', cloudSecret: secret });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const cloud = await cloudLink(url, secret);
  t.after(() => cloud.ws.close());
  await until(() => cloud.got.some((m) => m.type === 'cloud.welcome'), 'the cloud service to be welcomed');
  const sam = browser(relay.port);
  t.after(() => sam.close());
  await until(() => sam.lastInit()?.relayCloud === true, 'the page to offer the cloud');
  sam.say({ type: 'ui.create', name: 'Sam', cloud: true, password: 'make-rooms-here', repo: 'https://github.com/you/project' });
  await until(() => sam.of('local.error').length === 1, 'the refusal');
  assert.deepEqual([sam.of('local.error')[0]!.message, sam.of('local.error')[0]!.form], [CLOUD_NO_REPOSITORY, 'create']);
  assert.equal((sam.fromRelay.find((m) => m.type === 'error') as { code: string }).code, 'bad_settings');
  assert.equal(relay.rooms.size, 0, 'nothing was made');
  // A hello sent by hand, as any client could, is refused the same, the password checked first as always.
  const byHand = async (hello: Record<string, unknown>) => {
    const ws = new WebSocket(url);
    const got: RelayMessage[] = [];
    ws.on('message', (raw) => got.push(JSON.parse(raw.toString()) as RelayMessage));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, name: 'Lee', memberKey: `lee-${'k'.repeat(20)}`, client: 'test', ...hello }));
    await until(() => got.length > 0, 'the relay to answer');
    ws.terminate();
    return got[0] as Extract<RelayMessage, { type: 'error' }>;
  };
  const workspace = { repo: 'https://github.com/you/project', base: 'main', image: 'node:22-bookworm' };
  assert.equal((await byHand({ room: { create: true, cloud: true, settings: { workspace } } })).code, 'password');
  const refused = await byHand({ room: { create: true, cloud: true, password: 'make-rooms-here', settings: { workspace } } });
  assert.deepEqual([refused.type, refused.code, refused.message], ['error', 'bad_settings', CLOUD_NO_REPOSITORY]);
  assert.equal(relay.rooms.size, 0, 'still nothing made');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!cloud.got.some((m) => m.type === 'cloud.room'), 'and the cloud service heard of nothing');

  // What the start page sends while the cloud is picked, the repository left out, makes the room in the cloud.
  sam.say({ type: 'ui.create', name: 'Sam', cloud: true, password: 'make-rooms-here', repo: '' });
  await until(() => sam.page.view !== null, 'the room in the cloud');
  const made = relay.rooms.get(sam.page.view!.id)!;
  assert.equal(sam.page.view!.host?.cloud, true);
  assert.equal(made.settings.workspace, null);

  // A later change that would give it one is refused in the same sentence, from a browser, and nothing changes.
  const before = made.snapshot().events.length;
  sam.say({ type: 'ui.repository', repo: 'https://github.com/you/project' });
  await until(() => sam.of('local.error').length === 2, 'the later refusal');
  assert.equal(sam.of('local.error')[1]!.message, CLOUD_NO_REPOSITORY);
  assert.equal(made.settings.workspace, null);
  assert.equal(made.snapshot().events.length, before, 'no settings event');
  // The rest of the settings still change as before.
  sam.say({ type: 'ui.settings', effort: 'high' });
  await until(() => made.settings.effort === 'high', 'the effort to change');
  assert.equal(made.settings.workspace, null);

  // The same holds for whoever sends it: the owner, someone else, and the Cloud seat, the room's own machine.
  const conn = (): Conn & { sent: RelayMessage[] } => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, Date.now, () => {}, new MemoryFileStore(), 'k7m2-x9qd-4hwn');
  room.makeCloud('c'.repeat(48), 5);
  const machine = room.cloudState()!.hostId;
  const ada = room.join('key-ada', 'Ada', conn());
  const bo = room.join('key-bo', 'Bo', conn());
  assert.equal(room.join(createHash('sha256').update('c'.repeat(48)).digest('hex'), 'Cloud', conn()), machine, "the machine's app, connected with its seat");
  const refusal = (memberId: string, change: Record<string, unknown>): string => {
    try {
      room.handle(memberId, { type: 'settings.change', change } as never);
    } catch (err) {
      return err instanceof RelayError ? `${err.code}: ${err.message}` : 'other';
    }
    return 'none';
  };
  const events = room.snapshot().events.length;
  for (const who of [ada, bo, machine]) {
    assert.equal(refusal(who, { workspace }), `bad_settings: ${CLOUD_NO_REPOSITORY}`, who);
    assert.equal(refusal(who, { model: 'claude-sonnet-5-5', workspace }), `bad_settings: ${CLOUD_NO_REPOSITORY}`, 'not even with another change');
  }
  assert.deepEqual(room.settings, DEFAULT_SETTINGS, 'nothing changed');
  assert.equal(room.snapshot().events.length, events, 'and nothing was said to have');
  // A room saved with a repository before the relay refused one keeps it until someone takes it away, which is let
  // through, as is any change that leaves it alone. Moving it to another is not.
  room.settings = { ...room.settings, workspace };
  assert.equal(refusal(ada, { workspace: { ...workspace, repo: 'https://github.com/you/other' } }), `bad_settings: ${CLOUD_NO_REPOSITORY}`);
  assert.equal(refusal(ada, { effort: 'low' }), 'none');
  assert.equal(refusal(ada, { workspace: null }), 'none');
  assert.equal(room.settings.workspace, null);
  // Once the room is no longer hosted in the cloud, it can work in a repository, as any room can.
  room.handle(ada, { type: 'host.set', on: false });
  assert.equal(room.cloudState(), null);
  assert.equal(refusal(ada, { workspace }), 'none');
  assert.deepEqual(room.settings.workspace, workspace);
});

test('the start pages hide the repository while the cloud is picked, keep what was typed, and never send it with a cloud room', () => {
  const page = readFileSync(join(ROOT, 'src', 'ui', 'app.ts'), 'utf8').replace(/\r\n/g, '\n');
  // The app's start page and a browser's are this one page: the input that asks for the cloud is #cloud in both, a box
  // to tick in the app and the first of two choices in a browser, picked to begin with.
  for (const html of [cloudChoiceHtml(false), cloudChoiceHtml(true)]) assert.match(html, /<input type="(checkbox|radio)"[^>]* id="cloud"/);
  assert.match(page, /const cloudPicked = \(\): boolean => \$<HTMLInputElement>\('#cloud'\)\?\.checked === true;/);
  // Picking the cloud, or a host again, fits the repository part to it, and so does drawing the choice, which is drawn
  // again when the cloud service comes or goes, as when the page is first drawn.
  assert.match(page, /\$\('#create-cloud'\)!\.addEventListener\('change', fitRepository\);/);
  assert.match(page, /paint\(cloudBox, init\.relayCloud \? cloudChoiceHtml\(inBrowser\)[^\n]*\n\s*fitCreate\(\);/);
  // The repository part is hidden, not taken away, so what was typed in it is still there when it comes back; in its
  // place the reason is said.
  const fit = /function fitRepository\(\): void \{([\s\S]*?)\n\}/.exec(page)![1]!;
  // From protocol 18 a room in the cloud may have a repository through the GitHub App, where the relay's cloud service
  // has it (appOffered); where it has not, the part is hidden as before.
  assert.match(fit, /const cloud = cloudPicked\(\);\n\s*const why = repositoryRefused\(pickedProvider\(\), cloud, appOffered\(\)\);/);
  assert.match(fit, /on\.hidden = why !== null;\n\s*off\.hidden = why === null;\n\s*\$\('#repo-why'\)!\.textContent = why \?\? '';/);
  assert.ok(!/value\s*=|innerHTML|remove\(\)/.test(fit), 'nothing typed is cleared');
  assert.match(page, /<div class="column" id="repo-column-off" hidden>\s*<h3>A shared repository<\/h3>\s*<p class="hint" id="repo-why"><\/p>\s*<\/div>/);
  // And what was typed is not sent with a room in the cloud, or on OpenAI.
  // A repository through the GitHub App is not sent with the room either: it is connected once the room is made.
  assert.match(page, /const cloud = cloudPicked\(\);\n[\s\S]{0,1200}\n\s*send\(\{\n\s*type: 'ui\.create',/);
  assert.match(page, /repo: repositoryRefused\(provider, cloud, appOffered\(\)\) \|\| connect \? '' : \$<HTMLInputElement>\('#repo'\)!\.value\.trim\(\),/);
  assert.match(page, /\.\.\.\(cloud \? \{ cloud: true \} : \{\}\),/);
});

test('Settings in a room hosted in the cloud says it only talks, in the app and in a browser, and offers no repository', () => {
  const view = cloudView();
  const settings = toolById('settings')!;
  for (const [me, inBrowser] of [['a', false], ['s', true]] as const) {
    for (const asking of [false, true]) {
      const ctx = ctxFor(view, me, inBrowser);
      ctx.setup.repoAsk = asking;
      const body = settings.body(ctx);
      const part = body.slice(body.indexOf('<h3 class="set-head">Shared repository</h3>'));
      assert.ok(part.includes(`<p class="repo-now">None. The room only talks.</p><p class="hint">${escapeHtml(CLOUD_NO_REPOSITORY)}</p>`), `${me}, ${asking}`);
      assert.ok(!body.includes('data-action="repo-ask"') && !body.includes('id="repo-form"') && !body.includes('id="set-repo"'), 'no way to add one');
    }
  }
  // One saved with a repository before the relay refused it says which, and offers only to carry on without it.
  const old = cloudView();
  old.settings = { ...old.settings, workspace: { repo: 'https://github.com/you/project', base: null, image: 'node:22-bookworm' } };
  const body = settings.body(ctxFor(old, 'a', false));
  assert.ok(body.includes('<strong>project</strong><span class="repo-address">https://github.com/you/project</span>'));
  assert.ok(body.includes(escapeHtml(CLOUD_NO_REPOSITORY)) && body.includes('data-action="repo-none"') && !body.includes('data-action="repo-ask"'));
  // A room not hosted in the cloud, or no longer, offers one as before.
  const ended: RoomView = { ...cloudView(), host: null };
  const offered = settings.body(ctxFor(ended, 'a', false));
  assert.ok(offered.includes('data-action="repo-ask"') && !offered.includes(escapeHtml(CLOUD_NO_REPOSITORY)));
});

test('the invitation to a room in the cloud says nothing is needed in a browser, and that its machine may be asleep and wakes on a message', async (t) => {
  const secret = 'a-secret-of-thirty-two-characters';
  const appFile = join(mkdtempSync(join(tmpdir(), 'mp-cw-inv-')), 'co-op-mode.cjs');
  writeFileSync(appFile, '#!/usr/bin/env node\n');
  const seatAssets = { html: '<!doctype html><title>Room</title>', css: '', js: '' };
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: 'make-rooms-here', cloudSecret: secret, seatAssets, appFile });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const cloud = await cloudLink(url, secret);
  t.after(() => cloud.ws.close());
  await until(() => cloud.got.some((m) => m.type === 'cloud.welcome'), 'the cloud service to be welcomed');
  const peek = (room: string) =>
    new Promise<RelayMessage[]>((resolve) => {
      const socket = new WebSocket(url, { origin: base });
      const got: RelayMessage[] = [];
      socket.on('message', (raw) => got.push(JSON.parse(raw.toString()) as RelayMessage));
      socket.on('open', () => socket.send(JSON.stringify({ type: 'peek', v: PROTOCOL_VERSION, room })));
      socket.on('close', () => resolve(got));
    });

  // A cloud room made from a browser, and a Claude room beside it with no host.
  const sam = browser(relay.port);
  const ana = browser(relay.port);
  t.after(() => (sam.close(), ana.close()));
  await until(() => sam.lastInit()?.relayCloud === true, 'the page to offer the cloud');
  sam.say({ type: 'ui.create', name: 'Sam', cloud: true, password: 'make-rooms-here' });
  ana.say({ type: 'ui.create', name: 'Ana', password: 'make-rooms-here' });
  await until(() => sam.page.view !== null && ana.page.view !== null, 'both rooms');
  const inCloud = sam.page.view!;
  // Asleep: its host, its machine, is away. That is said, with that the host is its machine in the cloud, and nothing more.
  assert.deepEqual(await peek(inCloud.code!), [{ type: 'peeked', host: 'away', cloud: true }]);
  const [answer] = await peek(inCloud.code!);
  assert.deepEqual(Object.keys(answer!).sort(), ['cloud', 'host', 'type']);
  assert.deepEqual(await peek(ana.page.view!.code!), [{ type: 'peeked', host: 'none' }], 'a room not in the cloud is answered as before');
  // Its machine joins with the seat the cloud service was given, and hosts: awake.
  const told = cloud.got.find((m) => m.type === 'cloud.room' && m.room.id === inCloud.id) as Extract<RelayMessage, { type: 'cloud.room' }>;
  const machine = new WebSocket(url);
  t.after(() => machine.terminate());
  await new Promise((r) => machine.once('open', r));
  machine.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room: { join: inCloud.id }, name: 'Cloud', memberKey: told.room.hostKey, client: 'test' }));
  machine.send(JSON.stringify({ type: 'host.set', on: true, limitUsd: 5 }));
  await until(() => relay.rooms.get(inCloud.id)!.cloudState()!.online, 'the machine to host');
  assert.deepEqual(await peek(inCloud.code!), [{ type: 'peeked', host: 'here', cloud: true }]);

  // The page has the words for a room in the cloud, for each way in, and puts the browser first for it.
  const invitation = await fetch(`${base}/join`);
  const page = await invitation.text();
  assert.ok(page.includes('<p data-hosted-says="cloud-here cloud-away" hidden>This room is hosted in the cloud: a machine of its own runs every message to <span data-ai>Claude</span>, paid by whoever runs this relay. So you need nothing installed, here or anywhere: only this page, on a computer or a phone. The machine sleeps when the room is quiet, and a message wakes it.</p>'));
  assert.ok(page.includes('<p data-hosted-says="cloud-away" hidden>It is asleep at the moment. Your first message wakes it, in a few seconds, or a minute or so the first time, while it is set up.</p>'));
  assert.ok(page.includes('<p data-hosted-says="cloud-here cloud-away" hidden>While the room is hosted in the cloud, every message runs on its machine there, yours too, so you need only the app.</p>'));
  assert.ok(page.includes('.ways[data-hosted^="cloud"] #way-browser'));
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1]!;
  assert.ok(script.includes("showHosted(said.cloud === true && said.host !== 'none' ? 'cloud-' + said.host : said.host);"));
  const policy = invitation.headers.get('content-security-policy')!;
  assert.ok(policy.includes(`'sha256-${(await import('node:crypto')).createHash('sha256').update(script).digest('base64')}'`), 'the script is still the one the policy allows');
  // Until the relay answers, the words for a room in the cloud stay hidden, as the others do.
  assert.ok(!/<p data-hosted-says="cloud[^"]*">/.test(page));
});

const ROOT_DIR = ROOT;
const linuxOnly = process.platform !== 'linux' ? 'the stand-in machines are Linux machines, with bash, systemd and /proc' : false;

test('a browser makes a room in the cloud, sends, gets a reply from its machine, and wakes it again after it sleeps', { skip: linuxOnly, timeout: 240_000 }, async (t) => {
  const realKey = `sk-ant-api03-${randomBytes(24).toString('hex')}-the-operators-key`;
  const boatKey = `boat_${randomBytes(16).toString('hex')}`;
  const secret = randomBytes(24).toString('hex');
  // The stand-in for Claude Code on each machine, which asks the model API through the cloud service's proxy.
  const bin = mkdtempSync(join(tmpdir(), 'mp-cw-bin-'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexport FAKE_CLAUDE_API=1\nexport FAKE_CLAUDE_PROJECTS="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"\nexec "${process.execPath}" "${join(ROOT_DIR, 'test', 'fixtures', 'fake-claude.mjs')}" "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  chmodSync(bin, 0o755);
  // The relay's build of the app: a launcher for the app's source, which the machines download and run as the host.
  const appDir = mkdtempSync(join(tmpdir(), 'mp-cw-app-'));
  chmodSync(appDir, 0o755);
  const launcher = join(appDir, 'co-op-mode.cjs');
  writeFileSync(
    launcher,
    `const { spawnSync } = require('node:child_process');\n` +
      `const done = spawnSync(process.execPath, ['--import', ${JSON.stringify(import.meta.resolve('tsx'))}, ${JSON.stringify(join(ROOT_DIR, 'test', 'fixtures', 'cloudHostApp.mjs'))}, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, CO_OP_MODE_TEST_APP_FILE: __filename } });\n` +
      `process.exit(done.status === null ? 1 : done.status);\n`,
  );
  const model = await startFakeModel({ key: realKey });
  const boat = await startFakeBoat({ key: boatKey, path: [bin, dirname(process.execPath)], env: (dir) => ({ CO_OP_MODE_MACHINE_ROOT: dir }) });
  const frames: string[] = [];
  const relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir: mkdtempSync(join(tmpdir(), 'mp-cw-relay-')), password: 'room-making-password', cloudSecret: secret, appFile: launcher, tap: (raw) => frames.push(raw) });
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const free = createServer();
  const cloudPort = await new Promise<number>((r) => free.listen(0, '127.0.0.1', () => r((free.address() as { port: number }).port)));
  await new Promise((r) => free.close(r));
  const cloud: RunningCloud = await startCloud({
    relay: relayUrl,
    secret,
    publicUrl: `http://127.0.0.1:${cloudPort}`,
    anthropicKey: realKey,
    anthropicUrl: model.url,
    statusPassword: 'status-password',
    roomLimitUsd: 5,
    monthlyLimitUsd: 100,
    maxVms: 3,
    idleMs: 3000,
    dataDir: mkdtempSync(join(tmpdir(), 'mp-cw-cloud-')),
    port: cloudPort,
    host: '127.0.0.1',
    provider: new BoatProvider({ apiUrl: boat.url, apiKey: boatKey, size: 'small', backstopSeconds: 10_800, pollMs: 25 }),
    tickMs: 100,
    log: () => {},
  });
  const sam = browser(relay.port);
  t.after(async () => {
    sam.close();
    await cloud.close();
    await relay.close();
    await boat.close();
    await model.close();
  });
  await until(() => cloud.link.up, 'the cloud service to connect', 10_000);

  // Sam has nothing installed. The start page offers the cloud, behind the relay's password, and Sam makes the room there.
  sam.say({ type: 'ui.hello' });
  await until(() => sam.lastInit().relayCloud === true && sam.lastInit().relayPassword === 'needed', 'the page to offer the cloud');
  sam.say({ type: 'ui.create', name: 'Sam', cloud: true, password: 'room-making-password' });
  await until(() => sam.page.view !== null && sam.page.me !== null, 'the page to be in the room');
  const roomId = sam.page.view!.id;
  const cloudSeat = sam.page.view!.host!.memberId;
  assert.equal(sam.page.view!.host!.cloud, true);
  assert.deepEqual(sam.events('host').map((e) => [e.on, e.cloud]), [[true, true]]);

  // The first message makes the room's machine, which runs it through the proxy, and Sam's page gets the reply.
  sam.say({ type: 'ui.send', text: 'hello from a phone' });
  await until(() => sam.events('reply').length === 1, 'the first reply', 120_000);
  const first = sam.events('reply')[0]!;
  assert.equal(first.host, cloudSeat, "run on the room's machine");
  assert.equal(first.memberId, sam.page.me, "for Sam, who asked from a browser");
  assert.match(first.text, /^reply#1 to: /);
  assert.ok(sam.states.includes('waking'), 'the page saw the machine waking for the message');
  assert.equal(boat.calls['POST sandboxes'], 1);
  assert.ok(model.requests.length >= 1 && model.requests.every((r) => r.headers['x-api-key'] === realKey), 'the model was asked with the real key, put on by the proxy');
  assert.ok(!sam.fromRelay.some((m) => m.type === 'turn.granted'), 'the browser was never given a turn to run');

  // Quiet: the machine is put to sleep, and the page says so.
  const box = () => boat.sandboxes.get(cloud.state.rooms.get(roomId)!.vm!.id)!;
  await until(() => box().state === 'archived', 'the machine to be stopped after the quiet period', 60_000);
  await until(() => sam.page.view!.host?.away === true, 'the page to show the machine away');
  assert.equal(cloudNow(sam.page.view!), 'asleep');
  assert.equal(cloudTag(sam.page.view!), 'asleep');
  assert.equal(relay.rooms.get(roomId)!.cloudState()!.asleep, true);

  // A later message from the browser wakes the same machine, and runs.
  const seen = sam.states.length;
  sam.say({ type: 'ui.send', text: 'are you still there?' });
  await until(() => sam.events('reply').length === 2, 'the second reply', 120_000);
  assert.ok(sam.states.slice(seen).includes('waking'), 'the page saw it waking again');
  assert.equal(boat.calls['POST sandboxes'], 1, 'the same machine, not a new one');
  assert.ok((boat.calls['POST resume'] ?? 0) >= 1, 'started again');
  assert.equal(sam.events('reply')[1]!.host, cloudSeat);
  assert.deepEqual(sam.events('turn_failed'), []);
  // Neither the operator's key nor anything of the proxy's reached the relay or the page.
  assert.ok(!frames.some((f) => f.includes(realKey)) && !JSON.stringify(sam.messages).includes(realKey));
});
