// These tests use a real Docker engine and real git. See fixtures/docker.ts for when they are skipped.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectShared, editFile, readFile, runCommand, shareFile, viewImage, writeFile } from '../src/client/workspace/tools.ts';
import { png, writeBytes } from './fixtures/files.ts';
import { RoomWorkspace, WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { IMAGE, cleanUp, docker, git, remote, skip } from './fixtures/docker.ts';
import { roomBranch } from '../src/protocol.ts';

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
  assert.equal(git(bare, 'rev-parse', roomBranch(room)), first.rev, "the commit is on the room's branch of the shared repository");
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
  assert.equal(git(bare, 'rev-list', '--count', `main..${roomBranch(room)}`), '2');
});

test('a turn that changes nothing leaves the room where it was', { skip }, async () => {
  const bare = remote();
  const alice = seat(newRoom(), bare);
  const start = await alice.prepare(null, quiet);
  await runCommand(target(alice), 'ls');
  const result = await alice.finish(start, 'Alice: just looking', 'Alice');
  assert.equal(result.pushed, false);
  assert.equal(result.filesChanged, 0);
  assert.equal(git(bare, 'branch', '--list', roomBranch('*')), '', "no branch is created until there is something to share");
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
  assert.equal(git(bare, 'branch', '--list', roomBranch('*')), '', "the room's first commit is withdrawn by removing the branch");

  await alice.prepare(null, quiet);
  await writeFile(target(alice), 'one.txt', '1\n');
  const again = await alice.finish(start, 'one', 'Alice');
  await alice.prepare(again.rev, quiet);
  await writeFile(target(alice), 'two.txt', '2\n');
  const second = await alice.finish(again.rev, 'two', 'Alice');
  assert.equal(git(bare, 'rev-parse', roomBranch(room)), second.rev);
  await second.undo();
  assert.equal(git(bare, 'rev-parse', roomBranch(room)), again.rev, 'a later commit is withdrawn by moving the branch back');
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

test('Claude can look at a picture in the container and hand a file to the room', { skip }, async () => {
  const room = newRoom();
  const alice = seat(room, remote());
  await alice.prepare(null, quiet);
  const outbox = mkdtempSync(join(tmpdir(), 'mp-outbox-'));
  const box = { ...target(alice), outbox };
  const picture = png(20, 10);
  await runCommand(box, `mkdir -p out && ${writeBytes(picture, 'out/chart.png')} && printf 'a,b\\n1,2\\n' > out/data.csv && mkdir -p /tmp/elsewhere && cp out/chart.png /tmp/elsewhere/shot.png`);

  // Looking: the picture comes back as a picture, and only a picture does.
  const seen = await viewImage(box, 'out/chart.png');
  assert.deepEqual(seen.image, { data: picture.toString('base64'), mimeType: 'image/png' });
  assert.deepEqual((await viewImage(box, '/tmp/elsewhere/shot.png')).image?.mimeType, 'image/png', 'any path in the container will do');
  assert.match((await viewImage(box, 'out/data.csv')).text, /not a PNG, JPEG, GIF or WebP picture/);
  assert.match((await viewImage(box, 'out/missing.png')).text, /There is no file at \/workspace\/out\/missing\.png/);
  assert.match((await viewImage(box, 'out')).text, /There is no file at/, 'a folder is not a file');
  await runCommand(box, 'head -c 4000000 /dev/zero > out/huge.png');
  assert.match((await viewImage(box, 'out/huge.png')).text, /4\.0 MB\. The limit here is 3\.5 MB\. Make a smaller copy first/);
  assert.deepEqual(collectShared(outbox), [], 'looking at a picture shares nothing');

  // Sharing: the file is left for the app, with its name and what it is.
  const shared = await shareFile(box, 'out/chart.png');
  assert.equal(shared.failed, undefined);
  assert.match(shared.text, /chart\.png \(1 KB\) will be shown to the room with your reply/);
  await shareFile(box, 'out/data.csv');
  assert.equal((await shareFile(box, 'out/missing.csv')).failed, true);
  await runCommand(box, 'head -c 11000000 /dev/zero > out/too-big.bin');
  assert.match((await shareFile(box, 'out/too-big.bin')).text, /11\.0 MB\. The limit here is 10\.5 MB/);
  const files = collectShared(outbox).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(files.map((f) => [f.name, f.kind, f.size]), [['chart.png', 'image', picture.length], ['data.csv', 'text', 8]]);
  assert.deepEqual(readFileSync(files[0]!.file), picture);

  assert.match((await shareFile(target(alice), 'out/chart.png')).text, /cannot be shared in this session/, 'without a place to leave files the tool says so');
});

test('a preview serves the project from the container, follows the room, and can be given its own start command', { skip }, async () => {
  const bare = remote();
  const room = newRoom();
  const alice = seat(room, bare);
  const bob = seat(room, bare);
  const page = (address: string, path = '') => fetch(`${address}${path}`, { signal: AbortSignal.timeout(5000) }).then((r) => r.text());

  const start = await alice.prepare(null, quiet);
  await writeFile(target(alice), 'index.html', '<h1>version one</h1>');
  const first = await alice.finish(start, 'a page', 'Alice');

  // Bob has not taken a turn. Opening a preview brings his own container to the room's commit and serves it.
  const said: string[] = [];
  const address = await bob.startPreview(first.rev, (line) => said.push(line), true);
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/$/, 'reachable from this computer only');
  assert.equal(await page(address), '<h1>version one</h1>');
  assert.match(await page(address, 'missing.html'), /Nothing at \/missing\.html/);
  assert.equal((await fetch(`${address}.git/config`)).status, 404, 'the repository internals are not served');
  assert.ok(said.includes('Starting the project'));
  assert.equal(bob.browser, null, 'an ordinary image has no browser');

  // Alice's next turn changes the page. Bob's preview moves to it without being restarted.
  await alice.prepare(first.rev, quiet);
  await writeFile(target(alice), 'index.html', '<h1>version two</h1>');
  const second = await alice.finish(first.rev, 'new page', 'Alice');
  await bob.followPreview(second.rev!, quiet);
  assert.equal(await page(address), '<h1>version two</h1>');

  // The repository can say how the project is started. A change to that restarts the preview.
  await alice.prepare(second.rev, quiet);
  await writeFile(target(alice), 'site/index.html', 'from the site folder');
  await writeFile(target(alice), '.co-op-mode/preview.json', JSON.stringify({ command: 'mp-serve site' }));
  const third = await alice.finish(second.rev, 'own start command', 'Alice');
  await bob.followPreview(third.rev!, quiet);
  assert.equal(await page(await bob.startPreview(third.rev, quiet, true)), 'from the site folder');

  // A project that will not start is reported with what it printed, not left as a page that never loads.
  await alice.prepare(third.rev, quiet);
  await writeFile(target(alice), '.co-op-mode/preview.json', JSON.stringify({ command: 'echo no such script; exit 3' }));
  const fourth = await alice.finish(third.rev, 'broken start', 'Alice');
  await assert.rejects(bob.startPreview(fourth.rev, quiet, true), /stopped as soon as it was started with "echo no such script; exit 3"\. no such script/);
  await writeFile(target(bob), '.co-op-mode/preview.json', '{ not json');
  await assert.rejects(bob.startPreview(fourth.rev, quiet, false), /preview\.json could not be read/);

  // Stopping it, and stopping the container, both end it.
  await bob.startPreview(third.rev, quiet, true);
  await bob.stopPreview();
  await assert.rejects(page(address));
  await bob.followPreview(first.rev!, quiet);
  await assert.rejects(page(address), 'a preview that was stopped does not come back by itself');
});

test('a container made before previews existed is made again, with a port for one', { skip }, async () => {
  const room = newRoom();
  const alice = seat(room, remote());
  // What an earlier version of the app would have left behind: the same container, with no port for a preview.
  await docker.must(['run', '-d', '--name', alice.container, '--label', `co-op-mode.room=${room}`, '-v', `${alice.container}-files:/workspace`, '-w', '/workspace', '--entrypoint', 'sh', IMAGE, '-c', 'echo kept > /workspace/ignored.log; while :; do sleep 3600; done'], 'old container');
  const said: string[] = [];
  await alice.prepare(null, (line) => said.push(line));
  assert.ok(said.includes('Updating the container'), said.join(' | '));
  assert.match((await docker.cli(['port', alice.container, '3000/tcp'])).stdout, /127\.0\.0\.1:\d+/);
  assert.match((await runCommand(target(alice), 'command -v mp-serve mp-shot')).text, /mp-serve/);
});
