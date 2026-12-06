import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocket } from 'ws';
import { isNewer } from '../src/build.ts';
import { startClient, type UiMessage } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { fetchUpdate, httpBase, relayBuild, worthOffering } from '../src/client/update.ts';
import { OLD_APP_FILE, OLD_DATA_FOLDER, OLD_ENV_PREFIX } from '../src/compat.ts';
import { DATA_FOLDER, NAMES, OLD_NAMES, defaultDataDir, desktopCmd, desktopEntry, desktopExec, installApp, installedSummary, rememberRelay, rememberedRelay, repointScript, shortcutScript, unixLauncher, windowsLauncher } from '../src/install.ts';
import { MOVED_FROM_FILE, moveInstall } from '../src/move.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { installCommand, unixInstaller, windowsInstaller } from '../src/relay/handout.ts';
import { startRelay } from '../src/relay/server.ts';

Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const APP = '#!/usr/bin/env node\n"use strict";\nconsole.log("a newer build of the app");\n';
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const temp = (name: string) => mkdtempSync(join(tmpdir(), `mp-${name}-`));

/** A relay that has a build of the app to hand out, as one started from the built file does. */
async function relayWithApp(t: { after(fn: () => unknown): void }, content: string | Buffer = APP, build = { commit: 'c'.repeat(40), time: 2_000_000_000 }) {
  const dir = temp('relay');
  const appFile = join(dir, NAMES.app);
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

  const file = await get('/app/co-op-mode.cjs');
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('cache-control'), 'no-store');
  assert.equal(file.headers.get('content-disposition'), 'attachment; filename="co-op-mode.cjs"');
  assert.equal(await file.text(), APP);
  // The same file at the address an app from before the rename fetches its update from.
  const old = await get(`/app/${OLD_APP_FILE}`);
  assert.equal(old.status, 200);
  assert.equal(await old.text(), APP);

  // What is handed out is what the relay started with, even if the file is changed under it afterwards.
  writeFileSync(appFile, 'something else');
  assert.equal(await (await get('/app/co-op-mode.cjs')).text(), APP);
  assert.equal(await (await get(`/app/${OLD_APP_FILE}`)).text(), APP);
  assert.equal(((await (await get('/app/version')).json()) as { sha256: string }).sha256, sha(APP));

  assert.equal(await (await get('/healthz')).text(), 'ok');
  assert.equal((await get('/nothing-here')).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${new URL((await get('/')).url).port}/app/version`, { method: 'POST' })).status, 404);
});

test('the install scripts carry the address the relay was reached at, and are the same for every room', async (t) => {
  const { get, base } = await relayWithApp(t);
  const windows = await (await get('/install.ps1')).text();
  assert.ok(windows.includes(`$base = '${base}'`));
  assert.ok(windows.includes("$room = ''"));
  assert.match(windows, /^# Installs Co-op Mode on Windows[\s\S]*\n& \{\n[\s\S]*\n\} @args\n$/, 'everything runs inside one block, so the person\'s PowerShell session is left as it was');
  assert.match(windows, /needs Node\.js, and it is not installed/);
  assert.match(windows, /Invoke-WebRequest -UseBasicParsing -Uri "\$base\/app\/co-op-mode\.cjs" -OutFile "\$file\.download"\n  Copy-Item -Force "\$file\.download" \$file\n/);
  assert.ok(windows.includes("$dir = Join-Path (Join-Path $userDir '.co-op-mode') 'app'\n  $file = Join-Path $dir 'co-op-mode.cjs'\n"), 'it installs into the new folder');
  assert.ok(windows.includes(`$file = Join-Path $dir '${OLD_APP_FILE}'`), 'or, while only an old install is there, into that, for the app to move');
  assert.match(windows, /\$installArgs = @\(\$file, 'install', '--relay', \$base\)/);
  const unix = await (await get('/install.sh')).text();
  assert.ok(unix.includes("room=''"));
  assert.match(unix, /exec node "\$file" install --relay "\$base" --room "\$room" \$also\n/);

  // The scripts hold no room: what a room's code would change is only what the person types after the command.
  for (const script of [windows, unix]) assert.doesNotMatch(script.replaceAll('k7m2-x9qd-4hwn', 'the example'), /[a-z0-9]{4}-[a-z0-9]{4}/, 'no code but the example in a comment');
  assert.equal(await (await get('/install.sh')).text(), unix, 'every request gets the same script');

  // The old form, install.sh?room=<code>, still writes the code in, for commands people copied before.
  // Behind a host's proxy the relay is told the address was https.
  const hosted = await (await get('/install.sh?room=K7M2%20X9QD', { 'x-forwarded-proto': 'https' })).text();
  assert.ok(hosted.includes(`base='${base.replace('http:', 'https:')}'`));
  assert.ok(hosted.includes("room='k7m2-x9qd'"), 'a code typed loosely is tidied up');
  assert.ok((await (await get('/install.ps1?room=k7m2x9qd4hwn')).text()).includes("$room = 'k7m2-x9qd-4hwn'"));

  // Anything that is not a room code is left out of the script altogether.
  for (const bad of ["x'; rm -rf ~; '", '$(whoami)', 'k7m2-x9qd-extra', '../../etc']) {
    for (const path of ['/install.sh', '/install.ps1']) {
      const script = await (await get(`${path}?room=${encodeURIComponent(bad)}`)).text();
      assert.ok(script.includes("room=''") || script.includes("$room = ''"), `"${bad}" is not written into ${path}`);
      assert.ok(!script.includes('whoami') && !script.includes('rm -rf'));
    }
  }
  assert.equal(unixInstaller('https://relay.example.com', '').split('\n')[0], '#!/bin/sh');
  assert.ok(windowsInstaller('https://relay.example.com', 'k7m2-x9qd').includes("$room = 'k7m2-x9qd'"));
});

/** Undoes what a page did to put text into an attribute. */
const fromAttribute = (text: string) => text.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The install commands on the invitation page, as its script makes them once it knows the room's code. */
async function invitationCommands(get: (path: string) => Promise<Response>, code: string) {
  const page = await (await get('/join')).text();
  const form = (id: string) => {
    const found = new RegExp(`<code id="${id}" data-plain="([^"]*)" data-room-form="([^"]*)">`).exec(page);
    assert.ok(found, `the invitation page has the ${id} command`);
    return fromAttribute(found[2]!).replace('{room}', code);
  };
  return { windows: form('windows'), unix: form('unix') };
}

/** A request as anything but a browser could send it, with the path exactly as given, "#" and all. */
const rawGet = (base: string, path: string) =>
  new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const url = new URL(base);
    request({ host: url.hostname, port: url.port, path }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (part) => (body += part)).on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    })
      .on('error', reject)
      .end();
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

  // The invitation page is the same for every room: the code is after the "#", which the relay never sees.
  const invitation = await get('/join');
  const invite = await invitation.text();
  assert.equal(invitation.status, 200);
  assert.equal(invitation.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(invitation.headers.get('content-security-policy'), policy, 'the same policy, and the same one script, as the page above');
  assert.equal(new RegExp('<script>([\\s\\S]*?)</script>').exec(invite)![1], new RegExp('<script>([\\s\\S]*?)</script>').exec(page)![1]);
  assert.match(invite, /<title>An invitation to Co-op Mode<\/title>/);
  assert.match(invite, /<noscript><p>The room's code is the part of this page's address after the <span class="code">#<\/span>\./);
  assert.match(invite, /<div id="incomplete" hidden>\n<p>This invitation link is incomplete\./);
  // Without the script, the plain commands; the script swaps in the form with the room's code.
  assert.ok(invite.includes(`<code id="windows" data-plain="irm '${base}/install.ps1' | iex" data-room-form="&amp; ([scriptblock]::Create((irm '${base}/install.ps1'))) '{room}'">irm '${base}/install.ps1' | iex</code>`));
  assert.ok(invite.includes(`<code id="unix" data-plain="curl -fsSL '${base}/install.sh' | sh" data-room-form="curl -fsSL '${base}/install.sh' | sh -s -- {room}">curl -fsSL '${base}/install.sh' | sh</code>`));
  assert.deepEqual(await invitationCommands(get, 'k7m2-x9qd-4hwn'), {
    windows: `& ([scriptblock]::Create((irm '${base}/install.ps1'))) 'k7m2-x9qd-4hwn'`,
    unix: `curl -fsSL '${base}/install.sh' | sh -s -- k7m2-x9qd-4hwn`,
  });
  assert.equal(installCommand.windows(base, 'k7m2-x9qd'), `& ([scriptblock]::Create((irm '${base}/install.ps1'))) 'k7m2-x9qd'`);
  assert.doesNotMatch(invite, /k7m2|x9qd|4hwn/, 'the page holds no room code at all');
  // Whatever is after the "#" (a browser never sends it, but something else might), the page is the same, byte for byte.
  for (const path of ['/join#k7m2-x9qd-4hwn', '/join#k7m2-x9qd', '/join#nonsense', '/join?']) {
    const raw = await rawGet(base, path);
    assert.equal(raw.status, 200, path);
    assert.equal(raw.body, invite, `${path} gets the same page`);
  }

  // The old form of an invitation, /join/<code>, is sent on to the new one, so links already sent still work.
  const old = await get('/join/K7M2X9QD', {});
  assert.equal(old.url, `${base}/join`, 'fetch follows the redirect, and drops the "#" as a browser would before asking');
  for (const [path, code] of [['/join/K7M2X9QD', 'k7m2-x9qd'], ['/join/K7M2x9qd4hwn', 'k7m2-x9qd-4hwn'], ['/join/k7m2%20x9qd', 'k7m2-x9qd']]) {
    const moved = await fetch(`${base}${path}`, { redirect: 'manual' });
    assert.equal(moved.status, 302, path);
    assert.equal(moved.headers.get('location'), `/join#${code}`, `${path} is sent on with the code tidied`);
    assert.equal(moved.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(moved.headers.get('cache-control'), 'no-store');
  }
  // The page does not say whether there is such a room, and an address that is not a code is no page at all.
  assert.equal((await get('/join/%3Cscript%3E')).status, 404);
  assert.equal((await get('/join/k7m2-x9qd/more')).status, 404);
  assert.equal((await get('/join/k7m2-x9qd-4hwn-zzzz')).status, 404);
  assert.equal((await get('/join/k7m2-x9q')).status, 404);
  assert.equal((await get('/join/')).status, 404);
  assert.equal((await get('/join/%E0%A4%A')).status, 400, 'an address that cannot be read is turned down, and the relay carries on');
  assert.equal((await get('/healthz')).status, 200);

  // A name the relay cannot safely repeat is never written into a page or a script.
  const odd = await new Promise<number>((resolve, reject) => {
    const url = new URL(base);
    request({ host: url.hostname, port: url.port, path: '/install.sh', headers: { host: 'evil"; curl x | sh #' } }, (res) => (res.resume(), resolve(res.statusCode!)))
      .on('error', reject)
      .end();
  });
  assert.equal(odd, 400);
});

test('a relay started from source has no app to hand out, and says so', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => relay.close());
  const get = (path: string) => fetch(`http://127.0.0.1:${relay.port}${path}`);
  assert.equal((await get('/app/version')).status, 404);
  assert.equal((await get('/app/co-op-mode.cjs')).status, 404);
  assert.equal((await get(`/app/${OLD_APP_FILE}`)).status, 404);
  assert.equal((await get('/install.sh')).status, 404);
  assert.match(await (await get('/')).text(), /started from source, so it has no build of the app to hand out/);
  assert.match(await (await get('/join')).text(), /Ask whoever invited you for the app/);
  assert.equal((await fetch(`http://127.0.0.1:${relay.port}/join/k7m2-x9qd`, { redirect: 'manual' })).headers.get('location'), '/join#k7m2-x9qd');
  assert.equal(await relayBuild(`ws://127.0.0.1:${relay.port}/ws`), null);
});

/* ---------- the install scripts, run for real ---------- */

const BUILT = fileURLToPath(new URL('../dist/co-op-mode.cjs', import.meta.url));

/** Runs a program to the end and gives back everything it printed. It is stopped if it takes too long. */
function run(program: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, ms = 120_000) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(program, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (part) => (output += part));
    child.stderr.setEncoding('utf8').on('data', (part) => (output += part));
    const timer = setTimeout(() => child.kill(), ms);
    child.on('error', (err) => (clearTimeout(timer), reject(err)));
    child.on('close', (code) => (clearTimeout(timer), resolve({ code, output })));
  });
}

/** What every run of an install script installed in a home folder of the test's own. */
function assertInstalled(home: string, relayWs: string, said: string) {
  const app = join(home, '.co-op-mode', 'app');
  assert.ok(existsSync(join(app, 'co-op-mode.cjs')), `the app was installed in the test's home folder. The script said:\n${said}`);
  assert.ok(readFileSync(join(app, 'co-op-mode.cjs')).equals(readFileSync(BUILT)), 'it is the build the relay handed out');
  assert.deepEqual(readdirSync(app).filter((name) => name.endsWith('.download')), [], 'no half-finished download is left');
  assert.equal(rememberedRelay(join(home, '.co-op-mode')), relayWs, 'the relay is remembered');
  assert.ok(!existsSync(join(home, OLD_DATA_FOLDER)), 'and nothing is under the old name');
}

const roomLine = (code: string) => `start Co-op Mode and enter ${code} under "Someone gave you a code"`;

// The script ends by running the app's own install step. CO_OP_MODE_NO_START stops it before the app is
// started, so no browser opens and nothing is left running; the install step then says the room's code
// instead, which is how this test sees that the code arrived.
test(
  'the install script for macOS and Linux takes the room code from the command line, and hands it to the app',
  { skip: process.platform === 'win32' ? 'Windows has its own test below' : !existsSync(BUILT) ? 'needs the built app: run npm run build' : false, timeout: 200_000 },
  async (t) => {
    const { get, base, ws } = await relayWithApp(t, readFileSync(BUILT));
    const home = temp('script-home');
    mkdirSync(join(home, 'Desktop'));
    // Only what the script and the app need, and nothing of the real home folder. No proxy is named, so the
    // downloads go straight to the relay on this computer.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      TMPDIR: home,
      LANG: 'C',
      CO_OP_MODE_NO_START: '1',
    };
    const sh = (command: string) => run('sh', ['-c', command], env, home);

    // Exactly the command the invitation page shows, with the code where the page's script puts it.
    const { unix } = await invitationCommands(get, 'k7m2-x9qd-4hwn');
    assert.equal(unix, `curl -fsSL '${base}/install.sh' | sh -s -- k7m2-x9qd-4hwn`);
    const invited = await sh(unix);
    assert.equal(invited.code, 0, invited.output);
    assert.ok(invited.output.includes(`Installing Co-op Mode from ${base}`), invited.output);
    assert.ok(invited.output.includes(roomLine('k7m2-x9qd-4hwn')), `the room's code reached the app's install step. The script said:\n${invited.output}`);
    assertInstalled(home, ws, invited.output);
    const shortcut = process.platform === 'darwin' ? join(home, 'Desktop', 'Co-op Mode.command') : join(home, '.local', 'share', 'applications', 'co-op-mode.desktop');
    assert.ok(existsSync(shortcut), `the shortcut was made in the test's home folder. The script said:\n${invited.output}`);
    assert.ok(existsSync(join(home, '.co-op-mode', 'app', 'co-op-mode')), 'and the launcher');

    // A code typed loosely is tidied; anything that is not a code is left out, and the person is told.
    const loose = await sh(`curl -fsSL '${base}/install.sh' | sh -s -- 'K7M2 X9QD'`);
    assert.equal(loose.code, 0, loose.output);
    assert.ok(loose.output.includes(roomLine('k7m2-x9qd')), loose.output);
    for (const bad of ["'x; touch pwned'", "'$(touch pwned)'", 'k7m2-x9qd-4hwn-zzzz', "''"]) {
      const refused = await sh(`curl -fsSL '${base}/install.sh' | sh -s -- ${bad}`);
      assert.equal(refused.code, 0, refused.output);
      assert.match(refused.output, /is not a room code, so it was left out/, `${bad}: ${refused.output}`);
      assert.ok(!refused.output.includes('under "Someone gave you a code"'), `${bad} reached the app: ${refused.output}`);
    }
    assert.ok(!existsSync(join(home, 'pwned')));

    // The plain install, with no room; and the old form of the address, which still writes the code in.
    const plain = await sh(`curl -fsSL '${base}/install.sh' | sh`);
    assert.equal(plain.code, 0, plain.output);
    assert.ok(!plain.output.includes('Someone gave you a code') && !plain.output.includes('not a room code'), plain.output);
    const old = await sh(`curl -fsSL '${base}/install.sh?room=k7m2-x9qd' | sh`);
    assert.equal(old.code, 0, old.output);
    assert.ok(old.output.includes(roomLine('k7m2-x9qd')), old.output);
    assertInstalled(home, ws, old.output);

    // Over an install from before the rename, the install moves it first, with the seats in rooms, rather than
    // making a second, empty one. The setting is given here under its old name, which is still read.
    const oldHome = temp('script-old-home');
    const was = oldInstall(oldHome, process.platform);
    const { [`CO_OP_MODE_NO_START`]: _, ...rest } = env;
    const moved = await run('sh', ['-c', `curl -fsSL '${base}/install.sh' | sh`], { ...rest, HOME: oldHome, TMPDIR: oldHome, [`${OLD_ENV_PREFIX}NO_START`]: '1' }, oldHome);
    assert.equal(moved.code, 0, moved.output);
    assert.ok(moved.output.includes(`Co-op Mode moved its folder from ${was.old} to ${join(oldHome, DATA_FOLDER)}, with your settings and rooms.`), moved.output);
    assert.ok(!moved.output.includes('Someone gave you a code'), `the app was not started, so the old name of the setting was read:\n${moved.output}`);
    assertInstalled(oldHome, ws, moved.output);
    const settings = JSON.parse(readFileSync(join(oldHome, DATA_FOLDER, 'config.json'), 'utf8')) as { memberKeys: Record<string, string> };
    assert.deepEqual(settings.memberKeys, { 'k7m2-x9qd-4hwn': 'a-seat-in-a-room' }, 'the seat came along');
    assert.ok(existsSync(join(oldHome, DATA_FOLDER, 'rooms', 'k7m2-x9qd-4hwn', 'repo.git', 'HEAD')), "and the room's folder");
    assert.ok(!existsSync(was.shortcut), 'the old shortcut is gone');
    assert.ok(existsSync(join(oldHome, DATA_FOLDER, 'app', NAMES.unixLauncher)), 'the new launcher is there');
    assert.ok(!existsSync(join(oldHome, DATA_FOLDER, 'app', OLD_NAMES.unixLauncher)), 'the old one is not');
  },
);

/** Whether a program can be started by name. */
function canRun(program: string, args: string[]): boolean {
  try {
    execFileSync(program, args, { stdio: 'ignore', timeout: 60_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

// The same on Windows, in Windows PowerShell 5.1 (what a fresh Windows has) and in PowerShell 7 when it is
// there. The Desktop and the Start menu are found from the registry, not from USERPROFILE, so this run also
// sets CO_OP_MODE_NO_SHORTCUT: otherwise it would put shortcuts on the real Desktop of whoever runs the tests.
test(
  'the install script for Windows takes the room code from the command line, hands it to the app, and leaves nothing behind',
  { skip: process.platform !== 'win32' ? 'only on Windows' : !existsSync(BUILT) ? 'needs the built app: run npm run build' : false, timeout: 600_000 },
  async (t) => {
    const { get, base, ws } = await relayWithApp(t, readFileSync(BUILT));
    const shells = ['powershell.exe', ...(canRun('pwsh', ['-NoProfile', '-Command', 'exit 0']) ? ['pwsh'] : [])];
    const { windows } = await invitationCommands(get, 'k7m2-x9qd-4hwn');
    assert.equal(windows, `& ([scriptblock]::Create((irm '${base}/install.ps1'))) 'k7m2-x9qd-4hwn'`);

    for (const shell of shells) {
      const home = temp(`ps-home-${shell.replace(/\W/g, '')}`);
      for (const dir of ['Desktop', join('AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs'), join('AppData', 'Local')]) mkdirSync(join(home, dir), { recursive: true });
      // Windows needs most of its environment to start PowerShell at all, so it is kept, with every folder the
      // script or the app reads pointed at the test's own. PSModulePath is dropped: one that PowerShell 7 set
      // for itself makes Windows PowerShell load the wrong modules, and each finds its own without it.
      const mine: Record<string, string> = {
        USERPROFILE: home,
        HOME: home,
        HOMEDRIVE: home.slice(0, 2),
        HOMEPATH: home.slice(2),
        APPDATA: join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(home, 'AppData', 'Local'),
        TEMP: join(home, 'AppData', 'Local'),
        TMP: join(home, 'AppData', 'Local'),
        CO_OP_MODE_NO_START: '1',
        CO_OP_MODE_NO_SHORTCUT: '1',
        NO_PROXY: '127.0.0.1,localhost',
      };
      const dropped = new Set([...Object.keys(mine), 'PSMODULEPATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].map((key) => key.toUpperCase()));
      const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !dropped.has(key.toUpperCase()))), ...mine };

      // Each command runs in one PowerShell, followed by a line that says whether the script left a variable
      // behind in it, and what the app's install step exited with.
      const powershell = async (command: string) => {
        const script = `${command}\n$appExit = $LASTEXITCODE\nWrite-Output "LEFT BEHIND: room=$(Test-Path variable:room) base=$(Test-Path variable:base) installArgs=$(Test-Path variable:installArgs) env=$(Test-Path env:CO_OP_MODE_ROOM)"\nWrite-Output "APP EXIT: $appExit"\n`;
        const encoded = Buffer.from(script, 'utf16le').toString('base64');
        const done = await run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], env, home, 240_000);
        const said = `${shell} ran:\n${command}\nand said:\n${done.output}`;
        assert.equal(done.code, 0, said);
        assert.ok(done.output.includes('LEFT BEHIND: room=False base=False installArgs=False env=False'), `nothing is left in the PowerShell session. ${said}`);
        assert.ok(done.output.includes('APP EXIT: 0'), `the app's install step finished. ${said}`);
        return { output: done.output, said };
      };

      const invited = await powershell(windows);
      assert.ok(invited.output.includes(`Installing Co-op Mode from ${base}`), invited.said);
      assert.ok(invited.output.includes(roomLine('k7m2-x9qd-4hwn')), `the room's code reached the app's install step. ${invited.said}`);
      assertInstalled(home, ws, invited.said);
      assert.ok(existsSync(join(home, '.co-op-mode', 'app', 'Co-op Mode.cmd')), `the launcher was made. ${invited.said}`);

      const loose = await powershell(`& ([scriptblock]::Create((irm '${base}/install.ps1'))) 'K7M2 X9QD'`);
      assert.ok(loose.output.includes(roomLine('k7m2-x9qd')), loose.said);
      for (const bad of ["'x; New-Item pwned'", "'$(New-Item pwned)'", "'k7m2-x9qd-4hwn-zzzz'", "''"]) {
        const refused = await powershell(`& ([scriptblock]::Create((irm '${base}/install.ps1'))) ${bad}`);
        assert.match(refused.output, /is not a room code, so it was left out/, refused.said);
        assert.ok(!refused.output.includes('under "Someone gave you a code"'), `${bad} reached the app. ${refused.said}`);
      }
      assert.ok(!existsSync(join(home, 'pwned')));

      // The plain install, with no room, and then the old form of the address, which still writes the code in.
      const plain = await powershell(`irm '${base}/install.ps1' | iex`);
      assert.ok(!plain.output.includes('Someone gave you a code') && !plain.output.includes('not a room code'), plain.said);
      const old = await powershell(`irm '${base}/install.ps1?room=k7m2-x9qd' | iex`);
      assert.ok(old.output.includes(roomLine('k7m2-x9qd')), old.said);
      assertInstalled(home, ws, old.said);

      // Over an install from before the rename, the install moves it first, with the seats in rooms, rather than
      // making a second, empty one. No shortcuts are made or removed: CO_OP_MODE_NO_SHORTCUT is set, as above.
      const oldHome = temp(`ps-old-home-${shell.replace(/\W/g, '')}`);
      const was = oldInstall(oldHome, 'win32');
      const forOld = { ...env, USERPROFILE: oldHome, HOME: oldHome, HOMEDRIVE: oldHome.slice(0, 2), HOMEPATH: oldHome.slice(2) };
      const script = `irm '${base}/install.ps1' | iex\nWrite-Output "APP EXIT: $LASTEXITCODE"\n`;
      const moved = await run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], forOld, oldHome, 240_000);
      const said = `${shell} said:\n${moved.output}`;
      assert.equal(moved.code, 0, said);
      assert.ok(moved.output.includes('APP EXIT: 0'), said);
      assert.ok(moved.output.includes(`Co-op Mode moved its folder from ${was.old} to ${join(oldHome, DATA_FOLDER)}, with your settings and rooms.`), said);
      assertInstalled(oldHome, ws, said);
      const settings = JSON.parse(readFileSync(join(oldHome, DATA_FOLDER, 'config.json'), 'utf8')) as { memberKeys: Record<string, string> };
      assert.deepEqual(settings.memberKeys, { 'k7m2-x9qd-4hwn': 'a-seat-in-a-room' }, `the seat came along. ${said}`);
      assert.ok(existsSync(join(oldHome, DATA_FOLDER, 'rooms', 'k7m2-x9qd-4hwn', 'repo.git', 'HEAD')), `and the room's folder. ${said}`);
      assert.ok(existsSync(join(oldHome, DATA_FOLDER, 'app', NAMES.windowsLauncher)), `the new launcher is there. ${said}`);
      assert.ok(!existsSync(join(oldHome, DATA_FOLDER, 'app', OLD_NAMES.windowsLauncher)), `the old one is not. ${said}`);
      assert.ok(!existsSync(was.shortcut), `the plain Desktop file the old install made is gone. ${said}`);
    }
  },
);

/* ---------- installing ---------- */

test('installing puts the app in place, remembers the relay, and leaves the other settings alone', () => {
  const home = temp('home');
  const dataDir = join(home, '.co-op-mode');
  const self = join(temp('download'), 'co-op-mode.cjs');
  writeFileSync(self, APP);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ name: 'Oleg', memberKeys: { 'k7m2-x9qd': 'secret' } }));

  const done = installApp({ dataDir, self, relay: 'https://relay.example.com', platform: 'linux', home, node: '/usr/bin/node' });
  assert.equal(done.appFile, join(dataDir, 'app', 'co-op-mode.cjs'));
  assert.equal(readFileSync(done.appFile, 'utf8'), APP);
  assert.equal(done.relay, 'wss://relay.example.com/ws');
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')), { name: 'Oleg', memberKeys: { 'k7m2-x9qd': 'secret' }, relay: 'wss://relay.example.com/ws' });
  assert.equal(rememberedRelay(dataDir), 'wss://relay.example.com/ws');

  // Linux: a launcher that can be run, and an entry in the applications menu.
  assert.equal(done.launcher, join(dataDir, 'app', 'co-op-mode'));
  // Windows keeps no such mark on a file, so there is nothing to look at there.
  if (process.platform !== 'win32') assert.ok(statSync(done.launcher).mode & 0o100, 'the launcher can be run');
  assert.equal(readFileSync(done.launcher, 'utf8'), unixLauncher('/usr/bin/node', done.appFile));
  assert.match(readFileSync(done.launcher, 'utf8'), /^# Starts Co-op Mode\. Made by "co-op-mode install"\.$/m);
  assert.deepEqual(done.shortcuts, [join(home, '.local', 'share', 'applications', 'co-op-mode.desktop')]);
  assert.equal(readFileSync(done.shortcuts[0]!, 'utf8'), desktopEntry(done.launcher));
  assert.match(desktopEntry(done.launcher), /^Name=Co-op Mode$/m);
  assert.match(installedSummary(done, 'linux').join('\n'), /pick Co-op Mode in your applications menu, or run .*app[\\/]co-op-mode$/m);

  // Installing again from where it now lives changes nothing, and with no relay named the remembered one stays.
  const again = installApp({ dataDir, self: done.appFile, relay: null, platform: 'linux', home, node: '/usr/bin/node' });
  assert.equal(again.relay, 'wss://relay.example.com/ws');
  assert.equal(readFileSync(again.appFile, 'utf8'), APP);

  // A relay address that is not one is refused before anything is remembered.
  assert.throws(() => rememberRelay(dataDir, 'not a url at all ::'));
  assert.equal(rememberedRelay(dataDir), 'wss://relay.example.com/ws');
  assert.equal(rememberedRelay(temp('empty')), null);
});

test('the folder of an install from before the rename, used where it is, keeps its old names', () => {
  const home = temp('home');
  const dataDir = join(home, OLD_DATA_FOLDER);
  const self = join(temp('download'), NAMES.app);
  writeFileSync(self, APP);
  const done = installApp({ dataDir, self, relay: null, platform: 'linux', home, node: '/usr/bin/node' });
  // So its own shortcut, which starts the old launcher, still starts this build, and the next start moves it.
  assert.equal(done.appFile, join(dataDir, 'app', OLD_APP_FILE));
  assert.equal(done.launcher, join(dataDir, 'app', OLD_NAMES.unixLauncher));
  assert.deepEqual(done.shortcuts, [join(home, '.local', 'share', 'applications', OLD_NAMES.linux)]);
  assert.ok(!existsSync(join(home, DATA_FOLDER)), 'nothing is made in the new folder');
});

test('on a Mac the shortcut is a file on the Desktop that opens in Terminal', () => {
  const home = temp('home');
  mkdirSync(join(home, 'Desktop'));
  const self = join(temp('download'), 'co-op-mode.cjs');
  writeFileSync(self, APP);
  const done = installApp({ dataDir: join(home, '.co-op-mode'), self, relay: null, platform: 'darwin', home, node: "/opt/it's here/node" });
  assert.deepEqual(done.shortcuts, [join(home, 'Desktop', 'Co-op Mode.command')]);
  const script = readFileSync(done.shortcuts[0]!, 'utf8');
  if (process.platform !== 'win32') assert.ok(statSync(done.shortcuts[0]!).mode & 0o100);
  assert.ok(script.includes(`NODE='/opt/it'\\''s here/node'`), 'a path with a quote in it is still one word to the shell');
  assert.match(script, /\[ -x "\$NODE" \] \|\| NODE=node\nexec "\$NODE" '.*co-op-mode\.cjs' "\$@"\n$/);
  assert.equal(done.relay, null);
  assert.match(installedSummary(done, 'darwin').join('\n'), /No relay is remembered[\s\S]*double-click the Co-op Mode shortcut on your Desktop\./);

  // No Desktop folder: said plainly, with the way to start it anyway.
  const bare = temp('home');
  const without = installApp({ dataDir: join(bare, '.co-op-mode'), self, relay: null, platform: 'darwin', home: bare });
  assert.deepEqual(without.shortcuts, []);
  assert.match(without.notes[0]!, /A shortcut could not be made \(there is no Desktop folder\)\. Start Co-op Mode by running .*app[\\/]co-op-mode\./);
});

test('on Windows the shortcuts are made by PowerShell, with a plain file on the Desktop when that fails', () => {
  const home = temp("o'home");
  mkdirSync(join(home, 'Desktop'));
  const self = join(temp('download'), 'co-op-mode.cjs');
  writeFileSync(self, APP);
  const dataDir = join(home, '.co-op-mode');
  const scripts: string[] = [];
  const done = installApp({
    dataDir, self, relay: 'wss://relay.example.com', platform: 'win32', home,
    powershell: (script) => (scripts.push(script), 'C:\\Users\\o\\Desktop\\Co-op Mode.lnk\r\nC:\\Users\\o\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Co-op Mode.lnk\r\n'),
  });
  assert.equal(done.launcher, join(dataDir, 'app', 'Co-op Mode.cmd'));
  assert.equal(readFileSync(done.launcher, 'utf8'), windowsLauncher());
  assert.match(windowsLauncher(), /^@echo off\r\ntitle Co-op Mode\r\nnode "%~dp0co-op-mode\.cjs" %\*\r\nif errorlevel 1 \(\r\n/);
  assert.equal(done.shortcuts.length, 2);
  // The launcher's path goes into the script as one quoted word, whatever is in it.
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0]!.includes(`$shortcut.TargetPath = '${done.launcher.replace(/'/g, "''")}'`));
  // The shortcut starts the app in the home folder, so that no window holds the app's own folder.
  assert.ok(scripts[0]!.includes(`$shortcut.WorkingDirectory = '${home.replace(/'/g, "''")}'`));
  assert.ok(scripts[0]!.includes("$link = Join-Path $dir 'Co-op Mode.lnk'"));
  assert.equal(scripts[0], shortcutScript(done.launcher, { home }));
  assert.doesNotMatch(scripts[0]!, /Remove-Item/, 'nothing is removed when no install has moved');
  assert.match(scripts[0]!, /foreach \(\$place in @\('Desktop', 'Programs'\)\)/);
  assert.match(installedSummary(done, 'win32').join('\n'), /double-click the Co-op Mode shortcut on your Desktop, or find it in the Start menu\./);

  // PowerShell is missing or refuses: a file on the Desktop that starts the launcher does the same job.
  const plain = installApp({ dataDir, self, relay: null, platform: 'win32', home, powershell: () => { throw new Error('powershell.exe was not found'); } });
  assert.deepEqual(plain.shortcuts, [join(home, 'Desktop', 'Co-op Mode.cmd')]);
  assert.equal(readFileSync(plain.shortcuts[0]!, 'utf8'), `@echo off\r\ncall "${plain.launcher}" %*\r\n`);
  assert.deepEqual(plain.notes, []);

  // Asked for no shortcut, none is made, and PowerShell is not run.
  const none = installApp({ dataDir, self, relay: null, platform: 'win32', home, shortcuts: false, powershell: () => assert.fail('not asked for') });
  assert.deepEqual(none.shortcuts, []);
  // The launcher's name has a space in it, so the path is given in quotes, ready to paste.
  assert.match(installedSummary(none, 'win32').join('\n'), /To start it from now on, run ".*Co-op Mode\.cmd"$/m);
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
  const self = join(temp('app'), NAMES.app);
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
  const self = join(temp('app'), NAMES.app);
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
  const self = join(dataDir, NAMES.app);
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
  const self = join(dataDir, NAMES.app);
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

/* ---------- moving an install from before the rename ---------- */

const OLD_BUILD = '#!/usr/bin/env node\n// the build an install from before the rename had\n';
const SETTINGS = `${JSON.stringify({ name: 'Oleg', relay: 'wss://relay.example.com/ws', memberKeys: { 'k7m2-x9qd-4hwn': 'a-seat-in-a-room' } }, null, 2)}`;

/** An install as the app made it before the rename, in a home folder of the test's own, with a seat in a room. */
function oldInstall(home: string, platform: NodeJS.Platform) {
  const old = join(home, OLD_DATA_FOLDER);
  const app = join(old, 'app');
  mkdirSync(join(old, 'rooms', 'k7m2-x9qd-4hwn', 'repo.git'), { recursive: true });
  writeFileSync(join(old, 'rooms', 'k7m2-x9qd-4hwn', 'repo.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(old, 'config.json'), SETTINGS, { mode: 0o600 });
  writeFileSync(join(app, OLD_APP_FILE), OLD_BUILD);
  writeFileSync(join(app, `${OLD_APP_FILE}.previous`), '// the build before that\n');
  const launcher = join(app, platform === 'win32' ? OLD_NAMES.windowsLauncher : OLD_NAMES.unixLauncher);
  writeFileSync(launcher, platform === 'win32' ? windowsLauncher(OLD_APP_FILE) : unixLauncher('/usr/bin/node', join(app, OLD_APP_FILE)));
  let shortcut: string;
  if (platform === 'win32') {
    mkdirSync(join(home, 'Desktop'), { recursive: true });
    shortcut = join(home, 'Desktop', OLD_NAMES.windowsDesktop);
    writeFileSync(shortcut, desktopCmd(launcher));
  } else if (platform === 'darwin') {
    mkdirSync(join(home, 'Desktop'), { recursive: true });
    shortcut = join(home, 'Desktop', OLD_NAMES.mac);
    writeFileSync(shortcut, unixLauncher('/usr/bin/node', join(app, OLD_APP_FILE)));
  } else {
    mkdirSync(join(home, '.local', 'share', 'applications'), { recursive: true });
    shortcut = join(home, '.local', 'share', 'applications', OLD_NAMES.linux);
    writeFileSync(shortcut, desktopEntry(launcher));
  }
  return { old, app, launcher, shortcut, fresh: join(home, DATA_FOLDER) };
}

/** Every file under a folder, with what is in it and when it was last written, to see that nothing changed. */
function snapshot(dir: string): Record<string, string> {
  const seen: Record<string, string> = {};
  const walk = (at: string, rel: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const info = statSync(path);
      if (info.isDirectory()) walk(path, join(rel, name));
      else seen[join(rel, name)] = `${sha(readFileSync(path))} ${info.mtimeMs} ${info.mode}`;
    }
  };
  if (existsSync(dir)) walk(dir, '');
  return seen;
}

for (const platform of ['linux', 'darwin', 'win32'] as const) {
  test(`an install from before the rename moves to the new folder with nothing lost, and moving again changes nothing (${platform})`, () => {
    const home = temp(`move-${platform}`);
    const was = oldInstall(home, platform);
    const scripts: string[] = [];
    const powershell = (script: string) => {
      scripts.push(script);
      return `removed: C:\\Users\\o\\Desktop\\${OLD_NAMES.windowsLink}\r\nC:\\Users\\o\\Desktop\\${NAMES.windowsLink}\r\n`;
    };
    const moved = moveInstall({ home, platform, node: '/usr/bin/node', powershell });
    assert.equal(moved.state, 'moved');
    const fresh = join(home, DATA_FOLDER);
    const app = join(fresh, 'app');
    assert.ok(moved.state === 'moved' && moved.appFile === join(app, NAMES.app), 'the app is in the new folder, under its new name');

    // The folder moved as a whole: the settings with the seat, byte for byte and still private, and the room's folder.
    assert.ok(!existsSync(was.old), 'the old folder is gone');
    assert.equal(readFileSync(join(fresh, 'config.json'), 'utf8'), SETTINGS);
    if (process.platform !== 'win32') assert.equal(statSync(join(fresh, 'config.json')).mode & 0o777, 0o600, 'the settings file is still private');
    assert.equal(readFileSync(join(fresh, 'rooms', 'k7m2-x9qd-4hwn', 'repo.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
    assert.equal(readFileSync(join(fresh, MOVED_FROM_FILE), 'utf8').trim(), was.old, 'it says where it was, so rooms keep their containers');

    // The app under its new name, and the build kept from before, too.
    assert.equal(readFileSync(join(app, NAMES.app), 'utf8'), OLD_BUILD);
    assert.equal(readFileSync(join(app, `${NAMES.app}.previous`), 'utf8'), '// the build before that\n');
    assert.ok(!existsSync(join(app, OLD_APP_FILE)) && !existsSync(join(app, `${OLD_APP_FILE}.previous`)), 'nothing under the old name is left in it');

    // New launcher and shortcut; the old ones are gone.
    if (platform === 'win32') {
      assert.equal(readFileSync(join(app, NAMES.windowsLauncher), 'utf8'), windowsLauncher());
      assert.equal(scripts.length, 1);
      assert.equal(scripts[0], shortcutScript(join(app, NAMES.windowsLauncher), { home, replaces: was.launcher }));
      assert.ok(scripts[0]!.includes(`-and ($shell.CreateShortcut($was).TargetPath -eq '${was.launcher.replace(/'/g, "''")}')`), 'an old shortcut is removed only if it starts the old launcher');
      assert.ok(scripts[0]!.includes(`$was = Join-Path $dir '${OLD_NAMES.windowsLink}'`));
    } else {
      assert.equal(readFileSync(join(app, NAMES.unixLauncher), 'utf8'), unixLauncher('/usr/bin/node', join(app, NAMES.app)));
      const made = platform === 'darwin' ? join(home, 'Desktop', NAMES.mac) : join(home, '.local', 'share', 'applications', NAMES.linux);
      // A Linux menu entry escapes some characters, which matters when this runs on Windows, where paths have backslashes.
      assert.ok(readFileSync(made, 'utf8').includes(platform === 'darwin' ? join(app, NAMES.app) : `Exec=${desktopExec(join(app, NAMES.unixLauncher))}`), 'the new shortcut starts the new app');
    }
    assert.ok(!existsSync(was.launcher.replace(was.old, fresh)) && !existsSync(was.launcher), 'the old launcher is gone');
    assert.ok(!existsSync(was.shortcut), 'the old shortcut is gone');

    // A second start: nothing to do, and nothing is written.
    const before = { home: snapshot(home) };
    assert.deepEqual(moveInstall({ home, platform, node: '/usr/bin/node', powershell: () => assert.fail('nothing to make') }), { state: 'none' });
    assert.deepEqual(snapshot(home), before.home);
    assert.equal(defaultDataDir(home), fresh);
  });
}

test('a move removes only what the old install made: a shortcut of the same name that starts something else stays', () => {
  const home = temp('move-theirs');
  const was = oldInstall(home, 'linux');
  writeFileSync(was.shortcut, '[Desktop Entry]\nName=Some game\nExec=/usr/games/some-game\n');
  writeFileSync(join(home, 'notes.txt'), 'mine');
  moveInstall({ home, platform: 'linux', node: '/usr/bin/node' });
  assert.equal(readFileSync(was.shortcut, 'utf8'), '[Desktop Entry]\nName=Some game\nExec=/usr/games/some-game\n');
  assert.equal(readFileSync(join(home, 'notes.txt'), 'utf8'), 'mine');
});

test('with both folders there, the new one is used and the old one is left exactly as it is', () => {
  const home = temp('move-both');
  const was = oldInstall(home, 'linux');
  mkdirSync(join(was.fresh, 'app'), { recursive: true });
  writeFileSync(join(was.fresh, 'config.json'), '{}');
  const before = { old: snapshot(was.old), fresh: snapshot(was.fresh), shortcut: readFileSync(was.shortcut, 'utf8') };
  const moved = moveInstall({ home, platform: 'linux', node: '/usr/bin/node' });
  assert.deepEqual(moved, { state: 'both', old: was.old, fresh: was.fresh });
  assert.deepEqual(snapshot(was.old), before.old);
  assert.deepEqual(snapshot(was.fresh), before.fresh);
  assert.equal(readFileSync(was.shortcut, 'utf8'), before.shortcut);
  assert.equal(defaultDataDir(home), was.fresh);
});

for (const platform of ['linux', 'win32'] as const) {
  test(`a folder that cannot be moved yet is left working where it is, said in one line, and moved at a later start (${platform})`, () => {
    const home = temp(`move-refused-${platform}`);
    const was = oldInstall(home, platform);
    const before = snapshot(was.old);
    const scripts: string[] = [];
    const refused = moveInstall({
      home, platform, node: '/usr/bin/node',
      powershell: (script) => (scripts.push(script), ''),
      rename: () => {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      },
    });
    assert.equal(refused.state, 'failed');
    assert.ok(refused.state === 'failed');
    assert.equal(refused.line, `Co-op Mode could not move its folder from ${was.old} to ${was.fresh} yet (something is using it). It carries on from ${was.old} as before, and tries again the next time it starts.`);
    assert.doesNotMatch(refused.line, /\n/, 'one line');
    assert.deepEqual(snapshot(was.old), before, 'nothing in the old folder changed');
    assert.ok(existsSync(was.shortcut), 'its shortcut is still there');
    assert.ok(!existsSync(was.fresh), 'and no new folder was made');
    assert.equal(defaultDataDir(home), was.old, 'the app carries on from the old folder');
    if (platform === 'win32') {
      // Its shortcuts are told to start it in the home folder, since a program working in the folder stops the move.
      assert.deepEqual(scripts, [repointScript(was.launcher, home)]);
      assert.ok(scripts[0]!.includes(`$shortcut.WorkingDirectory = '${home.replace(/'/g, "''")}'`));
      assert.ok(scripts[0]!.includes(`if ($shortcut.TargetPath -ne '${was.launcher.replace(/'/g, "''")}'`), 'only a shortcut that starts its launcher');
    } else assert.deepEqual(scripts, []);

    // The next start moves it.
    const later = moveInstall({ home, platform, node: '/usr/bin/node', powershell: () => '' });
    assert.equal(later.state, 'moved');
    assert.equal(readFileSync(join(was.fresh, 'config.json'), 'utf8'), SETTINGS);
  });
}

test('a move that stopped after the folder was renamed is finished at the next start', () => {
  const home = temp('move-half');
  const was = oldInstall(home, 'linux');
  // As if the app had stopped straight after renaming the folder.
  renameSync(was.old, was.fresh);
  const moved = moveInstall({ home, platform: 'linux', node: '/usr/bin/node' });
  assert.equal(moved.state, 'moved');
  const app = join(was.fresh, 'app');
  assert.equal(readFileSync(join(app, NAMES.app), 'utf8'), OLD_BUILD);
  assert.ok(!existsSync(join(app, OLD_APP_FILE)) && !existsSync(join(app, OLD_NAMES.unixLauncher)));
  assert.ok(existsSync(join(app, NAMES.unixLauncher)));
  assert.ok(!existsSync(was.shortcut) && existsSync(join(home, '.local', 'share', 'applications', NAMES.linux)));
  assert.equal(readFileSync(join(was.fresh, 'config.json'), 'utf8'), SETTINGS);
  assert.deepEqual(moveInstall({ home, platform: 'linux', node: '/usr/bin/node' }), { state: 'none' });
});

test('with no install from before the rename, there is nothing to move, and nothing is made', () => {
  const home = temp('move-none');
  assert.deepEqual(moveInstall({ home, platform: 'linux' }), { state: 'none' });
  assert.deepEqual(readdirSync(home), []);
  assert.equal(defaultDataDir(home), join(home, DATA_FOLDER));
});

/* ---------- the move, with the built app ---------- */

/** The environment for the built app in a home folder of the test's own: on Windows the home folder is USERPROFILE. */
function homeEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CO_OP_MODE_NO_SHORTCUT: process.platform === 'win32' ? '1' : '' };
  for (const key of Object.keys(env)) if (key.startsWith('CO_OP_MODE_') && !env[key]) delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith(OLD_ENV_PREFIX)) delete env[key];
  delete env.PORT;
  return env;
}

test(
  'the built app, started from where an install from before the rename put it, moves the install, and an update then goes to the new place',
  { skip: !existsSync(BUILT) ? 'needs the built app: run npm run build' : false, timeout: 120_000 },
  async (t) => {
    const { ws } = await relayWithApp(t);
    const home = temp('built-move');
    const was = oldInstall(home, process.platform);
    writeFileSync(join(was.app, OLD_APP_FILE), readFileSync(BUILT));
    // As the old app's "Update and restart" starts it, from its old place; "update" stands in for starting the chat.
    const done = await run(process.execPath, [join(was.app, OLD_APP_FILE), 'update', '--relay', ws], homeEnv(home), temp('elsewhere'));
    assert.equal(done.code, 0, done.output);
    const fresh = join(home, DATA_FOLDER);
    assert.ok(done.output.includes(`Co-op Mode moved its folder from ${was.old} to ${fresh}, with your settings and rooms.`), done.output);
    assert.match(done.output, /Updated to the build from/);
    assert.ok(!existsSync(was.old), 'the old folder is gone');
    assert.equal(readFileSync(join(fresh, 'config.json'), 'utf8'), SETTINGS);
    // The update replaced the file where it is now, not where it was.
    assert.equal(readFileSync(join(fresh, 'app', NAMES.app), 'utf8'), APP);
    assert.ok(readFileSync(join(fresh, 'app', `${NAMES.app}.previous`)).equals(readFileSync(BUILT)), 'the build it replaced is kept beside it');
    assert.ok(!existsSync(join(fresh, 'app', OLD_APP_FILE)));
  },
);

test(
  'the built app, run from anywhere else with only the old folder there, uses that folder where it is and moves nothing',
  { skip: !existsSync(BUILT) ? 'needs the built app: run npm run build' : false, timeout: 120_000 },
  async (t) => {
    const relay = await startRelay({ port: 0, host: '127.0.0.1' });
    t.after(() => relay.close());
    const home = temp('built-elsewhere');
    const was = oldInstall(home, process.platform);
    const remembered = `ws://127.0.0.1:${relay.port}/ws`;
    writeFileSync(join(was.old, 'config.json'), JSON.stringify({ relay: remembered, memberKeys: {} }), { mode: 0o600 });
    const before = snapshot(was.app);
    const child = spawn(process.execPath, [BUILT, '--runner', 'sim', '--no-open', '--port', '0', '--docker', join(home, 'no-docker-here')], { env: homeEnv(home), cwd: temp('elsewhere'), stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    for (let i = 0; i < 400 && !/Chat: /.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /Chat: /, out);
    assert.ok(out.includes(`Relay:  ${remembered}`) && out.includes('remembered from when the app was installed'), `it read the settings in the old folder:\n${out}`);
    assert.doesNotMatch(out, /moved its folder|could not move/);
    assert.ok(!existsSync(join(home, DATA_FOLDER)), 'no new folder');
    assert.deepEqual(snapshot(was.app), before, 'the old install is untouched');
    assert.ok(existsSync(was.shortcut));
  },
);
