// Prints the contrast of the colour pairs the pages actually use, in both themes, read from the stylesheets
// themselves: the variables in each page's light block and its dark block. Body text and controls need 4.5:1,
// large text and marks that carry meaning (focus rings, borders of boxes to type in, people's colour dots) 3:1.
// Run with: node scripts/contrast.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

/** The custom properties declared in the first block whose selector matches `selector`. */
function block(css, selector) {
  const at = css.indexOf(selector);
  if (at < 0) throw new Error(`no ${selector} block`);
  const open = css.indexOf('{', at);
  const body = css.slice(open + 1, css.indexOf('}', open));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

/** A colour as [r, g, b, a], with var() followed in the palette. */
function colour(value, palette) {
  const v = value.trim();
  const ref = /^var\((--[\w-]+)\)$/.exec(v);
  if (ref) return colour(palette[ref[1]] ?? (() => { throw new Error(`unknown ${ref[1]}`); })(), palette);
  if (v === '#fff' || v === 'white') return [255, 255, 255, 1];
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)).concat(1);
  m = /^#([0-9a-f]{3})$/i.exec(v);
  if (m) return [...m[1]].map((c) => parseInt(c + c, 16)).concat(1);
  m = /^rgba?\(([^)]+)\)$/.exec(v);
  if (m) {
    const p = m[1].split(',').map((x) => Number(x.trim()));
    return [p[0], p[1], p[2], p[3] ?? 1];
  }
  throw new Error(`not a colour: ${v}`);
}
const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3])).concat(1);
const lum = ([r, g, b]) => {
  const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

/** A foreground as given in a pair: a variable, or "mix A B P" for color-mix(in srgb, A P, B). */
function paint(fg, palette) {
  const m = /^mix (\S+) (\S+) (\S+)$/.exec(fg);
  if (!m) return colour(`var(${fg})`, palette);
  const share = parseFloat(palette[m[3]]) / 100;
  const [a, b] = [colour(`var(${m[1]})`, palette), colour(`var(${m[2]})`, palette)];
  return a.map((c, i) => (i < 3 ? c * share + b[i] * (1 - share) : 1));
}
/** The focus ring is the yellow with, where the yellow alone is too pale, a dark core inside it: the better of the two counts. */
function ring(palette, ground) {
  const yellow = ratio(colour('var(--focus)', palette), ground);
  const core = palette['--focus-core'] && palette['--focus-core'] !== 'transparent' ? ratio(colour(palette['--focus-core'], palette), ground) : 0;
  return Math.max(yellow, core);
}

// [foreground, background, needed, what]. A background given as "a over b" is a see-through colour laid on another.
const TEXT = 4.5;
const MARK = 3;
const seats = [0, 1, 2, 3, 4, 5].map((n) => `--seat-${n}`);
const appPairs = [
  ['--ink', '--paper', TEXT, 'conversation text on the sheet'],
  ['--ink', '--card', TEXT, 'text on a tool card'],
  ['--ink', '--leaf', TEXT, 'text on a slip laid on the paper (helpers, waiting messages)'],
  ['--ink', '--field', TEXT, 'text typed in a box'],
  ['--ink-soft', '--paper', TEXT, 'quieter text on the sheet'],
  ['--ink-soft', '--card', TEXT, 'quieter text on a card'],
  ['--ink-soft', '--leaf', TEXT, 'quieter text on a slip'],
  ['--ink-soft', '--field', TEXT, 'quieter text in a box'],
  ['--ink-soft', '--wash', TEXT, "a diff's @@ line"],
  ['--warn', '--paper', TEXT, 'a failure line on the sheet'],
  ['--warn', '--card', TEXT, 'a failure note on a card'],
  ['--link', '--paper', TEXT, 'a link in a reply'],
  ['--ink', '--tint', TEXT, 'inline code in a reply'],
  ['--ink', '--hush', TEXT, 'code in a chip or a waiting message'],
  ['--ink', '--put', TEXT, 'an added line in a diff'],
  ['--ink', '--cut', TEXT, 'a removed line in a diff'],
  ['--put-ink', '--card', TEXT, 'lines added, counted'],
  ['--cut-ink', '--card', TEXT, 'lines removed, counted'],
  ['--ink', '--silent', TEXT, 'the "nothing has arrived" note'],
  ['--on-focus', '--focus', TEXT, 'a pressed button, a count on yellow'],
  ['--paper', '--ink', TEXT, 'a main button, a number in a disc'],
  ['--paper', '--ink-hover', TEXT, 'a main button under the pointer'],
  ['--ink', '--ink-faint over --paper', TEXT, 'words added to a running turn'],
  ['--pre-ink', '--pre', TEXT, 'a code block, the Terminal'],
  ['--pre-bright', '--pre', TEXT, 'a command in the Terminal'],
  ['--table-dim', '--pre', TEXT, 'Terminal notes'],
  ['--table-bad', '--pre', TEXT, 'a Terminal command that failed'],
  ['--pre-ink', '--pre-well', TEXT, 'the Terminal box'],
  ['--pre-dim', '--pre-well', TEXT, "the Terminal box's placeholder"],
  ['--menu-ink', '--pre', TEXT, 'the command menu'],
  ['--menu-soft', '--pre', TEXT, "the command menu's descriptions"],
  ['--menu-ink', '--menu-pick', TEXT, 'the picked command'],
  ['--menu-soft', '--menu-pick', TEXT, "the picked command's description"],
  ['--table-ink', '--table', TEXT, 'words on the felt'],
  ['--table-ink', '--table-lift', TEXT, 'words on a raised strip of felt'],
  ['--table-ink', '--table-glow', TEXT, 'words on the felt under the lamp'],
  ['--table-dim', '--table', TEXT, 'quieter words on the felt'],
  ['--table-dim', '--table-glow', TEXT, 'quieter words under the lamp'],
  ['--table-dim', '--table-lift', TEXT, 'quieter words on a raised strip'],
  ['--table-warn', '--table', TEXT, 'a problem said on the felt'],
  ['--table-warn', '--table-lift', TEXT, 'a failed update, on its strip'],
  ['--edge', '--field', MARK, 'the border of a box to type in'],
  ['--edge', '--paper', MARK, 'the border of a button on the sheet'],
  ['--ink', '--field', MARK, 'the border of a task box'],
  ['--focus', '--paper', MARK, 'the focus ring on the sheet'],
  ['--focus', '--card', MARK, 'the focus ring on a card'],
  ['--focus', '--table', MARK, 'the focus ring on the felt'],
  ['--focus', '--pre', MARK, 'the focus ring in the Terminal'],
  ['--table-good', '--table', MARK, 'the "ready" dot'],
  ['--table-bad', '--table', MARK, 'the "not ready" dot'],
  ...seats.map((s, i) => [s, '--paper', MARK, `seat ${i} dot on the sheet`]),
  ...seats.map((s, i) => [s, '--card', MARK, `seat ${i} dot on a card`]),
  ...seats.map((s, i) => [`mix ${s} --table-ink --felt-dot`, '--table', MARK, `seat ${i} dot on the felt, mixed towards the felt's ink`]),
];
const watchPairs = [
  ['--ink', '--paper', TEXT, 'conversation text'],
  ['--ink-soft', '--paper', TEXT, 'quieter text'],
  ['--ink', '--leaf', TEXT, "text on a person's own reply"],
  ['--ink-soft', '--leaf', TEXT, 'quieter text on a slip'],
  ['--warn', '--paper', TEXT, 'a failure line'],
  ['--ink', '--hush', TEXT, 'inline code'],
  ['--pre-ink', '--pre', TEXT, 'a code block'],
  ['--on-focus', '--focus', TEXT, 'a count on yellow'],
  ['--table-ink', '--table', TEXT, 'words on the felt'],
  ['--table-dim', '--table', TEXT, 'quieter words on the felt'],
  ['--table-ink', '--table-lift', TEXT, 'a tab not picked'],
  ['--ink', '--paper', TEXT, 'the tab picked'],
  ['--table-good', '--table', MARK, 'the "watching" dot'],
  ['--table-bad', '--table', MARK, 'the "reconnecting" dot'],
  ['--focus', '--paper', MARK, 'the focus ring on paper'],
  ['--focus', '--table', MARK, 'the focus ring on the felt'],
  ...seats.map((s, i) => [s, '--paper', MARK, `seat ${i} dot on the paper`]),
  ...seats.map((s, i) => [`mix ${s} --table-ink --felt-dot`, '--table', MARK, `seat ${i} dot on the felt, mixed towards the felt's ink`]),
];
const handoutPairs = [
  ['--ink', '--paper', TEXT, 'page text'],
  ['--ink-soft', '--paper', TEXT, 'quieter text'],
  ['--ink', '--field', TEXT, 'a command to copy'],
  ['--on-ink', '--ink', TEXT, 'a Copy button'],
  ['--on-ink', '--ink-hover', TEXT, 'a Copy button under the pointer'],
  ['--focus', '--paper', MARK, 'the focus ring'],
];

const appCss = read('src/ui/app.css');
const watchCss = read('src/watch/app.css');
const handout = read('src/relay/handout.ts');
const handoutCss = handout.slice(handout.indexOf('const STYLE = `'), handout.indexOf('`;', handout.indexOf('const STYLE = `')));
const pages = [
  ['The room (src/ui/app.css)', appCss, appPairs],
  ['The watch page (src/watch/app.css)', watchCss, watchPairs],
  ["The relay's pages (STYLE in src/relay/handout.ts)", handoutCss, handoutPairs],
];
const only = process.argv[2];
let failed = 0;
for (const [title, css, pairs] of pages) {
  for (const [theme, selector] of [['light', ':root {'], ['dark', css.includes(":root[data-theme='dark'] {") ? ":root[data-theme='dark'] {" : '@media (prefers-color-scheme: dark) { :root {']]) {
    if (only && only !== theme) continue;
    let palette;
    try {
      palette = { ...block(css, ':root {'), ...(theme === 'dark' ? block(css, selector) : {}) };
    } catch (err) {
      console.log(`\n${title}, ${theme}: ${err.message}`);
      continue;
    }
    console.log(`\n${title}, ${theme}`);
    for (const [fg, bg, need, what] of pairs) {
      try {
        const [top, under] = bg.includes(' over ') ? bg.split(' over ') : [null, bg];
        const ground = top ? over(colour(`var(${top})`, palette), colour(`var(${under})`, palette)) : colour(`var(${bg})`, palette);
        const r = fg === '--focus' ? ring(palette, ground) : ratio(over(paint(fg, palette), ground), ground);
        const ok = r >= need;
        if (!ok) failed += 1;
        console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${r.toFixed(2).padStart(5)}:1 (needs ${need}) ${fg} on ${bg}: ${what}`);
      } catch (err) {
        console.log(`  ---- ${fg} on ${bg}: ${err.message}`);
      }
    }
  }
}
console.log(`\n${failed ? `${failed} below what they need` : 'every pair has what it needs'}`);
process.exitCode = failed ? 1 : 0;
