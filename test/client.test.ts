import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { BROWSER_IMAGE, DEFAULT_SETTINGS, LIMITS, PROTOCOL_VERSION } from '../src/protocol.ts';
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

test('the app closes even when Docker never answers while its containers are stopped', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-client-'));
  const runner = new SimulatedRunner({ dataDir, wordDelayMs: 1 });
  let asked = 0;
  runner.release = () => {
    asked++;
    return new Promise<void>(() => {});
  };
  const running = await startClient({ relayUrl: `ws://127.0.0.1:${relay.port}/ws`, port: 0, dataDir, runner, version: 'test', open: false, log: () => {}, releaseWaitMs: 200 });
  const started = Date.now();
  await running.close();
  assert.equal(asked, 1, 'it asked for the containers to be stopped');
  assert.ok(Date.now() - started < 5_000, 'and closed without them');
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
  // Five seconds is plenty for the app and the relay; starting a container just after Docker itself started takes longer.
  const until = async (check: () => boolean, what: string, ms = 5_000) => {
    for (const end = Date.now() + ms; Date.now() < end && !check(); ) await new Promise((r) => setTimeout(r, 10));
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
  const roomCode = relay.rooms.get(roomId)!.code;
  return { relay, running, origin, token, ws, messages, until, post, dataDir, roomId, roomCode, room: () => relay.rooms.get(roomId)!.snapshot() };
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
  assert.match(html, /coopModeVisual/, 'it reports its height to the chat');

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
  await until(() => previews().some((p) => p.state === 'on' || p.state === 'failed'), 'the preview to start', 60_000);
  const on = previews().at(-1)!;
  assert.equal(on.state, 'on', on.note);
  assert.ok(previews().some((p) => p.state === 'starting' && p.note === 'Starting the container'), 'the page is told what is happening meanwhile');
  const get = (path: string) => fetch(`${on.address}${path}`, { signal: AbortSignal.timeout(5000) }).then((r) => r.text());
  assert.equal(await get('README.md'), '# Shared project\n');

  // A turn taken on this computer edits the very files the preview serves.
  ws.send(JSON.stringify({ type: 'ui.send', text: 'add a note' }));
  await until(() => room().events.some((e) => e.type === 'reply'), 'the reply', 60_000);
  assert.equal(await get('co-op-mode-notes.md'), '- Alice: add a note\n');
  assert.equal(previews().at(-1)!.state, 'on', 'and the preview kept running through it');

  // The page is told which commit the preview now shows, so it can load the project again.
  await until(() => (previews().at(-1) as { rev?: string }).rev === room().workspaceRev, 'the preview to say it is at the new commit');
  assert.match(String(room().workspaceRev), /^[0-9a-f]{40}$/);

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

interface Listed {
  id: string;
  code: string;
  repo: string | null;
  people: string[];
  model: string | null;
  lastUsed: number | null;
}

test('the start page lists the rooms this computer has been in, and what it last saw of them', async (t) => {
  const { ws, messages, until, relay, roomId, roomCode, dataDir, running } = await inRoom(t);
  const lists = () => messages.filter((m) => m.type === 'local.init').map((m) => m as unknown as { room: unknown; rooms: Listed[] });
  assert.deepEqual(lists().at(-1)!.rooms.map((r) => [r.id, r.code]), [[roomId, roomCode]]);

  // Someone else comes in. The list keeps their name for later.
  const other = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
  await new Promise((resolve) => other.once('open', resolve));
  other.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room: { join: roomCode }, name: 'Hunter', memberKey: 'k'.repeat(48), client: 'test' }));
  await until(() => messages.some((m) => m.type === 'members' && (m.members as unknown[]).length === 2), 'the other person');
  t.after(() => other.close());

  const before = Date.now();
  ws.send(JSON.stringify({ type: 'ui.leave' }));
  await until(() => lists().some((m) => m.room === null && m.rooms.length === 1), 'the list after leaving');
  const [listed] = lists().at(-1)!.rooms;
  assert.deepEqual({ ...listed, lastUsed: null }, { id: roomId, code: roomCode, repo: null, people: ['Hunter'], model: DEFAULT_SETTINGS.model, lastUsed: null });
  assert.ok(listed!.lastUsed! >= before - 5000 && listed!.lastUsed! <= Date.now());

  // The list is kept on disk, and is about one relay: started against another, the same computer shows none of it.
  const start = (relayUrl: string) => startClient({ relayUrl, port: 0, dataDir, runner: new SimulatedRunner({ dataDir }), version: 'test', open: false, log: () => {} });
  const firstInit = async (app: Awaited<ReturnType<typeof start>>) => {
    const socket = new WebSocket(`ws://127.0.0.1:${app.port}/ui?t=${new URL(app.url).searchParams.get('t')}`, { origin: `http://127.0.0.1:${app.port}` });
    await new Promise((resolve) => socket.once('open', resolve));
    const init = new Promise<{ rooms: Listed[] }>((resolve) => socket.once('message', (raw) => resolve(JSON.parse(raw.toString()))));
    socket.send(JSON.stringify({ type: 'ui.hello' }));
    const got = await init;
    socket.close();
    await app.close();
    return got;
  };
  assert.deepEqual((await firstInit(await start(`ws://127.0.0.1:${relay.port}/ws`))).rooms.map((r) => [r.id, r.people]), [[roomId, ['Hunter']]]);
  assert.deepEqual((await firstInit(await start('ws://127.0.0.1:1/ws'))).rooms, []);
  void running;
});

test('a room can be taken off the list, and one the relay no longer has takes itself off', async (t) => {
  const { ws, messages, until, relay, roomId, roomCode } = await inRoom(t);
  const rooms = () => (messages.filter((m) => m.type === 'local.init').at(-1) as unknown as { rooms: Listed[] }).rooms.map((r) => r.id);
  const errors = () => messages.filter((m) => m.type === 'local.error').map((m) => String(m.message));

  // While in the room, it cannot be forgotten: the seat is in use.
  ws.send(JSON.stringify({ type: 'ui.forget', codes: [roomId] }));
  ws.send(JSON.stringify({ type: 'ui.leave' }));
  await until(() => messages.some((m) => m.type === 'local.left'), 'leaving');
  await until(() => (messages.filter((m) => m.type === 'local.init').at(-1) as unknown as { room: unknown }).room === null, 'the start page');
  assert.deepEqual(rooms(), [roomId]);

  // A code that was never on the list gets the relay's own answer, and the list is left alone.
  ws.send(JSON.stringify({ type: 'ui.join', code: 'zzzz-zzzz', name: 'Alice' }));
  await until(() => errors().length === 1, 'the refusal');
  assert.match(errors()[0]!, /No room with that code/);
  assert.deepEqual(rooms(), [roomId]);

  // The relay drops rooms nobody has used for a long time. Coming back to one clears it from the list.
  relay.rooms.delete(roomId);
  ws.send(JSON.stringify({ type: 'ui.join', code: roomId, name: 'Alice' }));
  await until(() => errors().length === 2, 'the second refusal');
  assert.match(errors()[1]!, new RegExp(`Room ${roomCode} is no longer on the relay, or you were removed from it, so it was taken off your list`));
  await until(() => rooms().length === 0, 'the list to be cleared');
});

test('forgetting a room gives up the seat in it', async (t) => {
  const { ws, messages, until, roomCode, room } = await inRoom(t);
  const last = () => messages.filter((m) => m.type === 'local.init').at(-1) as unknown as { room: { memberId: string } | null; rooms: Listed[] };
  const seat = last().room!.memberId;
  const leave = async () => {
    ws.send(JSON.stringify({ type: 'ui.leave' }));
    await until(() => last().room === null, 'the start page');
  };
  const join = async () => {
    ws.send(JSON.stringify({ type: 'ui.join', code: roomCode, name: 'Alice' }));
    await until(() => last().room !== null, 'the room');
  };

  await leave();
  await join();
  assert.equal(last().room!.memberId, seat, 'coming back from the list is coming back to the same seat');

  await leave();
  ws.send(JSON.stringify({ type: 'ui.forget', codes: [last().rooms[0]!.id] }));
  await until(() => last().rooms.length === 0, 'the list to be empty');
  await join();
  assert.notEqual(last().room!.memberId, seat, 'after forgetting, the room sees a new person');
  assert.equal(room().members.length, 2);
});

test('the page may show the preview in a frame, and nothing else from outside itself', async (t) => {
  const { origin } = await inRoom(t);
  const policy = (await fetch(`${origin}/`)).headers.get('content-security-policy')!;
  assert.match(policy, /default-src 'self';/);
  assert.match(policy, /frame-src 'self' http:\/\/127\.0\.0\.1:\*;/);
  assert.ok(!/unsafe-inline|unsafe-eval|https:|\*;? *$/.test(policy.replace("http://127.0.0.1:*", '')), policy);
});

test("the page can ask what one of the room's commits changed, also on a computer that has not taken a turn", { skip }, async (t) => {
  const a = await inRoom(t, { repo: `file://${remote()}`, image: IMAGE }, true);
  a.ws.send(JSON.stringify({ type: 'ui.send', text: 'add a note' }));
  await a.until(() => a.room().events.some((e) => e.type === 'reply' && e.workspace), 'the reply');
  const rev = a.room().workspaceRev!;
  const ask = (origin: string, token: string, commit: string, headers: Record<string, string> = {}) => fetch(`${origin}/changes/${commit}?t=${token}`, { headers });

  const answer = await ask(a.origin, a.token, rev);
  assert.equal(answer.status, 200);
  const got = (await answer.json()) as { rev: string; total: number; files: { path: string; kind: string; added: number; removed: number; patch: string }[] };
  assert.deepEqual(got, { rev, total: 1, files: [{ path: 'co-op-mode-notes.md', kind: 'added', added: 1, removed: 0, patch: '@@ -0,0 +1 @@\n+- Alice: add a note' }] });

  // Only the room's own commits can be asked about, and only by this app's page.
  assert.equal((await ask(a.origin, a.token, 'a'.repeat(40))).status, 404);
  assert.equal((await ask(a.origin, a.token, 'HEAD')).status, 404);
  assert.equal((await ask(a.origin, 'wrong', rev)).status, 404);
  assert.equal((await ask(a.origin, a.token, rev, { origin: 'http://evil.example' })).status, 404);

  // Someone who joined later has no copy of the repository yet. Asking fetches it, with no container involved.
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-client-'));
  const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
  const other = await startClient({
    workspaces,
    relayUrl: `ws://127.0.0.1:${a.relay.port}/ws`,
    port: 0,
    dataDir,
    runner: new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces }),
    version: 'test',
    open: false,
    log: () => {},
  });
  const origin = `http://127.0.0.1:${other.port}`;
  const token = new URL(other.url).searchParams.get('t')!;
  const ws = new WebSocket(`ws://127.0.0.1:${other.port}/ui?t=${token}`, { origin });
  const seen: { type: string; room?: unknown }[] = [];
  ws.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => ws.once('open', resolve));
  t.after(async () => {
    ws.close();
    await other.close();
  });
  ws.send(JSON.stringify({ type: 'ui.join', code: a.roomCode, name: 'Bob' }));
  await a.until(() => seen.some((m) => m.type === 'local.init' && m.room), "Bob's seat");
  const theirs = await ask(origin, token, rev);
  assert.equal(theirs.status, 200);
  assert.deepEqual(await theirs.json(), got);
  const containers = (await docker.cli(['ps', '-a', '--filter', `label=co-op-mode.room=${a.roomId}`, '--format', '{{.Names}}'])).stdout.trim().split('\n').filter(Boolean);
  assert.equal(containers.length, 1, 'reading a commit did not start a container for Bob');
});

test('a room that only talks has no commits to ask about', async (t) => {
  const { origin, token } = await inRoom(t);
  const answer = await fetch(`${origin}/changes/${'a'.repeat(40)}?t=${token}`);
  assert.equal(answer.status, 404);
  assert.match(((await answer.json()) as { error: string }).error, /not one of this room's commits/);
});

test("the Terminal runs the person's own command in their container, shows what it prints, and can stop it", { skip }, async (t) => {
  const { ws, messages, origin, token, roomId } = await inRoom(t, { repo: `file://${remote()}`, image: IMAGE }, true);
  type Shell = { id: string; phase: string; command?: string; text?: string; code?: number | null; note?: string };
  const shell = () => messages.filter((m) => m.type === 'local.shell') as unknown as Shell[];
  const ended = () => shell().filter((m) => m.phase === 'end');
  const printed = (id: string) => shell().filter((m) => m.id === id && m.phase === 'out').map((m) => m.text).join('');
  const soon = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 3000 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(check(), `timed out waiting for ${what}`);
  };

  // The container is started for it, with the files at the room's commit. Colours are taken out; the exit code comes back.
  ws.send(JSON.stringify({ type: 'ui.shell', command: 'echo hello; ls; echo "to stderr" >&2; printf "\\033[31mred\\033[0m\\n"; exit 3' }));
  await soon(() => ended().length === 1, 'the first command to end');
  const first = shell()[0]!;
  assert.deepEqual([first.phase, first.command], ['start', 'echo hello; ls; echo "to stderr" >&2; printf "\\033[31mred\\033[0m\\n"; exit 3']);
  assert.ok(shell().some((m) => m.phase === 'note' && m.text === 'Starting the container'), 'the page is told why nothing has printed yet');
  assert.equal(printed(first.id), 'hello\nREADME.md\nto stderr\nred\n');
  assert.deepEqual({ ...ended()[0] }, { type: 'local.shell', id: first.id, phase: 'end', code: 3 });

  // A command that does not end by itself, with something it started in the background.
  ws.send(JSON.stringify({ type: 'ui.shell', command: 'echo started; sleep 301 & sleep 302' }));
  await soon(() => shell().some((m) => m.phase === 'out' && m.text === 'started\n'), 'the second command to print');
  const second = shell().find((m) => m.phase === 'start' && m.id !== first.id)!;

  // Only one runs at a time, and a page opened meanwhile is told what is running.
  ws.send(JSON.stringify({ type: 'ui.shell', command: 'echo no' }));
  await soon(() => messages.some((m) => m.type === 'local.error' && /still running/.test(String(m.message))), 'the refusal');
  const late = new WebSocket(`ws://127.0.0.1:${new URL(origin).port}/ui?t=${token}`, { origin });
  await new Promise((resolve) => late.once('open', resolve));
  const init = new Promise<{ shell: unknown }>((resolve) => late.once('message', (raw) => resolve(JSON.parse(raw.toString()))));
  late.send(JSON.stringify({ type: 'ui.hello' }));
  assert.deepEqual((await init).shell, { id: second.id, command: 'echo started; sleep 301 & sleep 302' });
  late.close();

  ws.send(JSON.stringify({ type: 'ui.shell.stop' }));
  await soon(() => ended().length === 2, 'the second command to be stopped');
  assert.deepEqual([ended()[1]!.id, ended()[1]!.code, ended()[1]!.note], [second.id, null, 'Stopped.']);
  const container = (await docker.cli(['ps', '--filter', `label=co-op-mode.room=${roomId}`, '--format', '{{.Names}}'])).stdout.trim();
  const left = await docker.exec(container, ['sh', '-c', 'cat /proc/[0-9]*/cmdline | tr "\\0" " "']);
  assert.ok(!/sleep 30[12]/.test(left.stdout), `nothing it started is left running: ${left.stdout}`);

  // And the next command runs as usual.
  ws.send(JSON.stringify({ type: 'ui.shell', command: 'true' }));
  await soon(() => ended().length === 3, 'the third command');
  assert.equal(ended()[2]!.code, 0);
});

test('a room that only talks has no container to run commands in', async (t) => {
  const { ws, messages, until } = await inRoom(t);
  ws.send(JSON.stringify({ type: 'ui.shell', command: 'ls' }));
  await until(() => messages.some((m) => m.type === 'local.error'), 'the refusal');
  assert.match(String(messages.find((m) => m.type === 'local.error')!.message), /rooms that work in a shared repository/);
  assert.ok(!messages.some((m) => m.type === 'local.shell'));
});
