import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FAVICON_SVG, ICON_SVG, MARK_SVG, PRODUCT, WORDMARK_SVG, iconHtml, lockupHtml, markHtml, wordmarkHtml } from '../src/brand.ts';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { startRelay } from '../src/relay/server.ts';

/*
  The product's name and logo: the drawings in the code are the files in brand/, the files are only drawings,
  every page names the tab's icon and can serve it, and the old name stays only where it names something that
  is still called that.
*/

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const temp = (name: string): string => mkdtempSync(join(tmpdir(), `mp-brand-${name}-`));

/* ---------- the drawings ---------- */

test('the drawings in src/brand.ts are the files in brand/, character for character', () => {
  for (const [file, svg] of [['mark', MARK_SVG], ['icon', ICON_SVG], ['wordmark', WORDMARK_SVG], ['favicon', FAVICON_SVG]] as const) {
    assert.equal(svg, read(`brand/${file}.svg`).trimEnd(), `brand/${file}.svg and the string in src/brand.ts have drifted apart`);
  }
  assert.equal(PRODUCT, 'Co-op Mode');
});

test('every file in brand/ is a plain drawing: no script, no embedded page, nothing fetched, no event handlers', () => {
  const files = readdirSync(join(ROOT, 'brand')).filter((name) => name.endsWith('.svg'));
  assert.ok(files.length >= 8, `the logo files are there (${files.join(', ')})`);
  for (const name of files) {
    const svg = read(`brand/${name}`);
    assert.doesNotMatch(svg, /<script/i, `${name} has a script`);
    assert.doesNotMatch(svg, /foreignObject/i, `${name} embeds a page`);
    assert.doesNotMatch(svg, /\bhref\s*=\s*["'](?!#)/i, `${name} links to something outside itself`);
    assert.doesNotMatch(svg, /url\(\s*["']?(?!#)/i, `${name} fetches something`);
    assert.doesNotMatch(svg, /@import/i, `${name} imports a stylesheet`);
    assert.doesNotMatch(svg, /\son[a-z]+\s*=/i, `${name} has an event attribute`);
    assert.doesNotMatch(svg, /<!ENTITY|<!DOCTYPE/i, `${name} declares entities`);
  }
  // The check itself finds each kind of trouble.
  for (const bad of ['<svg><script>x</script></svg>', '<svg onload="x()"/>', '<image href="https://x.test/a.png"/>', '<rect fill="url(https://x.test/#a)"/>', '<foreignObject/>']) {
    const caught = [/<script/i, /foreignObject/i, /\bhref\s*=\s*["'](?!#)/i, /url\(\s*["']?(?!#)/i, /\son[a-z]+\s*=/i].some((rule) => rule.test(bad));
    assert.ok(caught, bad);
  }
});

/**
 * What a screen reader calls a piece of markup, for the simple shapes the logo comes in: a part marked
 * aria-hidden is left out, a part with role="img" is called by its aria-label, and the rest by its text.
 */
function accessibleName(html: string): string {
  const whole = /^<(\w+)[^>]*\srole="img"[^>]*\saria-label="([^"]*)"/.exec(html);
  if (whole) return whole[2]!;
  return html
    .replace(/<svg[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg>/g, '')
    .replace(/<svg[^>]*\srole="img"[^>]*\saria-label="([^"]*)"[^>]*>[\s\S]*?<\/svg>/g, ' $1 ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

test('the logo in a page is named "Co-op Mode" once, or hidden beside the written name', () => {
  const hidden = markHtml('x', 20, 'hidden');
  assert.match(hidden, /^<svg class="x" width="20" height="20" aria-hidden="true" focusable="false" xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64">/);
  assert.doesNotMatch(hidden, /role=|aria-label|<title>/, 'a hidden drawing says nothing and shows no tooltip');
  assert.equal(accessibleName(hidden), '');
  const titled = markHtml('x', 20, 'title');
  assert.match(titled, /^<svg class="x" width="20" height="20" role="img" aria-label="Co-op Mode" [^>]*><title>Co-op Mode<\/title>/);
  assert.equal(accessibleName(iconHtml('y', 32, 'label')), PRODUCT);
  assert.doesNotMatch(iconHtml('y', 32, 'label'), /<title>/);
  // The name keeps its shape at any height, and takes the colour of the text around it.
  assert.match(wordmarkHtml('z', 32, 'hidden'), /width="182" height="32"/);
  assert.match(wordmarkHtml('z', 20, 'hidden'), /width="114" height="20"/);
  assert.match(WORDMARK_SVG, /fill="currentColor"/);
  assert.doesNotMatch(WORDMARK_SVG, /fill="#/, 'the letters have no colour of their own');
  for (const ground of ['felt', 'paper'] as const) {
    const lockup = lockupHtml(ground, 'logo', 48, 32);
    assert.equal(accessibleName(lockup), PRODUCT, `the ${ground} lockup is read out as the name, once`);
    assert.match(lockup, /^<span class="logo"><svg class="logo-mark"[^>]*aria-hidden="true"/);
    assert.ok(lockup.includes(ground === 'felt' ? 'M6 3.5Q6 2 7.5 2H56.5' : '<rect width="64" height="64" rx="14" fill="#1f3b33"/>'), `on ${ground}, the ${ground === 'felt' ? 'bare receipt' : 'icon'}`);
  }
  // Nothing in the drawings would be stopped by a page's policy: no style, no script, no address.
  for (const svg of [MARK_SVG, ICON_SVG, WORDMARK_SVG]) assert.doesNotMatch(svg, /<style|style=|href|url\(/);
});

test("the start page's heading is the logo on the felt, and is called Co-op Mode", () => {
  const app = read('src/ui/app.ts');
  assert.ok(app.includes(`<h1>\${lockupHtml('felt', 'home-logo', 56, 38)}</h1>`), 'the start page sits on the felt, so its heading is the bare receipt and the name');
  assert.equal(accessibleName(`<h1>${lockupHtml('felt', 'home-logo', 56, 38)}</h1>`), PRODUCT);
  // In a room, the rail's logo is one picture called Co-op Mode, whether the name beside the receipt shows or not.
  const rail = /<div class="rail-logo"[^>]*>/.exec(app)?.[0] ?? '';
  assert.match(rail, /role="img" aria-label="\$\{PRODUCT\}"/);
  assert.ok(app.includes(`\${markHtml('rail-logo-mark', 23, 'hidden')}\${wordmarkHtml('rail-logo-name', 20, 'hidden')}</div>`));
  assert.ok(read('src/watch/app.ts').includes(`\${markHtml('watch-mark', 20, 'title')}`), "the watch page's mark carries the name as its label and its tooltip");
});

/* ---------- the old name ---------- */

/**
 * Where "Multiplayer" may still be written in what people read, and why. Each is a file and a piece of its line.
 * Everything else that names the product to a person says Co-op Mode.
 */
const STILL_MULTIPLAYER: [file: string, line: string, why: string][] = [
  ['src/install.ts', 'Name=Multiplayer', "the Linux menu entry's name, which the installer keeps"],
  ['src/install.ts', "Join-Path $dir 'Multiplayer.lnk'", "the Windows shortcut's file name"],
  ['src/install.ts', "launcher = join(appDir, 'Multiplayer.cmd')", "the Windows launcher's file name"],
  ['src/install.ts', "const file = join(desktop, 'Multiplayer.cmd')", 'the plain Windows Desktop shortcut'],
  ['src/install.ts', "const file = join(desktop, 'Multiplayer.command')", 'the macOS Desktop shortcut'],
  ['src/install.ts', 'double-click the Multiplayer shortcut on your Desktop', 'names the shortcut a person clicks'],
  ['src/install.ts', 'pick Multiplayer in your applications menu', 'names the menu entry a person picks'],
  ['src/relay/handout.ts', 'makes a Multiplayer shortcut on your Desktop', 'names the shortcut the installer makes'],
  ['src/relay/handout.ts', 'from its shortcut, which is called Multiplayer', 'names the shortcut a person clicks'],
  ['src/watch/app.ts', 'Its shortcut is called Multiplayer.', 'names the shortcut a person clicks'],
  ['src/client/runners/claudeCode.ts', 'Multiplayer room ${input.roomId}', "written into the room's git commits, which keep their form"],
  ['src/client/runners/simulated.ts', 'Multiplayer room ${input.roomId}', "written into the room's git commits, as the real runner writes them"],
];

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) return sources(path);
    return /\.(ts|css)$/.test(name) ? [path] : [];
  });
}

test('the sources call the product Co-op Mode, apart from the names of things that are still called Multiplayer', () => {
  const files = [...sources('src'), 'src/ui/index.html', 'src/watch/index.html'];
  assert.ok(files.includes('src/ui/app.ts') && files.includes('src/relay/handout.ts'), 'the scan reaches the pages');
  const found: string[] = [];
  const used = new Set<number>();
  for (const file of files) {
    read(file)
      .split('\n')
      .forEach((line, n) => {
        if (!/Multiplayer/.test(line)) return;
        const allowed = STILL_MULTIPLAYER.findIndex(([f, part]) => f === file && line.includes(part));
        if (allowed < 0) found.push(`${file}:${n + 1}: ${line.trim()}`);
        else used.add(allowed);
      });
  }
  assert.deepEqual(found, [], 'these lines name the product Multiplayer; say Co-op Mode, or add the line to the list above with the reason');
  const stale = STILL_MULTIPLAYER.filter((_, i) => !used.has(i)).map(([f, part]) => `${f}: ${part}`);
  assert.deepEqual(stale, [], 'these allowed lines are gone; take them off the list');
});

/* ---------- the tab's icon ---------- */

const ICON_LINK = '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />';

test("the room's page and the watch page name the tab's icon, and are called Co-op Mode", () => {
  const room = read('src/ui/index.html');
  const watch = read('src/watch/index.html');
  assert.ok(room.includes(ICON_LINK), 'the room page links the icon');
  assert.ok(watch.includes(ICON_LINK), 'the watch page links the icon');
  assert.match(room, /<title>Co-op Mode<\/title>/);
  assert.match(watch, /<title>Watching a room on Co-op Mode<\/title>/);
});

/** A GET with a Host header of the test's choosing. */
const getAs = (port: number, path: string, host: string, method = 'GET') =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method, headers: { host: `${host}:${port}` } }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (part) => (body += part)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    })
      .on('error', reject)
      .end();
  });

test("the app on this computer serves the tab's icon like its other files, and still has no favicon.ico", async (t) => {
  const dataDir = temp('client');
  const running = await startClient({ relayUrl: 'ws://127.0.0.1:1/ws', port: 0, dataDir, runner: new SimulatedRunner({ dataDir }), version: 'test', open: false, log: () => {} });
  t.after(() => running.close());
  const port = Number(new URL(running.url).port);
  const icon = await getAs(port, '/favicon.svg', '127.0.0.1');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers['content-type'], 'image/svg+xml');
  assert.equal(icon.body, FAVICON_SVG);
  assert.equal(icon.headers['x-content-type-options'], 'nosniff');
  assert.equal(icon.headers['set-cookie'], undefined);
  // Opened on its own it is a page: it may use its own little style, by its hash, and nothing else.
  assert.match(String(icon.headers['content-security-policy']), /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'$/);
  // The same rules as the page's own files: only by GET, and only to a name this computer answers to.
  assert.equal((await getAs(port, '/favicon.svg', '127.0.0.1', 'POST')).status, 404);
  assert.equal((await getAs(port, '/favicon.svg', 'evil.example')).status, 404);
  assert.equal((await getAs(port, '/favicon.ico', '127.0.0.1')).status, 204);
});

test("the relay serves the tab's icon, may be kept by a browser, and its pages name it and are called Co-op Mode", async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const icon = await fetch(`${base}/favicon.svg`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
  assert.equal(await icon.text(), FAVICON_SVG);
  assert.equal(icon.headers.get('cache-control'), 'public, max-age=86400');
  assert.equal(icon.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(icon.headers.get('set-cookie'), null);
  assert.match(icon.headers.get('content-security-policy')!, /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'$/);
  assert.equal((await fetch(`${base}/favicon.svg`, { method: 'POST' })).status, 404, 'only fetched, never sent to');
  assert.equal((await fetch(`${base}/favicon.svg/more`)).status, 404);

  for (const [path, title] of [['/', 'Co-op Mode'], ['/join', 'An invitation to Co-op Mode']]) {
    const answer = await fetch(`${base}${path}`);
    const page = await answer.text();
    assert.ok(page.includes(ICON_LINK), `${path} links the icon`);
    assert.ok(page.includes(`<title>${title}</title>`), `${path} is called ${title}`);
    // The policy lets in that one picture, by its whole address, and nothing else.
    const policy = answer.headers.get('content-security-policy')!;
    assert.ok(policy.includes(`; img-src ${base}/favicon.svg;`), policy);
    assert.equal(policy.match(/img-src/g)?.length, 1);
    assert.doesNotMatch(policy, /unsafe-inline|img-src 'self'|img-src \*|data:/);
    assert.doesNotMatch(page, /Multiplayer(?! shortcut)(?!\.)/, `${path} names the product Co-op Mode`);
  }
  const landing = await (await fetch(`${base}/`)).text();
  const h1 = /<h1>([\s\S]*?)<\/h1>/.exec(landing)![1]!;
  assert.equal(accessibleName(h1), PRODUCT, "the landing page's heading is the logo, called Co-op Mode");
  assert.match(h1, /<span class="logo"><svg class="logo-mark"[^>]*aria-hidden="true"[^>]*><rect width="64" height="64" rx="14" fill="#1f3b33"\/>/, 'on the paper, the icon');
  const invite = await (await fetch(`${base}/join`)).text();
  const top = /<div class="top-logo">([\s\S]*?)<\/div>/.exec(invite)![1]!;
  assert.equal(accessibleName(top), PRODUCT, 'the invitation has the logo at the top of its sheet, called Co-op Mode');
  assert.ok(invite.indexOf('class="top-logo"') < invite.indexOf('<h1 id="invited">'), 'above the heading');
  assert.match(invite, /<h1 id="invited">You are invited to a room on Co-op Mode<\/h1>/);
});

/* ---------- the built app ---------- */

const BUILT = join(ROOT, 'dist/multiplayer.cjs');

/** Starts the built file with these arguments, and waits until it prints what `ready` looks for. */
function startBuilt(t: { after(fn: () => unknown): void }, args: string[], ready: RegExp): Promise<RegExpExecArray> {
  const env = { ...process.env };
  delete env.PORT;
  const child = spawn(process.execPath, [BUILT, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
  t.after(() => child.kill());
  let out = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the built app did not start:\n${out}`)), 20_000);
    const look = (part: Buffer) => {
      out += part.toString();
      const found = ready.exec(out);
      if (found) {
        clearTimeout(timer);
        resolve(found);
      }
    };
    child.stdout.on('data', look);
    child.stderr.on('data', look);
    child.on('exit', () => reject(new Error(`the built app stopped:\n${out}`)));
  });
}

test("the built file carries the icon, and its pages link it", { skip: existsSync(BUILT) ? false : 'needs the built app: run npm run build', timeout: 60_000 }, async (t) => {
  const relayData = temp('relay');
  const [, relayPort] = await startBuilt(t, ['relay', '--port', '0', '--data', relayData], /Co-op Mode relay \S+ listening on 127\.0\.0\.1:(\d+)/);
  const relay = `http://127.0.0.1:${relayPort}`;
  assert.equal(await (await fetch(`${relay}/favicon.svg`)).text(), FAVICON_SVG);
  const watch = await fetch(`${relay}/watch`);
  assert.ok((await watch.text()).includes(ICON_LINK), 'the watch page, as built, links the icon');
  assert.ok(watch.headers.get('content-security-policy')!.includes(`img-src blob: ${relay}/favicon.svg;`));

  const appData = temp('app');
  const [, appPort] = await startBuilt(t, ['--runner', 'sim', '--docker', '/bin/false', '--data', appData, '--port', '0', '--no-open', '--relay', `ws://127.0.0.1:${relayPort}`], /http:\/\/127\.0\.0\.1:(\d+)\/\?t=/);
  const page = await getAs(Number(appPort), '/', '127.0.0.1');
  assert.ok(page.body.includes(ICON_LINK), 'the room page, as built, links the icon');
  const icon = await getAs(Number(appPort), '/favicon.svg', '127.0.0.1');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers['content-type'], 'image/svg+xml');
  assert.equal(icon.body, FAVICON_SVG);
  // The page's policy lets the icon in: it comes from the page's own address.
  assert.match(String(page.headers['content-security-policy']), /^default-src 'self';/);
});
