import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdown, visualBlocks } from '../src/ui/markdown.ts';

test('markup in a reply is shown as text, never run', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> and <script>alert(2)</script>');
  assert.ok(!html.includes('<img') && !html.includes('<script'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('links are limited to http and https, and cannot break out of the attribute', () => {
  assert.ok(!renderMarkdown('[x](javascript:alert(1))').includes('<a'));
  const html = renderMarkdown('[docs](https://example.com/a?b="c")');
  assert.ok(html.includes('<a href="https://example.com/a?b=&quot;c&quot;" target="_blank" rel="noopener noreferrer">docs</a>'));
});

test('the common pieces of a chat reply render', () => {
  const html = renderMarkdown(
    ['# Plan', '', 'Use **two** steps and `npm test`:', '', '1. Build', '2. Ship', '', '- a', '- b', '', '> careful', '', '```js', 'const a = "<b>";', '```'].join('\n'),
  );
  assert.ok(html.includes('<h3>Plan</h3>'));
  assert.ok(html.includes('<p>Use <strong>two</strong> steps and <code>npm test</code>:</p>'));
  assert.ok(html.includes('<ol><li>Build</li><li>Ship</li></ol>'));
  assert.ok(html.includes('<ul><li>a</li><li>b</li></ul>'));
  assert.ok(html.includes('<blockquote>careful</blockquote>'));
  assert.ok(html.includes('<pre><code>const a = &quot;&lt;b&gt;&quot;;</code></pre>'));
});

test('a reply that is still streaming inside a code block renders what it has', () => {
  assert.equal(renderMarkdown('```\nhalf wri'), '<pre><code>half wri</code></pre>');
});

test('asterisks inside code and maths are left alone', () => {
  assert.equal(renderMarkdown('`a * b * c` and 2 * 3 * 4'), '<p><code>a * b * c</code> and 2 * 3 * 4</p>');
});

test('bare web addresses become links, without swallowing the sentence around them', () => {
  assert.equal(
    renderMarkdown('See https://example.org/tea?x=1&y=2, then (https://example.com).'),
    '<p>See <a href="https://example.org/tea?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https://example.org/tea?x=1&amp;y=2</a>, then (<a href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>).</p>',
  );
  const sources = renderMarkdown('- [Tea history](https://example.org/tea)\n- `https://not.a.link/in-code`');
  assert.ok(sources.includes('<a href="https://example.org/tea" target="_blank" rel="noopener noreferrer">Tea history</a>'));
  assert.ok(sources.includes('<code>https://not.a.link/in-code</code>'));
});

test('a "visual" block is handed to whoever shows visuals, and is plain code to everyone else', () => {
  const reply = ['Here it is:', '', '```visual', '<b onclick="x()">chart</b>', '```', '', 'and some code:', '', '```html', '<p>read me</p>', '```', '', '``` Visual', '<svg></svg>', '```'].join('\n');

  assert.match(renderMarkdown(reply), /<pre><code>&lt;b onclick=&quot;x\(\)&quot;&gt;chart&lt;\/b&gt;<\/code><\/pre>/, 'without a handler nothing is run');

  const seen: [string, number][] = [];
  const html = renderMarkdown(reply, { visual: (code, index) => (seen.push([code, index]), `<figure data-n="${index}"></figure>`) });
  assert.deepEqual(seen, [['<b onclick="x()">chart</b>', 0], ['<svg></svg>', 1]]);
  assert.match(html, /<p>Here it is:<\/p><figure data-n="0"><\/figure>/);
  assert.match(html, /<pre><code>&lt;p&gt;read me&lt;\/p&gt;<\/code><\/pre>/, 'an ordinary html block is still shown as code');

  assert.deepEqual(visualBlocks(reply), ['<b onclick="x()">chart</b>', '<svg></svg>']);
  assert.deepEqual(visualBlocks('```visual\n<p>never closed'), ['<p>never closed'], 'a block the reply ends inside still counts');
  assert.deepEqual(visualBlocks('no visuals here\n```js\n1\n```'), []);
});
