import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/*
  The website in docs/, which GitHub Pages serves at https://<owner>.github.io/multiplayer/. It must ask no other
  site for anything, every address in it must be relative and lead to a file that is there, and the brand files
  it carries must be the ones in brand/, unchanged.
*/

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const docs = join(root, 'docs');
const read = (name: string): string => readFileSync(join(docs, name), 'utf8');
const pages = ['index.html', '404.html'];

/** Every address a page or stylesheet uses, with where it was found. */
function addresses(name: string): { kind: string; url: string }[] {
  const text = read(name);
  const found: { kind: string; url: string }[] = [];
  const add = (kind: string, url: string) => found.push({ kind, url: url.trim() });
  for (const m of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) add('url()', m[2]!);
  if (name.endsWith('.html')) {
    for (const m of text.matchAll(/<(\w+)\b[^>]*>/g)) {
      const tag = m[0];
      const element = m[1]!.toLowerCase();
      for (const a of tag.matchAll(/\s(href|src|srcset|content)="([^"]*)"/g)) {
        const attr = a[1]!;
        if (attr === 'content' && !/property="og:image"|name="twitter:image"/.test(tag)) continue;
        const values = attr === 'srcset' ? a[2]!.split(',').map((v) => v.trim().split(/\s+/)[0]!) : [a[2]!];
        for (const v of values) add(element === 'a' && attr === 'href' ? 'a href' : `${element} ${attr}`, v);
      }
    }
  }
  return found;
}

const local = (url: string) => !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('//') && !url.startsWith('#');

test('every local address in the pages and the stylesheet leads to a file that is there', () => {
  for (const name of [...pages, 'site.css']) {
    for (const { kind, url } of addresses(name)) {
      if (!local(url)) continue;
      assert.ok(!url.startsWith('/'), `${name}: ${kind} ${url} must be relative, since the site does not live at the root of a domain`);
      const path = url.split(/[?#]/)[0]!;
      const target = join(docs, path === '' || path.endsWith('/') ? `${path}index.html` : path);
      assert.ok(existsSync(target), `${name}: ${kind} ${url} leads to no file`);
    }
  }
});

test('nothing is fetched from another site: full addresses only in links', () => {
  for (const name of [...pages, 'site.css']) {
    for (const { kind, url } of addresses(name)) {
      if (/^(https?:)?\/\//i.test(url)) assert.equal(kind, 'a href', `${name}: ${kind} ${url} would be fetched from another site`);
    }
  }
  assert.doesNotMatch(read('site.js'), /\bfetch\(|XMLHttpRequest|https?:\/\//, 'site.js fetches nothing');
});

test('the brand files on the site are the ones in brand/, byte for byte', () => {
  const copies = readdirSync(join(docs, 'brand'));
  assert.ok(copies.length > 0);
  for (const file of copies) assert.ok(readFileSync(join(docs, 'brand', file)).equals(readFileSync(join(root, 'brand', file))), `docs/brand/${file} differs from brand/${file}`);
  assert.ok(readFileSync(join(docs, 'favicon.svg')).equals(readFileSync(join(root, 'brand', 'favicon.svg'))), 'docs/favicon.svg differs from brand/favicon.svg');
});

test('the front page has its policy, one h1, and says it is not Anthropic\'s', () => {
  const html = read('index.html');
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(policy, 'the page has a Content-Security-Policy');
  assert.equal(policy[1], "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'");
  assert.equal(html.match(/<h1[\s>]/g)?.length, 1, 'exactly one h1');
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.ok(text.includes('Co-op Mode is not made by, endorsed by, or affiliated with Anthropic. Claude and Claude Code are Anthropic\'s products.'));
  assert.match(read('404.html'), /<meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
});

test('no real relay, no local address, no inline style attributes, scripts or handlers', () => {
  for (const name of [...pages, 'site.css', 'site.js']) {
    const text = read(name);
    for (const banned of ['onrender.com', '127.0.0.1', 'localhost']) assert.ok(!text.includes(banned), `${name} mentions ${banned}`);
    if (!name.endsWith('.html')) continue;
    assert.doesNotMatch(text, /<[^>]+\sstyle=/i, `${name} has a style attribute`);
    assert.doesNotMatch(text, /<[^>]+\son[a-z]+=/i, `${name} has an inline event handler`);
    for (const m of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(m[1]!, /\ssrc="/, `${name} has an inline script`);
      assert.equal(m[2]!.trim(), '', `${name} has a script with a body`);
    }
  }
});

test('the 404 page allows only its own style, by its hash', async () => {
  const { createHash } = await import('node:crypto');
  // A browser reads a page's line endings as plain new lines before it hashes a style, so a copy checked out on
  // Windows, with Windows line endings, has to be read the same way here.
  const html = read('404.html').replace(/\r\n/g, '\n');
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
  const hash = createHash('sha256').update(style).digest('base64');
  assert.ok(html.includes(`style-src 'sha256-${hash}'`), 'the policy names the style by its hash');
});
