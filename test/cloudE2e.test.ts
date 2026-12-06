// A room hosted in the cloud, end to end: a relay; the cloud service; a fake Boat whose machines are folders with local
// processes, which download the app from the relay and run it as the room's host under a stand-in for systemd; the
// stand-in for Claude Code in each machine, pointed at the cloud service's model proxy; and a fake model API behind the
// proxy, which takes only the operator's key. Nothing here calls a real model or a real Boat.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { FileCache } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { BoatProvider } from '../src/cloud/boat.ts';
import { startCloud, type CloudOptions, type RunningCloud } from '../src/cloud/service.ts';
import { PROTOCOL_VERSION, type RelayMessage, type RoomEvent } from '../src/protocol.ts';
import { startRelay } from '../src/relay/server.ts';
import { startFakeBoat } from './fixtures/fakeBoat.ts';
import { startFakeModel } from './fixtures/fakeModel.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform === 'win32' ? 'the machines are Linux machines, with bash and systemd' : false;

async function until(check: () => boolean, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
const freePort = async (): Promise<number> => {
  const server = createServer();
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
  await new Promise((r) => server.close(r));
  return port;
};
/** Every file under a folder, for looking for what must not be there. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile() && statSync(path).size < 50 * 1024 * 1024) found.push(path);
  }
  return found;
}
const holding = (dir: string, secret: string): string[] => filesUnder(dir).filter((file) => readFileSync(file).includes(secret));
/** The environments of the processes running in one fake machine, from /proc. */
function machineEnvs(machineDir: string): string[] {
  const envs: string[] = [];
  for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    try {
      const env = readFileSync(`/proc/${pid}/environ`, 'utf8');
      if (env.includes(`FAKE_ROOT=${machineDir}\u0000`)) envs.push(env);
    } catch {
      /* gone, or not ours */
    }
  }
  return envs;
}

test('a room hosted in the cloud: made, woken, run through the proxy, limited, put to sleep, restarted, crashed, ended', { skip, timeout: 190_000 }, async (t) => {
  const realKey = `sk-ant-api03-${randomBytes(24).toString('hex')}-the-operators-key`;
  const boatKey = `boat_${randomBytes(16).toString('hex')}`;
  const secret = randomBytes(24).toString('hex');

  // The stand-in for Claude Code, on each machine's PATH as "claude".
  const bin = mkdtempSync(join(tmpdir(), 'mp-cloud-bin-'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, 'test', 'fixtures', 'fake-claude.mjs')}" "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  // What the relay hands out as its build of the app: a launcher for the app's source.
  const appDir = mkdtempSync(join(tmpdir(), 'mp-cloud-app-'));
  const launcher = join(appDir, 'co-op-mode.cjs');
  writeFileSync(
    launcher,
    `const { spawnSync } = require('node:child_process');\n` +
      `const done = spawnSync(process.execPath, ['--import', ${JSON.stringify(import.meta.resolve('tsx'))}, ${JSON.stringify(join(ROOT, 'test', 'fixtures', 'cloudHostApp.mjs'))}, ...process.argv.slice(2)], { stdio: 'inherit' });\n` +
      `process.exit(done.status === null ? 1 : done.status);\n`,
  );

  const model = await startFakeModel({ key: realKey });
  // At Opus 5.5's prices, 50,000 tokens in and 5,000 out are $0.30 a request.
  model.usage = { input_tokens: 50_000, output_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const boat = await startFakeBoat({
    key: boatKey,
    // The stand-in first: a real Claude Code may sit beside node.
    path: [bin, dirname(process.execPath)],
    env: (dir, home) => ({ FAKE_CLAUDE_API: '1', FAKE_CLAUDE_PROJECTS: join(home, '.fake-claude-projects'), CO_OP_MODE_MACHINE_ROOT: dir }),
  });
  const frames: string[] = [];
  const relayData = mkdtempSync(join(tmpdir(), 'mp-cloud-relay-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir: relayData, password: 'room-making-password', cloudSecret: secret, appFile: launcher, tap: (raw) => frames.push(raw) });
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;

  const cloudPort = await freePort();
  const cloudData = mkdtempSync(join(tmpdir(), 'mp-cloud-data-'));
  const cloudLog: string[] = [];
  const settings: CloudOptions = {
    relay: relayUrl,
    secret,
    publicUrl: `http://127.0.0.1:${cloudPort}`,
    anthropicKey: realKey,
    anthropicUrl: model.url,
    statusPassword: 'status-password',
    roomLimitUsd: 0.8,
    monthlyLimitUsd: 100,
    maxVms: 3,
    idleMs: 4000,
    dataDir: cloudData,
    port: cloudPort,
    host: '127.0.0.1',
    provider: new BoatProvider({ apiUrl: boat.url, apiKey: boatKey, size: 'small', backstopSeconds: 10_800, pollMs: 25 }),
    tickMs: 100,
    log: (line) => cloudLog.push(line),
  };
  let cloud: RunningCloud = await startCloud(settings);
  t.after(async () => {
    await cloud.close();
    await relay.close();
    await boat.close();
    await model.close();
  });
  await until(() => cloud.link.up, 'the cloud service to connect to the relay', 10_000);

  // Ada makes a room hosted in the cloud. Her own computer never runs anything in it.
  const messages: SessionMessage[] = [];
  const adaData = mkdtempSync(join(tmpdir(), 'mp-cloud-ada-'));
  const ada = new RoomSession({
    relayUrl,
    name: 'Ada',
    memberKey: `ada-${randomBytes(16).toString('hex')}`,
    target: { create: true, password: 'room-making-password', cloud: true },
    runner: new SimulatedRunner({ dataDir: adaData }),
    files: new FileCache(adaData),
    client: 'test',
    onMessage: (m) => messages.push(m),
  });
  t.after(() => ada.close());
  const made = await ada.start();
  const roomId = made.id;
  const cloudSeat = made.host!.memberId;
  assert.equal(made.host!.cloud, true);
  const view = () => ada.view!;
  const replies = () => view().events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');
  const failed = () => view().events.filter((e): e is Extract<RoomEvent, { type: 'turn_failed' }> => e.type === 'turn_failed');
  const record = () => cloud.state.rooms.get(roomId)!;
  const machine = () => boat.sandboxes.get(record().vm!.id)!;
  await until(() => record()?.hostKey !== null && relay.rooms.get(roomId)!.cloudState()!.hostKey === undefined, 'the seat key to be handed over and dropped by the relay', 10_000);
  assert.equal(record().vm, null, 'no machine until a message needs one');

  // 1. The first message: the machine is made, set up, and its host runs the turn through the proxy.
  ada.sendPrompt('hello from the start page');
  await until(() => replies().length === 1, 'the first reply');
  const first = replies()[0]!;
  assert.equal(first.host, cloudSeat, 'run on the room machine');
  assert.match(first.text, /^reply#1 to: /);
  assert.equal(boat.calls['POST sandboxes'], 1);
  const box = machine();
  assert.equal(box.created.noEnv, true);
  assert.ok(model.requests.length >= 1);
  assert.ok(model.requests.every((r) => r.headers['x-api-key'] === realKey), 'every request reached the API with the real key, put on by the proxy');
  assert.ok(model.requests.every((r) => !JSON.stringify(r.headers).includes('coop_')), 'and never with the room token');
  await until(() => cloud.state.spentDay(roomId, Date.now()) > 0.29, 'the spending to be counted');
  assert.equal(cloud.state.spentDay(roomId, Date.now()).toFixed(2), '0.30');
  writeFileSync(join(box.home, 'marker.txt'), 'made in the first turn\n');

  // 2. Quiet: the machine is put to sleep, and messages wait for it.
  await until(() => box.state === 'archived' && record().vmState === 'stopped', 'the machine to be stopped after the quiet period', 30_000);
  await until(() => view().host?.away === true, 'the room to show its host away');
  assert.equal(relay.rooms.get(roomId)!.cloudState()!.asleep, true);

  // 3. A message wakes it: the same machine, with its files kept.
  ada.sendPrompt('second message');
  await until(() => replies().length === 2, 'the second reply');
  assert.equal(boat.calls['POST sandboxes'], 1, 'not made again');
  assert.ok((boat.calls['POST resume'] ?? 0) >= 1, 'started again');
  assert.equal(readFileSync(join(box.home, 'marker.txt'), 'utf8'), 'made in the first turn\n');
  assert.equal(cloud.state.spentDay(roomId, Date.now()).toFixed(2), '0.60');

  // 4. The cloud service restarts while the machine is awake. It takes up where it was, and puts the machine to sleep.
  await cloud.close();
  cloud = await startCloud(settings);
  assert.equal(record().vm!.id, box.id, 'the machine is known again after the restart');
  assert.equal(record().vmState, 'running');
  assert.equal(cloud.state.spentDay(roomId, Date.now()).toFixed(2), '0.60', 'spending survives the restart');
  await until(() => cloud.link.up, 'the link again', 10_000);
  await until(() => box.state === 'archived', 'the restarted service to put the machine to sleep', 30_000);

  // 5. The machine dies in the middle of a turn: the turn ends with a plain reason, soon, and is not run again.
  model.hold = true;
  const heldBefore = model.held;
  ada.sendPrompt('third message, which will not finish');
  await until(() => model.held > heldBefore, 'the turn to be waiting on the model');
  const crashedAt = Date.now();
  boat.crash(box.id);
  await until(() => failed().length === 1, 'the turn to be ended');
  assert.ok(Date.now() - crashedAt < 25_000, "ended by the cloud service, before the relay's own 30-second timeout");
  assert.match(failed()[0]!.reason, /machine in the cloud stopped before the reply was finished/);
  model.hold = false;
  model.release();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(replies().length, 2, 'nothing was run again by itself');

  // 6. The next message starts the machine again from its failed state, and runs.
  ada.sendPrompt('fourth message');
  await until(() => replies().length === 3, 'the reply after the crash');
  assert.equal(boat.calls['POST sandboxes'], 1);
  assert.equal(cloud.state.spentDay(roomId, Date.now()).toFixed(2), '0.90');

  // 7. Over the room's limit: the proxy refuses, and the room reads why.
  ada.sendPrompt('fifth message');
  await until(() => failed().length === 2, 'the refusal');
  assert.match(failed()[1]!.reason, /limit in the cloud is \$0\.80/);
  assert.equal(replies().length, 3);

  // 8. No key in the machine: not in its files, its logs, its processes' environments, or the commands it was sent.
  const token = /^ANTHROPIC_API_KEY=(.+)$/m.exec(readFileSync(join(box.home, '.co-op-mode-cloud', 'host.env'), 'utf8'))![1]!;
  assert.match(token, /^coop_/);
  assert.deepEqual(holding(boat.root, realKey), [], 'no file in any machine holds the real key');
  assert.ok(existsSync(join(box.dir, 'var', 'log', 'co-op-mode-host.log')), "the host's log is there to look in");
  assert.ok(!JSON.stringify(boat.history).includes(realKey) && !JSON.stringify(boat.history).includes(token), 'no secret in the commands Boat keeps');
  const envs = machineEnvs(box.dir);
  assert.ok(envs.length > 0 && envs.some((env) => env.includes(`ANTHROPIC_API_KEY=${token}`)), "the host's processes are found, with the room token");
  assert.ok(envs.every((env) => !env.includes(realKey)), 'no process in the machine has the real key in its environment');
  assert.ok(!cloudLog.join('\n').includes(realKey) && !cloudLog.join('\n').includes(token), "the cloud service's log has neither");

  // 9. The relay never received a model key, or the room token.
  assert.ok(frames.length > 10);
  assert.ok(!frames.some((f) => f.includes(realKey) || f.includes(token)));
  assert.deepEqual(holding(relayData, realKey), []);

  // 10. A stolen token: it reaches only the model API, only for its own room, and none of what else there is.
  const proxy = `http://127.0.0.1:${cloudPort}/model`;
  const steal = (path: string, init: RequestInit = {}) => fetch(`${proxy}${path}`, { method: 'POST', ...init, headers: { 'x-api-key': token, 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });
  for (const path of ['/v1/models', '/v1/files', '/v1/organizations/api_keys', '/v1/messages/batches']) assert.equal((await steal(path, { body: '{}' })).status, 404, path);
  // A way out of /model is taken apart before it arrives, and lands on the status page, which wants its own password.
  assert.equal((await steal('/../status', { method: 'GET' })).status, 401);
  const asRoom = await steal('/v1/messages', { body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }) });
  assert.equal(asRoom.status, 403, "it spends only the room's own limit, which is used up");
  const status = await fetch(`http://127.0.0.1:${cloudPort}/status`, { headers: { authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}` } });
  assert.equal(status.status, 401, 'it does not open the status page');
  const asCloud = new WebSocket(relayUrl);
  const said: RelayMessage[] = [];
  asCloud.on('message', (raw) => said.push(JSON.parse(raw.toString()) as RelayMessage));
  await new Promise((r) => asCloud.once('open', r));
  asCloud.send(JSON.stringify({ type: 'cloud.hello', v: PROTOCOL_VERSION, secret: token, roomLimitUsd: 1000 }));
  await until(() => said.length > 0, 'the relay to answer', 5000);
  assert.equal((said[0] as { code: string }).code, 'cloud_secret', 'it does not open the relay as the cloud service');
  asCloud.close();
  // Another room in the cloud is not reached by it: that room spends nothing.
  const bobData = mkdtempSync(join(tmpdir(), 'mp-cloud-bob-'));
  const bob = new RoomSession({ relayUrl, name: 'Bob', memberKey: `bob-${randomBytes(16).toString('hex')}`, target: { create: true, password: 'room-making-password', cloud: true }, runner: new SimulatedRunner({ dataDir: bobData }), files: new FileCache(bobData), client: 'test', onMessage: () => {} });
  t.after(() => bob.close());
  const bobRoom = (await bob.start()).id;
  await steal('/v1/messages', { body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }) });
  assert.equal(cloud.state.spentDay(bobRoom, Date.now()), 0);

  // The status page shows the room and its spending, behind its password.
  const page = await fetch(`http://127.0.0.1:${cloudPort}/status`, { headers: { authorization: `Basic ${Buffer.from('op:status-password').toString('base64')}` } });
  const html = await page.text();
  assert.ok(html.includes(roomId) && html.includes('$0.90 of $0.80'));
  assert.ok(!html.includes(token) && !html.includes(realKey) && !html.includes(made.code!));

  // 11. The room stops using the cloud: its machine is deleted, and its token opens nothing any more.
  void ada.setHost(false);
  await until(() => !boat.sandboxes.has(box.id), 'the machine to be deleted', 30_000);
  await until(() => !cloud.state.rooms.has(roomId), 'the room to be forgotten', 10_000);
  assert.equal((await steal('/v1/messages', { body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }) })).status, 401);
  assert.equal(view().host, null);
});
