import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/*
  Every package bundled into the built app is under its own licence, and THIRD-PARTY-NOTICES.md has to carry
  each one. The build writes dist/bundled.json, the packages it put into the file, from esbuild's own record.
*/

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUNDLED = join(ROOT, 'dist', 'bundled.json');

test('every package bundled into the built app is in THIRD-PARTY-NOTICES.md, at the version bundled, with its licence', { skip: existsSync(BUNDLED) ? false : 'needs the built app: run npm run build' }, () => {
  const bundled = JSON.parse(readFileSync(BUNDLED, 'utf8')) as { name: string; version: string }[];
  const names = bundled.map((p) => p.name);
  for (const expected of ['ws', 'cross-spawn']) assert.ok(names.includes(expected), `${expected} is in the file`);
  // Read with plain new lines: checked out on Windows the file has Windows line endings.
  const notices = readFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const { name, version } of bundled) {
    const at = notices.indexOf(`\n## ${name} ${version}\n`);
    assert.ok(at >= 0, `THIRD-PARTY-NOTICES.md names ${name} ${version}. Add it, with its licence text copied from node_modules/${name}.`);
    const section = notices.slice(at + 1).split('\n## ')[0]!;
    assert.match(section, /Permission|Copyright|copyright/, `${name} has its licence text with it`);
  }
  // And names nothing that is not in the file any more.
  const listed = [...notices.matchAll(/^## (\S+) (\S+)$/gm)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(listed.sort(), bundled.map((p) => `${p.name} ${p.version}`).sort());
});
