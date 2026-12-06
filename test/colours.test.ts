import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/*
  Every colour the pages use is a variable, defined once for light and once for dark. A colour written out
  anywhere else would stay the same in both, and quietly break one of them. These tests keep it that way.
*/

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const handout = read('src/relay/handout.ts');
const STYLE = handout.slice(handout.indexOf('const STYLE = `') + 'const STYLE = `'.length, handout.indexOf('`;', handout.indexOf('const STYLE = `')));
const SHARED = ['src/ui/progress.css', 'src/ui/queue.css', 'src/ui/steer.css'];
const SHEETS: [string, string][] = [
  ['src/ui/app.css', read('src/ui/app.css')],
  ...SHARED.map((path): [string, string] => [path, read(path)]),
  ['src/watch/app.css', read('src/watch/app.css')],
  ['STYLE in src/relay/handout.ts', STYLE],
];

/** The blocks where the palette is defined: the light one, and the dark one in whichever form the page uses. */
const PALETTE_BLOCK = /:root(\[data-theme='dark'\])?\s*\{[^}]*\}|@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{[^}]*\}\s*\}/g;

/**
 * What may stay written out, and why. Each is matched against one declaration.
 * - A shadow in pure black: a shadow is the absence of light, the same at any hour, and on the night felt it simply fades.
 * - The tab's torn edge is a mask: only its see-through parts count, never its colour.
 */
const ALLOWED: RegExp[] = [/^box-shadow:.*rgba\(0, 0, 0, [\d.]+\)/, /^(-webkit-)?mask: conic-gradient\(from -45deg at bottom, #0000, #000 1deg 89deg, #0000 90deg\)/];

const COLOUR = /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|(?<![\w-])(white|black|red|green|blue|gray|grey|silver|yellow|orange|purple|pink|brown|navy|teal|maroon|olive|lime|aqua|fuchsia|beige|ivory|tan)(?![\w-])/i;

const declarations = (css: string): string[] =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(PALETTE_BLOCK, '')
    .split(/[;{}]/)
    .map((d) => d.trim().replace(/\s+/g, ' '))
    .filter((d) => /^[\w-]+\s*:/.test(d));

test('no stylesheet writes out a colour outside the blocks where the palette is defined', () => {
  for (const [name, css] of SHEETS) {
    const written = declarations(css).filter((d) => COLOUR.test(d.slice(d.indexOf(':') + 1)) && !ALLOWED.some((ok) => ok.test(d)));
    assert.deepEqual(written, [], `${name} names a colour outside its palette; give it a variable, with a light and a dark value`);
  }
});

test('the check above finds a colour written out', () => {
  for (const bad of ['.x { color: #fff; }', '.x { background: rgba(1, 2, 3, 0.4); }', '.x { border: 1px solid white; }', '.x { outline-color: Black }']) {
    assert.equal(declarations(bad).filter((d) => COLOUR.test(d.slice(d.indexOf(':') + 1))).length, 1, bad);
  }
  assert.equal(declarations('.x { white-space: nowrap; color: var(--ink); background: transparent; }').filter((d) => COLOUR.test(d.slice(d.indexOf(':') + 1))).length, 0);
});

/** The custom properties a block defines. */
const defined = (css: string, opener: string): Map<string, string> => {
  const at = css.indexOf(opener);
  assert.ok(at >= 0, `no block "${opener}"`);
  const open = css.indexOf('{', at + opener.length - 1);
  const body = css.slice(open + 1, css.indexOf('}', open));
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
};
const used = (css: string): Set<string> => new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]!));
// A value made from another variable, such as var(--ink), follows that one into the dark by itself.
const isColour = (value: string): boolean => /^(#|rgba?\()/.test(value);

const PAGES: [string, string, string][] = [
  ['the room', read('src/ui/app.css') + SHARED.map(read).join('\n'), ":root[data-theme='dark'] {"],
  ['the watch page', read('src/watch/app.css') + SHARED.map(read).join('\n'), ":root[data-theme='dark'] {"],
  ["the relay's pages", STYLE, '@media (prefers-color-scheme: dark) { :root {'],
];

test('every colour each page uses has a light value and a dark value, and the dark block names nothing the light one does not', () => {
  for (const [page, css, darkOpener] of PAGES) {
    const light = defined(css, ':root {');
    const dark = defined(css, darkOpener);
    // Variables set on the way down, such as a seat's colour, a receipt's tooth or the width of the side.
    const local = new Set([...css.matchAll(/(?<!:root[^{]*)\{[^}]*?(--[\w-]+)\s*:/g)].map((m) => m[1]!));
    for (const name of used(css)) assert.ok(light.has(name) || local.has(name), `${page} uses ${name}, which is not defined`);
    for (const [name, value] of light) {
      if (!isColour(value)) continue;
      assert.ok(dark.has(name), `${page}: ${name} has a light value (${value}) and no dark one`);
    }
    for (const name of dark.keys()) assert.ok(light.has(name), `${page}: ${name} is only defined for dark`);
    assert.match(css, /color-scheme:\s*(light|light dark);/, `${page} tells the browser its light colour scheme, so form controls and scroll bars follow`);
    assert.match(css, /color-scheme:\s*(dark|light dark);/, `${page} tells the browser its dark colour scheme`);
  }
});

test('the room and the watch page give each seat the same colours', () => {
  const app = read('src/ui/app.css');
  const watch = read('src/watch/app.css');
  for (const opener of [':root {', ":root[data-theme='dark'] {"]) {
    const [a, w] = [defined(app, opener), defined(watch, opener)];
    for (let n = 0; n < 6; n++) assert.equal(w.get(`--seat-${n}`), a.get(`--seat-${n}`), `seat ${n} in ${opener}`);
  }
});
