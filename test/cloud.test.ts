// The cloud service's parts on their own: prices, the spending record, the model proxy, the Boat client (against a fake
// Boat), the relay's side of the cloud link, and the room loop's cap on machines. The whole thing end to end, with
// machines that run the real host, is in cloudE2e.test.ts.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { BoatProvider } from '../src/cloud/boat.ts';
import { costOf } from '../src/cloud/prices.ts';
import type { CommandResult, Vm, VmProvider } from '../src/cloud/provider.ts';
import { proxyModel } from '../src/cloud/proxy.ts';
import { startCloud } from '../src/cloud/service.ts';
import { BUCKET_MS, CloudState, hashToken } from '../src/cloud/state.ts';
import { STATUS_POLICY, statusPage } from '../src/cloud/status.ts';
import { SUDOERS, hostConfig, hostEnv, roomEnv, setupSteps } from '../src/cloud/vmSetup.ts';
import { gatewaySaid } from '../src/client/runners/claudeCode.ts';
import { PROTOCOL_VERSION, type CloudRoom, type RelayMessage, type RoomSnapshot } from '../src/protocol.ts';
import { MemoryFileStore, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { startFakeBoat } from './fixtures/fakeBoat.ts';
import { startFakeModel } from './fixtures/fakeModel.ts';

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/* ---------- prices and the spending record ---------- */

test('a message is priced from the usage the API reports, at the published rates', () => {
  // Opus 5.5: $4 in, $20 out, $5 and $8 to write the cache for 5 minutes and an hour, $0.20 to read it.
  const opus = costOf('claude-opus-5-5', {
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 300_000,
    cache_creation: { ephemeral_5m_input_tokens: 200_000, ephemeral_1h_input_tokens: 100_000 },
    server_tool_use: { web_search_requests: 3 },
  });
  assert.equal(opus.known, true);
  assert.equal(opus.usd.toFixed(4), (4 + 2 + 0.2 + 1 + 0.8 + 0.03).toFixed(4));
  // Without the split, cache writes count at the 5-minute rate.
  assert.equal(costOf('claude-sonnet-5-5-20261101', { cache_creation_input_tokens: 1_000_000 }).usd.toFixed(4), '2.5000');
  // Haiku 5.5 is dearer for a prompt above 100,000 tokens, cache included.
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1_000_000 }).usd.toFixed(4), (0.005 + 0.5).toFixed(4));
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 50_000, cache_read_input_tokens: 60_000, output_tokens: 1_000_000 }).usd.toFixed(4), (0.025 + 0.003 + 2.5).toFixed(4));
  // A model nobody priced is counted at the dearest rates, so that no limit is too generous.
  const unknown = costOf('claude-something-new', { input_tokens: 1_000_000 });
  assert.deepEqual([unknown.known, unknown.usd], [false, 8]);
});

test('the record keeps the last 24 hours in five-minute pieces, and the month in all', () => {
  const state = new CloudState(null);
  const t0 = Date.UTC(2026, 11, 6, 12, 0, 0);
  state.charge('r1', 1, t0);
  state.charge('r1', 2, t0 + 3 * 60 * 60_000);
  state.charge('r2', 4, t0);
  assert.equal(state.spentDay('r1', t0 + 3 * 60 * 60_000), 3);
  // A day and a piece later, the first is no longer counted against the room; the month still has it.
  assert.equal(state.spentDay('r1', t0 + 24 * 60 * 60_000 + BUCKET_MS), 2);
  assert.equal(state.spentMonth(t0), 7);
  assert.equal(state.spentMonth(Date.UTC(2027, 0, 1)), 0, 'a new month starts at nothing');
  state.room('r1').tokenHash = hashToken('coop_abc');
  assert.equal(state.roomByToken('coop_abc')?.id, 'r1');
  assert.equal(state.roomByToken('coop_abd'), null);
});

/* ---------- the model proxy ---------- */

async function proxyOn(model: { url: string }, more: Partial<Parameters<typeof proxyModel>[0]> = {}) {
  const charged: { room: string; usd: number; model: string; known: boolean }[] = [];
  const opts = {
    upstream: model.url,
    apiKey: 'sk-ant-real-key-for-tests',
    roomFor: (token: string) => (token === 'coop_good' ? 'room-1' : null),
    refusal: () => null as string | null,
    charge: (room: string, usd: number, m: string, known: boolean) => charged.push({ room, usd, model: m, known }),
    ...more,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://cloud');
    if (url.pathname.startsWith('/model')) void proxyModel(opts, req, res, url.pathname.slice('/model'.length), url.search);
    else res.writeHead(404).end();
  });
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
  return { base: `http://127.0.0.1:${port}/model`, charged, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('the proxy puts the real key on a request, passes the stream on, and counts what it used', async (t) => {
  const model = await startFakeModel({ key: 'sk-ant-real-key-for-tests' });
  const proxy = await proxyOn(model);
  t.after(() => Promise.all([proxy.close(), model.close()]));
  model.usage = { input_tokens: 50_000, output_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  const answer = await fetch(`${proxy.base}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'x-api-key': 'coop_good', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'some-beta', 'content-type': 'application/json', cookie: 'a=b', 'x-other': 'no' },
    body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, max_tokens: 10, messages: [] }),
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('content-type'), 'text/event-stream');
  assert.equal(answer.headers.get('anthropic-ratelimit-requests-limit'), '50', 'the API rate headers come back');
  const text = await answer.text();
  assert.match(text, /event: message_stop/);
  const sent = model.requests.at(-1)!;
  assert.equal(sent.path, '/v1/messages');
  assert.equal(sent.headers['x-api-key'], 'sk-ant-real-key-for-tests', 'the real key goes upstream');
  assert.equal(sent.headers['anthropic-beta'], 'some-beta');
  assert.equal(sent.headers.cookie, undefined, 'only the headers the API needs are passed on');
  assert.equal(sent.headers['x-other'], undefined);
  assert.ok(!JSON.stringify(sent.headers).includes('coop_good'), 'the room token goes no further than the proxy');
  await until(() => proxy.charged.length === 1, 'the request to be counted');
  assert.equal(proxy.charged[0]!.usd.toFixed(4), '0.3000', '50,000 in and 5,000 out at Opus 5.5');
  assert.equal(proxy.charged[0]!.room, 'room-1');

  // A plain answer is counted too. A request Claude Code compressed is read through.
  const plain = await fetch(`${proxy.base}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': 'coop_good', 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body: gzipSync(JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] })),
  });
  assert.equal(plain.status, 200);
  assert.equal(((await plain.json()) as { usage: unknown }).usage !== undefined, true);
  await until(() => proxy.charged.length === 2, 'the plain answer to be counted');
  assert.equal(proxy.charged[1]!.usd.toFixed(4), '0.1500', 'at Sonnet 5.5');

  // Counting tokens is free, and is let through.
  const counted = await fetch(`${proxy.base}/v1/messages/count_tokens`, { method: 'POST', headers: { 'x-api-key': 'coop_good' }, body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }) });
  assert.deepEqual(await counted.json(), { input_tokens: 123 });
  assert.equal(proxy.charged.length, 2);
});

test('the proxy opens nothing without a room token, nothing but the model API with one, and nothing past the limit', async (t) => {
  const model = await startFakeModel({ key: 'sk-ant-real-key-for-tests' });
  let refuse: string | null = null;
  const proxy = await proxyOn(model, { refusal: () => refuse });
  t.after(() => Promise.all([proxy.close(), model.close()]));
  const post = (path: string, token: string | null, headers: Record<string, string> = {}) =>
    fetch(`${proxy.base}${path}`, { method: 'POST', headers: { ...(token ? { 'x-api-key': token } : {}), ...headers }, body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }) });

  for (const token of [null, 'coop_bad', 'sk-ant-real-key-for-tests']) {
    const answer = await post('/v1/messages', token);
    assert.equal(answer.status, 401, `${token} opens nothing`);
    assert.equal(((await answer.json()) as { error: { type: string } }).error.type, 'authentication_error');
  }
  for (const path of ['/v1/models', '/v1/files', '/v1/messages/batches', '/../status', '/api/organizations']) {
    const answer = await post(path, 'coop_good');
    assert.equal(answer.status, 404, `${path} is not reachable with a room token`);
  }
  assert.equal((await fetch(`${proxy.base}/v1/messages`, { headers: { 'x-api-key': 'coop_good' } })).status, 404, 'only POST');
  // As a bearer token it works the same.
  assert.equal((await post('/v1/messages', null, { authorization: 'Bearer coop_good' })).status, 200);
  assert.equal((await fetch(`${proxy.base}/api/hello`, { method: 'HEAD' })).status, 200, "Claude Code's warm-up is answered");

  refuse = 'This room has spent $5.00 on the model in the last 24 hours.';
  const refused = await post('/v1/messages', 'coop_good');
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('x-should-retry'), 'false');
  const said = (await refused.json()) as { type: string; error: { type: string; message: string } };
  assert.deepEqual(said, { type: 'error', error: { type: 'permission_error', message: refuse } });
  assert.equal(model.requests.filter((r) => r.headers['x-api-key'] === 'sk-ant-real-key-for-tests').length, 1, 'only the one request let through reached the API');
  // The room reads the proxy's sentence, out of what Claude Code says about an API error.
  assert.equal(gatewaySaid(`API Error: 403 ${JSON.stringify(said)}`), refuse);
  assert.equal(gatewaySaid('Something else went wrong'), 'Something else went wrong');
});

/* ---------- the Boat client, against a fake that speaks Boat's API ---------- */

test('the Boat client makes, runs in, stops, starts and deletes machines through the documented API', { skip: process.platform === 'win32' ? 'the stand-in for Boat runs its commands in bash, as a Linux machine would' : false }, async (t) => {
  const boat = await startFakeBoat({ key: 'boat_test_key', path: [] });
  t.after(() => boat.close());
  const provider = new BoatProvider({ apiUrl: boat.url, apiKey: 'boat_test_key', size: 'small', backstopSeconds: 7200, pollMs: 20 });
  const vm = await provider.create({ name: 'co-op-mode-abcd-efgh', labels: { 'co-op-mode': 'room', 'co-op-mode-room': 'abcd-efgh' }, idempotencyKey: 'k-1' });
  assert.equal(vm.state, 'running');
  const made = boat.sandboxes.get(vm.id)!;
  assert.equal(made.created.noEnv, true, "none of the Boat account's secrets go in");
  assert.equal(made.created.type, 'small');
  assert.equal(made.created.ttlSeconds, 7200, "Boat's own auto-stop is a backstop");
  assert.deepEqual(made.created.network, { mode: 'open', inbound: 'boat-only' });
  // The same request again gets the same machine.
  assert.equal((await provider.create({ name: 'co-op-mode-abcd-efgh', labels: {}, idempotencyKey: 'k-1' })).id, vm.id);
  assert.equal(boat.sandboxes.size, 1);

  const ran: CommandResult = await provider.run(vm.id, 'printf "%s|" "$SECRET"; cat', { env: { SECRET: 'env-secret' }, stdin: 'stdin-secret' });
  assert.deepEqual([ran.exitCode, ran.stdout], [0, 'env-secret|stdin-secret']);
  assert.ok(!JSON.stringify(boat.history).includes('secret'), "secrets travel in env and stdin, which Boat's history does not keep");
  assert.deepEqual((await provider.list()).map((v) => v.id), [vm.id]);

  await provider.stop(vm.id);
  assert.equal((await provider.get(vm.id)).state, 'stopped');
  await provider.start(vm.id);
  assert.equal((await provider.get(vm.id)).state, 'running');
  await provider.keepAwake!(vm.id);
  assert.equal(made.patched, 1);
  await provider.remove(vm.id);
  assert.equal((await provider.get(vm.id)).state, 'missing');
  await provider.remove(vm.id);

  const wrong = new BoatProvider({ apiUrl: boat.url, apiKey: 'boat_wrong', size: 'small', backstopSeconds: 60 });
  await assert.rejects(wrong.list(), (err: Error & { status?: number }) => err.status === 401 && !err.message.includes('boat_wrong'));
});

/* ---------- the relay's side ---------- */

type Got = RelayMessage;
/** A connection to the relay as the cloud service makes it. */
async function cloudLink(url: string, secret: string, roomLimitUsd = 5) {
  const ws = new WebSocket(url);
  const got: Got[] = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString()) as Got));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'cloud.hello', v: PROTOCOL_VERSION, secret, roomLimitUsd }));
  return { ws, got, send: (msg: unknown) => ws.send(JSON.stringify(msg)) };
}
/** A person's connection to the relay. */
async function person(url: string, room: { create: true; password?: string; cloud?: true } | { join: string }, key: string, name = 'Ada') {
  const ws = new WebSocket(url);
  const got: Got[] = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString()) as Got));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room, name, memberKey: key, client: 'test' }));
  await until(() => got.some((m) => m.type === 'welcome' || m.type === 'error'), 'the relay to answer');
  return { ws, got, send: (msg: unknown) => ws.send(JSON.stringify(msg)) };
}

test('a cloud room needs the password and a connected cloud service, and comes with its Cloud seat as its host', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-cloud-relay-'));
  const frames: string[] = [];
  const relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir, password: 'make-rooms-here', cloudSecret: 'a-secret-of-thirty-two-characters', tap: (raw) => frames.push(raw) });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  t.after(() => relay.close());
  const version = async () => ((await (await fetch(`http://127.0.0.1:${relay.port}/app/version`)).json()) as { cloud: boolean }).cloud;

  // Without a cloud service there is no cloud room, and the start page is told so.
  assert.equal(await version(), false);
  const early = await person(url, { create: true, password: 'make-rooms-here', cloud: true }, 'k'.repeat(32));
  assert.match((early.got.find((m) => m.type === 'error') as { message: string }).message, /not connected to a cloud service/);

  // A wrong secret is a wrong guess, and the connection is closed.
  const wrong = await cloudLink(url, 'not-the-secret-at-all-not-at-all');
  await until(() => wrong.got.some((m) => m.type === 'error'), 'a refusal');
  assert.equal((wrong.got[0] as { code: string }).code, 'cloud_secret');
  assert.equal(relay.cloudConnected(), false);

  const cloud = await cloudLink(url, 'a-secret-of-thirty-two-characters', 4);
  await until(() => cloud.got.some((m) => m.type === 'cloud.welcome'), 'the welcome');
  assert.deepEqual((cloud.got[0] as { rooms: CloudRoom[] }).rooms, []);
  assert.equal(await version(), true);

  // The password is still needed, the cloud or not.
  const noPassword = await person(url, { create: true, cloud: true }, 'n'.repeat(32));
  assert.equal((noPassword.got[0] as { code: string }).code, 'password');

  const ada = await person(url, { create: true, password: 'make-rooms-here', cloud: true }, 'a'.repeat(32));
  const snapshot = (ada.got[0] as { room: RoomSnapshot; memberId: string }).room;
  const cloudSeat = snapshot.members.find((m) => m.name === 'Cloud')!;
  assert.ok(cloudSeat, 'the room has a seat for its machine');
  assert.deepEqual(snapshot.host, { memberId: cloudSeat.id, limitUsd: 4, since: snapshot.host!.since, cloud: true, away: true });
  assert.equal(snapshot.ownerId, (ada.got[0] as { memberId: string }).memberId, 'the person who made it owns it');

  // The cloud service is told of the room, with the seat's key, until it says it has written the key down.
  await until(() => cloud.got.some((m) => m.type === 'cloud.room'), 'the room to reach the cloud service');
  const told = (cloud.got.find((m) => m.type === 'cloud.room') as { room: CloudRoom }).room;
  assert.equal(told.id, snapshot.id);
  assert.equal(told.hostId, cloudSeat.id);
  assert.ok(told.hostKey && told.hostKey.length >= 32);
  assert.ok(!JSON.stringify(told).includes(snapshot.code!), "the cloud service is never told the room's code");
  await new Promise((r) => setTimeout(r, 400));
  const saved = () => readFileSync(join(dataDir, `${snapshot.id}.json`), 'utf8');
  assert.ok(saved().includes(told.hostKey!), 'kept on disk until acknowledged');
  cloud.send({ type: 'cloud.ack', roomId: snapshot.id });
  await until(() => relay.rooms.get(snapshot.id)!.cloudState()!.hostKey === undefined, 'the key to be dropped');
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!saved().includes(told.hostKey!), 'and only its hash is kept after');

  // The machine connects with the seat's key, joining by the room's id, and says it hosts.
  const machine = await person(url, { join: snapshot.id }, told.hostKey!, 'Cloud');
  assert.equal((machine.got[0] as { memberId: string }).memberId, cloudSeat.id);
  machine.send({ type: 'host.set', on: true, limitUsd: 999 });
  await until(() => relay.rooms.get(snapshot.id)!.cloudState()!.online, 'the host to be there');
  assert.equal(relay.rooms.get(snapshot.id)!.snapshot().host!.limitUsd, 4, "the machine cannot raise the cloud service's limit");

  // Asleep: a message waits, and is not given to the machine even though it is connected.
  cloud.send({ type: 'cloud.sleep', roomId: snapshot.id });
  await until(() => relay.rooms.get(snapshot.id)!.cloudState()!.asleep, 'the room to sleep');
  ada.send({ type: 'turn.request', requestId: 'q1', text: 'hello' });
  await until(() => relay.rooms.get(snapshot.id)!.cloudState()!.waiting === 1, 'the message to wait');
  assert.ok(!machine.got.some((m) => m.type === 'turn.granted'));
  assert.equal(relay.rooms.get(snapshot.id)!.snapshot().host!.away, true);
  // Awake again: the machine is given it.
  cloud.send({ type: 'cloud.wake', roomId: snapshot.id });
  await until(() => machine.got.some((m) => m.type === 'turn.granted'), 'the grant');
  const turnId = (machine.got.find((m) => m.type === 'turn.granted') as { turnId: string }).turnId;
  // A turn runs: the room cannot be put to sleep under it.
  cloud.send({ type: 'cloud.sleep', roomId: snapshot.id });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(relay.rooms.get(snapshot.id)!.cloudState()!.asleep, false);
  // The machine dies under it: the cloud service says so, and the turn ends with the reason, at once.
  cloud.send({ type: 'cloud.fail', roomId: snapshot.id, turnId, reason: 'The machine stopped.' });
  await until(() => relay.rooms.get(snapshot.id)!.snapshot().events.some((e) => e.type === 'turn_failed'), 'the turn to end');
  assert.equal((relay.rooms.get(snapshot.id)!.snapshot().events.find((e) => e.type === 'turn_failed') as { reason: string }).reason, 'The machine stopped.');

  // The machine going away is not the room deciding to stop using it.
  machine.send({ type: 'host.set', on: false });
  await until(() => relay.rooms.get(snapshot.id)!.snapshot().host?.away === true, 'the host to be away');
  assert.equal(relay.rooms.get(snapshot.id)!.snapshot().host!.cloud, true);

  // A person stopping it is: the Cloud seat goes for good, and the cloud service is told the room is gone.
  ada.send({ type: 'host.set', on: false });
  await until(() => cloud.got.some((m) => m.type === 'cloud.gone'), 'the cloud service to be told');
  assert.equal(relay.rooms.get(snapshot.id)!.snapshot().host, null);
  assert.equal(relay.rooms.get(snapshot.id)!.snapshot().members.find((m) => m.id === cloudSeat.id)!.gone, true);
  const again = await person(url, { join: snapshot.id }, told.hostKey!, 'Cloud');
  assert.equal((again.got[0] as { code: string }).code, 'no_room', "the seat's key lets nobody back in");

  // A relay without a password makes no cloud rooms, whatever is connected.
  const open = await startRelay({ port: 0, host: '127.0.0.1', cloudSecret: 'a-secret-of-thirty-two-characters' });
  t.after(() => open.close());
  const openUrl = `ws://127.0.0.1:${open.port}/ws`;
  const openCloud = await cloudLink(openUrl, 'a-secret-of-thirty-two-characters');
  await until(() => openCloud.got.some((m) => m.type === 'cloud.welcome'), 'the welcome');
  const tried = await person(openUrl, { create: true, cloud: true }, 'o'.repeat(32));
  assert.match((tried.got[0] as { message: string }).message, /Only a relay with a password/);
  for (const ws of [early, wrong, cloud, noPassword, ada, machine, again, openCloud, tried]) ws.ws.close();
  assert.ok(!frames.some((f) => /sk-ant/.test(f)), 'no model key ever reached the relay');
});

test("a room's Cloud seat and sleep survive the relay's restart", () => {
  const store = new MemoryFileStore();
  const room = new Room('abcd-efgh', undefined, Date.now, () => {}, store, 'abcd-efgh-jkmn');
  room.makeCloud('k'.repeat(48), 3);
  const conn: Conn & { sent: Got[] } = { sent: [], send(m) { this.sent.push(m); }, close() {} };
  const ada = room.join('a'.repeat(64), 'Ada', conn);
  assert.equal(room.snapshot().ownerId, ada);
  room.cloudAcked();
  room.cloudSleep();
  const back = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())), Date.now, () => {}, store);
  assert.deepEqual(back.cloudState(), { ...room.cloudState()!, lastAt: back.cloudState()!.lastAt });
  assert.equal(back.cloudState()!.asleep, true);
  assert.equal(back.cloudState()!.hostKey, undefined);
});

/* ---------- the room loop: the cap on machines awake at once ---------- */

/** A provider whose machines start and run commands, and in which nothing ever connects: for the room loop alone. */
class StubProvider implements VmProvider {
  readonly name = 'a stub';
  vms = new Map<string, Vm>();
  ran: string[] = [];
  async list() {
    return [...this.vms.values()];
  }
  async get(id: string): Promise<Vm> {
    return this.vms.get(id) ?? { id, name: '', state: 'missing', labels: {} };
  }
  async create(spec: { name: string; labels: Record<string, string> }) {
    const vm: Vm = { id: `vm-${this.vms.size + 1}`, name: spec.name, state: 'running', labels: spec.labels };
    this.vms.set(vm.id, vm);
    return vm;
  }
  async start(id: string) {
    this.vms.get(id)!.state = 'running';
  }
  async stop(id: string) {
    this.vms.get(id)!.state = 'stopped';
  }
  async remove(id: string) {
    this.vms.delete(id);
  }
  async run(_id: string, command: string): Promise<CommandResult> {
    this.ran.push(command);
    return { exitCode: 0, stdout: '', stderr: '' };
  }
}

test('at the cap of machines awake at once, a room waits for one, and an idle one is put to sleep to make room', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', password: 'pw-for-rooms', cloudSecret: 'cloud-secret-for-the-cap-test' });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const provider = new StubProvider();
  const cloud = await startCloud({
    relay: url,
    secret: 'cloud-secret-for-the-cap-test',
    publicUrl: 'http://127.0.0.1:1',
    anthropicKey: 'sk-ant-unused',
    anthropicUrl: 'http://127.0.0.1:1',
    statusPassword: 'look',
    roomLimitUsd: 5,
    monthlyLimitUsd: 50,
    maxVms: 1,
    idleMs: 60 * 60_000,
    dataDir: null,
    port: 0,
    host: '127.0.0.1',
    provider,
    tickMs: 50,
  });
  t.after(() => cloud.close());
  await until(() => cloud.link.up, 'the link');
  const ada = await person(url, { create: true, password: 'pw-for-rooms', cloud: true }, 'a'.repeat(32));
  const bob = await person(url, { create: true, password: 'pw-for-rooms', cloud: true }, 'b'.repeat(32), 'Bob');
  const [roomA, roomB] = [ada, bob].map((p) => (p.got[0] as { room: RoomSnapshot }).room.id) as [string, string];
  t.after(() => [ada, bob].forEach((p) => p.ws.close()));

  ada.send({ type: 'turn.request', requestId: 'a1', text: 'hello' });
  await until(() => cloud.state.rooms.get(roomA)?.vm?.setup === 'done', "room A's machine to be made and set up");
  assert.ok(provider.ran.some((c) => c.includes('systemctl enable')), 'the host is set up as a service');
  bob.send({ type: 'turn.request', requestId: 'b1', text: 'hello' });
  await until(() => /Waiting for a free machine/.test(cloud.state.rooms.get(roomB)?.note?.text ?? ''), 'room B to wait');
  assert.equal(cloud.state.rooms.get(roomB)!.vm, null, 'one machine at most');
  // Room A's message is withdrawn and it has been quiet for a while: it is put to sleep for room B.
  ada.send({ type: 'turn.cancel', requestId: 'a1' });
  await until(() => cloud.state.rooms.get(roomA)?.live?.waiting === 0, 'the cloud service to hear of it');
  cloud.state.rooms.get(roomA)!.lastBusy = Date.now() - 120_000;
  await until(() => cloud.state.rooms.get(roomA)?.vmState === 'stopped', 'room A to sleep', 15_000);
  await until(() => cloud.state.rooms.get(roomB)?.vm?.setup === 'done', "room B's machine", 15_000);
  assert.equal(cloud.status().awake, 1);

  // The status page shows it, behind its password, with a strict policy, and shows no secret.
  const page = await fetch(`http://127.0.0.1:${cloud.port}/status`, { headers: { authorization: `Basic ${Buffer.from('op:look').toString('base64')}` } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-security-policy'), STATUS_POLICY);
  assert.match(STATUS_POLICY, /default-src 'none'/);
  const html = await page.text();
  assert.ok(html.includes(roomA) && html.includes(roomB));
  assert.ok(!/<script/i.test(html), 'no script');
  for (const record of cloud.state.rooms.values()) assert.ok(!html.includes(record.hostKey!), "no seat's key on the page");
  assert.equal((await fetch(`http://127.0.0.1:${cloud.port}/status`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${cloud.port}/status`, { headers: { authorization: `Basic ${Buffer.from('op:wrong').toString('base64')}` } })).status, 401);
});

test('the files a machine is given hold the token and the seat, and nothing more', () => {
  const env = roomEnv({ token: 'coop_token', proxyUrl: 'https://cloud.example/model' });
  assert.match(env, /^ANTHROPIC_BASE_URL=https:\/\/cloud\.example\/model$/m);
  assert.match(env, /^ANTHROPIC_API_KEY=coop_token$/m);
  assert.match(env, /^CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1$/m);
  // The host's own environment holds no token: only Claude Code, as the room's user, is given it.
  assert.equal(hostEnv(), 'CO_OP_MODE_ROOM_USER=coop-room\n');
  // sudo lets the host start the launcher as the room's user, and nothing else; the room's user gets no rule at all.
  assert.deepEqual(
    SUDOERS.split('\n').filter((line) => line && !line.startsWith('#')),
    ['Defaults!/usr/local/libexec/co-op-mode/room env_reset, !setenv', 'coop-host ALL=(coop-room) NOPASSWD: /usr/local/libexec/co-op-mode/room'],
  );
  const steps = setupSteps({ relayUrl: 'wss://relay.example.com/ws', roomId: 'abcd-efgh', hostKey: 'seat-key', token: 'coop_token', proxyUrl: 'https://cloud.example/model', limitUsd: 5 });
  assert.ok(steps.every((step) => !step.command.includes('seat-key') && !step.command.includes('coop_token')), "no secret in a command's text, which Boat keeps");
  assert.deepEqual(
    steps.filter((step) => step.stdin?.includes('coop_token') || step.stdin?.includes('seat-key')).map((step) => step.what),
    ["Writing the room's way to the model", "Writing the host's seat"],
  );
  const config = JSON.parse(hostConfig({ roomId: 'abcd-efgh', hostKey: 'seat-key', relayUrl: 'wss://relay.example.com' })) as { memberKeys: Record<string, string>; rooms: Record<string, { relay: string }> };
  assert.deepEqual(config.memberKeys, { 'abcd-efgh': 'seat-key' });
  assert.equal(config.rooms['abcd-efgh']!.relay, 'wss://relay.example.com/ws', 'noted for the relay exactly as the app writes it');
  // The status page draws without a script.
  const html = statusPage({ now: 0, provider: 'x', relay: { url: 'u', up: false }, limits: { roomUsd: 1, monthUsd: 1, maxVms: 1, idleMinutes: 1 }, month: { name: 'm', spent: 2 }, awake: 0, rooms: [], orphans: [] });
  assert.ok(!html.includes('style="'), 'no inline style, which the policy would refuse');
  assert.ok(existsSync(tmpdir()));
});
