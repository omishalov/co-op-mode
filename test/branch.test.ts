import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { OLD_ROOM_BRANCH_PREFIX } from '../src/compat.ts';
import { FileCache } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { RoomSession } from '../src/client/session.ts';
import { Docker } from '../src/client/workspace/docker.ts';
import { WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { PROTOCOL_VERSION, newRoomBranch, roomBranch, type RelayMessage, type RoomEvent } from '../src/protocol.ts';
import { viewFromSnapshot } from '../src/roomState.ts';
import { Room } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';

/*
  A room's branch in its repository. From protocol 16 the relay records its name when it makes the room, and
  every app uses that name. A room made before has none on record and keeps the old name, where its commits are.
  Nobody in the room can choose or change it, and an app takes nothing but the one name a relay makes.
*/

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Connects as a member and hands back the welcome, a way to send, and everything received. */
async function member(url: string, room: Record<string, unknown>, key: string) {
  const socket = new WebSocket(url);
  const got: RelayMessage[] = [];
  socket.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room, name: 'Someone', memberKey: key, client: 'test' }));
  await until(() => got.some((m) => m.type === 'welcome' || m.type === 'error'), 'an answer');
  const welcome = got.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }> | undefined;
  return { welcome, got, send: (msg: unknown) => socket.send(JSON.stringify(msg)), close: () => socket.close() };
}

const KEY = 'a-key-0123456789abcdef';

test('the relay records the new branch name on a room it makes, tells every member, and keeps it across a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-branch-'));
  const first = await startRelay({ port: 0, host: '127.0.0.1', dataDir, log: () => {} });
  const made = await member(`ws://127.0.0.1:${first.port}/ws`, { create: true }, KEY);
  const room = made.welcome!.room;
  assert.equal(room.branch, `co-op-mode/${room.id}`);
  assert.equal(roomBranch(viewFromSnapshot(room)), `co-op-mode/${room.id}`, "the app's copy of the room uses it");
  made.close();
  await first.close();
  assert.equal((JSON.parse(readFileSync(join(dataDir, `${room.id}.json`), 'utf8')) as { branch?: string }).branch, `co-op-mode/${room.id}`, 'it is saved with the room');

  const second = await startRelay({ port: 0, host: '127.0.0.1', dataDir, log: () => {} });
  const back = await member(`ws://127.0.0.1:${second.port}/ws`, { join: room.id }, KEY);
  assert.equal(back.welcome!.room.branch, `co-op-mode/${room.id}`, 'the same name after the relay restarts');
  back.close();
  await second.close();
});

test('a room saved before protocol 16 has no branch on record after a restart, so its apps keep the old one', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-branch-old-'));
  const first = await startRelay({ port: 0, host: '127.0.0.1', dataDir, log: () => {} });
  const made = await member(`ws://127.0.0.1:${first.port}/ws`, { create: true }, KEY);
  const id = made.welcome!.room.id;
  made.close();
  await first.close();
  // As the previous build saved it: no branch.
  const file = join(dataDir, `${id}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  delete saved.branch;
  writeFileSync(file, JSON.stringify(saved));

  const second = await startRelay({ port: 0, host: '127.0.0.1', dataDir, log: () => {} });
  const back = await member(`ws://127.0.0.1:${second.port}/ws`, { join: id }, KEY);
  assert.equal(back.welcome!.room.branch, undefined);
  assert.equal(roomBranch(viewFromSnapshot(back.welcome!.room)), `${OLD_ROOM_BRANCH_PREFIX}${id}`, 'its commits stay where they are');
  back.close();
  await second.close();

  // A name in the file that is not the one the relay makes for this room is not taken from it.
  saved.branch = 'refs/heads/main';
  assert.equal(Room.fromJSON(saved as never).branch, null);
  saved.branch = `co-op-mode/${id}`;
  assert.equal(Room.fromJSON(saved as never).branch, `co-op-mode/${id}`);
});

test('nobody in a room can choose or change its branch, and someone watching is not told it', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', log: () => {} });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const made = await member(url, { create: true, settings: { branch: 'main', workspace: null } }, KEY);
  const id = made.welcome!.room.id;
  assert.equal(made.welcome!.room.branch, newRoomBranch(id), 'a name sent with the new room is ignored');
  made.send({ type: 'settings.change', change: { branch: 'main' } });
  made.send({ type: 'watch.set', on: true });
  const room = relay.rooms.get(id)!;
  await until(() => Boolean(room.snapshot().watch?.key), 'the watch link');
  assert.equal(room.branch, newRoomBranch(id), 'and a settings change cannot touch it');
  assert.equal(JSON.stringify(room.settings).includes('main'), false);

  // The branch's name has the room's id in it, which someone watching is never told.
  const phone = new WebSocket(url);
  const seen: RelayMessage[] = [];
  phone.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => phone.once('open', resolve));
  phone.send(JSON.stringify({ type: 'watch', v: PROTOCOL_VERSION, key: room.snapshot().watch!.key }));
  await until(() => seen.some((m) => m.type === 'welcome'), 'the watcher to be let in');
  const watched = seen.find((m) => m.type === 'welcome') as Extract<RelayMessage, { type: 'welcome' }>;
  assert.equal(watched.room.id, '');
  assert.equal(watched.room.branch, undefined);
  assert.ok(!JSON.stringify(watched).includes(id));
  phone.close();
  made.close();
});

test('an app takes only the one branch name a relay makes for the room, and anything else falls back to the old name', () => {
  const id = 'k7m2-x9qd';
  assert.equal(newRoomBranch(id), 'co-op-mode/k7m2-x9qd');
  assert.equal(roomBranch({ id, branch: 'co-op-mode/k7m2-x9qd' }), 'co-op-mode/k7m2-x9qd');
  for (const branch of [undefined, null, '', 'main', 'refs/heads/main', 'co-op-mode/another-room', 'co-op-mode/k7m2-x9qd/../main', '--force', `${OLD_ROOM_BRANCH_PREFIX}${id}`]) {
    assert.equal(roomBranch({ id, branch }), `${OLD_ROOM_BRANCH_PREFIX}${id}`, String(branch));
  }
  const snapshot = { id, branch: 'refs/heads/main', settings: {}, members: [], events: [], turn: null, queue: [], transcriptRev: 0, sessionId: null, workspaceRev: null, tasks: [], protocol: PROTOCOL_VERSION, createdAt: 0 };
  assert.equal(viewFromSnapshot(snapshot as never).branch, undefined, 'a name that is not the one a relay makes is dropped as it arrives');
  assert.equal(viewFromSnapshot({ ...snapshot, branch: newRoomBranch(id) } as never).branch, 'co-op-mode/k7m2-x9qd');
});

/* ---------- end to end: the push and the pick-up go to the recorded branch ---------- */

test("in a room made now, a member's app and a host both use the room's new branch, with git and no Docker", async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mp-branch-e2e-'));
  const remote = join(root, 'remote.git');
  const clone = join(root, 'clone');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=Oleg M', '-c', 'user.email=oleg@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, clone], { stdio: 'ignore' });
  git(clone, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(clone, 'README.md'), '# Project\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'Start');
  git(clone, 'push', '-q', 'origin', 'main');

  const relay = await startRelay({ port: 0, host: '127.0.0.1', log: () => {} });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // As a proper address: on Windows the folder's own spelling has backslashes, which a repository address may not.
  const settings = { workspace: { repo: pathToFileURL(remote).href, base: null, image: 'unused' } };
  const seat = (name: string, target: { create: true; settings: typeof settings } | { join: string }, more: { host?: { limitUsd: number | null } } = {}) => {
    const dataDir = mkdtempSync(join(root, `${name}-`));
    const workspaces = new WorkspaceHost({ dataDir, docker: new Docker(join(root, 'no-docker')), blockLocalNetwork: false });
    const session = new RoomSession({ files: new FileCache(dataDir), relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner: new SimulatedRunner({ dataDir, workspaces }), client: 'test', onMessage: () => {}, ...more });
    return session;
  };
  // Tidied up whatever happens next, so that a failure here cannot leave the relay open and the run waiting.
  const started: { close(): void }[] = [];
  t.after(async () => {
    for (const one of started) one.close();
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  });
  const alice = seat('Alice', { create: true, settings });
  started.push(alice);
  const room = await alice.start();
  const boat = seat('Boat', { join: room.code! }, { host: { limitUsd: null } });
  started.push(boat);
  const branch = `co-op-mode/${room.id}`;
  assert.equal(roomBranch(alice.view!), branch);
  const replies = () => alice.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');

  // Alice pushes to the room's branch by hand and brings the commit in: her own app finds it there.
  git(clone, 'checkout', '-q', '-b', branch);
  writeFileSync(join(clone, 'units.js'), 'export const slime = 1;\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'Add units');
  const first = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', branch);
  alice.pickUp();
  await until(() => replies().length === 1, "Alice's commit to be brought in", 20_000);
  assert.equal(replies()[0]!.workspace?.rev, first);

  // Boat starts, hosts the room, and is the one that brings in the next commit: it looks in the same place.
  await boat.start();
  await until(() => alice.view!.host?.memberId === boat.memberId, 'the host');
  assert.equal(roomBranch(boat.view!), branch, 'the host has the same name for the branch');
  writeFileSync(join(clone, 'more.js'), 'export const more = 2;\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'More');
  const second = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'push', '-q', 'origin', branch);
  alice.pickUp();
  await until(() => replies().length === 2, 'the next commit to be brought in', 20_000);
  assert.equal(replies()[1]!.workspace?.rev, second);
  assert.equal(replies()[1]!.host, boat.memberId, 'run by the host');
  assert.equal(git(remote, 'branch', '--list', `${OLD_ROOM_BRANCH_PREFIX}*`), '', 'nothing under the old name');
});
