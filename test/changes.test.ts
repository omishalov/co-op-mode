import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { CHANGE_LIMITS, commitChanges, parseCounts, splitPatch, type GitReader } from '../src/client/workspace/changes.ts';
import { run } from '../src/client/workspace/docker.ts';

/** A repository on disk with real commits in it, and a way to read it as the app does. */
function repository() {
  const dir = mkdtempSync(join(tmpdir(), 'mp-changes-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const read: GitReader = (args, maxBytes) => run('git', ['-C', dir, ...args], { maxBytes });
  return { dir, git, write, commit, read };
}

const lines = (count: number, text = 'line') => Array.from({ length: count }, (_, i) => `${text} ${i + 1}`).join('\n') + '\n';

/** A name git has to quote. Windows allows no double quotes in a file name, so there it has single ones. */
const ODD_NAME = process.platform === 'win32' ? "päivä 'quoted'.txt" : 'päivä "quoted".txt';

test('a commit is read file by file: what was added, changed, moved and deleted', async (t) => {
  const { dir, write, commit, read, git } = repository();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  write('README.md', '# Autobattler\n\nA game.\n');
  write('src/battle.js', lines(12, 'const step'));
  write('old name.txt', lines(20, 'kept'));
  write('notes.md', 'to do\n');
  write('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0, 0]));
  write('run.sh', '#!/bin/sh\necho hi\n');
  const first = commit('Start');

  const started = await commitChanges(read, first);
  assert.equal(started.total, 6);
  assert.deepEqual(
    started.files.map((f) => [f.path, f.kind, f.added, f.removed, f.without ?? null]),
    [
      ['README.md', 'added', 3, 0, null],
      ['logo.png', 'added', null, null, 'binary'],
      ['notes.md', 'added', 1, 0, null],
      ['old name.txt', 'added', 20, 0, null],
      ['run.sh', 'added', 2, 0, null],
      ['src/battle.js', 'added', 12, 0, null],
    ],
    "the room's first commit is compared with nothing",
  );
  assert.equal(started.files[0]!.patch, '@@ -0,0 +1,3 @@\n+# Autobattler\n+\n+A game.');

  // One commit that does a bit of everything.
  write('src/battle.js', lines(12, 'const step').replace('const step 3\n', 'const step = 3;\n') + 'setInterval(tradeHits, 600);\n');
  rmSync(join(dir, 'notes.md'));
  mkdirSync(join(dir, 'docs'));
  renameSync(join(dir, 'old name.txt'), join(dir, 'docs', 'new name.txt'));
  write('docs/new name.txt', lines(20, 'kept') + 'and one more\n');
  write(ODD_NAME, 'hei\n');
  write('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 9, 9, 0, 0, 0, 0]));
  write('empty.txt', '');
  chmodSync(join(dir, 'run.sh'), 0o755);
  // Windows keeps no such mark on a file, so the change is also written straight into what git will commit.
  git('update-index', '--chmod=+x', 'run.sh');
  write('patch-like.txt', 'diff --git a/x b/x\n@@ -1 +1 @@\n-not a real hunk\n');
  const second = commit('Everything at once');
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');

  const changed = await commitChanges(read, second);
  const byPath = new Map(changed.files.map((f) => [f.path, f]));
  assert.equal(changed.total, changed.files.length);
  assert.deepEqual([...byPath.keys()].sort(), ['docs/new name.txt', 'empty.txt', 'logo.png', 'notes.md', 'patch-like.txt', ODD_NAME, 'run.sh', 'src/battle.js'].sort());

  const battle = byPath.get('src/battle.js')!;
  assert.deepEqual([battle.kind, battle.added, battle.removed], ['changed', 2, 1]);
  assert.match(battle.patch!, /^@@ -1,6 \+1,6 @@/);
  assert.match(battle.patch!, /\n-const step 3\n\+const step = 3;\n/);
  assert.match(battle.patch!, /\n\+setInterval\(tradeHits, 600\);$/);
  assert.ok(!/diff --git|^index |^--- |^\+\+\+ /m.test(battle.patch!), 'only the changed lines are passed on, not the file header');

  assert.deepEqual([byPath.get('notes.md')!.kind, byPath.get('notes.md')!.added, byPath.get('notes.md')!.removed], ['deleted', 0, 1]);
  const moved = byPath.get('docs/new name.txt')!;
  assert.deepEqual([moved.kind, moved.from, moved.added, moved.removed], ['moved', 'old name.txt', 1, 0]);
  assert.match(moved.patch!, /\+and one more$/);
  assert.deepEqual([byPath.get(ODD_NAME)!.kind, byPath.get(ODD_NAME)!.patch], ['added', '@@ -0,0 +1 @@\n+hei'], 'a name with accents and quotes arrives as it is');
  assert.deepEqual([byPath.get('logo.png')!.without, byPath.get('logo.png')!.patch], ['binary', null]);
  assert.deepEqual([byPath.get('empty.txt')!.kind, byPath.get('empty.txt')!.patch, byPath.get('empty.txt')!.without], ['added', null, undefined]);
  assert.deepEqual([byPath.get('run.sh')!.kind, byPath.get('run.sh')!.added, byPath.get('run.sh')!.patch, byPath.get('run.sh')!.without], ['changed', 0, null, undefined], 'a file that only became runnable has no lines to show');
  // A file whose own text looks like a patch does not confuse where one file's diff ends and the next begins.
  assert.equal(byPath.get('patch-like.txt')!.patch, '@@ -0,0 +1,3 @@\n+diff --git a/x b/x\n+@@ -1 +1 @@\n+-not a real hunk');
  assert.equal(byPath.get(ODD_NAME)!.added, 1);
});

test('a commit too large to show is still listed, with its sizes', async (t) => {
  const { dir, write, commit, read } = repository();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write('a.txt', 'start\n');
  commit('Start');

  write('a.txt', 'start\nmore\n');
  write('long.txt', lines(CHANGE_LIMITS.fileLines + 50));
  write('b-wide.min.js', `${'x'.repeat(CHANGE_LIMITS.fileChars + 10)}\n`);
  for (let i = 0; i < CHANGE_LIMITS.files + 5; i++) write(`many/${String(i).padStart(4, '0')}.txt`, `${i}\n`);
  const big = commit('A lot');

  const changed = await commitChanges(read, big);
  assert.equal(changed.total, CHANGE_LIMITS.files + 8);
  assert.equal(changed.files.length, CHANGE_LIMITS.files, 'only so many files are listed');
  const byPath = new Map(changed.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('a.txt')!.patch, '@@ -1 +1,2 @@\n start\n+more');
  assert.deepEqual([byPath.get('long.txt')!.added, byPath.get('long.txt')!.patch, byPath.get('long.txt')!.without], [CHANGE_LIMITS.fileLines + 50, null, 'large']);
  assert.deepEqual([byPath.get('b-wide.min.js')!.added, byPath.get('b-wide.min.js')!.without], [1, 'large']);
  assert.ok(JSON.stringify(changed).length < CHANGE_LIMITS.commitChars + 200_000, 'what goes to the page stays a reasonable size');

  // When git's output is cut off part way, the file it was cut in, and the ones after it, are listed without their lines.
  const cut: typeof read = async (args, maxBytes) => {
    const whole = await read(args, maxBytes);
    return args.includes('-p') ? { ...whole, stdout: whole.stdout.slice(0, whole.stdout.indexOf('diff --git a/many/0002.txt') + 60), truncated: true } : whole;
  };
  const partial = await commitChanges(cut, big);
  const seen = new Map(partial.files.map((f) => [f.path, f]));
  assert.equal(seen.get('a.txt')!.patch, '@@ -1 +1,2 @@\n start\n+more');
  assert.equal(seen.get('many/0001.txt')!.patch, '@@ -0,0 +1 @@\n+1');
  assert.deepEqual([seen.get('many/0002.txt')!.patch, seen.get('many/0002.txt')!.without], [null, 'large']);
  assert.deepEqual([seen.get('many/0100.txt')!.patch, seen.get('many/0100.txt')!.without], [null, 'large']);
});

test('only a commit id is ever passed to git, and a commit that is not there is said plainly', async (t) => {
  const { dir, write, commit, read } = repository();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write('a.txt', 'a\n');
  commit('Start');
  const asked: string[][] = [];
  const watched: typeof read = (args, maxBytes) => {
    asked.push(args);
    return read(args, maxBytes);
  };
  for (const bad of ['HEAD', '--output=/tmp/x', 'abc', '', `${'a'.repeat(40)} --all`, 'A'.repeat(40)]) {
    await assert.rejects(commitChanges(watched, bad), /not a commit/, JSON.stringify(bad));
  }
  assert.equal(asked.length, 0, 'nothing was run for any of them');
  await assert.rejects(commitChanges(watched, 'a'.repeat(40)), /Git could not read commit aaaaaaa/);
  for (const args of asked) {
    assert.ok(args.includes('--no-ext-diff') && args.includes('--no-textconv'), 'the repository cannot make git start a program of its choosing');
  }
});

test('the pieces of git output are read as git writes them', () => {
  assert.deepEqual(parseCounts('3\t1\tsrc/a.js\0-\t-\tlogo.png\x000\t0\t\0old name.txt\0new name.txt\x0012\t0\ttab\tin name.txt\0'), [
    { path: 'src/a.js', added: 3, removed: 1 },
    { path: 'logo.png', added: null, removed: null },
    { path: 'new name.txt', from: 'old name.txt', added: 0, removed: 0 },
    { path: 'tab\tin name.txt', added: 12, removed: 0 },
  ]);
  assert.deepEqual(parseCounts(''), []);
  assert.deepEqual(splitPatch(''), []);
  const two = splitPatch(
    'diff --git a/a.txt b/a.txt\nnew file mode 100644\nindex 000..111\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+a\n' +
      'diff --git a/b.bin b/b.bin\nindex 111..222 100644\nBinary files a/b.bin and b/b.bin differ\n' +
      'diff --git a/c.txt b/c.txt\ndeleted file mode 100644\nindex 111..000\n--- a/c.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-c\n\\ No newline at end of file\n',
  );
  assert.deepEqual(two, [
    { kind: 'added', binary: false, body: '@@ -0,0 +1 @@\n+a' },
    { kind: 'changed', binary: true, body: '' },
    { kind: 'deleted', binary: false, body: '@@ -1 +0,0 @@\n-c\n\\ No newline at end of file' },
  ]);
});

test('several commits can be read as one change, from the commit the room was at before', async (t) => {
  const { dir, write, commit, read } = repository();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write('a.txt', 'one\n');
  const start = commit('Start');
  write('a.txt', 'one\ntwo\n');
  commit('Second');
  write('b.txt', 'new\n');
  const tip = commit('Third');

  const last = await commitChanges(read, tip);
  assert.deepEqual(last.files.map((f) => f.path), ['b.txt'], 'by itself, a commit shows only what it changed');
  const both = await commitChanges(read, tip, start);
  assert.deepEqual(both.files.map((f) => [f.path, f.kind, f.added]), [['a.txt', 'changed', 1], ['b.txt', 'added', 1]]);
  assert.equal(both.files[0]!.patch, '@@ -1 +1,2 @@\n one\n+two');
  await assert.rejects(commitChanges(read, tip, 'HEAD~2'), /not a commit/);
});
