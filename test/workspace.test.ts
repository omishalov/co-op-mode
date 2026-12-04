// These tests use a real Docker engine and real git. See fixtures/docker.ts for when they are skipped.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { editFile, readFile, runCommand, writeFile } from '../src/client/workspace/tools.ts';
import { RoomWorkspace, WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { IMAGE, cleanUp, docker, git, remote, skip } from './fixtures/docker.ts';

let rooms = 0;
const created: RoomWorkspace[] = [];

/** One person's computer: its own app data folder, and so its own container and copy of the repository. */
function seat(roomId: string, bare: string): RoomWorkspace {
  const workspace = new RoomWorkspace({
    roomId,
    dataDir: mkdtempSync(join(tmpdir(), 'mp-seat-')),
    settings: { repo: `file://${bare}`, base: null, image: IMAGE },
    docker,
    blockLocalNetwork: false,
  });
  created.push(workspace);
  return workspace;
}
const newRoom = () => `t${process.pid}-${++rooms}`;
const quiet = () => {};
const target = (w: RoomWorkspace) => ({ docker, container: w.container });

test.after(() => cleanUp(created.map((w) => w.container)));

test('files pass from one computer to the next, turn by turn', { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const alice = seat(room, bare);
  const bob = seat(room, bare);
  assert.notEqual(alice.container, bob.container, 'two seats on one Docker engine get separate containers');

  const said: string[] = [];
  const start = await alice.prepare(null, (a) => said.push(a));
  assert.equal(start, git(bare, 'rev-parse', 'main'), 'the first turn starts from the default branch');
  assert.ok(said.includes('Starting the container'));
  assert.match((await readFile(target(alice), 'README.md')).text, /1\t# Shared project/);

  await writeFile(target(alice), 'src/hello.txt', 'hello from Alice\n');
  await runCommand(target(alice), 'mkdir -p node_modules/x && echo ignored > node_modules/x/index.js');
  const first = await alice.finish(start, 'Alice: add a greeting', 'Alice');
  assert.equal(first.pushed, true);
  assert.equal(first.filesChanged, 1, 'the ignored folder is not shared');
  assert.equal(git(bare, 'rev-parse', `multiplayer/${room}`), first.rev, "the commit is on the room's branch of the shared repository");
  assert.equal(git(bare, 'log', '-1', '--format=%an: %s', first.rev!), 'Alice: Alice: add a greeting');
  assert.equal(git(bare, 'rev-parse', 'main'), start, 'the base branch is left alone');

  // Bob's computer has never seen this room. It gets the files through the shared repository.
  assert.equal(await bob.prepare(first.rev, quiet), first.rev);
  assert.equal((await runCommand(target(bob), 'cat src/hello.txt')).text, 'hello from Alice');
  const edit = await editFile(target(bob), 'src/hello.txt', 'hello from Alice', 'hello from Alice and Bob');
  assert.equal(edit.failed, undefined);
  const second = await bob.finish(first.rev, 'Bob: join in', 'Bob');
  assert.equal(second.filesChanged, 1);

  // Back to Alice, who only needs the one new commit.
  await alice.prepare(second.rev, quiet);
  assert.equal((await runCommand(target(alice), 'cat src/hello.txt; ls node_modules/x')).text, 'hello from Alice and Bob\nindex.js', "Alice's ignored files are still there");
  assert.equal(git(bare, 'rev-list', '--count', `main..multiplayer/${room}`), '2');
});

test('a turn that changes nothing leaves the room where it was', { skip }, async () => {
  const bare = remote();
  const alice = seat(newRoom(), bare);
  const start = await alice.prepare(null, quiet);
  await runCommand(target(alice), 'ls');
  const result = await alice.finish(start, 'Alice: just looking', 'Alice');
  assert.equal(result.pushed, false);
  assert.equal(result.filesChanged, 0);
  assert.equal(git(bare, 'branch', '--list', 'multiplayer/*'), '', "no branch is created until there is something to share");
});

test('what a failed turn left behind is gone before the next turn', { skip }, async () => {
  const bare = remote();
  const alice = seat(newRoom(), bare);
  const start = await alice.prepare(null, quiet);
  await writeFile(target(alice), 'half-done.txt', 'never committed\n');
  await runCommand(target(alice), 'echo changed >> README.md && git add -A && git -c user.name=x -c user.email=x@x commit -q -m "stray commit"');
  // The turn fails here: finish is never called. The next turn starts from the same commit.
  await alice.prepare(null, quiet);
  assert.equal((await runCommand(target(alice), 'ls; cat README.md; git status --porcelain')).text, 'README.md\n# Shared project');
});

test("a turn the relay turned down is taken back off the room's branch", { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const alice = seat(room, bare);
  const start = await alice.prepare(null, quiet);
  await writeFile(target(alice), 'one.txt', '1\n');
  const first = await alice.finish(start, 'one', 'Alice');
  await first.undo();
  assert.equal(git(bare, 'branch', '--list', 'multiplayer/*'), '', "the room's first commit is withdrawn by removing the branch");

  await alice.prepare(null, quiet);
  await writeFile(target(alice), 'one.txt', '1\n');
  const again = await alice.finish(start, 'one', 'Alice');
  await alice.prepare(again.rev, quiet);
  await writeFile(target(alice), 'two.txt', '2\n');
  const second = await alice.finish(again.rev, 'two', 'Alice');
  assert.equal(git(bare, 'rev-parse', `multiplayer/${room}`), second.rev);
  await second.undo();
  assert.equal(git(bare, 'rev-parse', `multiplayer/${room}`), again.rev, 'a later commit is withdrawn by moving the branch back');
});

test('history rewritten during a turn still lands as one step forward', { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const alice = seat(room, bare);
  const start = await alice.prepare(null, quiet);
  await writeFile(target(alice), 'a.txt', 'a\n');
  const first = await alice.finish(start, 'a', 'Alice');
  await alice.prepare(first.rev, quiet);
  // Claude throws the history away and starts an unrelated one.
  await runCommand(target(alice), 'git checkout -q --orphan fresh && git rm -rqf . && echo only > only.txt && git add -A && git -c user.name=x -c user.email=x@x commit -q -m orphan');
  const second = await alice.finish(first.rev, 'rewrite', 'Alice');
  assert.equal(git(bare, 'rev-parse', `${second.rev}^`), first.rev, 'the new commit sits on top of where the turn began');
  assert.equal(git(bare, 'ls-tree', '-r', '--name-only', second.rev!), 'only.txt', 'with the files exactly as the turn left them');
});

test('a room can start in an empty repository', { skip }, async () => {
  const bare = remote(false);
  const room = newRoom();
  const alice = seat(room, bare);
  const bob = seat(room, bare);
  assert.equal(await alice.prepare(null, quiet), null);
  await writeFile(target(alice), 'first.txt', 'the very first file\n');
  const first = await alice.finish(null, 'first', 'Alice');
  assert.equal(first.pushed, true);
  await bob.prepare(first.rev, quiet);
  assert.equal((await runCommand(target(bob), 'cat first.txt')).text, 'the very first file');
});

test('the tools report problems in words Claude can act on', { skip }, async () => {
  const alice = seat(newRoom(), remote());
  await alice.prepare(null, quiet);
  const t = target(alice);

  const missing = await readFile(t, 'nope.txt');
  assert.ok(missing.failed && /No such file/.test(missing.text));
  assert.match((await runCommand(t, 'echo out; echo err >&2; exit 3')).text, /^out\nerr\n\[exit code 3\]$/);
  assert.match((await runCommand(t, 'sleep 30', 1)).text, /\[stopped after 1 seconds\]/);

  await writeFile(t, 'notes/list.txt', 'one\ntwo\nthree\ntwo\n');
  assert.equal((await readFile(t, 'notes/list.txt', 2, 2)).text, '[lines 2-3 of 4]\n     2\ttwo\n     3\tthree');
  assert.match((await editFile(t, 'notes/list.txt', 'two', '2')).text, /appears 2 times/);
  assert.match((await editFile(t, 'notes/list.txt', 'four', '4')).text, /was not found/);
  assert.equal((await editFile(t, 'notes/list.txt', 'two', '2', true)).text, 'Edited notes/list.txt (2 replacements).');
  assert.equal((await runCommand(t, 'cat notes/list.txt')).text, 'one\n2\nthree\n2');

  // Odd file names and content are passed as data, never as shell text.
  const odd = 'we"ird $(touch /tmp/pwned) `x`.txt';
  await writeFile(t, odd, "it's $HOME `whoami` \\n\n");
  assert.equal((await runCommand(t, 'test -e /tmp/pwned && echo created || echo untouched')).text, 'untouched');
  assert.match((await readFile(t, odd)).text, /it's \$HOME `whoami`/);
});

test('cleaning up removes this computer\'s containers and files, and the room carries on from the repository', { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const settings = { repo: `file://${bare}`, base: null, image: IMAGE };
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-seat-'));
  const host = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
  const other = seat(room, bare);
  const mine = host.for(room, settings);
  created.push(mine);

  const start = await mine.prepare(null, quiet);
  await other.prepare(null, quiet);
  await writeFile(target(mine), 'kept.txt', 'in the repository\n');
  const first = await mine.finish(start, 'keep this', 'Alice');
  await writeFile(target(mine), 'scratch.txt', 'never committed\n');

  assert.deepEqual(await host.clean(), { containers: 1 });
  assert.equal(await docker.containerState(mine.container), 'missing');
  assert.equal((await docker.cli(['volume', 'inspect', `${mine.container}-files`])).code, 1, 'the files are gone from this computer');
  assert.equal(await docker.containerState(other.container), 'running', "another copy of the app on the same Docker engine is left alone");

  const again = host.for(room, settings);
  assert.equal(await again.prepare(first.rev, quiet), first.rev);
  assert.equal((await runCommand(target(again), 'ls')).text, 'README.md\nkept.txt');
});
