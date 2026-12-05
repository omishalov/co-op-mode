import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { composePrompt } from '../src/client/attachments.ts';
import { describePickedUp } from '../src/client/session.ts';
import { Docker } from '../src/client/workspace/docker.ts';
import { RoomWorkspace } from '../src/client/workspace/workspace.ts';
import { roomBranch, type RelayMessage, type RoomEvent, type TurnUsage } from '../src/protocol.ts';
import { RelayError, Room, type Conn } from '../src/relay/room.ts';
import { chatFor, chatGiven, ownChangesFor } from '../src/roomState.ts';

const ROOM = 'k7m2-x9qd';
const BRANCH = roomBranch(ROOM);

/** A shared repository on disk, one person's clone of it, and a seat's view of it as the app keeps one. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mp-pickup-'));
  const remote = join(root, 'remote.git');
  const clone = join(root, 'clone');
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=Oleg M', '-c', 'user.email=oleg@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, clone], { stdio: 'ignore' });
  run(clone, 'checkout', '-q', '-b', 'main');
  const write = (path: string, text: string) => writeFileSync(join(clone, path), text);
  const commit = (message: string) => {
    run(clone, 'add', '-A');
    run(clone, 'commit', '-q', '-m', message);
    return run(clone, 'rev-parse', 'HEAD');
  };
  write('README.md', '# Autobattler\n');
  const base = commit('Start');
  run(clone, 'push', '-q', 'origin', 'main');
  const workspace = () =>
    new RoomWorkspace({ roomId: ROOM, dataDir: mkdtempSync(join(root, 'data-')), settings: { repo: `file://${remote}`, base: null, image: 'unused' }, docker: new Docker('/nonexistent/docker'), blockLocalNetwork: false });
  return { root, remote, clone, run, write, commit, base, workspace };
}

test("commits a person pushed to the room's branch are found, with no container and no Docker", async (t) => {
  const { root, clone, run, write, commit, base, workspace } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seat = workspace();

  // Before anyone has pushed the branch, there is nothing to bring in.
  await assert.rejects(seat.pickUp(null), new RegExp(`There is no ${BRANCH} branch on the repository yet`));

  // The room has made no commit of its own yet. The person starts the branch from the base branch.
  run(clone, 'checkout', '-q', '-b', BRANCH);
  write('units.js', 'export const slime = { hp: 12 };\n');
  const first = commit('Add units');
  run(clone, 'push', '-q', 'origin', BRANCH);
  const started = await seat.pickUp(null);
  assert.deepEqual(started, { rev: first, filesChanged: 1, commits: [{ rev: first, author: 'Oleg M', subject: 'Add units' }], files: ['units.js'] }, 'only what is on top of the base branch counts as theirs');

  // Nothing new since: said plainly, and nothing happens.
  await assert.rejects(seat.pickUp(first), /There is nothing new on the .* branch\. Push your commits to it first\./);

  // Two more commits on top of where the room is.
  write('units.js', 'export const slime = { hp: 9 };\n');
  const second = commit('Weaken the slime');
  write('notes with space.md', 'balance notes\n');
  const third = commit('Notes');
  run(clone, 'push', '-q', 'origin', BRANCH);
  const more = await seat.pickUp(first);
  assert.deepEqual(more.commits.map((c) => [c.rev, c.subject]), [[third, 'Notes'], [second, 'Weaken the slime']]);
  assert.deepEqual([more.rev, more.filesChanged, more.files], [third, 2, ['notes with space.md', 'units.js']]);

  // A computer that has never seen the room's files can do the same: everything it needs is fetched.
  assert.deepEqual((await workspace().pickUp(first)).rev, third);

  // A branch that does not build on the room's commit is left alone, and the person is told what to do.
  run(clone, 'checkout', '-q', '-B', BRANCH, base);
  write('other.txt', 'a different history\n');
  commit('Something else');
  run(clone, 'push', '-q', '--force', 'origin', BRANCH);
  await assert.rejects(seat.pickUp(third), new RegExp(`does not build on the room's latest commit \\(${third.slice(0, 7)}\\), so it was left alone\\. Pull the room's branch`));
});

test('what was brought in is written down for the room and passed to Claude with the next message', () => {
  const found = {
    rev: 'c'.repeat(40),
    filesChanged: 32,
    commits: [
      { rev: 'c'.repeat(40), author: 'Oleg M', subject: 'Notes' },
      { rev: 'b'.repeat(40), author: '', subject: 'Weaken the slime' },
    ],
    files: ['units.js', 'notes.md'],
  };
  const text = describePickedUp(found);
  assert.equal(text, "Brought in 2 commits from the room's branch:\n\n- `ccccccc` Notes (Oleg M)\n- `bbbbbbb` Weaken the slime\n\n32 files changed: `units.js`, `notes.md`, and 30 more");
  assert.match(describePickedUp({ ...found, filesChanged: 1, commits: found.commits.slice(0, 1), files: ['units.js'] }), /^Brought in a commit from the room's branch:\n\n- `ccccccc` Notes \(Oleg M\)\n\n1 file changed: `units\.js`$/);
  assert.equal(
    composePrompt('Hunter', 'carry on', [], true, { ownChanges: [{ speaker: 'Oleg', text: 'Brought in a commit.' }], chat: [{ speaker: 'Oleg', text: 'I fixed the slime myself' }] }).text,
    '<room-changes>\n[Oleg] changed the repository by hand. Brought in a commit.\n</room-changes>\n\n<room-chat>\n[Oleg]: I fixed the slime myself\n</room-chat>\n\n[Hunter]: carry on',
  );
});

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 0, costUsd: null, durationMs: 0, webSearches: 0, webFetches: 0 };
const lastOf = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => [...conn.sent].reverse().find((m) => m.type === type) as Extract<RelayMessage, { type: T }> | undefined;
const codeOf = (fn: () => void) => {
  try {
    fn();
  } catch (err) {
    return err instanceof RelayError ? err.code : String(err);
  }
  return null;
};

test("bringing in commits moves the room's files and leaves Claude's session exactly as it was", () => {
  const room = new Room('test-room', { model: 'claude-opus-5-5', effort: 'medium', web: false, workspace: { repo: 'https://example.com/acme/project.git', base: null, image: 'node:22-bookworm' } });
  const alice = fakeConn();
  const a = room.join('key-alice', 'Alice', alice);
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'build the shop' });
  room.handle(a, { type: 'turn.commit', turnId: lastOf(alice, 'turn.granted')!.turnId, text: 'done', transcript: 'T1', sessionId: 's1', usage, model: 'm', mode: 'native', workspace: { rev: 'a'.repeat(40), filesChanged: 3 } });

  // No text is needed, and the turn is granted like any other, so it cannot cross with one of Claude's.
  room.handle(a, { type: 'turn.request', requestId: 'r2', text: '', pushed: true });
  const grant = lastOf(alice, 'turn.granted')!;
  assert.deepEqual([grant.workspaceRev, grant.transcriptRev, grant.sessionId], ['a'.repeat(40), 1, 's1']);
  const asked = room.snapshot().events.at(-1)!;
  assert.deepEqual([asked.type, asked.type === 'prompt' && asked.pushed], ['prompt', true]);

  // Without a commit there is nothing to bring in, and the turn stays open for a proper answer.
  assert.equal(codeOf(() => room.handle(a, { type: 'turn.commit', turnId: grant.turnId, text: 'x', sessionId: '', usage, model: null, mode: 'simulated' })), 'bad_commit');
  room.handle(a, { type: 'turn.commit', turnId: grant.turnId, text: 'Brought in a commit.', transcript: 'IGNORED', sessionId: 'other', usage, model: 'ignored', mode: 'simulated', workspace: { rev: 'b'.repeat(40), filesChanged: 1 } });
  const recorded = room.snapshot().events.at(-1)!;
  assert.ok(recorded.type === 'reply');
  assert.deepEqual([recorded.pushed, recorded.text, recorded.workspace, recorded.model], [true, 'Brought in a commit.', { rev: 'b'.repeat(40), filesChanged: 1 }, null]);
  assert.deepEqual([room.snapshot().workspaceRev, room.snapshot().transcriptRev, room.snapshot().sessionId, room.toJSON().transcript], ['b'.repeat(40), 1, 's1', 'T1']);
  assert.equal(room.snapshot().turn, null);

  // In a room with no repository there is nothing to bring commits into, so the request is only an empty message.
  const chatRoom = new Room('chat-room');
  const bob = fakeConn();
  const b = chatRoom.join('key-bob', 'Bob', bob);
  assert.equal(codeOf(() => chatRoom.handle(b, { type: 'turn.request', requestId: 'r', text: '', pushed: true })), 'empty');
});

test('Claude is told of commits brought in since it was last told, and they do not hide chat from it', () => {
  let seq = 0;
  const ev = (event: Record<string, unknown>): RoomEvent => ({ seq: ++seq, ts: seq, ...event }) as RoomEvent;
  const events = [
    ev({ type: 'prompt', turnId: 't1', memberId: 'a', text: 'first' }), // 1
    ev({ type: 'reply', turnId: 't1', memberId: 'a', text: 'ok' }), // 2
    ev({ type: 'chat', memberId: 'b', text: 'I will fix the slime myself' }), // 3
    ev({ type: 'prompt', turnId: 't2', memberId: 'b', text: '', pushed: true }), // 4
    ev({ type: 'reply', turnId: 't2', memberId: 'b', text: 'Brought in a commit.', pushed: true, workspace: { rev: 'b'.repeat(40), filesChanged: 1 } }), // 5
    ev({ type: 'chat', memberId: 'b', text: 'done' }), // 6
    ev({ type: 'prompt', turnId: 't3', memberId: 'a', text: '', fresh: 'summary' }), // 7
    ev({ type: 'reply', turnId: 't3', memberId: 'a', text: 'A note.', fresh: true }), // 8
    ev({ type: 'prompt', turnId: 't4', memberId: 'a', text: 'carry on' }), // 9
    ev({ type: 'reply', turnId: 't4', memberId: 'a', text: 'ok' }), // 10
    ev({ type: 'prompt', turnId: 't5', memberId: 'b', text: 'and now' }), // 11
  ];
  // Neither bringing in commits nor starting afresh passes the chat on, so the next ordinary message carries all of it.
  assert.deepEqual(chatFor(events, 9).map((c) => c.text), ['I will fix the slime myself', 'done']);
  assert.deepEqual(ownChangesFor(events, 9).map((c) => c.text), ['Brought in a commit.']);
  assert.equal(chatGiven({ events: events.slice(0, 8), turn: null }), 1, 'the line in the chat has not moved past the ordinary message Claude answered');
  // Once Claude has been told, it is not told again.
  assert.deepEqual(chatFor(events, 11), []);
  assert.deepEqual(ownChangesFor(events, 11), []);
});
