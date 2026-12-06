// A room with a repository on a machine that is the room's own, as a host in the cloud runs it: the files are in
// /workspace on the machine itself and commands run there, with no Docker. Real git, in folders of the test's own
// that stand in for the machine's "/".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Machine } from '../src/client/workspace/machine.ts';
import { readFile, runCommand, writeFile } from '../src/client/workspace/tools.ts';
import { RoomWorkspace } from '../src/client/workspace/workspace.ts';
import { roomBranch } from '../src/protocol.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function remote(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mp-machine-remote-'));
  git(dir, 'init', '-q', '--bare', 'shared.git');
  const bare = join(dir, 'shared.git');
  const work = mkdtempSync(join(tmpdir(), 'mp-machine-seed-'));
  git(work, 'init', '-q');
  writeFileSync(join(work, 'README.md'), '# Shared project\n');
  writeFileSync(join(work, '.gitignore'), 'node_modules/\n');
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'Start');
  git(work, 'push', '-q', bare, 'HEAD:refs/heads/main');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  return bare;
}

/** A machine of the room's own: its "/" is a folder, and the app's data is in another. */
function machineSeat(roomId: string, bare: string) {
  const root = mkdtempSync(join(tmpdir(), 'mp-machine-root-'));
  const machine = new Machine(root);
  const workspace = new RoomWorkspace({ roomId, dataDir: mkdtempSync(join(tmpdir(), 'mp-machine-data-')), settings: { repo: `file://${bare}`, base: null, image: 'node:22-bookworm' }, docker: machine, blockLocalNetwork: false });
  return { root, machine, workspace, target: { docker: machine, container: workspace.container } };
}

test('a repository room runs on the machine itself: files in /workspace, one commit per turn, no Docker', { skip: process.platform === 'win32' ? 'the machine mode is for Linux machines' : false }, async () => {
  const bare = remote();
  const room = `m${process.pid}-${Date.now() % 100000}`;
  const one = machineSeat(room, bare);
  const quiet = () => {};

  const start = await one.workspace.prepare(null, quiet, [{ path: '/uploads/abcd/notes.txt', file: (() => {
    const file = join(mkdtempSync(join(tmpdir(), 'mp-machine-up-')), 'notes.txt');
    writeFileSync(file, 'attached\n');
    return file;
  })() }]);
  assert.equal(start, git(bare, 'rev-parse', 'main'));
  assert.ok(existsSync(join(one.root, 'workspace', 'README.md')), "the files are in the machine's own /workspace");
  assert.equal(readFileSync(join(one.root, 'uploads', 'abcd', 'notes.txt'), 'utf8'), 'attached\n', 'attached files are in /uploads');
  assert.match((await readFile(one.target, 'README.md')).text, /1\t# Shared project/);
  assert.equal((await runCommand(one.target, 'command -v mp-serve')).text, join(one.machine.binDir, 'mp-serve'), 'the helper programs are on the path');

  // The host's own variables are not given to the room's commands: in the cloud they hold the room's token.
  process.env.ANTHROPIC_API_KEY = 'coop_should_not_be_seen';
  process.env.CO_OP_MODE_SOMETHING = 'nor-this';
  try {
    assert.equal((await runCommand(one.target, 'echo "[$ANTHROPIC_API_KEY][$CO_OP_MODE_SOMETHING]"')).text, '[][]');
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CO_OP_MODE_SOMETHING;
  }

  await writeFile(one.target, 'src/hello.txt', 'hello from the cloud\n');
  await runCommand(one.target, 'mkdir -p node_modules/x && echo ignored > node_modules/x/index.js');
  const first = await one.workspace.finish(start, 'Ada: add a greeting', 'Ada');
  assert.deepEqual([first.pushed, first.filesChanged], [true, 1]);
  assert.equal(git(bare, 'rev-parse', roomBranch(room)), first.rev, "the commit is on the room's branch");

  // Stopped and started again, as a machine that slept: the files are still there, ignored ones included.
  await one.workspace.stop();
  assert.equal(await one.machine.containerState(), 'stopped');
  await one.workspace.prepare(first.rev, quiet);
  assert.equal((await runCommand(one.target, 'cat src/hello.txt; ls node_modules/x')).text, 'hello from the cloud\nindex.js');

  // A machine made afresh, as when the provider no longer had the old one, starts from the room's branch.
  const two = machineSeat(room, bare);
  assert.equal(await two.workspace.prepare(first.rev, quiet), first.rev);
  assert.equal((await runCommand(two.target, 'cat src/hello.txt')).text, 'hello from the cloud');
  assert.equal(existsSync(join(two.root, 'workspace', 'node_modules')), false, 'only what was committed comes back');

  // Anything it is not built for is refused, never done by accident.
  assert.equal((await two.machine.cli(['network', 'create', 'x'])).code, 1);
});
