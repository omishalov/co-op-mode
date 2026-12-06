import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OLD_ENV_PREFIX, OLD_STORAGE_PREFIX } from '../src/compat.ts';
import { setting } from '../src/env.ts';
import { KEYS, readKept, type KeptStore } from '../src/ui/kept.ts';
import { visualDocument } from '../src/visualPage.ts';

/*
  What keeps working across the rename: settings from the environment under their old names, choices a browser
  kept under their old names, and a visual's height message, which needs no old name.
*/

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/* ---------- settings from the environment ---------- */

// Every setting read from the environment that a person or a relay's host sets, and the one an app that has not
// updated passes to the new build when it restarts as it.
const SETTINGS = ['RELAY_PASSWORD', 'TRUST_PROXY', 'FORGET_ROOMS_BEFORE', 'NO_START', 'NO_SHORTCUT', 'TOKEN'];

test('each setting is read under its old name when the new one is not set, and the new name wins when both are', () => {
  for (const name of SETTINGS) {
    assert.equal(setting(name, {}), undefined, `${name}: not set at all`);
    assert.equal(setting(name, { [`CO_OP_MODE_${name}`]: 'new' }), 'new', `${name}: the new name`);
    assert.equal(setting(name, { [`${OLD_ENV_PREFIX}${name}`]: 'old' }), 'old', `${name}: the old name, when the new one is not set`);
    assert.equal(setting(name, { [`${OLD_ENV_PREFIX}${name}`]: 'old', [`CO_OP_MODE_${name}`]: 'new' }), 'new', `${name}: the new name wins`);
    assert.equal(setting(name, { [`${OLD_ENV_PREFIX}${name}`]: 'old', [`CO_OP_MODE_${name}`]: '' }), '', `${name}: even set to nothing`);
  }
});

test('the code reads each of those settings through the one reader, and the install scripts read both names', () => {
  const cli = readFileSync(join(ROOT, 'src/cli.ts'), 'utf8');
  assert.doesNotMatch(cli, /process\.env\.CO_OP_MODE_/, 'no setting is read under its new name alone');
  for (const name of ['RELAY_PASSWORD', 'TRUST_PROXY', 'FORGET_ROOMS_BEFORE', 'TOKEN', 'NO_SHORTCUT']) assert.ok(cli.includes(`setting('${name}')`), `${name} is read with setting()`);
  const handout = readFileSync(join(ROOT, 'src/relay/handout.ts'), 'utf8');
  for (const name of ['NO_START', 'NO_SHORTCUT']) {
    assert.ok(handout.includes(`$env:CO_OP_MODE_${name} -or $env:\${OLD_ENV_PREFIX}${name}`), `install.ps1 reads ${name} under both names`);
    assert.ok(handout.includes(`\\\${CO_OP_MODE_${name}-}\\\${\${OLD_ENV_PREFIX}${name}-}`), `install.sh reads ${name} under both names`);
  }
});

/* ---------- choices kept in the browser ---------- */

const memory = (start: Record<string, string> = {}): KeptStore & { kept: Record<string, string> } => {
  const kept = { ...start };
  return { kept, getItem: (key) => kept[key] ?? null, setItem: (key, value) => void (kept[key] = value), removeItem: (key) => void delete kept[key] };
};

const allKeys = (): string[] => Object.values(KEYS).map((key) => (typeof key === 'function' ? key('k7m2-x9qd-4hwn') : key));

test('each choice a browser kept under its old name is moved to its new name once, the first time it is read', () => {
  // Seven choices, and two that a seat in a browser keeps: its seats, and when its page last loaded itself again.
  assert.equal(allKeys().length, 9);
  for (const key of allKeys()) {
    assert.ok(key.startsWith('co-op-mode.'), key);
    const old = `${OLD_STORAGE_PREFIX}${key.slice('co-op-mode.'.length)}`;
    const store = memory({ [old]: 'kept before the rename', other: 'left alone' });
    assert.equal(readKept(store, key), 'kept before the rename', `${key}: the old choice is read`);
    assert.deepEqual(store.kept, { [key]: 'kept before the rename', other: 'left alone' }, `${key}: moved, and the old name removed`);
    // Once moved, a later change is kept under the new name only, and read back as it is.
    store.setItem(key, 'changed');
    assert.equal(readKept(store, key), 'changed');
    assert.deepEqual(store.kept, { [key]: 'changed', other: 'left alone' });

    // A value under the new name is never replaced by an old one.
    const both = memory({ [old]: 'old', [key]: 'new' });
    assert.equal(readKept(both, key), 'new');
    assert.deepEqual(both.kept, { [old]: 'old', [key]: 'new' });
    assert.equal(readKept(memory(), key), null, 'nothing kept at all');
  }
});

/** Every source file of the two pages. */
function pageSources(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) return pageSources(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

test('the pages read what they keep only through readKept, so nothing kept before the rename is missed', () => {
  const files = [...pageSources('src/ui'), ...pageSources('src/watch'), ...pageSources('src/web')];
  assert.ok(files.includes('src/ui/theme.ts') && files.includes('src/watch/app.ts') && files.includes('src/web/seat.ts'));
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    assert.doesNotMatch(text, /(localStorage|sessionStorage)\.getItem\(/, `${file} reads the browser's storage directly`);
    assert.doesNotMatch(text, /['"`]co-op-mode\.[a-z]/, `${file} names a kept value itself, not through KEYS`);
  }
  // The theme is read in the page's head, before anything is drawn, and moves an old choice there.
  assert.ok(readFileSync(join(ROOT, 'src/ui/theme.ts'), 'utf8').includes('readKept(store(), THEME_KEY)'));
});

/* ---------- a visual's height ---------- */

test('a visual tells its frame its height under the new name only: a watch page from before protocol 16 loads itself again', () => {
  const page = visualDocument('<p>hi</p>');
  assert.ok(page.includes('{coopModeVisual:true,height:'));
  for (const file of ['src/ui/app.ts', 'src/watch/app.ts']) assert.ok(readFileSync(join(ROOT, file), 'utf8').includes('data?.coopModeVisual'), `${file} listens for the new name`);
  // A relay that has moved on turns an older watch page away with "version", and the page then loads itself again.
  assert.ok(readFileSync(join(ROOT, 'src/watch/app.ts'), 'utf8').includes("if (msg.code === 'version' && reloadOnce()) return;"));
});
