import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { deflateSync } from 'node:zlib';
import { pointScript } from '../src/client/previewFront.ts';
import type { RoomView } from '../src/roomState.ts';
import { PICTURE_LIMITS, newAsk, pageSlug, pictureName, pictureSaid, pngSize, readPictureAnswer, type PictureAsk } from '../src/ui/previewPicture.ts';
import { FIT, parseSize, percent, placeFrame, presetBox, sizeLine, sizeTitle, storedSize, turns, type PreviewSize } from '../src/ui/previewSize.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';

/* ---------- the size of the preview's page ---------- */

const PHONE: PreviewSize = { preset: 'phone', turned: false };
const PHONE_SIDE: PreviewSize = { preset: 'phone', turned: true };
const TABLET_SIDE: PreviewSize = { preset: 'tablet', turned: true };
const DESKTOP: PreviewSize = { preset: 'desktop', turned: false };

test('what each size lays the page out at, turned where it turns', () => {
  assert.equal(presetBox(FIT), null, 'Fit takes the panel as it is');
  assert.deepEqual(presetBox(PHONE), { width: 390, height: 844 });
  assert.deepEqual(presetBox(PHONE_SIDE), { width: 844, height: 390 });
  assert.deepEqual(presetBox({ preset: 'tablet', turned: false }), { width: 820, height: 1180 });
  assert.deepEqual(presetBox(TABLET_SIDE), { width: 1180, height: 820 });
  assert.deepEqual(presetBox(DESKTOP), { width: 1280, height: 800 });
  assert.deepEqual(presetBox({ preset: 'desktop', turned: true }), { width: 1280, height: 800 }, 'a desktop does not turn');
  assert.equal(turns(PHONE), true);
  assert.equal(turns(TABLET_SIDE), true);
  assert.equal(turns(DESKTOP), false);
  assert.equal(turns(FIT), false);
});

test('a preset in a panel: scaled down to fit a smaller one, centred at its own size in a larger one', () => {
  assert.equal(placeFrame(FIT, { width: 600, height: 400 }), null);
  // A desktop page in a panel 659 by 407: the page still believes it is 1280 wide, and is drawn at under half.
  const small = placeFrame(DESKTOP, { width: 659, height: 407 })!;
  assert.equal(small.width, 1280);
  assert.equal(small.height, 800);
  assert.ok(Math.abs(small.scale - (407 - 24) / 800) < 1e-9, 'the height is what limits it here, less a margin on each side');
  assert.equal(small.top, 12);
  assert.equal(small.left, Math.round((659 - 1280 * small.scale) / 2));
  // The same page in a panel larger than it: its own size, in the middle.
  const large = placeFrame(DESKTOP, { width: 1600, height: 1000 })!;
  assert.deepEqual(large, { width: 1280, height: 800, scale: 1, left: 160, top: 100 });
  // A phone on its side in a tall narrow panel is limited by the width.
  const side = placeFrame(PHONE_SIDE, { width: 500, height: 900 })!;
  assert.ok(Math.abs(side.scale - (500 - 24) / 844) < 1e-9);
  assert.equal(side.left, 12);
  // Never larger than the page's own size, and never a scale of nothing.
  assert.equal(placeFrame(PHONE, { width: 5000, height: 5000 })!.scale, 1);
  assert.ok(placeFrame(PHONE, { width: 0, height: 0 })!.scale > 0);
});

test('the size is kept as the browser stored it, and anything else is Fit', () => {
  for (const size of [FIT, PHONE, PHONE_SIDE, TABLET_SIDE, DESKTOP]) assert.deepEqual(parseSize(storedSize(size)), size);
  assert.deepEqual(parseSize(null), FIT);
  assert.deepEqual(parseSize(''), FIT);
  assert.deepEqual(parseSize('not json'), FIT);
  assert.deepEqual(parseSize('{"preset":"watch"}'), FIT);
  assert.deepEqual(parseSize('{"preset":"phone","turned":"yes"}'), PHONE, 'only true turns it');
  assert.deepEqual(parseSize('null'), FIT);
});

test('what is said beside a frame at a preset puts the scale first', () => {
  assert.equal(sizeLine(FIT, null), '');
  assert.equal(sizeLine(DESKTOP, 0.47875), '47% of 1280 × 800');
  assert.equal(sizeLine(PHONE, null), '390 × 844');
  assert.equal(sizeLine(PHONE_SIDE, 1), '844 × 390');
  assert.equal(sizeTitle(PHONE_SIDE, 0.75), 'Phone on its side, 844 × 390, drawn at 75%');
  assert.equal(sizeTitle(DESKTOP, null), 'Desktop, 1280 × 800, at its own size');
  assert.equal(percent(0.999), '99%', 'rounded down, so a frame a hair smaller never says 100%');
  assert.equal(percent(0.001), '1%');
});

/* ---------- the Preview panel: changing the size never makes a new frame ---------- */

const ADDRESS = 'http://127.0.0.1:50123/';
const ctx = (more: Partial<ToolContext> = {}): ToolContext => ({
  view: {} as RoomView, me: 'a', preview: { state: 'on', address: ADDRESS, rev: 'a'.repeat(40) }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
  setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0, ...more,
});
const preview = toolById('preview')!;

test("the Preview's frame keeps its address and its markup whatever the size, the scale or a picture", () => {
  const plain = preview.body(ctx());
  assert.match(plain, /<div class="pv-stage"><iframe class="stage" src="http:\/\/127\.0\.0\.1:50123\/"/);
  for (const size of [FIT, PHONE, PHONE_SIDE, TABLET_SIDE, DESKTOP]) {
    for (const scale of [null, 0.3]) {
      for (const narrow of [false, true]) {
        const body = preview.body(ctx({ previewSize: { size, scale, narrow }, picture: { busy: scale !== null, note: 'a note', trouble: true } }));
        assert.equal(body, plain, `the body is the same at ${size.preset}${size.turned ? ' turned' : ''}, scale ${scale}, narrow ${narrow}`);
      }
    }
  }
  assert.ok(!/style=|width=|height=/.test(plain), 'the size is set on the frame from the page script, never in its markup');
  assert.notEqual(preview.body(ctx({ previewLoads: 1 })), plain, 'Reload still makes a new frame');
});

test("the Preview's strip has the size and the picture, and nothing while the preview is not running", () => {
  const foot = (more: Partial<ToolContext>) => preview.foot!(ctx(more));
  const fit = foot({ previewSize: { size: FIT, scale: null, narrow: false } });
  assert.match(fit, /<select id="preview-size"/);
  assert.match(fit, /<option value="fit" selected>Fit<\/option>/);
  assert.match(fit, /data-action="preview-picture"[^>]*>Attach a picture of this<\/button>/);
  assert.doesNotMatch(fit, /preview-turn/, 'Fit does not turn');
  const phone = foot({ previewSize: { size: PHONE_SIDE, scale: 0.75, narrow: false } });
  assert.match(phone, /<option value="phone" selected>Phone<\/option>/);
  assert.match(phone, /data-action="preview-turn" aria-pressed="true"/);
  assert.match(phone, />75% of 844 × 390</);
  assert.match(phone, /title="Phone on its side, 844 × 390, drawn at 75%"/);
  assert.doesNotMatch(foot({ previewSize: { size: DESKTOP, scale: null, narrow: false } }), /preview-turn/, 'a desktop does not turn');
  // A small screen always fits: no sizes, only the picture.
  const narrow = foot({ previewSize: { size: DESKTOP, scale: null, narrow: true } });
  assert.doesNotMatch(narrow, /preview-size|pv-line/);
  assert.match(narrow, /preview-picture/);
  // Taking one, and what was said about it, which is the project's own words in part: shown as text.
  assert.match(foot({ picture: { busy: true, note: null, trouble: false } }), /data-action="preview-picture" disabled[^>]*>Taking the picture…</);
  const said = foot({ picture: { busy: false, note: 'It could not show <b>x</b>', trouble: true } });
  assert.match(said, /<p class="pv-said" data-trouble role="status">It could not show &lt;b&gt;x&lt;\/b&gt; <button/);
  // Nothing to size or take a picture of.
  for (const p of [{ state: 'off' as const }, { state: 'starting' as const }, { state: 'failed' as const, note: 'x' }]) assert.equal(foot({ preview: p }), '');
  assert.equal(foot({ onThisComputer: false, previewAt: null }), '', 'not from a device the preview cannot be shown on');
});

/* ---------- a picture of the preview: what the page believes ---------- */

/** A real PNG of the given size: one colour, made the way a canvas would. */
function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * Math.min(height, 4));
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
}
const frameWindow = { name: 'the preview frame' };
const asked: PictureAsk = { ask: 'ab'.repeat(16), from: frameWindow, origin: 'http://127.0.0.1:50123' };
const answer = (more: Record<string, unknown>) => ({ multiplayerPoint: 'picture', ask: asked.ask, page: '/shop.html?x=1', view: [390, 844], ...more });

test('a PNG is known by its first bytes, and says its own size', () => {
  assert.deepEqual(pngSize(png(390, 844)), { width: 390, height: 844 });
  assert.equal(pngSize(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(pngSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), null, 'too short');
  const noHead = png(10, 10);
  noHead[12] = 0x58;
  assert.equal(pngSize(noHead), null, 'the first chunk must be IHDR');
  assert.equal(pngSize(png(0, 10)), null);
});

test('only the answer to the question this page asked is believed, and only once a question is out', () => {
  const good = answer({ png: png(390, 844).buffer });
  assert.equal(readPictureAnswer(asked, frameWindow, asked.origin, good).kind, 'picture');
  assert.equal(readPictureAnswer(null, frameWindow, asked.origin, good).kind, 'ignore', 'nobody asked');
  assert.equal(readPictureAnswer(asked, { other: 'window' }, asked.origin, good).kind, 'ignore', 'from another window');
  assert.equal(readPictureAnswer(asked, frameWindow, 'http://127.0.0.1:9999', good).kind, 'ignore', 'from another origin');
  assert.equal(readPictureAnswer(asked, frameWindow, asked.origin, { ...good, ask: 'cd'.repeat(16) }).kind, 'ignore', 'to another question');
  assert.equal(readPictureAnswer(asked, frameWindow, asked.origin, { ...good, multiplayerPoint: 'picked' }).kind, 'ignore');
  assert.equal(readPictureAnswer(asked, frameWindow, asked.origin, null).kind, 'ignore');
  assert.equal(readPictureAnswer(asked, frameWindow, asked.origin, { multiplayerPoint: 'picture-taking', ask: asked.ask }).kind, 'taking');
});

test('what comes back is taken as a picture only: a PNG within the limits', () => {
  const read = (more: Record<string, unknown>) => readPictureAnswer(asked, frameWindow, asked.origin, answer(more));
  const got = read({ png: png(780, 1688).buffer, gaps: ['a picture from cdn.example.com that the page is not allowed to read', 7, '', 'x'.repeat(500)] });
  assert.equal(got.kind, 'picture');
  if (got.kind === 'picture') {
    assert.deepEqual([got.width, got.height, got.view, got.page], [780, 1688, [390, 844], '/shop.html?x=1']);
    assert.deepEqual(got.gaps.map((g) => g.length), [67, 200], 'gaps are text, cut short, and anything else is dropped');
  }
  const why = (more: Record<string, unknown>) => {
    const r = read(more);
    return r.kind === 'refused' ? r.why : r.kind;
  };
  assert.match(why({ png: new TextEncoder().encode('<svg onload="x()"/>').buffer }), /not a PNG picture/);
  assert.match(why({ png: 'iVBORw0KGgo=' }), /did not send a picture/, 'a data URL or other text is not taken');
  assert.match(why({}), /did not send a picture/);
  const big = new Uint8Array(PICTURE_LIMITS.bytes + 1);
  big.set(png(10, 10));
  assert.match(why({ png: big.buffer }), /larger than 5 MB/);
  assert.match(why({ png: png(4001, 300).buffer }), /4001 by 300 pixels, more than 4000 on a side/);
  assert.match(why({ png: png(100, 100).buffer, view: 'wide' }), /what size/);
  assert.match(why({ png: png(100, 100).buffer, view: [0, 10] }), /what size/);
  assert.match(why({ error: 'The page is styled by a stylesheet from cdn.example.com that it is not allowed to read.\n\u0007' }), /^The page is styled by a stylesheet from cdn\.example\.com that it is not allowed to read\.$/);
  assert.equal(why({ error: 'x'.repeat(1000) }).length, 300);
});

test('the attached file is named for when, at what size, and of which page', () => {
  const at = new Date(2026, 11, 5, 14, 32);
  assert.equal(pictureName(at, PHONE, [390, 844], '/', false), 'preview-1432-phone-390x844-home.png');
  assert.equal(pictureName(at, PHONE_SIDE, [844, 390], '/shop/cart.html?x=1', true), 'preview-1432-phone-844x390-shop-cart.html-with-gaps.png');
  assert.equal(pictureName(new Date(2026, 0, 1, 9, 7), FIT, [1033, 611], '/a b/../é?q', false), 'preview-0907-fit-1033x611-a-b.png');
  assert.equal(pageSlug(`/${'long-name/'.repeat(20)}`).length <= 40, true);
  assert.equal(pageSlug('/../..'), 'home');
  assert.equal(pictureSaid([]), 'The picture is attached to your message.');
  assert.match(pictureSaid(['a video, which could not be read', 'a frame inside the page']), /with gaps marked by stripes\. It could not show a video, which could not be read; a frame inside the page\.$/);
  assert.match(newAsk((b) => b.fill(171)), /^(ab){16}$/);
});

/* ---------- a picture of the preview: the script in the project's page ---------- */

/** Runs the door's script in a stand-in for the project's page, framed by the app's page at `parentOrigin`. */
function framedScript() {
  const posted: { data: Record<string, unknown>; to: string }[] = [];
  const listeners: ((e: unknown) => void)[] = [];
  const parent = { postMessage: (data: Record<string, unknown>, to: string) => posted.push({ data, to }) };
  const page: Record<string, unknown> = {
    parent,
    location: { pathname: '/shop', search: '?round=2', href: 'http://127.0.0.1:50123/shop?round=2', origin: 'http://127.0.0.1:50123' },
    // A page with nothing laid out yet: the picture fails, and says why, which is all these tests need of it.
    document: { documentElement: { clientWidth: 0, clientHeight: 0, style: { removeProperty() {} } }, addEventListener() {}, removeEventListener() {} },
    addEventListener: (type: string, fn: (e: unknown) => void) => type === 'message' && listeners.push(fn),
    removeEventListener() {},
    setTimeout,
    Promise,
    Object,
    String,
  };
  page.window = page;
  runInNewContext(pointScript(['http://127.0.0.1:4317', 'http://localhost:4317']), page);
  posted.length = 0; // its "ready"
  const send = (from: unknown, origin: string, data: unknown) => listeners.forEach((fn) => fn({ source: from, origin, data }));
  return { posted, send, parent };
}
const settle = () => new Promise((done) => setTimeout(done, 20));

test("the project's page answers a picture question only from the app's own page, once, and only to it", async () => {
  const { posted, send, parent } = framedScript();
  const ask = 'ef'.repeat(16);
  send({ some: 'other window' }, 'http://127.0.0.1:4317', { multiplayerPoint: 'picture', ask });
  send(parent, 'http://evil.example', { multiplayerPoint: 'picture', ask });
  send(parent, 'http://127.0.0.1:4318', { multiplayerPoint: 'picture', ask });
  send(parent, 'http://127.0.0.1:4317', { multiplayerPoint: 'picture', ask: 'not hex' });
  send(parent, 'http://127.0.0.1:4317', { multiplayerPoint: 'picture' });
  await settle();
  assert.equal(posted.length, 0, 'a page that is not the app, or a question without a proper name, gets nothing');

  send(parent, 'http://localhost:4317', { multiplayerPoint: 'picture', ask, scale: 2 });
  // A second question while the first is being answered is told so, and does not start another.
  send(parent, 'http://localhost:4317', { multiplayerPoint: 'picture', ask: 'aa'.repeat(16) });
  await settle();
  assert.ok(posted.every((p) => p.to === 'http://localhost:4317'), 'every answer goes to the page that asked, and to no other');
  assert.deepEqual(
    posted.map((p) => [p.data.multiplayerPoint, p.data.ask]),
    [['picture-taking', ask], ['picture', 'aa'.repeat(16)], ['picture', ask]],
  );
  assert.equal(posted[1]!.data.error, 'A picture is already being taken.');
  assert.equal(posted[2]!.data.error, 'The page has no size to take a picture of.');
  assert.equal(posted[2]!.data.page, '/shop?round=2');
  assert.ok(!('png' in posted[2]!.data));
  // Once answered, it can be asked again.
  posted.length = 0;
  send(parent, 'http://127.0.0.1:4317', { multiplayerPoint: 'picture', ask });
  await settle();
  assert.equal(posted.length, 2);
});
