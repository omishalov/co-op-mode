import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { relayAsksPassword } from '../src/client/update.ts';
import { PROTOCOL_VERSION, type RelayMessage } from '../src/protocol.ts';
import { PASSWORD_NEEDED, PASSWORD_WRONG, startRelay } from '../src/relay/server.ts';
import { OLD_ENV_PREFIX } from '../src/compat.ts';

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const SECRET = 'correct horse battery staple';
const MINUTE = 60_000;

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

type Hello = { create: true; password?: unknown } | { join: string };
async function hello(url: string, room: Hello, key: string) {
  const socket = new WebSocket(url);
  const got: RelayMessage[] = [];
  socket.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room, name: 'Someone', memberKey: key, client: 'test' }));
  await until(() => got.some((m) => m.type === 'welcome' || m.type === 'error'), 'an answer');
  const welcome = got.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }> | undefined;
  const error = got.find((m) => m.type === 'error') as Extract<RelayMessage, { type: 'error' }> | undefined;
  if (error) socket.close();
  return { socket, got, welcome, error };
}

/** Every file under a folder, as text. */
function everything(dir: string): string {
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .map((path) => (statSync(path).isDirectory() ? everything(path) : readFileSync(path, 'utf8')))
    .join('\n');
}

/* ---------- the relay ---------- */

test('a relay with a password: making a room needs it, joining does not, and a wrong one is told apart from none', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-pass-'));
  const lines: string[] = [];
  const relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir, password: SECRET, log: (l) => lines.push(l) });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;

  assert.deepEqual((await hello(url, { create: true }, 'a-key-0123456789abcdef')).error, { type: 'error', code: 'password', message: PASSWORD_NEEDED });
  assert.deepEqual((await hello(url, { create: true, password: '' }, 'a-key-0123456789abcdef')).error?.message, PASSWORD_NEEDED);
  assert.deepEqual((await hello(url, { create: true, password: 42 }, 'a-key-0123456789abcdef')).error?.message, PASSWORD_NEEDED);
  assert.deepEqual((await hello(url, { create: true, password: 'Correct horse battery staple' }, 'a-key-0123456789abcdef')).error, { type: 'error', code: 'password', message: PASSWORD_WRONG });
  assert.deepEqual((await hello(url, { create: true, password: `${SECRET} ` }, 'a-key-0123456789abcdef')).error?.message, PASSWORD_WRONG);
  assert.equal(PASSWORD_NEEDED, 'This relay asks for a password to make a room. Ask whoever runs it for the password. Joining a room needs only its code.');
  assert.equal(PASSWORD_WRONG, "That is not this relay's password. Check it with whoever runs the relay.");
  assert.equal(relay.rooms.size, 0);

  const alice = await hello(url, { create: true, password: SECRET }, 'alice-key-0123456789abcdef');
  assert.ok(alice.welcome);
  // Joining needs only the code. A password sent along with a join is not looked at.
  const bob = await hello(url, { join: alice.welcome.room.code! }, 'bob-key-0123456789abcdef');
  assert.ok(bob.welcome);
  alice.socket.send(JSON.stringify({ type: 'chat.send', text: 'hello' }));
  await until(() => relay.rooms.get(alice.welcome!.room.id)!.snapshot().events.some((e) => e.type === 'chat'), 'the chat');
  alice.socket.close();
  bob.socket.close();
  await relay.close();

  // It is nowhere: not in the log, the saved rooms, or anything sent to anyone.
  assert.deepEqual(lines.slice(0, 1), ["Making a room on this relay needs its password. Joining a room needs only the room's code."]);
  for (const text of [lines.join('\n'), everything(dataDir), JSON.stringify(alice.got), JSON.stringify(bob.got)]) assert.ok(!text.includes(SECRET) && !text.includes('horse'));
});

test('a relay without a password says so when it starts, and lets anyone make a room', async (t) => {
  const lines: string[] = [];
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: '', log: (l) => lines.push(l) });
  t.after(() => relay.close());
  assert.deepEqual(lines, ['Anyone who can reach this relay can make rooms on it.']);
  const made = await hello(`ws://127.0.0.1:${relay.port}/ws`, { create: true, password: 'anything' }, 'a-key-0123456789abcdef');
  assert.ok(made.welcome);
  made.socket.close();
});

test('the relay says whether it needs a password in /app/version, with a build to hand out or without', async (t) => {
  const appFile = join(mkdtempSync(join(tmpdir(), 'mp-pass-app-')), 'co-op-mode.cjs');
  writeFileSync(appFile, '#!/usr/bin/env node\n');
  const locked = await startRelay({ port: 0, host: '127.0.0.1', password: SECRET, appFile });
  const fromSource = await startRelay({ port: 0, host: '127.0.0.1', password: SECRET });
  const open = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => Promise.all([locked.close(), fromSource.close(), open.close()]));
  const said = async (port: number) => {
    const answer = await fetch(`http://127.0.0.1:${port}/app/version`);
    return [answer.status, ((await answer.json()) as { makeRoomPassword: unknown }).makeRoomPassword];
  };
  assert.deepEqual(await said(locked.port), [200, true]);
  assert.deepEqual(await said(fromSource.port), [404, true]);
  assert.deepEqual(await said(open.port), [404, false]);
  // Only the yes or no: the answer holds nothing of the password.
  assert.ok(!(await (await fetch(`http://127.0.0.1:${locked.port}/app/version`)).text()).includes(SECRET));
  assert.equal(await relayAsksPassword(`ws://127.0.0.1:${locked.port}/ws`), true);
  assert.equal(await relayAsksPassword(`ws://127.0.0.1:${fromSource.port}/ws`), true);
  assert.equal(await relayAsksPassword(`ws://127.0.0.1:${open.port}/ws`), false);
  assert.equal(await relayAsksPassword('ws://127.0.0.1:1/ws'), null, 'a relay that cannot be reached says nothing');
});

test('a wrong password counts as a guess and a missing one does not; while waiting, even the right one is not checked', async (t) => {
  const clock = { now: 1_000_000 };
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: SECRET, now: () => clock.now });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  for (let i = 0; i < 15; i++) assert.equal((await hello(url, { create: true }, 'a-key-0123456789abcdef')).error?.message, PASSWORD_NEEDED);
  for (let i = 0; i < 10; i++) assert.equal((await hello(url, { create: true, password: `guess ${i}` }, 'a-key-0123456789abcdef')).error?.message, PASSWORD_WRONG);
  const right = await hello(url, { create: true, password: SECRET }, 'a-key-0123456789abcdef');
  assert.equal(right.error?.code, 'slow_down');
  assert.equal(relay.rooms.size, 0);
  clock.now += 10 * MINUTE + 1;
  const later = await hello(url, { create: true, password: SECRET }, 'a-key-0123456789abcdef');
  assert.ok(later.welcome);
  later.socket.close();
});

/* ---------- the command line ---------- */

/** Starts "co-op-mode relay" from source and collects what it prints until it is listening, then stops it. */
async function relayPrints(args: string[], env: Record<string, string>): Promise<{ out: string; code: number | null }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-pass-cli-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'relay', '--port', '0', '--data', dataDir, ...args], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const ended = new Promise<number | null>((resolve) => child.on('exit', resolve));
  await Promise.race([until(() => out.includes('listening on'), 'the relay to start', 20_000), ended]);
  if (child.exitCode === null) child.kill();
  return { out, code: await ended };
}

test('co-op-mode relay: the password from the environment or the flag, the flag winning, never printed', async () => {
  const fromEnv = await relayPrints([], { CO_OP_MODE_RELAY_PASSWORD: SECRET });
  assert.match(fromEnv.out, /Making a room on this relay needs its password/);
  const fromFlag = await relayPrints(['--password', SECRET], {});
  assert.match(fromFlag.out, /Making a room on this relay needs its password/);
  const emptied = await relayPrints(['--password='], { CO_OP_MODE_RELAY_PASSWORD: SECRET });
  assert.match(emptied.out, /Anyone who can reach this relay can make rooms on it/, 'an empty flag wins, and means none');
  const none = await relayPrints([], {});
  assert.match(none.out, /Anyone who can reach this relay can make rooms on it/);
  // The name from before the rename, which the live relay's host still sets, is read when the new one is not set.
  const fromOldName = await relayPrints([], { [`${OLD_ENV_PREFIX}RELAY_PASSWORD`]: SECRET });
  assert.match(fromOldName.out, /Making a room on this relay needs its password/);
  const newWins = await relayPrints([], { [`${OLD_ENV_PREFIX}RELAY_PASSWORD`]: SECRET, CO_OP_MODE_RELAY_PASSWORD: '' });
  assert.match(newWins.out, /Anyone who can reach this relay can make rooms on it/, 'the new name wins, even set to nothing');
  for (const run of [fromEnv, fromFlag, emptied, none, fromOldName, newWins]) assert.ok(!run.out.includes(SECRET));

  const trusted = await relayPrints([], { CO_OP_MODE_TRUST_PROXY: '2' });
  assert.match(trusted.out, /counted by the address that the 2 proxies in front of the relay report/);
  const trustedOld = await relayPrints([], { [`${OLD_ENV_PREFIX}TRUST_PROXY`]: '2' });
  assert.match(trustedOld.out, /counted by the address that the 2 proxies in front of the relay report/);
  const trustedBoth = await relayPrints([], { [`${OLD_ENV_PREFIX}TRUST_PROXY`]: '2', CO_OP_MODE_TRUST_PROXY: '1' });
  assert.match(trustedBoth.out, /the proxy in front of the relay reports/);
  const flagWins = await relayPrints(['--trust-proxy', '1'], { CO_OP_MODE_TRUST_PROXY: '2' });
  assert.match(flagWins.out, /the proxy in front of the relay reports/);
  const bad = await relayPrints(['--trust-proxy', 'yes'], {});
  assert.equal(bad.code, 1);
  assert.match(bad.out, /--trust-proxy \(or CO_OP_MODE_TRUST_PROXY\) is how many proxies sit in front of the relay/);
});

/* ---------- the app ---------- */

/**
 * Stands between the app and a relay and writes down everything the app sends. It answers plain HTTP with
 * nothing useful, so the app learns that the relay needs a password only when it is refused.
 */
async function spy(t: { after(fn: () => unknown): void }, target: string) {
  const sent: { type: string; room?: { create?: true; join?: string; password?: string } }[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => wss.once('listening', resolve));
  wss.on('connection', (client) => {
    const upstream = new WebSocket(target);
    const waiting: string[] = [];
    upstream.on('open', () => waiting.splice(0).forEach((m) => upstream.send(m)));
    client.on('message', (raw) => {
      const text = raw.toString();
      sent.push(JSON.parse(text));
      if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
      else waiting.push(text);
    });
    upstream.on('message', (raw) => client.readyState === WebSocket.OPEN && client.send(raw.toString()));
    upstream.on('close', () => client.close());
    client.on('close', () => upstream.close());
  });
  t.after(() => new Promise<void>((done) => {
    for (const c of wss.clients) c.terminate();
    wss.close(() => done());
  }));
  return {
    url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}/ws`,
    sent,
    hellos: () => sent.filter((m) => m.type === 'hello'),
    /** Cuts every connection, as a dropped network would. */
    drop: () => wss.clients.forEach((c) => c.terminate()),
  };
}

/** An app on one computer, with its page's socket open. */
async function app(t: { after(fn: () => unknown): void }, relayUrl: string, name: string, dataDir = mkdtempSync(join(tmpdir(), `mp-pass-${name}-`))) {
  const logged: string[] = [];
  const running = await startClient({ relayUrl, port: 0, dataDir, runner: new SimulatedRunner({ dataDir, wordDelayMs: 1 }), version: 'test', open: false, log: (l) => logged.push(l), name });
  const origin = `http://127.0.0.1:${running.port}`;
  const token = new URL(running.url).searchParams.get('t')!;
  const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ui?t=${token}`, { origin });
  const messages: { type: string; [key: string]: unknown }[] = [];
  const raw: string[] = [];
  ws.on('message', (data) => {
    raw.push(data.toString());
    messages.push(JSON.parse(data.toString()));
  });
  await new Promise((resolve) => ws.once('open', resolve));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    ws.close();
    await running.close();
  };
  t.after(close);
  type Init = { relayPassword: string; room: { memberId: string; snapshot: { id: string; code: string } } | null; rooms: { id: string; code: string }[] };
  const init = () => messages.filter((m) => m.type === 'local.init').at(-1) as unknown as Init | undefined;
  const errors = () => messages.filter((m) => m.type === 'local.error') as unknown as { message: string; form?: string; field?: string }[];
  const send = (cmd: unknown) => ws.send(JSON.stringify(cmd));
  const config = (): { relayPasswords?: Record<string, string> } => (existsSync(join(dataDir, 'config.json')) ? JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) : {});
  return { messages, raw, logged, init, errors, send, dataDir, config, close };
}

test('the app: asks for the password when the relay says it needs one, before anyone tries', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: SECRET });
  t.after(() => relay.close());
  const alice = await app(t, `ws://127.0.0.1:${relay.port}/ws`, 'Alice');
  alice.send({ type: 'ui.hello' });
  await until(() => alice.init()?.relayPassword === 'needed', 'the page to be told');
  const open = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => open.close());
  const bob = await app(t, `ws://127.0.0.1:${open.port}/ws`, 'Bob');
  bob.send({ type: 'ui.hello' });
  await until(() => !!bob.init(), 'the page');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(bob.init()!.relayPassword, 'none');
});

test('the app: types the password once, sends it only to that relay and only to make a room, and never shows it back', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: SECRET });
  t.after(() => relay.close());
  const front = await spy(t, `ws://127.0.0.1:${relay.port}/ws`);
  const alice = await app(t, front.url, 'Alice');
  alice.send({ type: 'ui.hello' });
  await until(() => !!alice.init(), 'the page');
  assert.equal(alice.init()!.relayPassword, 'none', 'the relay has not said, through this door');

  // Without a password: refused, and the page is now asked for one, beside the box.
  alice.send({ type: 'ui.create', name: 'Alice' });
  await until(() => alice.errors().length === 1, 'the refusal');
  assert.deepEqual(alice.errors()[0], { type: 'local.error', message: PASSWORD_NEEDED, form: 'create', field: 'password' });
  assert.equal(alice.init()!.relayPassword, 'needed');
  assert.equal(front.hellos()[0]!.room!.password, undefined);

  // A wrong one: refused with the other message, and not kept.
  alice.send({ type: 'ui.create', name: 'Alice', password: 'not it' });
  await until(() => alice.errors().length === 2, 'the second refusal');
  assert.deepEqual(alice.errors()[1], { type: 'local.error', message: PASSWORD_WRONG, form: 'create', field: 'password' });
  assert.equal(alice.config().relayPasswords?.[front.url], undefined);

  // The right one: a room, and the password is kept for this relay.
  alice.send({ type: 'ui.create', name: 'Alice', password: SECRET });
  await until(() => !!alice.init()?.room, 'the room');
  assert.deepEqual(alice.config().relayPasswords, { [front.url]: SECRET });
  assert.equal(alice.init()!.relayPassword, 'saved');
  const { code } = alice.init()!.room!.snapshot;
  alice.send({ type: 'ui.chat', text: 'hello' });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(front.sent.filter((m) => m.type !== 'hello').every((m) => !JSON.stringify(m).includes(SECRET)), 'only a hello carries it');
  // The connection drops: the app comes back by the room's id, without the password.
  front.drop();
  await until(() => front.hellos().length === 4, 'the app to come back');

  // A second room: not asked again.
  alice.send({ type: 'ui.leave' });
  await until(() => alice.init()?.room === null, 'the start page');
  alice.send({ type: 'ui.create', name: 'Alice' });
  await until(() => alice.init()?.room?.snapshot.code !== undefined && alice.init()!.room!.snapshot.code !== code, 'the second room');
  assert.equal(relay.rooms.size, 2);

  // Joining, even the first room again, sends no password.
  alice.send({ type: 'ui.leave' });
  await until(() => alice.init()?.room === null, 'the start page');
  alice.send({ type: 'ui.join', name: 'Alice', code });
  await until(() => alice.init()?.room?.snapshot.code === code, 'back in the first room');
  const hellos = front.hellos();
  assert.deepEqual(
    hellos.map((h) => [h.room!.create ? 'create' : 'join', h.room!.password ?? null]),
    [
      ['create', null],
      ['create', 'not it'],
      ['create', SECRET],
      ['join', null],
      ['create', SECRET],
      ['join', null],
    ],
  );

  // The page never had it, and neither had the console.
  assert.ok(!alice.raw.join('\n').includes(SECRET), 'never sent to the page');
  assert.ok(!alice.logged.join('\n').includes(SECRET), 'never printed');
  // Nor did anything the relay holds.
  for (const room of relay.rooms.values()) assert.ok(!JSON.stringify(room.toJSON()).includes(SECRET));

  // Forgetting it: gone from the file, and the box is back.
  alice.send({ type: 'ui.leave' });
  await until(() => alice.init()?.room === null, 'the start page');
  alice.send({ type: 'ui.forgetPassword' });
  await until(() => alice.init()?.relayPassword === 'needed', 'the box to come back');
  assert.deepEqual(alice.config().relayPasswords, {});
  assert.ok(!readFileSync(join(alice.dataDir, 'config.json'), 'utf8').includes(SECRET));
});

test('the app: a saved password is never sent to another relay, and one the relay turns down is dropped', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: SECRET });
  t.after(() => relay.close());
  const first = await spy(t, `ws://127.0.0.1:${relay.port}/ws`);
  const other = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => other.close());
  const second = await spy(t, `ws://127.0.0.1:${other.port}/ws`);

  const dataDir = mkdtempSync(join(tmpdir(), 'mp-pass-shared-'));
  // Saved for the first relay, and a stale one for an address that only differs by its path.
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ name: 'Alice', memberKeys: {}, rooms: {}, relayPasswords: { [first.url]: SECRET, [second.url.replace('/ws', '/')]: 'elsewhere' } }));
  const onSecond = await app(t, second.url, 'Alice', dataDir);
  onSecond.send({ type: 'ui.hello' });
  await until(() => !!onSecond.init(), 'the page');
  assert.equal(onSecond.init()!.relayPassword, 'none');
  onSecond.send({ type: 'ui.create', name: 'Alice' });
  await until(() => !!onSecond.init()?.room, 'a room on the second relay');
  assert.equal(second.hellos()[0]!.room!.password, undefined, 'the first relay\'s password did not go to the second');
  await onSecond.close();

  // The first relay's password changes. The saved one is turned down, dropped, and the box comes back.
  await relay.close();
  const changed = await startRelay({ port: relay.port, host: '127.0.0.1', password: 'a new one' });
  t.after(() => changed.close());
  const onFirst = await app(t, first.url, 'Alice', dataDir);
  onFirst.send({ type: 'ui.hello' });
  await until(() => onFirst.init()?.relayPassword === 'saved', 'the page');
  onFirst.send({ type: 'ui.create', name: 'Alice' });
  await until(() => onFirst.errors().length === 1, 'the refusal');
  assert.deepEqual(onFirst.errors()[0], { type: 'local.error', message: PASSWORD_WRONG, form: 'create', field: 'password' });
  assert.equal(onFirst.init()!.relayPassword, 'needed');
  assert.equal(onFirst.config().relayPasswords?.[first.url], undefined);
  onFirst.send({ type: 'ui.create', name: 'Alice', password: 'a new one' });
  await until(() => !!onFirst.init()?.room, 'the room');
  assert.equal(onFirst.config().relayPasswords?.[first.url], 'a new one');
});

test('the app: being asked to slow down shows in the form, and never takes a known room off the list', async (t) => {
  const clock = { now: 1_000_000 };
  const relay = await startRelay({ port: 0, host: '127.0.0.1', now: () => clock.now });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = await app(t, url, 'Alice');
  const bob = await app(t, url, 'Bob');
  alice.send({ type: 'ui.create', name: 'Alice' });
  await until(() => !!alice.init()?.room, 'the room');
  const { id, code } = alice.init()!.room!.snapshot;
  bob.send({ type: 'ui.join', name: 'Bob', code });
  await until(() => !!bob.init()?.room, 'Bob in');
  bob.send({ type: 'ui.leave' });
  await until(() => bob.init()?.room === null, 'Bob out');
  // The code changes while Bob is away. His app has not heard the new one, so it does not know it is his room's.
  alice.send({ type: 'ui.code' });
  await until(() => relay.rooms.get(id)!.code !== code, 'the new code');
  const fresh = relay.rooms.get(id)!.code;

  // Others on this network type ten wrong codes.
  for (let i = 0; i < 10; i++) {
    const s = new WebSocket(url);
    await new Promise((r) => s.once('open', r));
    s.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room: { join: `qqqq-qq${i}q` }, name: 'X', memberKey: `guess-${i}-0123456789abcdef`, client: 'test' }));
    await new Promise((r) => s.once('close', r));
  }
  bob.send({ type: 'ui.join', name: 'Bob', code: fresh });
  await until(() => bob.errors().length === 1, 'the answer');
  assert.deepEqual(bob.errors()[0], { type: 'local.error', message: 'Too many wrong room codes or passwords have come from your network. Wait about 10 minutes, then try again.', form: 'join' });
  assert.deepEqual(bob.init()!.rooms.map((r) => r.id), [id], 'the room stays on his list');
  assert.ok(JSON.parse(readFileSync(join(bob.dataDir, 'config.json'), 'utf8')).memberKeys[id], 'and his seat is kept');
  // The code his app remembers finds his seat, and coming back to it is never slowed down.
  bob.send({ type: 'ui.join', name: 'Bob', code });
  await until(() => !!bob.init()?.room, 'Bob back by the old code');
  bob.send({ type: 'ui.leave' });
  await until(() => bob.init()?.room === null, 'Bob out');
  // Nor by the id, as the list does.
  bob.send({ type: 'ui.join', name: 'Bob', code: id });
  await until(() => !!bob.init()?.room, 'Bob back by the list');
  bob.send({ type: 'ui.leave' });
  await until(() => bob.init()?.room === null, 'Bob out');
  // Making a room is not slowed on a relay with no password: there is no secret to check.
  bob.send({ type: 'ui.create', name: 'Bob' });
  await until(() => !!bob.init()?.room, "Bob's own room");
});
