import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { BROWSER_IMAGE, LIMITS } from '../src/protocol.ts';
import { WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { IMAGE, cleanUp, docker, remote, skip } from './fixtures/docker.ts';
import { startRelay } from '../src/relay/server.ts';
import { binary, png } from './fixtures/files.ts';

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const LAN = '192.168.1.50';

async function client(networkAddresses?: string[]) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-client-'));
  return startClient({
    relayUrl: 'ws://127.0.0.1:1/ws',
    port: 0,
    dataDir,
    runner: new SimulatedRunner({ dataDir }),
    version: 'test',
    open: false,
    networkAddresses,
    log: () => {},
  });
}

/** Asks the client for its page as a browser would when it reached the client under `host`. */
function pageStatus(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: '/', headers: { host: `${host}:${port}` } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on('error', reject)
      .end();
  });
}

/** Opens the UI socket with the Host and Origin a browser on another device would send. */
function uiSocketOpens(port: number, token: string, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ui?t=${token}`, { headers: { host: `${host}:${port}` }, origin: `http://${host}:${port}` });
    ws.on('open', () => {
      ws.close();
      resolve(true);
    });
    ws.on('error', () => resolve(false));
  });
}

test('with network addresses, the chat page and its socket work from another device on the network', async (t) => {
  const running = await client([LAN]);
  t.after(() => running.close());
  const token = new URL(running.url).searchParams.get('t')!;

  assert.deepEqual(running.networkUrls, [`http://${LAN}:${running.port}/?t=${token}`]);
  assert.equal(await pageStatus(running.port, LAN), 200);
  assert.equal(await uiSocketOpens(running.port, token, LAN), true);
  assert.equal(await pageStatus(running.port, 'evil.example'), 404, 'other host names are still refused');
  assert.equal(await uiSocketOpens(running.port, 'wrong-token', LAN), false, 'the link token is still required');
});

test('without network addresses, the chat page answers only to this computer', async (t) => {
  const running = await client();
  t.after(() => running.close());
  const token = new URL(running.url).searchParams.get('t')!;

  assert.deepEqual(running.networkUrls, []);
  assert.equal(await pageStatus(running.port, '127.0.0.1'), 200);
  assert.equal(await pageStatus(running.port, LAN), 404);
  assert.equal(await uiSocketOpens(running.port, token, LAN), false);
});

/** A running app in a room of its own, with the page's socket open, as after "Start a room" in the browser. */
async function inRoom(t: { after(fn: () => unknown): void }, settings: Record<string, unknown> = {}, withContainers = false) {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-client-'));
  const workspaces = withContainers ? new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false }) : undefined;
  const running = await startClient({
    workspaces,
    relayUrl: `ws://127.0.0.1:${relay.port}/ws`,
    port: 0,
    dataDir,
    runner: new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces }),
    version: 'test',
    open: false,
    log: () => {},
  });
  const origin = `http://127.0.0.1:${running.port}`;
  const token = new URL(running.url).searchParams.get('t')!;
  const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ui?t=${token}`, { origin });
  const messages: { type: string; [key: string]: unknown }[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => ws.once('open', resolve));
  t.after(async () => {
    ws.close();
    await running.close();
    await relay.close();
  });
  const until = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(check(), `timed out waiting for ${what}`);
  };
  ws.send(JSON.stringify({ type: 'ui.create', name: 'Alice', ...settings }));
  await until(() => messages.some((m) => m.type === 'local.init' && m.room), 'the room');
  const roomId = [...relay.rooms.keys()][0]!;
  const post = (query: string, body: Buffer, headers: Record<string, string> = { origin }) =>
    fetch(`${origin}/upload?${query}`, { method: 'POST', body: body as unknown as BodyInit, headers });
  const snapshot = relay.rooms.get(roomId)!.snapshot();
  if (workspaces && snapshot.settings.workspace) {
    const container = workspaces.for(roomId, snapshot.settings.workspace).container;
    t.after(() => cleanUp([container]));
  }
  return { relay, running, origin, token, ws, messages, until, post, room: () => relay.rooms.get(roomId)!.snapshot() };
}

test('the page hands files to the app, which sends them with the message', async (t) => {
  const { token, ws, until, post, room, origin } = await inRoom(t);

  const uploaded = await post(`t=${token}&name=${encodeURIComponent('Screen Shot 1.png')}`, png(30, 20));
  assert.equal(uploaded.status, 200);
  const shot = (await uploaded.json()) as { id: string; name: string; kind: string; size: number };
  assert.deepEqual({ name: shot.name, kind: shot.kind, size: shot.size }, { name: 'Screen_Shot_1.png', kind: 'image', size: png(30, 20).length });

  // The smaller copy the page makes for Claude is accepted for pictures only.
  assert.equal((await post(`t=${token}&smaller=${shot.id}`, png(3, 2))).status, 200);
  const text = (await (await post(`t=${token}&name=notes.txt`, Buffer.from('hello'))).json()) as { id: string };
  assert.equal((await post(`t=${token}&smaller=${text.id}`, png(3, 2))).status, 400);

  ws.send(JSON.stringify({ type: 'ui.send', text: 'see attached', attachments: [shot.id, text.id] }));
  await until(() => room().events.some((e) => e.type === 'reply'), 'the reply');
  const prompt = room().events.find((e) => e.type === 'prompt');
  assert.ok(prompt?.type === 'prompt');
  assert.deepEqual(prompt.attachments?.map((f) => [f.name, f.kind]), [['Screen_Shot_1.png', 'image'], ['notes.txt', 'text']]);

  // A picture comes back to the page as a picture. It may not run anything.
  const picture = await fetch(`${origin}/file/${shot.id}?t=${token}`);
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.match(picture.headers.get('content-disposition')!, /^inline/);
  assert.equal(picture.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), png(30, 20));
});

test('an attached file that is not a picture is only ever saved, never opened in the page', async (t) => {
  const { token, post, origin } = await inRoom(t);
  const page = Buffer.from('<!doctype html><script>fetch("/steal")</script>');
  for (const name of ['innocent.png', 'page.html', 'drawing.svg']) {
    const sent = (await (await post(`t=${token}&name=${name}`, page)).json()) as { id: string; kind: string };
    assert.equal(sent.kind, 'text', 'what it is comes from its bytes, not its name');
    const back = await fetch(`${origin}/file/${sent.id}?t=${token}`);
    assert.equal(back.headers.get('content-type'), 'application/octet-stream');
    assert.match(back.headers.get('content-disposition')!, /^attachment; filename="/);
    assert.equal(back.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('the upload and file addresses need the page\'s token and origin', async (t) => {
  const { token, post, origin } = await inRoom(t);
  assert.equal((await post('t=wrong&name=a.txt', Buffer.from('x'))).status, 404);
  assert.equal((await post(`t=${token}&name=a.txt`, Buffer.from('x'), { origin: 'http://evil.example' })).status, 404, 'another site cannot post here');
  assert.equal((await post(`t=${token}&name=a.txt`, Buffer.from('x'), {})).status, 404, 'a request with no origin is not from the page');
  const ok = (await (await post(`t=${token}&name=a.txt`, Buffer.from('x'))).json()) as { id: string };
  assert.equal((await fetch(`${origin}/file/${ok.id}?t=wrong`)).status, 404);
  assert.equal((await fetch(`${origin}/file/${ok.id}?t=${token}`, { headers: { origin: 'http://evil.example' } })).status, 404);
  assert.equal((await fetch(`${origin}/file/00000000-0000-4000-8000-000000000000?t=${token}`)).status, 404);
  assert.equal((await fetch(`${origin}/file/..%2Fconfig.json?t=${token}`)).status, 404);
});

test('a room that only talks refuses files Claude could not be shown, and says why', async (t) => {
  const { token, ws, messages, until, post } = await inRoom(t);
  const refused = await post(`t=${token}&name=budget.xlsx`, binary(500));
  assert.equal(refused.status, 415);
  assert.match(((await refused.json()) as { error: string }).error, /budget\.xlsx cannot be attached here because Claude can only be shown images, PDFs and text files\. A room that works in a shared repository takes any kind of file\./);

  assert.equal((await post(`t=${token}&name=empty.txt`, Buffer.alloc(0))).status, 400);
  assert.equal((await post(`t=${token}&name=huge.bin`, Buffer.alloc(LIMITS.fileBytes + 1))).status, 413);

  ws.send(JSON.stringify({ type: 'ui.send', text: 'x', attachments: ['00000000-0000-4000-8000-000000000000'] }));
  await until(() => messages.some((m) => m.type === 'local.error' && /Attach it again/.test(String(m.message))), 'the error for an unknown file');
});

test('a visual is served as a sealed page of its own', async (t) => {
  const { ws, messages, until, room, origin } = await inRoom(t);
  const key = (messages.find((m) => m.type === 'local.init') as unknown as { visualKey: string }).visualKey;
  ws.send(JSON.stringify({ type: 'ui.send', text: 'show me a visual' }));
  await until(() => room().events.some((e) => e.type === 'reply'), 'the reply');
  const reply = room().events.find((e) => e.type === 'reply')!;

  const page = await fetch(`${origin}/visual/${reply.seq}/0?k=${key}`);
  assert.equal(page.status, 200);
  const policy = page.headers.get('content-security-policy')!;
  assert.match(policy, /^sandbox allow-scripts;/, 'the page gets an origin of its own, apart from this app');
  assert.ok(!policy.includes('allow-same-origin') && !policy.includes('allow-top-navigation') && !policy.includes('allow-popups'));
  assert.match(policy, /default-src 'none'/, 'nothing may be loaded from or sent to the network');
  assert.match(policy, /form-action 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const html = await page.text();
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Messages sent this week/);
  assert.match(html, /multiplayerVisual/, 'it reports its height to the chat');

  assert.equal((await fetch(`${origin}/visual/${reply.seq}/0?k=wrong`)).status, 404);
  assert.equal((await fetch(`${origin}/visual/${reply.seq}/0`)).status, 404);
  assert.equal((await fetch(`${origin}/visual/${reply.seq}/1?k=${key}`)).status, 404, 'there is only one visual in that reply');
  const prompt = room().events.find((e) => e.type === 'prompt')!;
  assert.equal((await fetch(`${origin}/visual/${prompt.seq}/0?k=${key}`)).status, 404, 'only replies have visuals');
  assert.equal((await fetch(`${origin}/visual/${reply.seq}/0?k=${key}`, { method: 'POST' })).status, 404);
});

test('the preview button runs the project on this computer and keeps up with the turns taken here', { skip }, async (t) => {
  const { ws, messages, until, room } = await inRoom(t, { repo: `file://${remote()}`, image: IMAGE }, true);
  const previews = () => messages.filter((m) => m.type === 'local.preview') as unknown as { state: string; address?: string; note?: string }[];
  assert.deepEqual((messages.find((m) => m.type === 'local.init') as unknown as { preview: unknown }).preview, { state: 'off' });

  ws.send(JSON.stringify({ type: 'ui.preview', on: true }));
  await until(() => previews().some((p) => p.state === 'on' || p.state === 'failed'), 'the preview to start');
  const on = previews().at(-1)!;
  assert.equal(on.state, 'on', on.note);
  assert.ok(previews().some((p) => p.state === 'starting' && p.note === 'Starting the container'), 'the page is told what is happening meanwhile');
  const get = (path: string) => fetch(`${on.address}${path}`, { signal: AbortSignal.timeout(5000) }).then((r) => r.text());
  assert.equal(await get('README.md'), '# Shared project\n');

  // A turn taken on this computer edits the very files the preview serves.
  ws.send(JSON.stringify({ type: 'ui.send', text: 'add a note' }));
  await until(() => room().events.some((e) => e.type === 'reply'), 'the reply');
  assert.equal(await get('multiplayer-notes.md'), '- Alice: add a note\n');
  assert.equal(previews().at(-1)!.state, 'on', 'and the preview kept running through it');

  ws.send(JSON.stringify({ type: 'ui.preview', on: false }));
  await until(() => previews().at(-1)!.state === 'off', 'the preview to stop');
  await new Promise((r) => setTimeout(r, 500));
  await assert.rejects(get('README.md'));
});

test('ticking the browser box picks the image that has one, and a room that only talks has no preview', async (t) => {
  const withBrowser = await inRoom(t, { repo: 'https://example.com/acme/project.git', browser: true });
  assert.equal(withBrowser.room().settings.workspace?.image, BROWSER_IMAGE);
  const ownImage = await inRoom(t, { repo: 'https://example.com/acme/project.git', browser: true, image: 'python:3.12' });
  assert.equal(ownImage.room().settings.workspace?.image, 'python:3.12', 'an image the person named themselves wins');

  const chat = await inRoom(t);
  chat.ws.send(JSON.stringify({ type: 'ui.preview', on: true }));
  await chat.until(() => chat.messages.some((m) => m.type === 'local.preview' && m.state === 'failed'), 'the refusal');
  assert.match(String(chat.messages.find((m) => m.type === 'local.preview' && m.state === 'failed')!.note), /rooms that work in a shared repository/);
});
