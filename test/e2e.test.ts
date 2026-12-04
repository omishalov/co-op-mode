import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { ROOM_DIR_TOKEN } from '../src/client/runners/transcript.ts';
import { TurnError, type TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import type { RoomEvent, RoomSettings } from '../src/protocol.ts';
import { startRelay } from '../src/relay/server.ts';

interface Seat {
  session: RoomSession;
  messages: SessionMessage[];
  dataDir: string;
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seat(relayUrl: string, name: string, target: { create: true; settings?: Partial<RoomSettings> } | { join: string }, runner?: TurnRunner): Seat {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const messages: SessionMessage[] = [];
  const session = new RoomSession({
    relayUrl,
    name,
    memberKey: `${name}-secret-key-0123456789`,
    target,
    runner: runner ?? new SimulatedRunner({ dataDir, wordDelayMs: 1 }),
    client: 'test',
    onMessage: (m) => messages.push(m),
  });
  return { session, messages, dataDir };
}

const events = (s: Seat, type: RoomEvent['type']) => s.session.view!.events.filter((e) => e.type === type);

test('two people share one session through the relay, each running their own turns', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.id.toUpperCase().replace('-', ' ') });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  await until(() => alice.session.view!.members.length === 2, 'Alice to see Bob');

  alice.session.sendPrompt('hello from Alice');
  await until(() => events(bob, 'reply').length === 1, "Alice's reply to reach Bob");
  assert.ok(bob.messages.some((m) => m.type === 'turn.delta'), 'Bob watched the reply stream in');

  bob.session.sendPrompt('hello from Bob');
  await until(() => events(alice, 'reply').length === 2, "Bob's reply to reach Alice");

  const replies = events(alice, 'reply');
  assert.ok(replies[1]!.type === 'reply' && replies[1]!.text.includes('turn 2 in the room'), "Bob's computer continued the session Alice started");
  assert.equal(replies[0]!.type === 'reply' && replies[0]!.memberId, alice.session.memberId);
  assert.equal(replies[1]!.type === 'reply' && replies[1]!.memberId, bob.session.memberId, 'each reply is attributed to the computer that ran it');
  assert.deepEqual(alice.session.view!.events, bob.session.view!.events, 'both people see the same log');

  const stored = relay.rooms.get(room.id)!.toJSON().transcript!;
  assert.ok(stored.includes(ROOM_DIR_TOKEN));
  assert.ok(!stored.includes(alice.dataDir) && !stored.includes(bob.dataDir), 'no local path reaches the relay');
});

test('messages sent at the same moment run one after the other', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.id });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('one');
  bob.session.sendPrompt('two');
  await until(() => events(alice, 'reply').length === 2 && events(bob, 'reply').length === 2, 'both replies');

  const order = alice.session.view!.events.filter((e) => e.type === 'prompt' || e.type === 'reply').map((e) => e.type);
  assert.deepEqual(order, ['prompt', 'reply', 'prompt', 'reply'], 'the second turn waited for the first');
  const texts = events(alice, 'reply').map((e) => (e.type === 'reply' ? e.text : ''));
  assert.ok(texts[0]!.includes('turn 1') && texts[1]!.includes('turn 2'));
});

test('a failed turn is reported to the room and leaves the session as it was', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const broken: TurnRunner = {
    info: async () => ({ kind: 'simulated', ready: true, summary: 'broken', problems: [], details: {} }),
    runTurn: async () => {
      throw new TurnError('Claude Code is not signed in on this computer.');
    },
  };
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.id }, broken);
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('works');
  await until(() => events(alice, 'reply').length === 1, 'first reply');
  bob.session.sendPrompt('fails');
  await until(() => events(alice, 'turn_failed').length === 1, 'the failure to reach Alice');
  const failure = events(alice, 'turn_failed')[0]!;
  assert.ok(failure.type === 'turn_failed' && /not signed in/.test(failure.reason));
  assert.equal(relay.rooms.get(room.id)!.snapshot().transcriptRev, 1);

  alice.session.sendPrompt('still works');
  await until(() => events(bob, 'reply').length === 2, 'the room to carry on');
});

test('joining a room that does not exist fails with a clear message', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const lost = seat(`ws://127.0.0.1:${relay.port}/ws`, 'Lost', { join: 'zzzz-zzzz' });
  await assert.rejects(lost.session.start(), /No room with that code/);
});

test('a relay restart keeps rooms, and clients reconnect to them', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-relay-'));
  let relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir });
  const port = relay.port;
  const alice = seat(`ws://127.0.0.1:${port}/ws`, 'Alice', { create: true });
  const room = await alice.session.start();
  t.after(async () => {
    alice.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('before the restart');
  await until(() => events(alice, 'reply').length === 1, 'first reply');
  const memberId = alice.session.memberId;

  await relay.close();
  await until(() => alice.session.status !== 'online', 'Alice to notice the relay is gone');
  relay = await startRelay({ port, host: '127.0.0.1', dataDir });
  await until(() => alice.session.status === 'online', 'Alice to reconnect', 15_000);

  assert.equal(alice.session.memberId, memberId, 'same seat after the restart');
  assert.equal(alice.session.view!.id, room.id);
  alice.session.sendPrompt('after the restart');
  await until(() => events(alice, 'reply').length === 2, 'a turn after the restart');
  const last = events(alice, 'reply')[1]!;
  assert.ok(last.type === 'reply' && last.text.includes('turn 2'), 'the session continued from the saved transcript');
});

test('a second relay on a busy port fails cleanly instead of crashing', async (t) => {
  const first = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => first.close());
  await assert.rejects(startRelay({ port: first.port, host: '127.0.0.1' }), (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE');
});

test("everyone's turns use the model and effort the room was created with", async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const seen: { speaker: string; model: string; effort: string; web: boolean }[] = [];
  const recording = (dataDir: string): TurnRunner => {
    const inner = new SimulatedRunner({ dataDir, wordDelayMs: 1 });
    return {
      info: () => inner.info(),
      runTurn: (input, onDelta, signal) => {
        seen.push({ speaker: input.speaker, model: input.model, effort: input.effort, web: input.web });
        return inner.runTurn(input, onDelta, signal);
      },
    };
  };
  const alice = seat(url, 'Alice', { create: true, settings: { model: 'claude-sonnet-5-5', effort: 'high', web: false } }, recording(mkdtempSync(join(tmpdir(), 'mp-a-'))));
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.id }, recording(mkdtempSync(join(tmpdir(), 'mp-b-'))));
  const joined = await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  assert.deepEqual(joined.settings, { model: 'claude-sonnet-5-5', effort: 'high', web: false }, 'the person joining is told the room settings');
  alice.session.sendPrompt('from the creator');
  await until(() => events(bob, 'reply').length === 1, 'first reply');
  bob.session.sendPrompt('from the joiner');
  await until(() => events(alice, 'reply').length === 2, 'second reply');
  assert.deepEqual(seen, [
    { speaker: 'Alice', model: 'claude-sonnet-5-5', effort: 'high', web: false },
    { speaker: 'Bob', model: 'claude-sonnet-5-5', effort: 'high', web: false },
  ]);
});

test('a room started with no choices gets Opus 5.5 at medium effort with web access, and bad settings are refused', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const plain = seat(url, 'Alice', { create: true });
  const room = await plain.session.start();
  plain.session.close();
  assert.deepEqual(room.settings, { model: 'claude-opus-5-5', effort: 'medium', web: true });

  const bad = seat(url, 'Mallory', { create: true, settings: { effort: 'ludicrous' as never } });
  await assert.rejects(bad.session.start(), /effort level is not valid/);
});

test('the room watches a web search happen on someone else\'s computer', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.id });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('please search for tea');
  await until(() => events(bob, 'reply').length === 1, 'the reply');
  const seenByBob = bob.messages.filter((m) => m.type === 'turn.activity').map((m) => (m.type === 'turn.activity' ? m.text : ''));
  assert.deepEqual(seenByBob, ['Searching the web for "please search for tea"', 'Reading example.com']);
  const reply = events(bob, 'reply')[0]!;
  assert.ok(reply.type === 'reply' && reply.usage.webSearches === 1 && reply.usage.webFetches === 1);
});
