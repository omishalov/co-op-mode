import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { PROTOCOL_VERSION, type RelayMessage } from '../src/protocol.ts';
import { startRelay } from '../src/relay/server.ts';

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function hello(url: string, room: { create: true } | { join: string }, key: string) {
  const socket = new WebSocket(url);
  const got: RelayMessage[] = [];
  socket.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room, name: 'Someone', memberKey: key, client: 'test' }));
  await until(() => got.some((m) => m.type === 'welcome' || m.type === 'error'), 'an answer');
  const welcome = got.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }> | undefined;
  const error = got.find((m) => m.type === 'error') as Extract<RelayMessage, { type: 'error' }> | undefined;
  socket.close();
  return { welcome, error };
}

test('a relay started to forget older rooms deletes them and their files, and keeps the ones made since', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-forget-'));
  const key = 'a-key-0123456789abcdef';

  const first = await startRelay({ port: 0, host: '127.0.0.1', dataDir, log: () => {} });
  const old = (await hello(`ws://127.0.0.1:${first.port}/ws`, { create: true }, key)).welcome!.room;
  await first.close();
  assert.ok(existsSync(join(dataDir, `${old.id}.json`)), 'the room was saved');
  // An attached file of that room, and one belonging to nothing, which must not be swept up with it.
  mkdirSync(join(dataDir, 'files', old.id), { recursive: true });
  writeFileSync(join(dataDir, 'files', old.id, 'f1'), 'x'.repeat(1000));
  mkdirSync(join(dataDir, 'files', 'another-room'), { recursive: true });
  writeFileSync(join(dataDir, 'files', 'another-room', 'f2'), 'kept');
  // A file that is not a room, and one that cannot be read, are both left alone.
  writeFileSync(join(dataDir, 'notes.json'), '{"createdAt":"long ago"}');
  writeFileSync(join(dataDir, 'broken.json'), '{');

  const cutoff = Date.now() + 1;
  await new Promise((r) => setTimeout(r, 5));
  const lines: string[] = [];
  const second = await startRelay({ port: 0, host: '127.0.0.1', dataDir, forgetBefore: cutoff, log: (l) => lines.push(l) });
  const url = `ws://127.0.0.1:${second.port}/ws`;
  assert.ok(!existsSync(join(dataDir, `${old.id}.json`)), 'the saved room is gone');
  assert.ok(!existsSync(join(dataDir, 'files', old.id)), 'and so are its files');
  assert.equal(readFileSync(join(dataDir, 'files', 'another-room', 'f2'), 'utf8'), 'kept');
  assert.ok(existsSync(join(dataDir, 'notes.json')) && existsSync(join(dataDir, 'broken.json')));
  assert.ok(lines.some((l) => /^deleted 1 room\(s\) made before \d{4}-\d\d-\d\dT/.test(l)), lines.join('\n'));
  assert.ok(!lines.join('\n').includes(old.code!) && !lines.join('\n').includes(old.id), 'the log names no room');
  // Even the person who had a seat in it is told there is no such room.
  assert.equal((await hello(url, { join: old.id }, key)).error?.code, 'no_room');
  assert.equal((await hello(url, { join: old.code! }, key)).error?.code, 'no_room');
  // A room made after the moment survives a restart with the same setting still in place.
  const fresh = (await hello(url, { create: true }, key)).welcome!.room;
  await second.close();
  const third = await startRelay({ port: 0, host: '127.0.0.1', dataDir, forgetBefore: cutoff, log: (l) => lines.push(l) });
  assert.ok((await hello(`ws://127.0.0.1:${third.port}/ws`, { join: fresh.id }, key)).welcome, 'the newer room is still there');
  assert.equal(lines.filter((l) => l.startsWith('deleted ')).length, 1, 'nothing more was deleted');
  await third.close();
});

test('the relay refuses a moment it cannot read, or one that has not come yet', () => {
  const run = (when: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'relay', '--port', '0', '--data', mkdtempSync(join(tmpdir(), 'mp-forget-cli-')), '--forget-rooms-before', when], { encoding: 'utf8', timeout: 20_000 });
  const nonsense = run('last tuesday-ish');
  assert.notEqual(nonsense.status, 0);
  assert.match(nonsense.stderr + nonsense.stdout, /takes a date and time, such as 2026-12-06T02:00:00Z/);
  const later = run(new Date(Date.now() + 86_400_000).toISOString());
  assert.notEqual(later.status, 0);
  assert.match(later.stderr + later.stdout, /must be a moment that has already passed/);
});

test("the app's settings file, with its keys, can be read only by the account it runs as", { skip: process.platform === 'win32' && 'Windows keeps no such mark on a file' }, async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', log: () => {} });
  t.after(() => relay.close());
  const parent = mkdtempSync(join(tmpdir(), 'mp-private-'));

  // A folder the app makes is closed from the start.
  const made = join(parent, 'made-by-the-app');
  const one = await startClient({ relayUrl: `ws://127.0.0.1:${relay.port}/ws`, port: 0, dataDir: made, runner: new SimulatedRunner({ dataDir: made, wordDelayMs: 1 }), version: 'test', open: false, log: () => {}, name: 'Pat' });
  t.after(() => one.close());
  assert.equal(statSync(made).mode & 0o077, 0, 'nobody else can look into a folder the app made');
  // Making a room writes the settings file for the first time, with this computer's key to the room in it.
  const page = new WebSocket(`ws://127.0.0.1:${one.port}/ui?t=${new URL(one.url).searchParams.get('t')}`, { origin: `http://127.0.0.1:${one.port}` });
  t.after(() => page.close());
  await new Promise((resolve) => page.once('open', resolve));
  page.send(JSON.stringify({ type: 'ui.create', name: 'Pat' }));
  await until(() => existsSync(join(made, 'config.json')) && readFileSync(join(made, 'config.json'), 'utf8').includes('memberKeys'), 'the settings file');
  assert.match(readFileSync(join(made, 'config.json'), 'utf8'), /"memberKeys": \{\s+"[a-z0-9-]+": "/, 'it holds a key');
  assert.equal(statSync(join(made, 'config.json')).mode & 0o077, 0, 'and nobody else can read it');

  // A settings file left open by an older version is closed when the app starts, and stays closed when saved.
  const older = join(parent, 'from-before');
  mkdirSync(older, { mode: 0o755 });
  writeFileSync(join(older, 'config.json'), JSON.stringify({ name: 'Pat', memberKeys: { 'k7m2-x9qd': 'a-secret-key-0123456789' }, rooms: {} }), { mode: 0o644 });
  const two = await startClient({ relayUrl: `ws://127.0.0.1:${relay.port}/ws`, port: 0, dataDir: older, runner: new SimulatedRunner({ dataDir: older, wordDelayMs: 1 }), version: 'test', open: false, log: () => {}, name: 'Pat' });
  t.after(() => two.close());
  assert.equal(statSync(join(older, 'config.json')).mode & 0o077, 0, 'the old file was closed');
  assert.equal(statSync(older).mode & 0o777, 0o755, 'a folder that was already there is left as its owner set it');
  assert.ok(readdirSync(older).includes('config.json'));
});
