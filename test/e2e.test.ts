import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileCache } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { ROOM_DIR_TOKEN } from '../src/client/runners/transcript.ts';
import { TurnError, type TurnInput, type TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import type { ClientMessage, RoomEvent, RoomSettings } from '../src/protocol.ts';
import { Room } from '../src/relay/room.ts';
import { WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { IMAGE, cleanUp, docker, git, remote, skip } from './fixtures/docker.ts';
import { binary, localFile, pdf, png } from './fixtures/files.ts';
import { startRelay } from '../src/relay/server.ts';
import { roomBranch } from '../src/protocol.ts';

interface Seat {
  session: RoomSession;
  messages: SessionMessage[];
  dataDir: string;
  files: FileCache;
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seat(
  relayUrl: string,
  name: string,
  target: { create: true; settings?: Partial<RoomSettings> } | { join: string },
  runner?: TurnRunner | ((dataDir: string) => TurnRunner),
  turnLimitMs?: number,
): Seat {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const messages: SessionMessage[] = [];
  const files = new FileCache(dataDir);
  const session = new RoomSession({
    files,
    relayUrl,
    name,
    memberKey: `${name}-secret-key-0123456789`,
    target,
    runner: typeof runner === 'function' ? runner(dataDir) : (runner ?? new SimulatedRunner({ dataDir, wordDelayMs: 1 })),
    client: 'test',
    onMessage: (m) => messages.push(m),
    ...(turnLimitMs ? { turnLimitMs } : {}),
  });
  return { session, messages, dataDir, files };
}

const events = (s: Seat, type: RoomEvent['type']) => s.session.view!.events.filter((e) => e.type === type);

test('two people share one session through the relay, each running their own turns', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code!.toUpperCase().replace('-', ' ') });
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
  const bob = seat(url, 'Bob', { join: room.code! });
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
    info: async () => ({ kind: 'simulated', ready: true, summary: 'broken', problems: [], workspace: { ready: false, problems: [] }, details: {} }),
    runTurn: async () => {
      throw new TurnError('Claude Code is not signed in on this computer.');
    },
  };
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, broken);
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
  const bob = seat(url, 'Bob', { join: room.code! }, recording(mkdtempSync(join(tmpdir(), 'mp-b-'))));
  const joined = await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  assert.deepEqual(joined.settings, { model: 'claude-sonnet-5-5', effort: 'high', web: false, workspace: null }, 'the person joining is told the room settings');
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
  assert.deepEqual(room.settings, { model: 'claude-opus-5-5', effort: 'medium', web: true, workspace: null });

  const bad = seat(url, 'Mallory', { create: true, settings: { effort: 'ludicrous' as never } });
  await assert.rejects(bad.session.start(), /effort level is not valid/);
});

test('the room watches a web search happen on someone else\'s computer', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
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

test('after the first turn, only the new part of the session travels in either direction', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // Listen in on what the relay is sent.
  const received: ClientMessage[] = [];
  const handle = Room.prototype.handle;
  Room.prototype.handle = function (memberId, msg) {
    received.push(msg);
    return handle.call(this, memberId, msg);
  };
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    Room.prototype.handle = handle;
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  for (const [who, n] of [[alice, 1], [bob, 2], [alice, 3], [bob, 4]] as const) {
    who.session.sendPrompt(`message ${n}`);
    await until(() => events(alice, 'reply').length === n && events(bob, 'reply').length === n, `reply ${n}`);
  }
  const last = events(alice, 'reply').at(-1)!;
  assert.ok(last.type === 'reply' && last.text.includes('turn 4 in the room'), 'the session stayed whole on both computers');

  const commits = received.filter((m) => m.type === 'turn.commit');
  assert.equal(commits.length, 4);
  assert.ok(commits[0]!.type === 'turn.commit' && typeof commits[0]!.transcript === 'string', 'the first turn sends the session');
  for (const later of commits.slice(1)) {
    assert.ok(later.type === 'turn.commit' && later.transcript === undefined && later.transcriptAppend, 'later turns send only what they added');
  }
  const stored = relay.rooms.get(room.id)!.toJSON().transcript!;
  const added = commits.slice(1).reduce((n, m) => n + (m.type === 'turn.commit' ? m.transcriptAppend!.text.length : 0), 0);
  assert.equal(commits[0]!.type === 'turn.commit' && commits[0]!.transcript!.length + added, stored.length, 'the pieces add up to the stored session');

  // Each person's first download has nothing to build on. After that they say what they hold and get only the rest.
  const downloads = received.filter((m) => m.type === 'transcript.get').map((m) => (m.type === 'transcript.get' && m.have ? m.have.rev : null));
  assert.deepEqual(downloads, [null, null, 1, 2]);
});

test('a turn that runs past the time limit is stopped and the room moves on', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true }, (dataDir) => new SimulatedRunner({ dataDir, wordDelayMs: 200 }), 300);
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('a job that never ends');
  bob.session.sendPrompt('next in line');
  await until(() => events(bob, 'turn_failed').length === 1, 'the long turn to be stopped');
  const failure = events(bob, 'turn_failed')[0]!;
  assert.ok(failure.type === 'turn_failed' && /^Stopped after .* the limit for one turn\.$/.test(failure.reason), failure.type === 'turn_failed' ? failure.reason : '');
  await until(() => events(alice, 'reply').length === 1, "Bob's turn to run");
  assert.equal(relay.rooms.get(room.id)!.snapshot().transcriptRev, 1);
});

test("a stop from someone else ends the turn on the sender's computer", async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true }, (dataDir) => new SimulatedRunner({ dataDir, wordDelayMs: 200 }));
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('a job that never ends');
  await until(() => bob.session.view!.turn !== null, 'Bob to see the turn');
  bob.session.stopOther();
  await until(() => bob.messages.some((m) => m.type === 'local.error' && /two minutes/.test(m.message)), 'the relay to say it is too soon');
  assert.ok(bob.session.view!.turn, 'the turn is still running');

  // Two minutes on. The relay's clock is the real one, so reach in and age the turn.
  const live = (relay.rooms.get(room.id) as unknown as { turn: { startedAt: number } }).turn;
  live.startedAt -= 121_000;
  bob.session.stopOther();
  await until(() => events(alice, 'turn_failed').length === 1, 'the turn to stop');
  const failure = events(bob, 'turn_failed')[0]!;
  assert.ok(failure.type === 'turn_failed' && failure.reason === 'Stopped by Bob.');
  assert.equal(bob.session.view!.turn, null);
});

test('a finished turn the relay turns down is taken back, and the room is not left waiting', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  let undone = 0;
  const overtaken = (dataDir: string): TurnRunner => {
    const inner = new SimulatedRunner({ dataDir, wordDelayMs: 1 });
    return {
      info: () => inner.info(),
      runTurn: async (input, emit, signal) => {
        const result = await inner.runTurn(input, emit, signal);
        // While this turn ran, the relay gave up on it.
        const live = relay.rooms.get(input.roomId)!;
        const turn = live.snapshot().turn!;
        live.handle(turn.memberId, { type: 'turn.fail', turnId: turn.turnId, reason: 'The turn timed out.' });
        return { ...result, workspace: { rev: 'b'.repeat(40), filesChanged: 1 }, undo: async () => void undone++ };
      },
    };
  };
  const alice = seat(url, 'Alice', { create: true }, overtaken);
  const room = await alice.session.start();
  t.after(async () => {
    alice.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('too late');
  await until(() => alice.messages.some((m) => m.type === 'local.error' && /did not save it/.test(m.message)), 'Alice to be told');
  assert.equal(undone, 1, 'the commit is taken back off the branch');
  const state = relay.rooms.get(room.id)!.snapshot();
  assert.equal(state.workspaceRev, null);
  assert.equal(state.transcriptRev, 0);
  assert.equal(state.turn, null);
});

test('a finished turn is not lost, or taken back, when the connection drops as it is sent', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  let undone = 0;
  let dropped = false;
  let seatSession: RoomSession | null = null;
  const flaky = (dataDir: string): TurnRunner => {
    const inner = new SimulatedRunner({ dataDir, wordDelayMs: 1 });
    return {
      info: () => inner.info(),
      runTurn: async (input, emit, signal) => {
        const result = await inner.runTurn(input, emit, signal);
        // The connection goes just as the turn ends.
        (seatSession as unknown as { ws: { terminate(): void } }).ws.terminate();
        dropped = true;
        return { ...result, workspace: { rev: 'c'.repeat(40), filesChanged: 2 }, undo: async () => void undone++ };
      },
    };
  };
  const alice = seat(url, 'Alice', { create: true }, flaky);
  seatSession = alice.session;
  const room = await alice.session.start();
  t.after(async () => {
    alice.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('hold on');
  await until(() => relay.rooms.get(room.id)!.snapshot().transcriptRev === 1, 'the turn to be saved after reconnecting', 15_000);
  assert.equal(dropped, true);
  assert.equal(relay.rooms.get(room.id)!.snapshot().workspaceRev, 'c'.repeat(40));
  await until(() => events(alice, 'reply').length === 1, 'Alice to see her reply');
  assert.equal(undone, 0);
});

// ---- A room with a workspace, end to end: real relay, real Docker, real git. Only Claude is acted out.

const containers: string[] = [];
test.after(() => cleanUp(containers));

test('two people take turns in a shared repository', { skip }, async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const bare = remote();
  const settings = { workspace: { repo: `file://${bare}`, base: null, image: IMAGE } };
  const hosts: WorkspaceHost[] = [];
  const withWorkspace = (dataDir: string) => {
    const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
    hosts.push(workspaces);
    return new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces });
  };
  const alice = seat(url, 'Alice', { create: true, settings }, withWorkspace);
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, withWorkspace);
  const joined = await bob.session.start();
  for (const host of hosts) containers.push(host.for(room.id, settings.workspace, false, room.branch).container);
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });
  assert.deepEqual(joined.settings.workspace, settings.workspace, 'the person joining is told which repository the room works in');
  const branch = roomBranch(room);

  alice.session.sendPrompt('start the notes');
  await until(() => events(bob, 'reply').length === 1, "Alice's reply", 60_000);
  const first = events(bob, 'reply')[0]!;
  assert.ok(first.type === 'reply' && first.workspace, 'the reply says which commit it made');
  assert.equal(first.workspace.filesChanged, 1);
  assert.equal(git(bare, 'rev-parse', branch), first.workspace.rev);
  assert.ok(bob.messages.some((m) => m.type === 'turn.activity' && m.text === 'Starting the container'), 'Bob watched the workspace being set up');

  bob.session.sendPrompt('add my line');
  await until(() => events(alice, 'reply').length === 2, "Bob's reply", 60_000);
  const second = events(alice, 'reply')[1]!;
  assert.ok(second.type === 'reply' && second.workspace);
  assert.equal(git(bare, 'rev-parse', branch), second.workspace.rev);
  assert.equal(git(bare, 'show', `${branch}:co-op-mode-notes.md`), '- Alice: start the notes\n- Bob: add my line', "Bob's computer built on the file Alice's computer wrote");
  assert.equal(git(bare, 'log', '--format=%an', `main..${branch}`), 'Bob\nAlice', 'each commit carries the name of the person whose turn it was');

  alice.session.sendPrompt('and once more');
  await until(() => events(bob, 'reply').length === 3, "Alice's second reply", 60_000);
  assert.equal(git(bare, 'show', `${branch}:co-op-mode-notes.md`).split('\n').length, 3);
  assert.equal(relay.rooms.get(room.id)!.snapshot().workspaceRev, git(bare, 'rev-parse', branch), 'the relay knows where the files are, and holds none of them');
  assert.equal(git(bare, 'rev-parse', 'main'), git(bare, 'rev-parse', `${branch}~3`), 'the base branch is untouched');
});

test('a workspace room says so plainly on a computer without Docker', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const noDocker = (dataDir: string) =>
    new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces: new WorkspaceHost({ dataDir, docker: new (docker.constructor as new (bin: string) => typeof docker)('/nonexistent/docker') }) });
  const alice = seat(url, 'Alice', { create: true, settings: { workspace: { repo: 'https://example.com/acme/project.git', base: null, image: 'node:22' } } }, noDocker);
  await alice.session.start();
  t.after(async () => {
    alice.session.close();
    await relay.close();
  });
  alice.session.sendPrompt('hello');
  await until(() => events(alice, 'turn_failed').length === 1, 'the turn to fail');
  const failure = events(alice, 'turn_failed')[0]!;
  assert.ok(failure.type === 'turn_failed' && /Docker/.test(failure.reason), failure.type === 'turn_failed' ? failure.reason : '');
});

test('files attached to a message reach the room, and the sender\'s computer hands them to Claude', async (t) => {
  const relayData = mkdtempSync(join(tmpdir(), 'mp-relay-'));
  let relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir: relayData });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  const shot = localFile(alice.files, room.id, 'Screen Shot.png', png(40, 30));
  const notes = localFile(alice.files, room.id, 'notes.md', Buffer.from('# Plan\n- ship it\n'));
  alice.session.sendPrompt('what do you make of these?', [shot, notes]);
  await until(() => events(bob, 'reply').length === 1, "Alice's reply to reach Bob");

  const prompt = events(bob, 'prompt')[0]!;
  assert.ok(prompt.type === 'prompt');
  assert.deepEqual(prompt.attachments, [
    { id: shot.id, name: 'Screen_Shot.png', kind: 'image', size: shot.size },
    { id: notes.id, name: 'notes.md', kind: 'text', size: notes.size },
  ]);
  const reply = events(bob, 'reply')[0]!;
  assert.ok(reply.type === 'reply' && /It came with Screen Shot\.png \(shown to Claude as an image\), notes\.md \(pasted into the message\)/.test(reply.text), reply.type === 'reply' ? reply.text : '');

  // Bob's computer has none of the bytes until his page asks for them.
  assert.equal(bob.files.has(room.id, shot.id), false);
  const fetched = await bob.session.fetchFile(prompt.attachments![0]!);
  assert.deepEqual(readFileSync(fetched), png(40, 30));
  assert.equal(await bob.session.fetchFile(prompt.attachments![0]!), fetched, 'the second time it comes from this computer');
  assert.ok(existsSync(join(relayData, 'files', room.id, shot.id)), 'the relay keeps files on disk, not in memory');

  // A message that is only a file.
  bob.session.sendPrompt('', [localFile(bob.files, room.id, 'spec.pdf', pdf())]);
  await until(() => events(alice, 'reply').length === 2, "Bob's reply");
  const second = events(alice, 'prompt')[1]!;
  assert.ok(second.type === 'prompt' && second.text === '' && second.attachments?.[0]?.kind === 'pdf');

  // The files are still there after the relay restarts.
  alice.session.close();
  bob.session.close();
  await relay.close();
  relay = await startRelay({ port: relay.port, host: '127.0.0.1', dataDir: relayData });
  const carol = seat(url, 'Carol', { join: room.code! });
  await carol.session.start();
  t.after(() => carol.session.close());
  assert.deepEqual(readFileSync(await carol.session.fetchFile({ id: shot.id, name: 'Screen_Shot.png' })), png(40, 30));
});

test('a message is put back when one of its files is refused', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', maxFilesBytes: 1000 });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  t.after(async () => {
    alice.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('too much', [localFile(alice.files, room.id, 'big.bin', binary(2000))]);
  await until(() => alice.messages.some((m) => m.type === 'local.dropped'), 'the message to come back');
  const dropped = alice.messages.find((m) => m.type === 'local.dropped')!;
  assert.ok(dropped.type === 'local.dropped' && dropped.text === 'too much' && /no space left for attached files/.test(dropped.reason));
  assert.equal(alice.session.pending, null);
  assert.equal(relay.rooms.get(room.id)!.snapshot().events.filter((e) => e.type === 'prompt').length, 0);

  alice.session.sendPrompt('small enough', [localFile(alice.files, room.id, 'ok.txt', Buffer.from('fine'))]);
  await until(() => events(alice, 'reply').length === 1, 'the next message to run');
});

test('in a room with a repository, attached files are placed in every sender\'s container', { skip }, async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const settings = { workspace: { repo: `file://${remote()}`, base: null, image: IMAGE } };
  const hosts: WorkspaceHost[] = [];
  const withWorkspace = (dataDir: string) => {
    const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
    hosts.push(workspaces);
    return new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces });
  };
  const alice = seat(url, 'Alice', { create: true, settings }, withWorkspace);
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, withWorkspace);
  await bob.session.start();
  const [aliceBox, bobBox] = hosts.map((host) => host.for(room.id, settings.workspace).container);
  containers.push(aliceBox!, bobBox!);
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  const sheet = localFile(alice.files, room.id, 'budget 2026.xlsx', binary(5000));
  alice.session.sendPrompt('total this up', [sheet]);
  await until(() => events(bob, 'reply').length === 1, "Alice's reply", 60_000);
  const path = `/uploads/${sheet.id.slice(0, 4)}/budget_2026.xlsx`;
  const sizeIn = async (container: string) => (await docker.exec(container, ['sh', '-c', 'wc -c < "$1"', 'sh', path])).stdout.trim();
  assert.equal(await sizeIn(aliceBox!), '5000');
  const reply = events(bob, 'reply')[0]!;
  assert.ok(reply.type === 'reply' && /budget 2026\.xlsx \(not shown to Claude\)/.test(reply.text) && reply.workspace);
  assert.equal(git(settings.workspace.repo.slice('file://'.length), 'ls-tree', '-r', '--name-only', reply.workspace.rev).includes('budget'), false, 'an attached file is not committed');

  // Bob's computer never saw the file. It is fetched from the relay and put in his container before his turn.
  bob.session.sendPrompt('and what does it say?');
  await until(() => events(alice, 'reply').length === 2, "Bob's reply", 60_000);
  assert.equal(await sizeIn(bobBox!), '5000');
  assert.ok(bob.messages.some((m) => m.type === 'turn.activity' && m.text === 'Copying an attached file into the container'));
});

test('a relay with a data folder keeps rooms across restarts, and removes ones nobody has used for a long time', async (t) => {
  const relayData = mkdtempSync(join(tmpdir(), 'mp-relay-'));
  let relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir: relayData });
  const port = relay.port;
  const url = `ws://127.0.0.1:${port}/ws`;
  const alice = seat(url, 'Alice', { create: true });
  const room = await alice.session.start();
  alice.session.sendPrompt('remember this', [localFile(alice.files, room.id, 'keep.txt', Buffer.from('kept'))]);
  await until(() => events(alice, 'reply').length === 1, 'the reply');
  alice.session.close();
  await relay.close();
  const saved = join(relayData, `${room.id}.json`);
  assert.ok(existsSync(saved));

  // The next day: the same room, with its conversation, session and file.
  relay = await startRelay({ port, host: '127.0.0.1', dataDir: relayData });
  const back = seat(url, 'Alice', { join: room.id });
  const again = await back.session.start();
  assert.equal(again.events.filter((e) => e.type === 'reply').length, 1);
  assert.equal(again.transcriptRev, 1);
  back.session.sendPrompt('and this');
  await until(() => events(back, 'reply').some((e) => e.type === 'reply' && e.text.includes('turn 2 in the room')), 'the session to continue');
  back.session.close();
  await relay.close();

  // Much later. With the limit at zero days, any room with nobody in it counts as unused.
  relay = await startRelay({ port, host: '127.0.0.1', dataDir: relayData, roomIdleDays: 0 });
  t.after(() => relay.close());
  assert.equal(relay.rooms.size, 0);
  assert.equal(existsSync(saved), false);
  assert.equal(existsSync(join(relayData, 'files', room.id)) && readdirSync(join(relayData, 'files', room.id)).length > 0, false, 'its files go with it');
});

test('a file Claude shares in a workspace room reaches everyone with the reply', { skip }, async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const settings = { workspace: { repo: `file://${remote()}`, base: null, image: IMAGE } };
  const hosts: WorkspaceHost[] = [];
  const withWorkspace = (dataDir: string) => {
    const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
    hosts.push(workspaces);
    return new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces });
  };
  const alice = seat(url, 'Alice', { create: true, settings }, withWorkspace);
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  containers.push(hosts[0]!.for(room.id, settings.workspace).container);
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('please share the notes');
  await until(() => events(bob, 'reply').length === 1, "Alice's reply", 60_000);
  const reply = events(bob, 'reply')[0]!;
  assert.ok(reply.type === 'reply' && reply.attachments?.length === 1);
  assert.deepEqual({ name: reply.attachments[0]!.name, kind: reply.attachments[0]!.kind }, { name: 'co-op-mode-notes.md', kind: 'text' });
  assert.equal(readFileSync(await bob.session.fetchFile(reply.attachments[0]!), 'utf8'), '- Alice: please share the notes\n');
  assert.ok(bob.messages.some((m) => m.type === 'turn.activity' && m.text === 'Sharing co-op-mode-notes.md with the room'));
});

test('leaving in the middle of a reply ends the turn at once, and the room is told who left', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true }, (dataDir) => new SimulatedRunner({ dataDir, wordDelayMs: 200 }));
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('a long job');
  bob.session.sendPrompt('next in line');
  await until(() => bob.session.view!.turn !== null && bob.session.view!.turn.partial.length > 0, 'the reply to be under way');
  const left = Date.now();
  alice.session.close();

  await until(() => events(bob, 'turn_failed').length === 1, 'the room to hear of it', 3000);
  assert.ok(Date.now() - left < 3000, 'well before the half minute the relay would otherwise wait');
  const failure = events(bob, 'turn_failed')[0]!;
  assert.ok(failure.type === 'turn_failed' && failure.reason === 'Stopped: Alice left the room before the reply was finished.', failure.type === 'turn_failed' ? failure.reason : '');
  await until(() => events(bob, 'reply').length === 1, "Bob's turn to run straight after");
  assert.equal(relay.rooms.get(room.id)!.snapshot().transcriptRev, 1, 'nothing of the abandoned turn was saved');

  // Alice comes back to a room that has moved on, not to a turn that looks alive and then times out.
  const back = seat(url, 'Alice', { join: room.id });
  const again = await back.session.start();
  t.after(() => back.session.close());
  assert.equal(again.turn, null);
});

test("commits a person pushes themselves are brought into the room, and everyone's files and Claude follow", { skip }, async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const bare = remote();
  const settings = { workspace: { repo: `file://${bare}`, base: null, image: IMAGE } };
  const hosts: WorkspaceHost[] = [];
  const asked: Record<string, TurnInput[]> = { Alice: [], Bob: [] };
  const withWorkspace = (name: string) => (dataDir: string) => {
    const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
    hosts.push(workspaces);
    const inner = new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces });
    const runner: TurnRunner = { info: () => inner.info(), pickUp: (...args) => inner.pickUp(...args), runTurn: (input, emit, signal) => (asked[name]!.push(input), inner.runTurn(input, emit, signal)) };
    return runner;
  };
  const alice = seat(url, 'Alice', { create: true, settings }, withWorkspace('Alice'));
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, withWorkspace('Bob'));
  await bob.session.start();
  for (const host of hosts) containers.push(host.for(room.id, settings.workspace, false, room.branch).container);
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });
  const branch = roomBranch(room);

  alice.session.sendPrompt('start the notes');
  await until(() => events(bob, 'reply').length === 1, "Alice's reply", 60_000);
  const before = relay.rooms.get(room.id)!.toJSON();

  // Bob works in a clone of his own, with his own tools, and pushes to the room's branch.
  const clone = mkdtempSync(join(tmpdir(), 'mp-clone-'));
  git(clone, 'clone', '-q', '--branch', branch, bare, '.');
  writeFileSync(join(clone, 'units.js'), 'export const slime = { hp: 9 };\n');
  git(clone, 'add', '-A');
  git(clone, '-c', 'user.name=Bob B', '-c', 'user.email=bob@example.com', 'commit', '-q', '-m', 'Weaken the slime');
  const mine = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', branch);

  bob.session.pickUp();
  await until(() => events(alice, 'reply').length === 2, "Bob's commits to be brought in", 60_000);
  const brought = events(alice, 'reply')[1]!;
  assert.ok(brought.type === 'reply' && brought.pushed && brought.workspace);
  assert.deepEqual([brought.workspace.rev, brought.workspace.filesChanged, brought.memberId], [mine, 1, bob.session.memberId]);
  assert.equal(brought.text, `Brought in a commit from the room's branch:\n\n- \`${mine.slice(0, 7)}\` Weaken the slime (Bob B)\n\n1 file changed: \`units.js\``);
  assert.equal(asked.Bob!.length, 0, 'no model was called for it');
  const after = relay.rooms.get(room.id)!.toJSON();
  assert.deepEqual([after.transcript, after.transcriptRev, after.sessionId], [before.transcript, before.transcriptRev, before.sessionId], "Claude's session is exactly as it was");
  assert.equal(after.workspaceRev, mine);
  assert.ok(bob.messages.some((m) => m.type === 'local.pending' && m.pushed), 'the page is told this was not something typed to Claude');

  // Alice's next turn starts from Bob's commit, in her own container, and Claude is told what he changed.
  alice.session.sendPrompt('carry on');
  await until(() => events(bob, 'reply').length === 3, "Alice's next reply", 60_000);
  assert.deepEqual(asked.Alice!.at(-1)!.ownChanges, [{ speaker: 'Bob', text: brought.text }]);
  assert.equal(asked.Alice!.at(-1)!.workspace!.rev, mine);
  const next = events(bob, 'reply')[2]!;
  assert.ok(next.type === 'reply' && next.workspace);
  assert.match(next.text, /It was told of a change made by hand, the last by Bob\./);
  assert.equal(git(bare, 'rev-parse', `${branch}~1`), mine, "her commit sits on top of Bob's");
  assert.equal(git(bare, 'show', `${branch}:units.js`), 'export const slime = { hp: 9 };');
  assert.equal(git(bare, 'show', `${branch}:co-op-mode-notes.md`), '- Alice: start the notes\n- Alice: carry on');

  // Told once: the turn after that hears nothing more of it.
  bob.session.sendPrompt('and again');
  await until(() => events(alice, 'reply').length === 4, "Bob's reply", 60_000);
  assert.equal(asked.Bob!.at(-1)!.ownChanges, undefined);

  // With nothing new on the branch, the room is told so and stays as it was.
  bob.session.pickUp();
  await until(() => events(alice, 'turn_failed').length === 1, 'the refusal', 60_000);
  const refused = events(alice, 'turn_failed')[0]!;
  assert.match(refused.type === 'turn_failed' ? refused.reason : '', new RegExp(`There is nothing new on the ${branch} branch`));
  assert.equal(relay.rooms.get(room.id)!.snapshot().workspaceRev, git(bare, 'rev-parse', branch));
});
