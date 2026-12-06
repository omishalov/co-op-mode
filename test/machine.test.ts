// A room with a repository on a machine that is the room's own, as a host in the cloud runs it: the files are in
// /workspace on the machine itself and commands run there, with no Docker. Real git, in folders of the test's own
// that stand in for the machine's "/".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ROOM_LAUNCHER_SCRIPT } from '../src/cloud/vmSetup.ts';
import { Machine } from '../src/client/workspace/machine.ts';
import { ROOM_LAUNCHER, ROOM_MODEL_ENV, RoomUser } from '../src/client/workspace/roomUser.ts';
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

test("as the room's own user, the machine runs everything through the launcher, with nothing of the host's environment", { skip: process.platform !== 'linux' ? 'the launcher is for Linux machines, with setpriv' : false }, async () => {
  // A machine's "/" in a folder, with the launcher the cloud's setup writes, the room's way to the model beside it, and
  // a sudo that does what the setup's rule allows: start the launcher as the room's user, here the same user as this.
  const root = mkdtempSync(join(tmpdir(), 'mp-machine-two-'));
  const roomHome = join(root, 'home', 'coop-room');
  const tools = join(root, 'tools');
  for (const dir of [roomHome, tools, join(root, 'workspace'), join(root, 'uploads'), dirname(join(root, ROOM_LAUNCHER))]) mkdirSync(dir, { recursive: true });
  const launcher = join(root, ROOM_LAUNCHER);
  writeFileSync(launcher, ROOM_LAUNCHER_SCRIPT, { mode: 0o755 });
  writeFileSync(join(root, ROOM_MODEL_ENV), 'ANTHROPIC_BASE_URL=http://proxy.invalid/model\nANTHROPIC_API_KEY=coop_room_token\nSOMETHING_ELSE=no\n');
  const calls = join(root, 'sudo-calls');
  writeFileSync(
    join(tools, 'sudo'),
    `#!/bin/sh\nprintf '%s\\n' "$1 $2 $3 $4 $5" >> '${calls}'\n[ "$1 $2 $3 $4 $5" = "-n -u coop-room -- ${launcher}" ] || { echo "sudo: a password is required" >&2; exit 1; }\nshift 4\nexec env -i HOME='${roomHome}' PATH='${tools}:/usr/bin:/bin' "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(tools, 'id'), '#!/bin/sh\necho coop-room\n', { mode: 0o755 });
  const room = new RoomUser({ name: 'coop-room', launcher, path: '/usr/bin:/bin', sudo: join(tools, 'sudo') });
  assert.equal(await room.ready(), roomHome);
  const machine = new Machine(root, { room, binDir: join(roomHome, '.co-op-mode', 'bin') });
  const target = { docker: machine, container: 'mp-room' };
  assert.deepEqual(machine.serverArgs(), ['--machine-root', root, '--machine-bin', join(roomHome, '.co-op-mode', 'bin')]);

  process.env.ANTHROPIC_API_KEY = 'the-hosts-own';
  process.env.CO_OP_MODE_SEAT_OF_THE_HOST = 'not-for-the-room';
  try {
    assert.equal((await machine.cli(['run', '-d', '--name', 'mp-room'])).code, 0);
    assert.ok(existsSync(machine.binDir), "the helpers' folder is the room user's");
    // A command: in /workspace, the helpers first on PATH, no_new_privs, and nothing of this program's environment,
    // not even the room's token, which only Claude Code is given.
    const seen = (await runCommand(target, 'pwd; echo "PATH=$PATH"; env | cut -d= -f1 | sort | tr "\\n" " "; grep NoNewPrivs /proc/self/status')).text;
    assert.match(seen, /^\/workspace$/m, 'in the room\'s /workspace');
    assert.ok(seen.includes(`${machine.binDir}:/usr/bin:/bin`), seen);
    assert.match(seen, /NoNewPrivs:\s+1/, "with no way to gain privileges");
    assert.ok(!seen.includes('ANTHROPIC') && !seen.includes('CO_OP_MODE') && !seen.includes('the-hosts-own'), seen);
    // Claude Code alone gets the room's way to the model, and only that much of room.env.
    const model = (await room.run(['sh', '-c', 'env | sort'], { model: true, env: { CLAUDE_CONFIG_DIR: join(roomHome, 'claude') } })).stdout.toString();
    assert.match(model, /^ANTHROPIC_API_KEY=coop_room_token$/m);
    assert.match(model, /^CLAUDE_CONFIG_DIR=/m);
    assert.ok(!model.includes('SOMETHING_ELSE') && !model.includes('the-hosts-own'));
    // The host cannot slip a key of its own past the launcher.
    assert.notEqual((await room.run(['true'], { env: { ANTHROPIC_API_KEY: 'x' } })).code, 0);

    // Files in and out of the room's, as the room's user.
    const out = mkdtempSync(join(tmpdir(), 'mp-machine-host-'));
    writeFileSync(join(out, 'in.txt'), 'from the host\n');
    assert.equal((await machine.cli(['cp', join(out, 'in.txt'), 'mp-room:/uploads/abcd/in.txt'])).code, 0);
    assert.equal(readFileSync(join(root, 'uploads', 'abcd', 'in.txt'), 'utf8'), 'from the host\n');
    await writeFile(target, 'made.txt', 'by the room\n');
    assert.equal((await machine.cli(['cp', 'mp-room:/workspace/made.txt', join(out, 'made.txt')])).code, 0);
    assert.equal(readFileSync(join(out, 'made.txt'), 'utf8'), 'by the room\n');
    assert.equal((await machine.cli(['cp', 'mp-room:/workspace/missing.txt', join(out, 'missing.txt')])).code, 1);
    assert.equal(existsSync(join(out, 'missing.txt')), false, 'a copy that failed leaves nothing behind');

    // What the person runs from the Terminal streams, and a program left in the background ends when the room stops.
    let streamed = '';
    const shell = machine.execStream('mp-room', ['sh', '-c', 'echo "$TERM"; echo streamed'], (chunk) => (streamed += chunk.toString()), { TERM: 'dumb' });
    assert.equal(await shell.done, 0);
    assert.equal(streamed, 'dumb\nstreamed\n');
    assert.equal((await machine.cli(['exec', '-d', 'mp-room', 'sh', '-c', `echo $$ > ${join(root, 'workspace', 'bg.pid')}; exec sleep 30`])).code, 0);
    const pidFile = join(root, 'workspace', 'bg.pid');
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await machine.cli(['stop', 'mp-room']);
    let gone = false;
    for (let i = 0; i < 100 && !gone; i++) {
      await new Promise((r) => setTimeout(r, 20));
      try {
        process.kill(pid, 0);
      } catch {
        gone = true;
      }
    }
    assert.ok(gone, 'the background program ended with the room');

    // Clearing the room's files for another repository.
    assert.equal((await machine.cli(['volume', 'rm', '-f', 'mp-room-files'])).code, 0);
    assert.deepEqual([readdirSync(join(root, 'workspace')), readdirSync(join(root, 'uploads'))], [[], []]);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CO_OP_MODE_SEAT_OF_THE_HOST;
  }
  // Every one of them went through sudo and the launcher, and nothing else.
  const started = readFileSync(calls, 'utf8').split('\n').filter(Boolean);
  assert.ok(started.length > 10 && started.every((line) => line === `-n -u coop-room -- ${launcher}`), started.join('\n'));
});
