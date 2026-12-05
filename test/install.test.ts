import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { isNewer } from '../src/build.ts';
import { startClient, type UiMessage } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { fetchUpdate, httpBase, relayBuild, worthOffering } from '../src/client/update.ts';
import { desktopEntry, installApp, installedSummary, rememberRelay, rememberedRelay, shortcutScript, unixLauncher, windowsLauncher } from '../src/install.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { unixInstaller, windowsInstaller } from '../src/relay/handout.ts';
import { startRelay } from '../src/relay/server.ts';

Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const APP = '#!/usr/bin/env node\n"use strict";\nconsole.log("a newer build of the app");\n';
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const temp = (name: string) => mkdtempSync(join(tmpdir(), `mp-${name}-`));

/** A relay that has a build of the app to hand out, as one started from the built file does. */
async function relayWithApp(t: { after(fn: () => unknown): void }, content = APP, build = { commit: 'c'.repeat(40), time: 2_000_000_000 }) {
  const dir = temp('relay');
  const appFile = join(dir, 'multiplayer.cjs');
  writeFileSync(appFile, content);
  const relay = await startRelay({ port: 0, host: '127.0.0.1', version: '9.9.9', appFile, build });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });
  return { relay, base, get, appFile, ws: `ws://127.0.0.1:${relay.port}/ws`, build };
}

/* ---------- what the relay hands out ---------- */

test('a relay hands out the build it runs, and says exactly which build that is', async (t) => {
  const { get, appFile, build } = await relayWithApp(t);
  const said = (await (await get('/app/version')).json()) as Record<string, unknown>;
  assert.deepEqual(said, { version: '9.9.9', protocol: PROTOCOL_VERSION, ...build, sha256: sha(APP), bytes: Buffer.byteLength(APP), makeRoomPassword: false });

  const file = await get('/app/multiplayer.cjs');
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('cache-control'), 'no-store');
  assert.equal(await file.text(), APP);

  // What is handed out is what the relay started with, even if the file is changed under it afterwards.
  writeFileSync(appFile, 'something else');
  assert.equal(await (await get('/app/multiplayer.cjs')).text(), APP);
  assert.equal(((await (await get('/app/version')).json()) as { sha256: string }).sha256, sha(APP));

  assert.equal(await (await get('/healthz')).text(), 'ok');
  assert.equal((await get('/nothing-here')).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${new URL((await get('/')).url).port}/app/version`, { method: 'POST' })).status, 404);
});

test('the install scripts carry the address the relay was reached at, and a room code only if it is one', async (t) => {
  const { get, base } = await relayWithApp(t);
  const windows = await (await get('/install.ps1')).text();
  assert.ok(windows.includes(`$base = '${base}'`));
  assert.ok(windows.includes("$room = ''"));
  assert.match(windows, /^# Installs Multiplayer on Windows[\s\S]*\n& \{\n[\s\S]*\n\}\n$/, 'everything runs inside one block, so the person\'s PowerShell session is left as it was');
  assert.match(windows, /needs Node\.js, and it is not installed/);
  assert.match(windows, /Invoke-WebRequest -UseBasicParsing -Uri "\$base\/app\/multiplayer\.cjs" -OutFile "\$file\.download"\n  Copy-Item -Force "\$file\.download" \$file\n/);
  assert.match(windows, /\$installArgs = @\(\$file, 'install', '--relay', \$base\)/);

  // Behind a host's proxy the relay is told the address was https.
  const hosted = await (await get('/install.sh?room=K7M2%20X9QD', { 'x-forwarded-proto': 'https' })).text();
  assert.ok(hosted.includes(`base='${base.replace('http:', 'https:')}'`));
  assert.ok(hosted.includes("room='k7m2-x9qd'"), 'a code typed loosely is tidied up');
  assert.match(hosted, /exec node "\$file" install --relay "\$base" --room "\$room"/);

  // Anything that is not a room code is left out of the script altogether.
  for (const bad of ["x'; rm -rf ~; '", '$(whoami)', 'k7m2-x9qd-extra', '../../etc']) {
    const script = await (await get(`/install.sh?room=${encodeURIComponent(bad)}`)).text();
    assert.ok(script.includes("room=''"), `"${bad}" is not written into the script`);
    assert.ok(!script.includes('whoami') && !script.includes('rm -rf'));
  }
  assert.equal(unixInstaller('https://relay.example.com', '').split('\n')[0], '#!/bin/sh');
  assert.ok(windowsInstaller('https://relay.example.com', 'k7m2-x9qd').includes("$room = 'k7m2-x9qd'"));
});

test('the relay has a page that says how to get the app, and one for an invitation to a room', async (t) => {
  const { get, base } = await relayWithApp(t);
  const landing = await get('/');
  const page = await landing.text();
  assert.match(landing.headers.get('content-type')!, /text\/html/);
  assert.match(landing.headers.get('content-security-policy')!, /^default-src 'none'; style-src 'sha256-[^']+'; script-src 'sha256-[^']+';/);
  assert.ok(page.includes(`irm '${base}/install.ps1' | iex`));
  assert.ok(page.includes(`curl -fsSL '${base}/install.sh' | sh`));
  // The policy names the one style and the one script that are on the page.
  const policy = landing.headers.get('content-security-policy')!;
  for (const [tag, part] of [['style', 'style-src'], ['script', 'script-src']] as const) {
    const inside = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(page)![1]!;
    assert.ok(policy.includes(`${part} 'sha256-${createHash('sha256').update(inside).digest('base64')}'`), `the ${tag} on the page is the one the policy allows`);
  }

  const invite = await (await get('/join/K7M2X9QD')).text();
  assert.match(invite, /You are invited to room <span class="code">k7m2-x9qd<\/span>/);
  assert.ok(invite.includes(`irm '${base}/install.ps1?room=k7m2-x9qd' | iex`));
  assert.ok(invite.includes(`curl -fsSL '${base}/install.sh?room=k7m2-x9qd' | sh`));
  assert.match(invite, /<code id="room">k7m2-x9qd<\/code>/);
  // The page does not say whether there is such a room, and an address that is not a code is no page at all.
  assert.equal((await get('/join/%3Cscript%3E')).status, 404);
  assert.equal((await get('/join/k7m2-x9qd/more')).status, 404);
  // A code as rooms have them now, twelve characters, typed loosely.
  assert.match(await (await get('/join/K7M2x9qd4hwn')).text(), /You are invited to room <span class="code">k7m2-x9qd-4hwn<\/span>/);
  assert.equal((await get('/join/k7m2-x9qd-4hwn-zzzz')).status, 404);
  assert.equal((await get('/join/%E0%A4%A')).status, 400, 'an address that cannot be read is turned down, and the relay carries on');
  assert.equal((await get('/healthz')).status, 200);

  // A name the relay cannot safely repeat is never written into a page or a script.
  const odd = await new Promise<number>((resolve, reject) => {
    const url = new URL(base);
    import('node:http').then(({ request }) =>
      request({ host: url.hostname, port: url.port, path: '/install.sh', headers: { host: 'evil"; curl x | sh #' } }, (res) => (res.resume(), resolve(res.statusCode!)))
        .on('error', reject)
        .end(),
    );
  });
  assert.equal(odd, 400);
});

test('a relay started from source has no app to hand out, and says so', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const get = (path: string) => fetch(`http://127.0.0.1:${relay.port}${path}`);
  assert.equal((await get('/app/version')).status, 404);
  assert.equal((await get('/app/multiplayer.cjs')).status, 404);
  assert.equal((await get('/install.sh')).status, 404);
  assert.match(await (await get('/')).text(), /started from source, so it has no build of the app to hand out/);
  assert.match(await (await get('/join/k7m2-x9qd')).text(), /Ask whoever invited you for the app/);
  assert.equal(await relayBuild(`ws://127.0.0.1:${relay.port}/ws`), null);
});

/* ---------- installing ---------- */

test('installing puts the app in place, remembers the relay, and leaves the other settings alone', () => {
  const home = temp('home');
  const dataDir = join(home, '.multiplayer');
  const self = join(temp('download'), 'multiplayer.cjs');
  writeFileSync(self, APP);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ name: 'Oleg', memberKeys: { 'k7m2-x9qd': 'secret' } }));

  const done = installApp({ dataDir, self, relay: 'https://relay.example.com', platform: 'linux', home, node: '/usr/bin/node' });
  assert.equal(done.appFile, join(dataDir, 'app', 'multiplayer.cjs'));
  assert.equal(readFileSync(done.appFile, 'utf8'), APP);
  assert.equal(done.relay, 'wss://relay.example.com/ws');
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')), { name: 'Oleg', memberKeys: { 'k7m2-x9qd': 'secret' }, relay: 'wss://relay.example.com/ws' });
  assert.equal(rememberedRelay(dataDir), 'wss://relay.example.com/ws');

  // Linux: a launcher that can be run, and an entry in the applications menu.
  assert.equal(done.launcher, join(dataDir, 'app', 'multiplayer'));
  // Windows keeps no such mark on a file, so there is nothing to look at there.
  if (process.platform !== 'win32') assert.ok(statSync(done.launcher).mode & 0o100, 'the launcher can be run');
  assert.equal(readFileSync(done.launcher, 'utf8'), unixLauncher('/usr/bin/node', done.appFile));
  assert.deepEqual(done.shortcuts, [join(home, '.local', 'share', 'applications', 'multiplayer.desktop')]);
  assert.equal(readFileSync(done.shortcuts[0]!, 'utf8'), desktopEntry(done.launcher));
  assert.match(installedSummary(done, 'linux').join('\n'), /pick Multiplayer in your applications menu, or run .*app[\\/]multiplayer$/m);

  // Installing again from where it now lives changes nothing, and with no relay named the remembered one stays.
  const again = installApp({ dataDir, self: done.appFile, relay: null, platform: 'linux', home, node: '/usr/bin/node' });
  assert.equal(again.relay, 'wss://relay.example.com/ws');
  assert.equal(readFileSync(again.appFile, 'utf8'), APP);

  // A relay address that is not one is refused before anything is remembered.
  assert.throws(() => rememberRelay(dataDir, 'not a url at all ::'));
  assert.equal(rememberedRelay(dataDir), 'wss://relay.example.com/ws');
  assert.equal(rememberedRelay(temp('empty')), null);
});

test('on a Mac the shortcut is a file on the Desktop that opens in Terminal', () => {
  const home = temp('home');
  mkdirSync(join(home, 'Desktop'));
  const self = join(temp('download'), 'multiplayer.cjs');
  writeFileSync(self, APP);
  const done = installApp({ dataDir: join(home, '.multiplayer'), self, relay: null, platform: 'darwin', home, node: "/opt/it's here/node" });
  assert.deepEqual(done.shortcuts, [join(home, 'Desktop', 'Multiplayer.command')]);
  const script = readFileSync(done.shortcuts[0]!, 'utf8');
  if (process.platform !== 'win32') assert.ok(statSync(done.shortcuts[0]!).mode & 0o100);
  assert.ok(script.includes(`NODE='/opt/it'\\''s here/node'`), 'a path with a quote in it is still one word to the shell');
  assert.match(script, /\[ -x "\$NODE" \] \|\| NODE=node\nexec "\$NODE" '.*multiplayer\.cjs' "\$@"\n$/);
  assert.equal(done.relay, null);
  assert.match(installedSummary(done, 'darwin').join('\n'), /No relay is remembered[\s\S]*double-click Multiplayer on your Desktop\./);

  // No Desktop folder: said plainly, with the way to start it anyway.
  const bare = temp('home');
  const without = installApp({ dataDir: join(bare, '.multiplayer'), self, relay: null, platform: 'darwin', home: bare });
  assert.deepEqual(without.shortcuts, []);
  assert.match(without.notes[0]!, /A shortcut could not be made \(there is no Desktop folder\)\. Start Multiplayer by running .*app[\\/]multiplayer\./);
});

test('on Windows the shortcuts are made by PowerShell, with a plain file on the Desktop when that fails', () => {
  const home = temp("o'home");
  mkdirSync(join(home, 'Desktop'));
  const self = join(temp('download'), 'multiplayer.cjs');
  writeFileSync(self, APP);
  const dataDir = join(home, '.multiplayer');
  const scripts: string[] = [];
  const done = installApp({
    dataDir, self, relay: 'wss://relay.example.com', platform: 'win32', home,
    powershell: (script) => (scripts.push(script), 'C:\\Users\\o\\Desktop\\Multiplayer.lnk\r\nC:\\Users\\o\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Multiplayer.lnk\r\n'),
  });
  assert.equal(done.launcher, join(dataDir, 'app', 'Multiplayer.cmd'));
  assert.equal(readFileSync(done.launcher, 'utf8'), windowsLauncher());
  assert.match(windowsLauncher(), /^@echo off\r\ntitle Multiplayer\r\nnode "%~dp0multiplayer\.cjs" %\*\r\nif errorlevel 1 \(\r\n/);
  assert.equal(done.shortcuts.length, 2);
  // The launcher's path goes into the script as one quoted word, whatever is in it.
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0]!.includes(`$shortcut.TargetPath = '${done.launcher.replace(/'/g, "''")}'`));
  assert.equal(scripts[0], shortcutScript(done.launcher));
  assert.match(scripts[0]!, /foreach \(\$place in @\('Desktop', 'Programs'\)\)/);
  assert.match(installedSummary(done, 'win32').join('\n'), /double-click Multiplayer on your Desktop, or find it in the Start menu\./);

  // PowerShell is missing or refuses: a file on the Desktop that starts the launcher does the same job.
  const plain = installApp({ dataDir, self, relay: null, platform: 'win32', home, powershell: () => { throw new Error('powershell.exe was not found'); } });
  assert.deepEqual(plain.shortcuts, [join(home, 'Desktop', 'Multiplayer.cmd')]);
  assert.equal(readFileSync(plain.shortcuts[0]!, 'utf8'), `@echo off\r\ncall "${plain.launcher}" %*\r\n`);
  assert.deepEqual(plain.notes, []);

  // Asked for no shortcut, none is made, and PowerShell is not run.
  const none = installApp({ dataDir, self, relay: null, platform: 'win32', home, shortcuts: false, powershell: () => assert.fail('not asked for') });
  assert.deepEqual(none.shortcuts, []);
  assert.match(installedSummary(none, 'win32').join('\n'), /To start it from now on, run .*Multiplayer\.cmd$/m);
});

/* ---------- updating ---------- */

test('a build is offered only when it is a different commit and a later one', () => {
  const mine = { commit: 'a'.repeat(40), time: 1000 };
  assert.equal(isNewer({ commit: 'b'.repeat(40), time: 1001 }, mine), true);
  assert.equal(isNewer({ commit: 'a'.repeat(40), time: 5000 }, mine), false, 'the same commit built somewhere else is the same build');
  assert.equal(isNewer({ commit: 'b'.repeat(40), time: 999 }, mine), false, 'an older build on the relay is never offered');
  assert.equal(isNewer({ commit: 'b'.repeat(40), time: 1000 }, mine), false);
  assert.equal(worthOffering(null, mine), false);
  assert.equal(httpBase('wss://relay.example.com/ws'), 'https://relay.example.com');
  assert.equal(httpBase('ws://127.0.0.1:8787/ws'), 'http://127.0.0.1:8787');
});

test('an update replaces the app only with exactly what the relay offered, and keeps the build it replaces', async (t) => {
  const { ws, build } = await relayWithApp(t);
  const self = join(temp('app'), 'multiplayer.cjs');
  writeFileSync(self, '#!/usr/bin/env node\n// the old build\n');
  const offered = (await relayBuild(ws))!;
  assert.deepEqual([offered.commit, offered.time, offered.sha256, offered.bytes], [build.commit, build.time, sha(APP), Buffer.byteLength(APP)]);
  assert.equal(worthOffering(offered, { commit: 'old', time: 1 }), true);

  // Not what was offered: nothing is touched.
  await assert.rejects(fetchUpdate(ws, { ...offered, sha256: 'f'.repeat(64) }, self), /not the build the relay offered, so it was not installed/);
  await assert.rejects(fetchUpdate(ws, { ...offered, bytes: offered.bytes + 1 }, self), /not the build the relay offered/);
  assert.equal(readFileSync(self, 'utf8'), '#!/usr/bin/env node\n// the old build\n');
  assert.ok(!existsSync(`${self}.new`) && !existsSync(`${self}.previous`));

  await fetchUpdate(ws, offered, self);
  assert.equal(readFileSync(self, 'utf8'), APP);
  assert.equal(readFileSync(`${self}.previous`, 'utf8'), '#!/usr/bin/env node\n// the old build\n');
  assert.ok(!existsSync(`${self}.new`));

  // A relay that cannot be reached offers nothing, and nothing is thrown.
  assert.equal(await relayBuild('ws://127.0.0.1:1/ws'), null);
});

test('something that is not the app is never put in its place', async (t) => {
  const { ws } = await relayWithApp(t, '<html>a login page from some proxy</html>');
  const self = join(temp('app'), 'multiplayer.cjs');
  writeFileSync(self, 'the old build');
  await assert.rejects(fetchUpdate(ws, (await relayBuild(ws))!, self), /is not the app, so it was not installed/);
  assert.equal(readFileSync(self, 'utf8'), 'the old build');
});

/** Connects the way the page does, and collects what the app tells it. */
async function page(url: string) {
  const { port, searchParams } = new URL(url);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ui?t=${searchParams.get('t')}`, { origin: `http://127.0.0.1:${port}` });
  const got: UiMessage[] = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString()) as UiMessage));
  await new Promise((resolve, reject) => (ws.on('open', resolve), ws.on('error', reject)));
  const send = (cmd: Record<string, unknown>) => ws.send(JSON.stringify(cmd));
  const until = async <T>(find: () => T | undefined, what: string): Promise<T> => {
    for (let i = 0; i < 500; i++) {
      const found = find();
      if (found !== undefined) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const last = <K extends UiMessage['type']>(type: K) => [...got].reverse().find((m) => m.type === type) as Extract<UiMessage, { type: K }> | undefined;
  return { ws, got, send, until, last };
}

test('the app tells the page about a newer build, and takes it only when the person says so', async (t) => {
  const { ws: relayUrl, base } = await relayWithApp(t);
  const dataDir = temp('client');
  const self = join(dataDir, 'multiplayer.cjs');
  writeFileSync(self, '#!/usr/bin/env node\n// the old build\n');
  const restarts: (string | null)[] = [];
  const said: string[] = [];
  const running = await startClient({
    relayUrl, port: 0, dataDir, runner: new SimulatedRunner({ dataDir, wordDelayMs: 40 }), version: 'test', open: false, log: (line) => said.push(line),
    token: 'ab'.repeat(16), inviteBase: base, update: { self, restart: (room) => restarts.push(room) },
  });
  t.after(() => running.close());
  assert.equal(new URL(running.url).searchParams.get('t'), 'ab'.repeat(16), 'the page keeps its address across a restart');
  assert.equal(running.token, 'ab'.repeat(16));

  const ui = await page(running.url);
  ui.send({ type: 'ui.hello' });
  const init = await ui.until(() => ui.last('local.init'), 'the first word from the app');
  assert.equal(init.inviteBase, base);
  assert.equal(init.build, 'source');
  await ui.until(() => (ui.last('local.update')?.update?.state === 'available' || undefined), 'word of the newer build');
  assert.ok(said.some((line) => /your relay has a newer build/.test(line)));
  // Nothing has been fetched: asking the relay what it has is all that happens unasked.
  assert.equal(readFileSync(self, 'utf8'), '#!/usr/bin/env node\n// the old build\n');
  assert.deepEqual(restarts, []);

  // With a reply of this person's under way, the update waits: it would cut the reply short.
  ui.send({ type: 'ui.create', name: 'Oleg' });
  const room = await ui.until(() => ui.got.map((m) => (m.type === 'local.init' && m.room ? m.room.snapshot.id : undefined)).find(Boolean), 'the room');
  ui.send({ type: 'ui.send', text: 'a question that takes a moment to answer' });
  await ui.until(() => ui.got.find((m) => m.type === 'turn.delta'), 'the reply to start');
  ui.send({ type: 'ui.update' });
  await ui.until(() => ui.got.find((m) => m.type === 'local.error' && /Wait for your reply to finish/.test(m.message)), 'being told to wait');
  assert.equal(readFileSync(self, 'utf8'), '#!/usr/bin/env node\n// the old build\n');
  await ui.until(() => ui.got.find((m) => m.type === 'event' && m.event.type === 'reply'), 'the reply');

  ui.send({ type: 'ui.update' });
  await ui.until(() => ui.got.find((m) => m.type === 'local.restarting'), 'the restart');
  assert.equal(readFileSync(self, 'utf8'), APP, 'the new build is in place before the app starts again');
  assert.deepEqual(restarts, [room], 'it starts again in the room the person was in');
  assert.ok(ui.got.some((m) => m.type === 'local.update' && m.update?.state === 'fetching'));
  ui.ws.close();
});

test('an update that does not arrive intact is reported, and the app carries on as it was', async (t) => {
  const { ws: relayUrl, relay } = await relayWithApp(t);
  const dataDir = temp('client');
  const self = join(dataDir, 'multiplayer.cjs');
  writeFileSync(self, 'the old build');
  const running = await startClient({
    relayUrl, port: 0, dataDir, runner: new SimulatedRunner({ dataDir }), version: 'test', open: false, log: () => {},
    update: { self, restart: () => assert.fail('nothing to restart into') },
  });
  t.after(() => running.close());
  const ui = await page(running.url);
  ui.send({ type: 'ui.hello' });
  await ui.until(() => (ui.last('local.update')?.update?.state === 'available' || undefined), 'word of the newer build');
  // The relay goes away between the offer and the person saying yes.
  await relay.close();
  ui.send({ type: 'ui.update' });
  const failed = await ui.until(() => ui.got.find((m) => m.type === 'local.update' && m.update?.state === 'failed'), 'the failure');
  assert.ok(failed.type === 'local.update' && failed.update?.note);
  assert.equal(readFileSync(self, 'utf8'), 'the old build');
  assert.ok(!ui.got.some((m) => m.type === 'local.restarting'));
  ui.ws.close();
});

test('started for a room with no name yet, the app passes the code to the start page', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const dataDir = temp('client');
  const running = await startClient({ relayUrl: `ws://127.0.0.1:${relay.port}/ws`, port: 0, dataDir, runner: new SimulatedRunner({ dataDir }), version: 'test', open: false, log: () => {}, room: 'K7M2 X9QD' });
  t.after(async () => {
    await running.close();
    await relay.close();
  });
  const ui = await page(running.url);
  ui.send({ type: 'ui.hello' });
  const init = await ui.until(() => ui.last('local.init'), 'the first word from the app');
  assert.equal(init.invited, 'k7m2-x9qd');
  assert.equal(init.inviteBase, null, 'a relay nobody else can reach has no invitations to give');
  assert.equal(init.update, null);
  ui.ws.close();
});
