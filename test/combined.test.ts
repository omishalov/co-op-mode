import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { startClient, type UiCommand, type UiMessage } from '../src/client/app.ts';
import { CodexRunner } from '../src/client/runners/codex.ts';
import { ProviderRunners } from '../src/client/runners/providers.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { RunnerInfo, TurnEmitter, TurnInput, TurnResult, TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { notAttachedSaid, whyNotShown } from '../src/fileKind.ts';
import { OPENAI_MODELS, OPENAI_NO_REPOSITORY, OPENAI_NO_STEER, PROTOCOL_VERSION, type RelayMessage, type RoomEvent, type RoomSettings } from '../src/protocol.ts';
import { startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot, type RoomView } from '../src/roomState.ts';
import type { KeptStore } from '../src/ui/kept.ts';
import { lineUpHtml, takenSaid, waitsForHost } from '../src/ui/queue.ts';
import { canSteer } from '../src/ui/steer.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';
import { BrowserSeat, type SeatSocket } from '../src/web/seat.ts';
import { pdf, png } from './fixtures/files.ts';

/*
  The two features of this version together: a seat in a browser, with nothing installed, in a room that runs on
  OpenAI, whose turns run on Codex. The seat is run here as its page runs it, against a real relay, and every app's
  Codex is the stand-in (fixtures/fake-codex.mjs).
*/

const fakeCodex = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex.mjs');
if (process.platform !== 'win32') chmodSync(fakeCodex, 0o755);

async function until(check: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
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

/** A seat in a browser, with the room as its page would have it, and everything it said to the relay and heard back. */
function browser(url: string, opts: { store?: KeptStore } = {}) {
  const messages: UiMessage[] = [];
  const fromRelay: RelayMessage[] = [];
  const toRelay: Record<string, unknown>[] = [];
  const sockets: WebSocket[] = [];
  const store = opts.store ?? new MemoryStore();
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
    asksPassword: async () => false,
    random: (bytes) => webcrypto.getRandomValues(bytes),
    objectUrl: (_bytes, _type) => 'blob:http://relay.test/1',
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
  return { seat, messages, fromRelay, toRelay, page, say, of, events, store, close: () => (seat.send({ type: 'ui.leave' }), sockets.forEach((s) => s.terminate())) };
}
type Browser = ReturnType<typeof browser>;
const pageErrors = (b: Browser) => b.of('local.error').map((m) => m.message);
const inRoom = (b: Browser) => until(() => b.page.view !== null && b.page.me !== null, 'the page to be in the room');

/** A runner for Claude rooms that must never run anything here. */
class NoClaude implements TurnRunner {
  ran = 0;
  async info(): Promise<RunnerInfo> {
    return { kind: 'claude' as const, ready: true, summary: 'Claude Code (stand-in that must not run)', problems: [], workspace: { ready: false, problems: [] }, details: {} };
  }
  async runTurn(_input: TurnInput, _emit: TurnEmitter, _signal: AbortSignal): Promise<TurnResult> {
    this.ran += 1;
    throw new Error('Claude Code was asked to run a turn in a room on OpenAI.');
  }
}

/** One person's computer: its own Codex folder signed in as said, and a folder kept for hosting, signed in as said. */
function computer(name: string, own: 'plan' | 'key' | 'none', hosting: 'plan' | 'key' | 'none' = 'none', codexPath = fakeCodex) {
  const root = mkdtempSync(join(tmpdir(), `mp-both-${name}-`));
  const home = join(root, 'codex');
  const host = join(root, 'host-codex');
  for (const [folder, mode] of [[home, own], [host, hosting]] as const) {
    mkdirSync(folder, { recursive: true });
    if (mode !== 'none') writeFileSync(join(folder, 'fake-auth.json'), JSON.stringify({ mode }));
  }
  const claude = new NoClaude();
  const runner = new ProviderRunners(claude, new CodexRunner({ dataDir: join(root, 'data'), codexPath, hostHome: host }));
  return { root, home, host, claude, runner };
}

/** Someone with the app, on a computer of their own. */
function app(relayUrl: string, name: string, target: { create: true; settings?: Partial<RoomSettings> } | { join: string }, runner: TurnRunner, host?: { limitUsd: number | null }) {
  const messages: SessionMessage[] = [];
  const session = new RoomSession({ relayUrl, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m), ...(host ? { host } : {}) });
  return { session, messages };
}

function toolContext(view: RoomView, me: string, more: Partial<ToolContext> = {}): ToolContext {
  return {
    view, me, preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
    setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: false, fileUrl: () => '', seat: () => 0, ...more,
  };
}

/* ---------- a seat in a browser, in a room on OpenAI ---------- */

test('a seat in a browser in a room on OpenAI sends, and its message runs on the host\'s Codex on its key; no steer, no PDF', async (t) => {
  process.env.FAKE_CODEX_KEYED = '1';
  delete process.env.FAKE_CODEX_DELAY_MS;
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // The host's own Codex is not signed in at all: only its folder kept for hosting is, with a key.
  const boatPc = computer('boat', 'none', 'key');
  const boat = app(url, 'Boat', { create: true, settings: { provider: 'openai', model: 'gpt-6-astra' } }, boatPc.runner, { limitUsd: 5 });
  const room = await boat.session.start();
  const sam = browser(url);
  t.after(async () => {
    sam.close();
    boat.session.close();
    await relay.close();
    delete process.env.FAKE_CODEX_KEYED;
    delete process.env.FAKE_CODEX_DELAY_MS;
  });
  await until(() => boat.session.view!.host?.memberId === boat.session.memberId && !boat.session.view!.host?.away, 'the host');

  sam.say({ type: 'ui.join', code: room.code!, name: 'Sam' });
  await inRoom(sam);
  assert.equal(sam.page.view!.settings.provider, 'openai', 'the page knows where the room runs');

  // A picture goes with the message, as from the app, and Codex on the host is given it.
  const picture = await sam.seat.attach(new Blob([new Uint8Array(png(4, 3))]), 'shot.png');
  assert.equal(picture.kind, 'image');
  sam.say({ type: 'ui.send', text: 'What is in this picture?', attachments: [picture.id] });
  await until(() => sam.events('reply').length === 1, 'the reply');
  const reply = sam.events('reply')[0]!;
  assert.deepEqual([reply.memberId, reply.host], [sam.page.me, boat.session.memberId], "it is Sam's question, run by the host");
  assert.match(reply.text, /^reply#1 to: \[Sam\]: What is in this picture\?/, "the stand-in for Codex answered it, on the host");
  assert.match(reply.text, /saw image 1 \d+ bytes/, 'with the picture');
  assert.equal(reply.model, 'gpt-6-astra');
  assert.ok(reply.usage.estimated && reply.usage.costUsd! > 0 && !reply.usage.plan, "paid by the host's key, by OpenAI's prices");
  // The tab says what the host has spent as the estimate it is, and an amount under a cent as that, not as $0.00.
  const spentLine = toolById('tab')!.body(toolContext(sam.page.view!, sam.page.me!));
  assert.match(spentLine, /(About \$\d+\.\d\d|Under \$0\.01) of \$5\.00 spent in the last 24 hours\./);
  assert.ok(!spentLine.includes('$0.00 of'), 'never "$0.00" for what was spent');
  assert.equal(boatPc.claude.ran, 0, 'Claude Code was never asked');
  assert.ok(!sam.fromRelay.some((m) => m.type === 'turn.granted' || m.type === 'turn.steer' || m.type === 'transcript'), 'nothing meant for a computer that runs turns reached the browser');

  // While the browser's own turn runs on the host, the page offers no steer, and a steer that comes all the same is
  // given back with the same sentence the relay and the app use, without being sent.
  process.env.FAKE_CODEX_DELAY_MS = '1500';
  sam.say({ type: 'ui.send', text: 'A long one.' });
  await until(() => sam.page.view!.turn?.memberId === sam.page.me, "Sam's turn to start");
  assert.equal(canSteer(sam.page.view!, sam.page.me), false, 'no "Send as steer"');
  sam.say({ type: 'ui.steer', text: 'and a kite' });
  const back = sam.of('local.dropped').find((m) => m.steer)!;
  assert.deepEqual([back.text, back.reason], ['and a kite', OPENAI_NO_STEER]);
  assert.ok(!sam.toRelay.some((m) => m.type === 'turn.steer'), 'nothing was sent');
  // The relay refuses one too, with the same sentence, should a page send it.
  const turnId = sam.page.view!.turn!.turnId;
  (sam.seat as unknown as { relay(msg: unknown): boolean }).relay({ type: 'turn.steer', turnId, steerId: 's1', text: 'and a kite' });
  await until(() => sam.fromRelay.some((m) => m.type === 'steer.refused'), 'the relay to refuse');
  assert.equal((sam.fromRelay.find((m) => m.type === 'steer.refused') as Extract<RelayMessage, { type: 'steer.refused' }>).reason, OPENAI_NO_STEER);
  await until(() => sam.events('reply').length === 2, 'the long reply');
  delete process.env.FAKE_CODEX_DELAY_MS;

  // A PDF is refused in a room on OpenAI, with the sentence the app uses, and no way round through a repository.
  const refused = await sam.seat.attach(new Blob([new Uint8Array(pdf())]), 'plan.pdf').then(
    () => '',
    (err: Error) => err.message,
  );
  assert.equal(refused, notAttachedSaid('plan.pdf', whyNotShown({ kind: 'pdf', size: pdf().length }, 'openai')!, 'openai'));
  assert.equal(refused, 'plan.pdf cannot be attached here because Codex cannot be given PDFs. Attach the pages as pictures, or the text as a text file.');
  // Anything that is neither a picture nor text is refused too, in Codex's words; a text file is taken.
  await assert.rejects(sam.seat.attach(new Blob([new Uint8Array([0, 1, 2, 0, 255])]), 'thing.bin'), /^Error: thing\.bin cannot be attached here because Codex can only be shown pictures and text files\.$/);
  assert.equal((await sam.seat.attach(new Blob(['a,b\n1,2\n']), 'notes.csv')).kind, 'text');

  // The page offers only OpenAI's models, each with the efforts it takes, and the browser's Settings say what the host
  // needs and how its spending is counted, for OpenAI.
  const settings = toolById('settings')!.body(toolContext(sam.page.view!, sam.page.me!, { browser: true }));
  for (const m of OPENAI_MODELS) assert.ok(settings.includes(`<option value="${m.id}"`), m.id);
  assert.ok(!settings.includes('claude-opus-5-5'), 'no Claude model is offered');
  assert.match(settings, /Every message to Codex runs there, yours too, and is paid by the host's API key from OpenAI\. Codex reports tokens, not dollars, so what the host spends is worked out from OpenAI's published prices\./);
  // Only the sentence that says a repository needs a Claude room names Claude.
  const besides = settings.replace(OPENAI_NO_REPOSITORY, '');
  assert.ok(!besides.includes('Claude'), `nothing else in a browser's Settings in a room on OpenAI names Claude: ${besides.match(/.{0,60}Claude.{0,60}/)?.[0]}`);
  const tab = toolById('tab')!.body(toolContext(sam.page.view!, sam.page.me!, { browser: true }));
  assert.match(tab, /<strong>About \$\d+\.\d\d<\/strong> in all, worked out from OpenAI's published prices for the tokens Codex reported\./);

  // The start page lists the room as one on OpenAI, from what the browser keeps.
  sam.say({ type: 'ui.leave' });
  const listed = sam.of('local.init').at(-1)!.rooms.find((r) => r.id === room.id)!;
  assert.deepEqual([listed.provider, listed.model], ['openai', 'gpt-6-astra']);
  const again = browser(url, { store: sam.store });
  t.after(() => again.close());
  await until(() => again.of('local.init').length > 0, 'the page to start');
  assert.equal(again.of('local.init')[0]!.rooms.find((r) => r.id === room.id)?.provider, 'openai', 'and still does after the page loads again');
});

test('with no host, a browser\'s Settings in a room on OpenAI say a host needs Codex signed in with a key from OpenAI', () => {
  const view: RoomView = {
    id: 'k7m2-x9qd',
    code: 'k7m2-x9qd-4hwn',
    settings: { provider: 'openai', model: 'gpt-6.2-sol', effort: 'low', web: true, workspace: null },
    members: [{ id: 's', name: 'Sam', online: true, browser: true }],
    events: [],
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
    tasks: [],
    host: null,
  };
  const body = toolById('settings')!.body(toolContext(view, 's', { browser: true }));
  assert.match(body, /Your messages to Codex wait in line until a host joins, or until someone with the app sends them from their own computer, as their own\. A computer with the app, with Codex signed in for hosting with an API key from OpenAI, hosts this room with: <code>co-op-mode host --room k7m2-x9qd-4hwn<\/code>/);
  assert.ok(!body.replace(OPENAI_NO_REPOSITORY, '').includes('Claude'));
  // A Claude room says it as before, for Claude Code.
  const claude = toolById('settings')!.body(toolContext({ ...view, settings: { model: 'claude-opus-5-5', effort: 'medium', web: true, workspace: null } }, 's', { browser: true }));
  assert.match(claude, /Your messages to Claude wait in line until a host joins.*A computer with the app, with Claude Code signed in for hosting with an API key, hosts this room/s);
});

test('the app turns a PDF away in a room on OpenAI with the very sentence a browser uses', async (t) => {
  Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-both-app-'));
  const running = await startClient({ relayUrl: `ws://127.0.0.1:${relay.port}/ws`, port: 0, dataDir, runner: new SimulatedRunner({ dataDir, wordDelayMs: 1 }), version: 'test', open: false, log: () => {} });
  const origin = `http://127.0.0.1:${running.port}`;
  const token = new URL(running.url).searchParams.get('t')!;
  const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ui?t=${token}`, { origin });
  const messages: UiMessage[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString()) as UiMessage));
  await new Promise((resolve) => ws.once('open', resolve));
  t.after(async () => {
    ws.close();
    await running.close();
    await relay.close();
  });
  ws.send(JSON.stringify({ type: 'ui.create', name: 'Ada', provider: 'openai' } satisfies UiCommand));
  await until(() => messages.some((m) => m.type === 'local.init' && m.room), 'the room');
  assert.equal([...relay.rooms.values()][0]!.snapshot().settings.provider, 'openai');
  const post = (name: string, body: Buffer) => fetch(`${origin}/upload?t=${token}&name=${name}`, { method: 'POST', body: new Uint8Array(body), headers: { origin } });
  const sent = await post('plan.pdf', pdf());
  assert.equal(sent.status, 415);
  const said = ((await sent.json()) as { error: string }).error;
  assert.equal(said, 'plan.pdf cannot be attached here because Codex cannot be given PDFs. Attach the pages as pictures, or the text as a text file.');
  assert.equal(said, notAttachedSaid('plan.pdf', whyNotShown({ kind: 'pdf', size: 1 }, 'openai')!, 'openai'), 'the same words a seat in a browser says');
  assert.equal((await post('shot.png', png(3, 2))).status, 200, 'a picture is taken');
});

/* ---------- making a room from a browser ---------- */

test('making a room from a browser offers Claude or OpenAI, by the same rules as the app, behind the relay\'s password', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: 'tide pool lantern' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const sam = browser(url);
  t.after(async () => {
    sam.close();
    await relay.close();
  });
  await until(() => sam.of('local.init').length > 0, 'the start page');
  const refusals = () => sam.of('local.error').map((m) => [m.message, m.form]);

  // What the relay turns down, it turns down for a browser as for the app, on the form that asked.
  sam.say({ type: 'ui.create', name: 'Sam', provider: 'openai', password: 'tide pool lantern', model: 'claude-opus-5-5' });
  await until(() => refusals().length === 1, 'a Claude model in a room on OpenAI to be refused');
  assert.deepEqual(refusals()[0], ['claude-opus-5-5 is not one of the models Codex offers, and this room runs on OpenAI. Pick one from the list.', 'create']);
  sam.say({ type: 'ui.create', name: 'Sam', provider: 'openai', password: 'tide pool lantern', model: 'gpt-5.5', effort: 'max' });
  await until(() => refusals().length === 2, 'an effort the model does not take to be refused');
  assert.match(String(refusals()[1]![0]), /^GPT-5\.5 does not take max effort/);
  sam.say({ type: 'ui.create', name: 'Sam', provider: 'openai', password: 'tide pool lantern', repo: 'https://github.com/you/project' });
  await until(() => refusals().length === 3, 'a repository in a room on OpenAI to be refused');
  assert.deepEqual(refusals()[2], [OPENAI_NO_REPOSITORY, 'create']);
  sam.say({ type: 'ui.create', name: 'Sam', provider: 'openai', model: 'gpt-5.5', effort: 'high' });
  await until(() => refusals().length === 4, 'the password to be asked for');
  assert.equal(sam.of('local.error')[3]!.field, 'password', 'a room on OpenAI needs the relay\'s password too');
  assert.equal(relay.rooms.size, 0, 'nothing was made');

  sam.say({ type: 'ui.create', name: 'Sam', provider: 'openai', password: 'tide pool lantern', model: 'gpt-5.5', effort: 'high', web: false });
  await inRoom(sam);
  assert.deepEqual(sam.page.view!.settings, { provider: 'openai', model: 'gpt-5.5', effort: 'high', web: false, workspace: null });
  assert.equal(sam.page.view!.host, null, 'a room made from a browser has no host');
  assert.equal([...relay.rooms.values()][0]!.snapshot().settings.provider, 'openai', 'the relay made it on OpenAI, for good');
  const hello = sam.toRelay.filter((m) => m.type === 'hello').at(-1)!;
  assert.equal((hello.room as { settings: Partial<RoomSettings> }).settings.provider, 'openai');
  // A change of provider later is refused, from a browser as from the app.
  sam.say({ type: 'ui.settings', model: 'claude-opus-5-5' });
  await until(() => refusals().length === 5, 'a Claude model to be refused in the room');
  assert.match(String(refusals()[4]![0]), /not one of the models Codex offers/);

  // A Claude room from a browser is made as before, with no provider written.
  sam.say({ type: 'ui.leave' });
  sam.say({ type: 'ui.create', name: 'Sam', password: 'tide pool lantern' });
  await until(() => sam.page.view !== null && sam.page.view.settings.provider === undefined && sam.page.view.settings.model === 'claude-opus-5-5', 'the Claude room');
});

/* ---------- the invitation ---------- */

test('the invitation asks the relay what the room runs on, and says what each way in needs for it', async (t) => {
  const appFile = join(mkdtempSync(join(tmpdir(), 'mp-both-app-')), 'co-op-mode.cjs');
  writeFileSync(appFile, '#!/usr/bin/env node\n');
  const seatAssets = { html: '<!doctype html><title>Room</title>', css: '', js: '' };
  const relay = await startRelay({ port: 0, host: '127.0.0.1', seatAssets, appFile });
  const base = `http://127.0.0.1:${relay.port}`;
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  t.after(() => relay.close());
  const peek = (room: string) =>
    new Promise<RelayMessage[]>((resolve) => {
      const socket = new WebSocket(url, { origin: base });
      const got: RelayMessage[] = [];
      socket.on('message', (raw) => got.push(JSON.parse(raw.toString()) as RelayMessage));
      socket.on('open', () => socket.send(JSON.stringify({ type: 'peek', v: PROTOCOL_VERSION, room })));
      socket.on('close', () => resolve(got));
    });

  // A room on OpenAI says so; a Claude room is answered exactly as before, with nothing about a provider.
  const adaPc = computer('ada-inv', 'plan', 'key');
  const ada = app(url, 'Ada', { create: true, settings: { provider: 'openai' } }, adaPc.runner);
  const openai = await ada.session.start();
  const cy = app(url, 'Cy', { create: true }, new SimulatedRunner({ dataDir: mkdtempSync(join(tmpdir(), 'mp-both-cy-')), wordDelayMs: 1 }));
  const claude = await cy.session.start();
  t.after(() => {
    ada.session.close();
    cy.session.close();
  });
  assert.deepEqual(await peek(openai.code!), [{ type: 'peeked', host: 'none', provider: 'openai' }]);
  assert.deepEqual(await peek(claude.code!), [{ type: 'peeked', host: 'none' }]);
  process.env.FAKE_CODEX_KEYED = '1';
  t.after(() => delete process.env.FAKE_CODEX_KEYED);
  await ada.session.setHost(true, 5);
  await until(() => ada.session.view!.host !== null && !ada.session.view!.host.away, 'the host');
  assert.deepEqual(await peek(openai.code!), [{ type: 'peeked', host: 'here', provider: 'openai' }]);
  // Nothing more than that: not the model, the people, or anything said.
  const [answer] = await peek(openai.code!);
  assert.deepEqual(Object.keys(answer!).sort(), ['host', 'provider', 'type']);

  // The page says it for both until the relay has answered, and has the words for each provider ready.
  const page = await (await fetch(`${base}/join`)).text();
  const shown = page.replace(/<span data-provider-says="(claude|openai)" hidden>[^<]*<\/span>/g, '');
  assert.match(shown, /It is a shared room for <span data-provider-says=" ">Claude Code or for OpenAI's Codex<\/span>/);
  assert.match(shown, /and <span data-provider-says=" ">the program the room runs on, signed in: Claude Code for a Claude room, or Codex for a room on OpenAI<\/span>\. In a room with a host, the host runs every message, so you need nothing more\./);
  // For a room on OpenAI: Codex and a ChatGPT plan or a key, for the app; nothing for a browser while it has a host.
  assert.ok(page.includes('<span data-provider-says="openai" hidden>Codex, signed in, since this room runs on OpenAI</span>'));
  assert.ok(page.includes('<span data-provider-says="openai" hidden>ChatGPT plan or API key</span>'));
  assert.ok(page.includes('<span data-provider-says="claude" hidden>Claude plan or API key</span>'));
  assert.match(page, /<span data-provider-says=" claude"> In a room with a shared repository, the app also shows the project running and has a terminal\.<\/span>/, 'not said for a room on OpenAI, which cannot have one');
  assert.match(page, /<p data-hosted-says="here" hidden>This room has a host: one computer that runs every message to <span data-ai>Claude<\/span>, on its own API key<span data-key-from><\/span>\. So you need nothing but this page/);
  assert.match(page, /<p data-hosted-says="here away" hidden>While the room has its host, every message runs there, yours too, so you need only the app\.<\/p>/);
  // The script asks, and shows the words for the provider it is told of.
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1]!;
  assert.ok(script.includes("showProvider(said.provider === 'openai' ? 'openai' : 'claude');"));
  assert.ok(script.includes("name.textContent = provider === 'openai' ? 'Codex' : 'Claude';"));
  assert.ok(script.includes("from.textContent = provider === 'openai' ? ' from OpenAI' : '';"));
  // A relay without the seat page asks too, so that its one way in, the app, names the program the room needs.
  const plain = await startRelay({ port: 0, host: '127.0.0.1', appFile });
  t.after(() => plain.close());
  const one = await (await fetch(`http://127.0.0.1:${plain.port}/join`)).text();
  assert.ok(one.includes('<span data-provider-says="openai" hidden>Codex, signed in, since this room runs on OpenAI</span>') && !one.includes('id="way-browser"'));
  // The landing page names both, from a browser too.
  const front = await (await fetch(`${base}/`)).text();
  assert.match(front, /Join a room with its code, or make one, on Claude or on OpenAI, in this browser or on a phone\./);
});

/* ---------- "Send it from my computer" in a room on OpenAI ---------- */

test('in a room on OpenAI with no host, someone with the app sends a browser\'s waiting message on their own Codex', async (t) => {
  process.env.FAKE_CODEX_KEYED = '1';
  delete process.env.FAKE_CODEX_DELAY_MS;
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // Cy's own Codex is on a ChatGPT plan; his folder kept for hosting is not signed in, and the room has no host.
  const cyPc = computer('cy-take', 'plan');
  const cy = app(url, 'Cy', { create: true, settings: { provider: 'openai', model: 'gpt-6-sol' } }, cyPc.runner);
  const room = await cy.session.start();
  const sam = browser(url);
  t.after(async () => {
    sam.close();
    cy.session.close();
    await relay.close();
    delete process.env.FAKE_CODEX_KEYED;
    delete process.env.CODEX_HOME;
  });
  sam.say({ type: 'ui.join', code: room.code!, name: 'Sam' });
  await inRoom(sam);
  sam.say({ type: 'ui.send', text: 'Name three rivers in Peru.' });
  await until(() => cy.session.view!.queue.length === 1, "Sam's message in line");
  assert.equal(cy.session.view!.turn, null, 'it waits for a host');

  process.env.CODEX_HOME = cyPc.home;
  cy.session.takeQueued(cy.session.view!.queue[0]!.requestId);
  await until(() => sam.events('reply').length === 1, 'the reply');
  const taken = sam.events('taken')[0]!;
  assert.deepEqual([taken.memberId, taken.from], [cy.session.memberId, sam.page.me]);
  const prompt = sam.events('prompt')[0]!;
  assert.deepEqual([prompt.memberId, prompt.text], [cy.session.memberId, 'Name three rivers in Peru.']);
  const reply = sam.events('reply')[0]!;
  assert.deepEqual([reply.memberId, reply.host], [cy.session.memberId, undefined], "Cy's own message now, run on his own computer");
  assert.equal(reply.text, 'reply#1 to: [Cy]: Name three rivers in Peru.', "by Codex, in Sam's words, as Cy's");
  assert.equal(reply.model, 'gpt-6-sol');
  assert.deepEqual([reply.usage.plan, reply.usage.costUsd], [true, null], "on Cy's own ChatGPT plan: tokens, and no dollars");
  assert.equal(cyPc.claude.ran, 0, 'Claude Code was never asked');
  assert.equal(sam.of('local.taken').length, 1);
});

/** A Claude Code that is not on this computer at all. */
class NoClaudeHere extends NoClaude {
  override async info(): Promise<RunnerInfo> {
    return { kind: 'claude' as const, ready: false, summary: 'Claude Code not found', problems: ['Claude Code was not found on this computer.'], workspace: { ready: false, problems: [] }, details: {} };
  }
}

test('"Send it from my computer" asks this computer for the room\'s own program: Codex in a room on OpenAI, not Claude Code', async (t) => {
  Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });
  process.env.FAKE_CODEX_KEYED = '1';
  delete process.env.FAKE_CODEX_DELAY_MS;
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  t.after(async () => {
    await relay.close();
    delete process.env.FAKE_CODEX_KEYED;
    delete process.env.CODEX_HOME;
  });
  // The room is made on OpenAI by someone else; Sam waits in it from a browser.
  const adaPc = computer('ada-take', 'plan');
  const ada = app(relayUrl, 'Ada', { create: true, settings: { provider: 'openai' } }, adaPc.runner);
  const room = await ada.session.start();
  t.after(() => ada.session.close());
  const sam = browser(relayUrl);
  t.after(() => sam.close());
  sam.say({ type: 'ui.join', code: room.code!, name: 'Sam' });
  await inRoom(sam);

  /** An app on a computer of its own, joined to the room, with its page's socket open. */
  async function person(name: string, runner: TurnRunner) {
    const dataDir = mkdtempSync(join(tmpdir(), `mp-both-${name}-`));
    const running = await startClient({ relayUrl, port: 0, dataDir, runner, version: 'test', open: false, log: () => {} });
    const origin = `http://127.0.0.1:${running.port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ui?t=${new URL(running.url).searchParams.get('t')}`, { origin });
    const messages: UiMessage[] = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString()) as UiMessage));
    await new Promise((resolve) => ws.once('open', resolve));
    t.after(async () => {
      ws.close();
      await running.close();
    });
    ws.send(JSON.stringify({ type: 'ui.join', code: room.code!, name } satisfies UiCommand));
    await until(() => messages.some((m) => m.type === 'local.init' && m.room), `${name} in the room`);
    return { say: (cmd: UiCommand) => ws.send(JSON.stringify(cmd)), errors: () => messages.filter((m) => m.type === 'local.error').map((m) => (m as { message: string }).message) };
  }

  // Dee has Claude Code, ready, but no Codex: she is told why she cannot, in Codex's words, and the message stays Sam's.
  const deePc = computer('dee-take', 'plan', 'none', join(tmpdir(), 'no-such-codex-here'));
  const dee = await person('Dee', new ProviderRunners(new NoClaude(), new CodexRunner({ dataDir: join(deePc.root, 'data'), codexPath: join(tmpdir(), 'no-such-codex-here'), hostHome: deePc.host })));
  sam.say({ type: 'ui.send', text: 'Which river is longest?' });
  await until(() => ada.session.view!.queue.length === 1, "Sam's message in line");
  const waiting = ada.session.view!.queue[0]!;
  dee.say({ type: 'ui.queue.take', requestId: waiting.requestId });
  await until(() => dee.errors().length === 1, 'Dee to be told');
  assert.match(dee.errors()[0]!, /Codex/, `Codex's own problem: ${dee.errors()[0]}`);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(ada.session.view!.queue.map((q) => [q.requestId, q.memberId]), [[waiting.requestId, sam.page.me]], "it is still Sam's, and waits");
  assert.equal(sam.events('taken').length, 0);

  // Eli has Codex on his own plan and no Claude Code at all: he can, and it runs on his Codex.
  const eliPc = computer('eli-take', 'plan');
  process.env.CODEX_HOME = eliPc.home;
  const eliClaude = new NoClaudeHere();
  const eli = await person('Eli', new ProviderRunners(eliClaude, new CodexRunner({ dataDir: join(eliPc.root, 'data'), codexPath: fakeCodex, hostHome: eliPc.host })));
  eli.say({ type: 'ui.queue.take', requestId: waiting.requestId });
  await until(() => sam.events('reply').length === 1, "the reply, on Eli's computer");
  assert.deepEqual(eli.errors(), []);
  const reply = sam.events('reply')[0]!;
  assert.equal(nameOfMember(sam.page.view!, reply.memberId), 'Eli');
  assert.equal(reply.host, undefined);
  assert.equal(reply.text, 'reply#1 to: [Eli]: Which river is longest?');
  assert.equal(reply.usage.plan, true);
  assert.equal(eliClaude.ran, 0);
});

const nameOfMember = (view: RoomView, id: string): string | undefined => view.members.find((m) => m.id === id)?.name;

test('the line says a taken message runs on the taker\'s own Codex in a room on OpenAI, and names Codex where it names Claude', () => {
  const queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: 'hello', plus: [] }];
  const fresh = [{ requestId: 'r2', memberId: 's', queuedAt: 0, text: '', plus: [], fresh: 'summary' as const }];
  const name = (id: string) => (id === 's' ? 'Sam' : 'Ada');
  const openai = lineUpHtml(queue, { me: 'a', name, seat: () => 0, opened: new Set(), ai: 'Codex', program: 'Codex', waits: () => true, take: () => true });
  assert.match(openai, /title="It becomes your own message, in the same place in the line\. It runs on your computer, with your own Codex, and your account pays for it\.">Send it from my computer/);
  assert.match(openai, /Sent from a browser, so it waits until the room has a host, or until someone with the app sends it from their own computer\./);
  assert.match(lineUpHtml(fresh, { me: 'a', name, seat: () => 0, opened: new Set(), ai: 'Codex' }), /Compacts the conversation\. Codex writes a note to carry on from\./);
  const claude = lineUpHtml(queue, { me: 'a', name, seat: () => 0, opened: new Set(), waits: () => true, take: () => true });
  assert.match(claude, /It runs on your computer, with your own Claude Code, and your account pays for it\./);
});

/* ---------- the watch page ---------- */

test('what the watch page says of a browser\'s waiting message and of one taken, in the room\'s own words', () => {
  const members = [
    { id: 'c', name: 'Cy', online: true },
    { id: 's', name: 'Sam', online: true, browser: true as const },
  ];
  // Only a browser's message, in a room with no host, waits for one.
  assert.equal(waitsForHost({ members, host: null }, 's'), true);
  assert.equal(waitsForHost({ members, host: { memberId: 'c', limitUsd: null, since: 0 } }, 's'), false);
  assert.equal(waitsForHost({ members, host: null }, 'c'), false);
  const event = { seq: 3, ts: 0, type: 'taken' as const, memberId: 'c', from: 's' };
  const name = (id: string) => members.find((m) => m.id === id)!.name;
  assert.equal(takenSaid(event, name, null, 'Codex'), "Cy took Sam's message, which was waiting for a host, to send it from their own computer, with their own Codex, on their own account.");
  assert.equal(takenSaid(event, name, 'c', 'Codex'), "You took Sam's message, which was waiting for a host, to send it from your own computer, with your own Codex, on your own account.");
  assert.equal(takenSaid(event, name, 's'), "Cy took your message, which was waiting for a host, to send it from their own computer, with their own Claude Code, on their own account.");
  // The watch page draws its line and its events with these, as the room's page does.
  const watch = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'watch', 'app.ts'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(watch, /takenSaid\(event, nameOf, null, PROVIDER_NAMES\[providerOf\(view\.settings\)\]\.program\)/);
  assert.match(watch, /waits: \(entry\) => waitsForHost\(view, entry\.memberId\)/);
  assert.match(watch, /m\.browser \? 'in a browser' : ''/);
});

test('someone watching a room on OpenAI is told of browser seats, of a message taken, and of Codex, as the room is', async (t) => {
  process.env.FAKE_CODEX_KEYED = '1';
  delete process.env.FAKE_CODEX_DELAY_MS;
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const cyPc = computer('cy-watch', 'key');
  const cy = app(url, 'Cy', { create: true, settings: { provider: 'openai' } }, cyPc.runner);
  const room = await cy.session.start();
  const sam = browser(url);
  t.after(async () => {
    sam.close();
    cy.session.close();
    await relay.close();
    delete process.env.FAKE_CODEX_KEYED;
    delete process.env.CODEX_HOME;
  });
  sam.say({ type: 'ui.join', code: room.code!, name: 'Sam' });
  await inRoom(sam);
  cy.session.setWatch(true);
  await until(() => !!cy.session.view!.watch?.key, 'the watch link');
  const watcher = new WebSocket(url, { origin: `http://127.0.0.1:${relay.port}` });
  const seen: RelayMessage[] = [];
  watcher.on('message', (raw) => seen.push(JSON.parse(raw.toString()) as RelayMessage));
  await new Promise((resolve) => watcher.once('open', resolve));
  t.after(() => watcher.terminate());
  watcher.send(JSON.stringify({ type: 'watch', v: PROTOCOL_VERSION, key: cy.session.view!.watch!.key }));
  await until(() => seen.some((m) => m.type === 'welcome'), 'the watcher to be let in');
  const welcome = seen.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }>;
  const view = viewFromSnapshot(welcome.room);
  for (const m of seen.slice(seen.indexOf(welcome) + 1)) applyMessage(view, m);
  watcher.on('message', (raw) => applyMessage(view, JSON.parse(raw.toString()) as RelayMessage));
  assert.equal(view.settings.provider, 'openai', 'the watcher knows the room runs on OpenAI');
  assert.equal(view.members.find((m) => m.name === 'Sam')!.browser, true, 'and that Sam is in a browser');

  sam.say({ type: 'ui.send', text: 'Is it going to rain?' });
  await until(() => view.queue.length === 1, 'the watcher to see it wait');
  assert.equal(waitsForHost(view, view.queue[0]!.memberId), true, 'waiting for a host, as the watch page says');
  process.env.CODEX_HOME = cyPc.home;
  cy.session.takeQueued(cy.session.view!.queue[0]!.requestId);
  await until(() => view.events.some((e) => e.type === 'reply'), 'the watcher to see the reply');
  const taken = view.events.find((e): e is Extract<RoomEvent, { type: 'taken' }> => e.type === 'taken')!;
  const name = (id: string) => view.members.find((m) => m.id === id)!.name;
  assert.equal(takenSaid(taken, name, null, 'Codex'), "Cy took Sam's message, which was waiting for a host, to send it from their own computer, with their own Codex, on their own account.");
  const reply = view.events.find((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply')!;
  assert.equal(reply.text, 'reply#1 to: [Cy]: Is it going to rain?');
  assert.ok(reply.usage.estimated, 'on his key, by OpenAI\'s prices');
});
