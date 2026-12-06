// These tests use a real Docker engine and real git. See fixtures/docker.ts for when they are skipped.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { composePrompt } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, describeCaughtUp, mergeRequest, type SessionMessage } from '../src/client/session.ts';
import { runCommand, writeFile } from '../src/client/workspace/tools.ts';
import { RoomWorkspace, WorkspaceHost } from '../src/client/workspace/workspace.ts';
import type { RelayMessage, RoomEvent, TurnUsage } from '../src/protocol.ts';
import { Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { commits } from '../src/ui/roomData.ts';
import { IMAGE, cleanUp, docker, git, remote, skip } from './fixtures/docker.ts';
import { roomBranch } from '../src/protocol.ts';

const created: string[] = [];
test.after(() => cleanUp(created));
const quiet = () => {};
let rooms = 0;
const newRoom = () => `c${process.pid}-${++rooms}`;

/** Someone else's work landing on main: a clone, a change, a push. Returns main's new commit. */
function onMain(bare: string, file: string, text: string, message: string): string {
  const work = mkdtempSync(join(tmpdir(), 'mp-main-'));
  git(work, 'clone', '-q', bare, 'repo');
  const repo = join(work, 'repo');
  writeFileSync(join(repo, file), text);
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=Dana', '-c', 'user.email=dana@example.com', 'commit', '-q', '-m', message);
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  return git(bare, 'rev-parse', 'main');
}

function seatFor(room: string, bare: string): RoomWorkspace {
  const workspace = new RoomWorkspace({ roomId: room, dataDir: mkdtempSync(join(tmpdir(), 'mp-seat-')), settings: { repo: `file://${bare}`, base: null, image: IMAGE }, docker, blockLocalNetwork: false });
  created.push(workspace.container);
  return workspace;
}

test("the base branch's new commits are merged into the room's branch, and nobody's work is rewritten", { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const alice = seatFor(room, bare);
  const target = { docker, container: alice.container };
  const branch = roomBranch(room);

  // Nothing of the room's yet: there is nothing to catch up.
  await assert.rejects(alice.catchUp(null, 'Alice', quiet), /has not changed any files yet, so there is nothing to catch up/);

  const start = await alice.prepare(null, quiet);
  await writeFile(target, 'units.js', 'export const slime = { hp: 12 };\n');
  const first = (await alice.finish(start, 'Alice: add units', 'Alice')).rev!;
  await assert.rejects(alice.catchUp(first, 'Alice', quiet), /already has everything that is on main/);

  // Main moves on, in a file the room did not touch.
  const main1 = onMain(bare, 'docs.md', '# How to play\n', 'Add docs');
  const said: string[] = [];
  const caught = await alice.catchUp(first, 'Alice', (a) => said.push(a));
  assert.deepEqual([caught.base, caught.total, caught.files, caught.filesChanged], ['main', 1, ['docs.md'], 1]);
  assert.deepEqual(caught.commits, [{ rev: main1, author: 'Dana', subject: 'Add docs' }]);
  assert.ok(said.includes('Merging main'));
  assert.equal(git(bare, 'rev-parse', branch), caught.rev, "the merge is on the room's branch of the shared repository");
  assert.equal(git(bare, 'rev-list', '--parents', '-n', '1', caught.rev).split(' ').length, 3, 'it is a merge commit: both histories are kept');
  assert.equal(git(bare, 'log', '-1', '--format=%an: %s', caught.rev), `Alice: Merge main into ${branch}`);
  git(bare, 'merge-base', '--is-ancestor', main1, caught.rev);
  git(bare, 'merge-base', '--is-ancestor', first, caught.rev);
  assert.equal(git(bare, 'rev-parse', 'main'), main1, 'main itself is left alone');
  assert.equal((await runCommand(target, 'cat docs.md units.js')).text, '# How to play\nexport const slime = { hp: 12 };');

  // Another computer gets the merged files like any other commit.
  const bob = seatFor(room, bare);
  await bob.prepare(caught.rev, quiet);
  assert.equal((await runCommand({ docker, container: bob.container }, 'ls')).text, 'README.md\ndocs.md\nunits.js');

  // Both sides change the same line: nothing is changed, and the files are named.
  await writeFile(target, 'docs.md', '# How to play, by the room\n');
  const mine = (await alice.finish(caught.rev, 'Alice: retitle', 'Alice')).rev!;
  onMain(bare, 'docs.md', '# Rules\n', 'Retitle the docs');
  await assert.rejects(alice.catchUp(mine, 'Alice', quiet), /main and the room's branch changed the same lines in one file \(docs\.md\).*Nothing was changed\. "Have Claude merge it"/s);
  assert.equal(git(bare, 'rev-parse', branch), mine);
  assert.equal((await runCommand(target, 'git status --porcelain; git rev-parse HEAD; cat docs.md')).text, `${mine}\n# How to play, by the room`, 'the container is back where it was, with no merge left half done');

  // A turn that is to do the merge itself is handed the base branch's newest commit, under a name it can use.
  await alice.prepare(mine, quiet, [], true);
  assert.equal((await runCommand(target, 'git rev-parse refs/mp/base')).text, git(bare, 'rev-parse', 'main'));
});

test('after a pull request is merged with a merge commit, catching up is one step forward', { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const alice = seatFor(room, bare);
  const start = await alice.prepare(null, quiet);
  await writeFile({ docker, container: alice.container }, 'units.js', 'export const slime = { hp: 12 };\n');
  const first = (await alice.finish(start, 'Alice: add units', 'Alice')).rev!;
  // What the merge button on a pull request does: main now contains the room's commit, under a merge commit.
  const work = mkdtempSync(join(tmpdir(), 'mp-pr-'));
  git(work, 'clone', '-q', bare, 'repo');
  const repo = join(work, 'repo');
  git(repo, '-c', 'user.name=Dana', '-c', 'user.email=dana@example.com', 'merge', '-q', '--no-ff', '-m', 'Merge pull request #1', `origin/${roomBranch(room)}`);
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const merged = git(bare, 'rev-parse', 'main');

  const caught = await alice.catchUp(first, 'Alice', quiet);
  assert.equal(caught.rev, merged, "the room's branch simply moves up to main");
  assert.equal(caught.filesChanged, 0);
  assert.equal(git(bare, 'rev-parse', roomBranch(room)), merged);
});

test('after a pull request is squashed into main, catching up still fits together', { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const alice = seatFor(room, bare);
  const start = await alice.prepare(null, quiet);
  await writeFile({ docker, container: alice.container }, 'units.js', 'export const slime = { hp: 12 };\n');
  const first = (await alice.finish(start, 'Alice: add units', 'Alice')).rev!;
  // "Squash and merge": main gets one new commit of its own with the same change in it, and none of the room's commits.
  const squashed = onMain(bare, 'units.js', 'export const slime = { hp: 12 };\n', 'Add units (#1)');
  assert.notEqual(squashed, first);

  const caught = await alice.catchUp(first, 'Alice', quiet);
  assert.equal(caught.filesChanged, 0, 'both sides hold the same change, so no file differs');
  assert.equal(git(bare, 'rev-list', '--parents', '-n', '1', caught.rev).split(' ').length, 3);
  // What the room's next pull request would show: nothing, until the room changes something more.
  assert.equal(git(bare, 'diff', '--name-only', 'main', caught.rev), '');
  assert.equal(git(bare, 'rev-list', '--count', `${caught.rev}..main`), '0', 'the room is no longer behind main');
});

/* ---------- through the relay ---------- */

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 0, costUsd: null, durationMs: 0, webSearches: 0, webFetches: 0 };

test('the relay records a catch-up as one, and only where there are files to catch up', () => {
  const room = new Room('test-room', { model: 'm', effort: 'medium', web: true, workspace: { repo: 'https://github.com/a/b', base: null, image: 'i' } });
  const alice = fakeConn();
  const a = room.join('key-alice-0123456789', 'Alice', alice);
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: '', pushed: true, sync: true });
  const grant = [...alice.sent].reverse().find((m) => m.type === 'turn.granted') as Extract<RelayMessage, { type: 'turn.granted' }>;
  room.handle(a, { type: 'turn.commit', turnId: grant.turnId, text: 'Merged a commit', workspace: { rev: 'a'.repeat(40), filesChanged: 1 }, sessionId: '', usage, model: null, mode: 'simulated' });
  const events = room.snapshot().events.filter((e) => e.type === 'prompt' || e.type === 'reply') as Extract<RoomEvent, { type: 'prompt' | 'reply' }>[];
  assert.deepEqual(events.map((e) => [e.type, e.pushed, e.sync]), [['prompt', true, true], ['reply', true, true]]);
  assert.equal(room.snapshot().transcriptRev, 0, "Claude was not called, so its session is untouched");

  // Without "pushed" there is no such thing as a catch-up, and a room that only talks has no branch.
  const talk = new Room('talk-room');
  const bob = fakeConn();
  const b = talk.join('key-bob-0123456789', 'Bob', bob);
  assert.throws(() => talk.handle(b, { type: 'turn.request', requestId: 'r2', text: '', pushed: true, sync: true }), /empty/);
});

test('Claude is told of a catch-up in its own words, and asked for a merge in plain ones', () => {
  const said = describeCaughtUp({ rev: 'f'.repeat(40), filesChanged: 40, base: 'main', total: 34, commits: [{ rev: 'a'.repeat(40), author: 'Dana', subject: 'Add docs' }], files: ['docs.md'] });
  assert.match(said, /^Merged 34 commits from `main` into the room's branch:\n\n- `aaaaaaa` Add docs \(Dana\)\n- and 33 older\n\n40 files changed: `docs.md`, and 39 more$/);
  const { text } = composePrompt('Hunter', 'carry on', [], true, { ownChanges: [{ speaker: 'Alice', text: said, sync: true }, { speaker: 'Bob', text: 'Brought in a commit', sync: false }] });
  assert.ok(text.includes("[Alice] brought the newest commits of the branch this room started from into the room's branch. Merged 34 commits"));
  assert.ok(text.includes('[Bob] changed the repository by hand. Brought in a commit'));
  assert.match(mergeRequest('dev'), /^Merge the newest commits of dev into this branch\. They are in this repository as refs\/mp\/base, so run "git merge refs\/mp\/base"\./);
  assert.match(mergeRequest(null), /the repository's main branch/);
});

interface Seat {
  session: RoomSession;
  messages: SessionMessage[];
}
async function until(check: () => boolean, what: string, ms = 90_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const replies = (s: Seat) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');
const failures = (s: Seat) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'turn_failed' }> => e.type === 'turn_failed');

test('one person catches the room up, everyone follows, and a clash is handed to Claude', { skip }, async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const bare = remote();
  const settings = { workspace: { repo: `file://${bare}`, base: null, image: IMAGE } };
  const seat = (name: string, target: { create: true; settings?: typeof settings } | { join: string }): Seat => {
    const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
    const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
    const runner: TurnRunner = new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces });
    const messages: SessionMessage[] = [];
    const session = new RoomSession({ relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m) });
    void session.start().then((room) => created.push(workspaces.for(room.id, settings.workspace, false, room.branch).container));
    return { session, messages };
  };
  const alice = seat('Alice', { create: true, settings });
  await until(() => alice.session.view !== null, 'the room');
  const id = alice.session.view!.id;
  const bob = seat('Bob', { join: alice.session.view!.code! });
  await until(() => bob.session.view !== null, 'Bob to join');
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });
  const branch = roomBranch(alice.session.view!);

  alice.session.sendPrompt('start the notes');
  await until(() => replies(bob).length === 1, "Alice's reply");
  const main1 = onMain(bare, 'docs.md', '# How to play\n', 'Add docs');

  // Bob catches the room up. Claude is not called, and the room's files move.
  bob.session.catchUp();
  await until(() => replies(alice).length === 2, 'the catch-up');
  const caught = replies(alice)[1]!;
  assert.deepEqual([caught.pushed, caught.sync, caught.mode, caught.model], [true, true, 'simulated', null]);
  assert.match(caught.text, /^Merged a commit from `main` into the room's branch:\n\n- `[0-9a-f]{7}` Add docs \(Dana\)/);
  assert.equal(git(bare, 'rev-parse', branch), caught.workspace!.rev);
  git(bare, 'merge-base', '--is-ancestor', main1, caught.workspace!.rev);
  assert.ok(bob.messages.some((m) => m.type === 'turn.activity' && m.text === 'Merging main'), 'the room watched it happen');
  assert.deepEqual(commits(alice.session.view!).map((c) => [c.own, c.sync]), [[true, true], [false, false]]);

  // Alice's next message runs on the merged files, and Claude is told what happened to them.
  alice.session.sendPrompt('more notes');
  await until(() => replies(bob).length === 3, "Alice's next reply");
  assert.match(replies(bob)[2]!.text, /told of a change made by hand, the last by Bob/);
  assert.equal(git(bare, 'show', `${branch}:docs.md`), '# How to play');

  // Both sides now change the same file. The plain merge says so and changes nothing.
  onMain(bare, 'co-op-mode-notes.md', '- Dana: notes of my own\n', 'Add notes on main');
  const before = git(bare, 'rev-parse', branch);
  alice.session.catchUp();
  await until(() => failures(bob).length === 1, 'the clash to be reported');
  assert.match(failures(bob)[0]!.reason, /changed the same lines in one file \(co-op-mode-notes\.md\)/);
  assert.equal(git(bare, 'rev-parse', branch), before);
  assert.equal(relay.rooms.get(id)!.snapshot().workspaceRev, before);

  // So Claude is asked. It is an ordinary message on Alice's account, with main's newest commit at hand.
  alice.session.mergeWithClaude(alice.session.view!.settings.workspace!.base);
  await until(() => replies(bob).length === 4, "Claude's merge");
  const merge = replies(bob)[3]!;
  assert.equal(merge.pushed, undefined, 'a reply from Claude like any other');
  git(bare, 'merge-base', '--is-ancestor', git(bare, 'rev-parse', 'main'), merge.workspace!.rev);
  assert.equal(git(bare, 'rev-list', '--parents', '-n', '1', merge.workspace!.rev).split(' ').length, 3, "Claude's merge commit is kept as a merge");
  const asked = alice.session.view!.events.filter((e) => e.type === 'prompt').at(-1)!;
  assert.ok(asked.type === 'prompt' && asked.text.startsWith("Merge the newest commits of the repository's main branch into this branch."));
});
