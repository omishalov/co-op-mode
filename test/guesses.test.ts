import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { LIMITS, PROTOCOL_VERSION, type RelayMessage } from '../src/protocol.ts';
import { clientAddress, forwardedEntries, limitKey } from '../src/relay/address.ts';
import { GuessLimit, slowDownMessage } from '../src/relay/guesses.ts';
import { startRelay } from '../src/relay/server.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MINUTE = 60_000;

/* ---------- which address a request came from ---------- */

test('an address counts as itself; IPv6 counts by its /64, and IPv4 written as IPv6 is the IPv4 address', () => {
  assert.equal(limitKey('203.0.113.9'), '203.0.113.9');
  assert.equal(limitKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(limitKey('::ffff:cb00:7109'), '203.0.113.9', 'the same, written in hex');
  assert.equal(limitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(limitKey('2001:db8:1:2::1'), '2001:db8:1:2::/64', 'another address in the same /64 counts the same');
  assert.equal(limitKey('2001:0DB8:0001:0002:0:0:0:ffff'), '2001:db8:1:2::/64', 'written out in full, in capitals');
  assert.notEqual(limitKey('2001:db8:1:3::1'), limitKey('2001:db8:1:2::1'), 'the next /64 is someone else');
  assert.equal(limitKey('fe80::1%eth0'), 'fe80:0:0:0::/64', 'a zone is left off');
  assert.equal(limitKey('::1'), '0:0:0:0::/64');
  assert.equal(limitKey(''), 'unknown');
});

test('with no proxies trusted, no forwarding header is read, whatever it says', () => {
  assert.equal(clientAddress('198.51.100.7', '1.2.3.4', 0), '198.51.100.7');
  assert.equal(clientAddress('198.51.100.7', ['1.2.3.4', '5.6.7.8'], 0), '198.51.100.7');
  assert.equal(clientAddress('::ffff:198.51.100.7', undefined, 0), '198.51.100.7');
});

test('behind proxies, the address is the entry that many from the right; anything further left is the visitor\'s own', () => {
  const proxy = '10.0.0.5';
  // One proxy: it wrote the last entry. A visitor who sent their own header only added to the left of it.
  assert.equal(clientAddress(proxy, '203.0.113.9', 1), '203.0.113.9');
  assert.equal(clientAddress(proxy, '6.6.6.6, 203.0.113.9', 1), '203.0.113.9', 'a spoofed entry on the left is not believed');
  assert.equal(clientAddress(proxy, ['6.6.6.6', '203.0.113.9'], 1), '203.0.113.9', 'repeated headers read as one');
  assert.equal(clientAddress(proxy, '6.6.6.6,1.1.1.1 ,  203.0.113.9', 1), '203.0.113.9');
  // Two proxies: the second from the right is what the outer one saw.
  assert.equal(clientAddress(proxy, '6.6.6.6, 203.0.113.9, 10.0.0.2', 2), '203.0.113.9');
  // A port or brackets, as some proxies write them.
  assert.equal(clientAddress(proxy, '203.0.113.9:51234', 1), '203.0.113.9');
  assert.equal(clientAddress(proxy, '[2001:db8:1:2::9]:443', 1), '2001:db8:1:2::/64');
  assert.equal(clientAddress(proxy, '2001:db8:1:2::9', 1), '2001:db8:1:2::/64');
  // Missing, too short, or not an address: the socket's own.
  assert.equal(clientAddress(proxy, undefined, 1), proxy);
  assert.equal(clientAddress(proxy, '', 1), proxy);
  assert.equal(clientAddress(proxy, '203.0.113.9', 2), proxy);
  assert.equal(clientAddress(proxy, 'unknown', 1), proxy);
  assert.equal(clientAddress(proxy, 'not an address, 203.0.113.9', 2), proxy);
  assert.deepEqual(forwardedEntries(' a , ,b,'), ['a', 'b']);
});

/* ---------- the limit itself ---------- */

test('ten wrong answers in ten minutes make an address wait, until the oldest of them is ten minutes old', () => {
  let now = 1_000_000;
  const limit = new GuessLimit({ now: () => now });
  assert.equal(LIMITS.guessFailures, 10);
  assert.equal(LIMITS.guessWindowMs, 10 * MINUTE);
  for (let i = 0; i < 9; i++) {
    limit.fail('a');
    now += 10_000;
  }
  assert.equal(limit.wait('a'), 0, 'nine is not too many');
  limit.fail('a');
  assert.equal(limit.wait('a'), 10 * MINUTE - 90_000, 'it waits until the first of the ten is ten minutes old');
  assert.equal(limit.wait('b'), 0, 'another address is not affected');
  now += 10 * MINUTE - 90_000;
  assert.equal(limit.wait('a'), 0, 'one has aged out, so it may try again');
  limit.fail('a');
  assert.equal(limit.wait('a'), 10_000, 'and is stopped again by the next wrong one');
  now += 10 * MINUTE;
  assert.equal(limit.wait('a'), 0);
  assert.equal(limit.size, 0, 'an address with nothing recent is forgotten');
});

test('wrong answers spread out, fewer than ten in any ten minutes, never add up to a wait', () => {
  let now = 0;
  const limit = new GuessLimit({ now: () => now });
  for (let i = 0; i < 50; i++) {
    limit.fail('a');
    assert.equal(limit.wait('a'), 0);
    now += 70_000;
  }
});

test('the limit remembers a bounded number of addresses: expired ones go first, then the oldest', () => {
  let now = 0;
  const limit = new GuessLimit({ now: () => now, addresses: 3, failures: 2 });
  for (const address of ['a', 'b', 'c']) {
    limit.fail(address);
    limit.fail(address);
  }
  assert.ok(limit.wait('a') > 0);
  limit.fail('d');
  assert.equal(limit.size, 3);
  assert.equal(limit.wait('a'), 0, 'the address that failed longest ago was dropped to make room');
  assert.ok(limit.wait('b') > 0 && limit.wait('c') > 0);
  // Once the window has passed, the next wrong answer clears out every address that has nothing recent.
  now += 11 * MINUTE;
  limit.fail('e');
  assert.equal(limit.size, 1);
  // The default holds twenty thousand.
  const big = new GuessLimit({ now: () => now });
  for (let i = 0; i < LIMITS.guessAddresses + 500; i++) big.fail(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
  assert.equal(big.size, LIMITS.guessAddresses);
});

test('the message says roughly how long to wait', () => {
  assert.equal(slowDownMessage(30_000), 'Too many wrong room codes or passwords have come from your network. Wait about a minute, then try again.');
  assert.equal(slowDownMessage(8.5 * MINUTE), 'Too many wrong room codes or passwords have come from your network. Wait about 9 minutes, then try again.');
});

/* ---------- through the relay ---------- */

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

type Hello = { create: true; password?: string } | { join: string };
/** Says hello as a visitor would, from the address in `from` when the relay trusts a proxy. */
async function hello(url: string, room: Hello, key: string, from?: string) {
  const socket = new WebSocket(url, from ? { headers: { 'x-forwarded-for': from } } : {});
  const got: RelayMessage[] = [];
  socket.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room, name: 'Someone', memberKey: key, client: 'test' }));
  await until(() => got.some((m) => m.type === 'welcome' || m.type === 'error'), 'an answer');
  const welcome = got.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }> | undefined;
  const error = got.find((m) => m.type === 'error') as Extract<RelayMessage, { type: 'error' }> | undefined;
  if (error) socket.close();
  return { socket, welcome, error };
}

async function watch(url: string, key: string, from?: string): Promise<RelayMessage> {
  const socket = new WebSocket(url, from ? { headers: { 'x-forwarded-for': from } } : {});
  const got: RelayMessage[] = [];
  socket.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ type: 'watch', v: PROTOCOL_VERSION, key }));
  await until(() => got.some((m) => m.type === 'welcome' || m.type === 'error'), 'an answer');
  socket.close();
  return got.find((m) => m.type === 'welcome' || m.type === 'error')!;
}

/** A wrong code that is not any room's, in the shape a code has. */
const wrong = (i: number) => `zzzz-zz${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;

async function relayWithClock(t: { after(fn: () => unknown): void }, trustProxies = 1) {
  const clock = { now: 5_000_000 };
  const lines: string[] = [];
  const relay = await startRelay({ port: 0, host: '127.0.0.1', trustProxies, now: () => clock.now, log: (line) => lines.push(line) });
  t.after(() => relay.close());
  return { relay, clock, lines, url: `ws://127.0.0.1:${relay.port}/ws`, http: `http://127.0.0.1:${relay.port}` };
}

test('through the relay: after ten wrong codes, even the right one is refused without being checked, and nobody else is affected', async (t) => {
  const { relay, clock, url } = await relayWithClock(t);
  const owner = await hello(url, { create: true }, 'owner-key-0123456789abcdef', '198.51.100.1');
  t.after(() => owner.socket.close());
  const { id, code } = owner.welcome!.room;
  // Bob got in earlier from the address that will guess.
  const bob = await hello(url, { join: code! }, 'bob-key-0123456789abcdef', '203.0.113.9');
  bob.socket.close();

  for (let i = 0; i < 10; i++) assert.equal((await hello(url, { join: wrong(i) }, `guesser-${i}-0123456789abcdef`, '203.0.113.9')).error?.code, 'no_room');
  // The eleventh, though it is the right code, is not looked at.
  const refused = await hello(url, { join: code! }, 'newcomer-key-0123456789ab', '203.0.113.9');
  assert.equal(refused.error?.code, 'slow_down');
  assert.equal(refused.error?.message, 'Too many wrong room codes or passwords have come from your network. Wait about 10 minutes, then try again.');
  assert.equal(relay.rooms.get(id)!.snapshot().members.length, 2, 'nobody new was seated');
  // The same visitor's spoofed entry on the left changes nothing: the proxy's entry is what counts.
  assert.equal((await hello(url, { join: code! }, 'newcomer-key-0123456789ab', '1.1.1.1, 203.0.113.9')).error?.code, 'slow_down');

  // Someone from elsewhere comes in as usual.
  const carol = await hello(url, { join: code! }, 'carol-key-0123456789abcdef', '192.0.2.44');
  assert.ok(carol.welcome);
  carol.socket.close();

  // Bob, coming back to his seat from the address that is waiting, is let in, by the code and by the id.
  await until(() => !relay.rooms.get(id)!.snapshot().members.find((m) => m.name === 'Someone' && m.id === bob.welcome!.memberId)!.online, 'Bob to be away');
  const byCode = await hello(url, { join: code! }, 'bob-key-0123456789abcdef', '203.0.113.9');
  assert.equal(byCode.welcome?.memberId, bob.welcome!.memberId);
  byCode.socket.close();
  await until(() => !relay.rooms.get(id)!.snapshot().members.find((m) => m.id === bob.welcome!.memberId)!.online, 'Bob to be away again');
  const byId = await hello(url, { join: id }, 'bob-key-0123456789abcdef', '203.0.113.9');
  assert.equal(byId.welcome?.memberId, bob.welcome!.memberId);
  byId.socket.close();
  // Those successes did not wipe the count.
  assert.equal((await hello(url, { join: code! }, 'newcomer-key-0123456789ab', '203.0.113.9')).error?.code, 'slow_down');

  // Ten minutes after the first wrong code, the newcomer gets in.
  clock.now += 10 * MINUTE + 1;
  const late = await hello(url, { join: code! }, 'newcomer-key-0123456789ab', '203.0.113.9');
  assert.ok(late.welcome, JSON.stringify(late.error));
  late.socket.close();
});

test('through the relay: an IPv6 visitor is counted by the /64, so a new address in it does not start afresh', async (t) => {
  const { url } = await relayWithClock(t);
  for (let i = 0; i < 10; i++) await hello(url, { join: wrong(i) }, `guesser-${i}-0123456789abcdef`, `2001:db8:aa:bb::${i + 1}`);
  assert.equal((await hello(url, { join: wrong(20) }, 'guesser-x-0123456789abcdef', '2001:db8:aa:bb:ffff::1')).error?.code, 'slow_down');
  assert.equal((await hello(url, { join: wrong(21) }, 'guesser-y-0123456789abcdef', '2001:db8:aa:bc::1')).error?.code, 'no_room', 'the next /64 is someone else');
});

test('through the relay: with no proxy trusted the header is ignored, and a proxy is pointed out once, by count only', async (t) => {
  const { url, lines } = await relayWithClock(t, 0);
  // Every visitor comes from 127.0.0.1 here. Changing the header does not make a fresh address.
  for (let i = 0; i < 10; i++) await hello(url, { join: wrong(i) }, `guesser-${i}-0123456789abcdef`, `203.0.113.${i}, 10.0.0.${i}`);
  assert.equal((await hello(url, { join: wrong(11) }, 'guesser-z-0123456789abcdef', '192.0.2.200')).error?.code, 'slow_down');
  assert.equal((await hello(url, { join: wrong(12) }, 'guesser-z-0123456789abcdef')).error?.code, 'slow_down', 'nor does leaving it out');

  const said = lines.filter((l) => l.startsWith('Requests are arriving through a proxy'));
  assert.deepEqual(said, [
    'Requests are arriving through a proxy (forwarding header naming 2 addresses). Until --trust-proxy is set, everyone behind it shares one guess limit. Set it to the smallest number this line reports.',
    'Requests are arriving through a proxy (forwarding header naming 1 address). Until --trust-proxy is set, everyone behind it shares one guess limit. Set it to the smallest number this line reports.',
  ]);
  assert.ok(!lines.some((l) => /203\.0\.113|192\.0\.2|10\.0\.0/.test(l)), 'no address is ever written to the log');
  // With a proxy trusted, nothing is said about it.
  const trusted = await relayWithClock(t, 1);
  await hello(trusted.url, { join: wrong(1) }, 'guesser-q-0123456789abcdef', '203.0.113.1');
  assert.ok(!trusted.lines.some((l) => l.startsWith('Requests are arriving')));
});

test('through the relay: wrong watch links and visual keys count, and a right link is refused while the address waits', async (t) => {
  const { url, http, clock } = await relayWithClock(t);
  const owner = await hello(url, { create: true }, 'owner-key-0123456789abcdef', '198.51.100.1');
  t.after(() => owner.socket.close());
  const got: RelayMessage[] = [];
  owner.socket.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  owner.socket.send(JSON.stringify({ type: 'watch.set', on: true }));
  await until(() => got.some((m) => m.type === 'watch.state' && m.key), 'the watch link');
  const key = (got.find((m) => m.type === 'watch.state' && m.key) as { key: string }).key;

  assert.equal((await watch(url, key, '192.0.2.1')).type, 'welcome');
  for (let i = 0; i < 5; i++) assert.equal(((await watch(url, `wrongwatchkey${i}`.padEnd(24, 'x'), '203.0.113.9')) as { code: string }).code, 'no_watch');
  // A visual's key that opens no room counts too, over plain HTTP.
  const visual = (k: string, from: string) => fetch(`${http}/watch-visual/${k}/1/0`, { headers: { 'x-forwarded-for': from } });
  for (let i = 0; i < 5; i++) assert.equal((await visual(String(i).repeat(32), '203.0.113.9')).status, 404);
  const waiting = await watch(url, key, '203.0.113.9');
  assert.deepEqual([waiting.type, (waiting as { code: string }).code], ['error', 'slow_down'], 'the right link is not looked at');
  const blocked = await visual('a'.repeat(32), '203.0.113.9');
  assert.equal(blocked.status, 429);
  assert.match(await blocked.text(), /Wait about 10 minutes/);
  assert.equal(blocked.headers.get('retry-after'), '600');
  // Elsewhere, the link still works.
  assert.equal((await watch(url, key, '192.0.2.2')).type, 'welcome');
  clock.now += 10 * MINUTE + 1;
  assert.equal((await watch(url, key, '203.0.113.9')).type, 'welcome');
});

test('a session told to slow down while coming back keeps trying, and is not told its room is gone', async (t) => {
  const { relay, url } = await relayWithClock(t, 0);
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-slow-'));
  const messages: SessionMessage[] = [];
  const s = new RoomSession({ relayUrl: url, name: 'Alice', memberKey: 'alice-secret-key-0123456789', target: { create: true }, runner: new SimulatedRunner({ dataDir }), client: 'test', onMessage: (m) => messages.push(m) });
  const room = await s.start();
  t.after(() => s.close());
  // The relay loses the room, as a restart without a disk would, while others on this network guess codes.
  relay.rooms.get(room.id)!.destroy();
  relay.rooms.delete(room.id);
  for (let i = 0; i < 10; i++) await hello(url, { join: wrong(i) }, `guesser-${i}-0123456789abcdef`);
  (s as unknown as { ws: WebSocket }).ws.terminate();
  await until(() => messages.some((m) => m.type === 'local.error'), 'the relay to answer the reconnect', 5000);
  assert.match(String((messages.find((m) => m.type === 'local.error') as { message: string }).message), /Wait about 10 minutes/);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!messages.some((m) => m.type === 'local.gone'), 'a request to wait is not taken as the room being gone');
});
