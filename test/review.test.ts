import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { DEFAULT_SETTINGS, type RelayMessage } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn, type PersistedRoom } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';

/*
  Found in a review of who can come in: the owner, the code apart from the id, removing someone.
  Each test here failed before the fix it goes with.
*/

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const DAY = 24 * 60 * 60_000;
const fakeConn = (): Conn => ({ send() {}, close() {} });

function refusal(fn: () => void): string {
  try {
    fn();
  } catch (err) {
    return err instanceof RelayError ? err.code : String(err);
  }
  return 'allowed';
}

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('a restart does not make an owner who was connected all along look away for a week', () => {
  const clock = { now: 1_000_000 };
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => clock.now, () => {}, new MemoryFileStore(), 'abcd-efgh');
  const a = room.join('key-alice', 'Alice', fakeConn());
  room.join('key-bob', 'Bob', fakeConn());
  // Alice stays connected for eight days, and nothing in the room changes, so the last save is from the start.
  clock.now += 8 * DAY;
  const saved = JSON.parse(JSON.stringify(room.toJSON())) as PersistedRoom;
  // The relay restarts. Bob's app is back first.
  clock.now += 1000;
  const restored = Room.fromJSON(saved, () => clock.now);
  const b = restored.join('key-bob', 'Bob', fakeConn());
  assert.equal(refusal(() => restored.handle(b, { type: 'owner.set', memberId: b })), 'not_owner', 'Bob cannot take the room from Alice');
  assert.equal(restored.snapshot().ownerId, a);
  // Someone who was away when the room was saved keeps the time they left.
  const away = new Room('k7m2-x9qe', { ...DEFAULT_SETTINGS }, () => clock.now, () => {}, new MemoryFileStore(), 'abcd-efgj');
  const conn = fakeConn();
  const c = away.join('key-carol', 'Carol', conn);
  const leftAt = clock.now;
  away.disconnect(c, conn);
  clock.now += 1000;
  assert.equal(away.toJSON().members[0]!.seen, leftAt);
});

/** An app on one computer, with its page's socket open. */
async function app(t: { after(fn: () => unknown): void }, relayUrl: string, name: string, dataDir = mkdtempSync(join(tmpdir(), `mp-review-${name}-`))) {
  const running = await startClient({ relayUrl, port: 0, dataDir, runner: new SimulatedRunner({ dataDir, wordDelayMs: 1 }), version: 'test', open: false, log: () => {}, name });
  const origin = `http://127.0.0.1:${running.port}`;
  const token = new URL(running.url).searchParams.get('t')!;
  const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ui?t=${token}`, { origin });
  const messages: { type: string; [key: string]: unknown }[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => ws.once('open', resolve));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    ws.close();
    await running.close();
  };
  t.after(close);
  type Init = { room: { memberId: string; snapshot: { id: string; code: string } } | null; rooms: { id: string; code: string }[] };
  const init = () => messages.filter((m) => m.type === 'local.init').at(-1) as unknown as Init | undefined;
  const send = (cmd: unknown) => ws.send(JSON.stringify(cmd));
  const config = () => JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as { memberKeys: Record<string, string> };
  return { messages, init, send, dataDir, close, config };
}

test('typing the code a room had when you left brings you back to your seat, after the owner changed it', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = await app(t, url, 'Alice');
  const bob = await app(t, url, 'Bob');
  alice.send({ type: 'ui.create', name: 'Alice' });
  await until(() => !!alice.init()?.room, 'the room');
  const { id, code } = alice.init()!.room!.snapshot;
  bob.send({ type: 'ui.join', code, name: 'Bob' });
  await until(() => !!bob.init()?.room, 'Bob in the room');
  const seat = bob.init()!.room!.memberId;
  bob.send({ type: 'ui.leave' });
  await until(() => bob.init()?.room === null, 'Bob on the start page');
  // While Bob is away, the owner changes the code. Bob still holds his seat.
  alice.send({ type: 'ui.code' });
  await until(() => relay.rooms.get(id)!.code !== code, 'the new code');
  // Bob types the code he knows, as he would, or as a host started with --room does after a restart.
  bob.send({ type: 'ui.join', code, name: 'Bob' });
  await until(() => !!bob.init()?.room || bob.messages.some((m) => m.type === 'local.error'), 'an answer');
  assert.ok(bob.init()?.room, `Bob is back in: ${JSON.stringify(bob.messages.filter((m) => m.type === 'local.error'))}`);
  assert.equal(bob.init()!.room!.memberId, seat);
  assert.ok(bob.config().memberKeys[id], 'his seat is still on his list');
});

test("the app never sends one relay the key to a seat it holds on another, even when given that room's id", async (t) => {
  const relayA = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relayA.close());
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-review-two-relays-'));
  const first = await app(t, `ws://127.0.0.1:${relayA.port}/ws`, 'Alice', dataDir);
  first.send({ type: 'ui.create', name: 'Alice' });
  await until(() => !!first.init()?.room, 'the room on relay A');
  const { id } = first.init()!.room!.snapshot;
  const key = first.config().memberKeys[id]!;
  first.send({ type: 'ui.leave' });
  await until(() => first.init()?.room === null, 'the start page');
  await first.close();

  // Another relay, run by someone who read the room's id off its branch, and invites Alice to "room <id>" there.
  const hellos: { memberKey: string; room: unknown }[] = [];
  const http = createServer((_req, res) => res.writeHead(404).end('{}'));
  const wss = new WebSocketServer({ server: http, path: '/ws' });
  wss.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== 'hello') return;
      hellos.push(msg);
      socket.send(JSON.stringify({ type: 'error', code: 'no_room', message: 'No room with that code exists on this relay.' } satisfies RelayMessage));
    }),
  );
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => (wss.close(), http.close(() => resolve()))));
  const port = (http.address() as { port: number }).port;
  const second = await app(t, `ws://127.0.0.1:${port}/ws`, 'Alice', dataDir);
  second.send({ type: 'ui.join', code: id, name: 'Alice' });
  await until(() => hellos.length > 0 && second.messages.some((m) => m.type === 'local.error'), 'the other relay to answer');
  assert.notEqual(hellos[0]!.memberKey, key, 'the seat key for relay A did not go to relay B');
  // And that relay saying "no room" does not make the app forget the seat on relay A.
  assert.equal(second.config().memberKeys[id], key);
});
