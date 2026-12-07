// A room hosted in the cloud, with its repository through the Co-op Mode GitHub App, end to end: a relay that hands out
// the app; the cloud service with the app, its git proxy and its sign-in; a stand-in for GitHub serving git by git's own
// http-backend; a fake Boat whose machines download the app and run it as the room's host, with the room's own user
// apart from the host's; the stand-in for Claude Code there, through the model proxy; and a fake model API. The person
// who makes the room connects the repository through the stand-in's sign-in and install pages. The machine clones and
// pushes through the git proxy with the room's token, which the host's git asks the launcher for, as the room's user.
// Nothing here calls a real model, Boat or GitHub.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FileCache } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { RoomSession } from '../src/client/session.ts';
import { BoatProvider } from '../src/cloud/boat.ts';
import { startCloud } from '../src/cloud/service.ts';
import { type RoomEvent } from '../src/protocol.ts';
import { startRelay } from '../src/relay/server.ts';
import { Browser } from './fixtures/browse.ts';
import { startFakeBoat } from './fixtures/fakeBoat.ts';
import { startFakeGitHub } from './fixtures/fakeGitHub.ts';
import { startFakeModel } from './fixtures/fakeModel.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform !== 'linux' ? 'the machines are Linux machines, with bash, systemd and /proc' : false;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

async function until(check: () => boolean, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
const freePort = async (): Promise<number> => {
  const server = createServer();
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
  await new Promise((r) => server.close(r));
  return port;
};
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile() && statSync(path).size < 50 * 1024 * 1024) found.push(path);
  }
  return found;
}
const holding = (dir: string, secret: string): string[] => filesUnder(dir).filter((file) => readFileSync(file).includes(secret));
function machineEnvs(machineDir: string): string[] {
  const envs: string[] = [];
  for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    try {
      const env = readFileSync(`/proc/${pid}/environ`, 'utf8');
      if (env.includes(`FAKE_ROOT=${machineDir}\u0000`)) envs.push(env);
    } catch {
      /* gone, or not ours */
    }
  }
  return envs;
}

test('a room hosted in the cloud, with its repository through the GitHub App: connected from the room, cloned and pushed by its machine through the git proxy', { skip, timeout: 300_000 }, async (t) => {
  const realKey = `sk-ant-api03-${randomBytes(24).toString('hex')}-the-operators-key`;
  const boatKey = `boat_${randomBytes(16).toString('hex')}`;
  const secret = randomBytes(24).toString('hex');
  const bin = mkdtempSync(join(tmpdir(), 'mp-ghc-bin-'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexport FAKE_CLAUDE_API=1\nexport FAKE_CLAUDE_PROJECTS="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"\nexec "${process.execPath}" "${join(ROOT, 'test', 'fixtures', 'fake-claude.mjs')}" "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  chmodSync(bin, 0o755);
  const appDir = mkdtempSync(join(tmpdir(), 'mp-ghc-app-'));
  chmodSync(appDir, 0o755);
  const launcher = join(appDir, 'co-op-mode.cjs');
  writeFileSync(
    launcher,
    `const { spawnSync } = require('node:child_process');\n` +
      `const done = spawnSync(process.execPath, ['--import', ${JSON.stringify(import.meta.resolve('tsx'))}, ${JSON.stringify(join(ROOT, 'test', 'fixtures', 'cloudHostApp.mjs'))}, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, CO_OP_MODE_TEST_APP_FILE: __filename } });\n` +
      `process.exit(done.status === null ? 1 : done.status);\n`,
  );

  const model = await startFakeModel({ key: realKey });
  model.usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const boat = await startFakeBoat({ key: boatKey, path: [bin, dirname(process.execPath)], env: (dir) => ({ CO_OP_MODE_MACHINE_ROOT: dir }) });
  const cloudPort = await freePort();
  const cloudUrl = `http://127.0.0.1:${cloudPort}`;
  const clientSecret = `client-secret-${randomBytes(8).toString('hex')}`;
  const github = await startFakeGitHub({ clientId: 'Iv23liTestClient01', appId: '424242', slug: 'co-op-mode-test', clientSecret, callback: `${cloudUrl}/github/callback` });
  const bare = github.addRepo('octo', 'garden');
  github.grant('ada-gh', 'octo/garden', 'push');

  const frames: string[] = [];
  const relayData = mkdtempSync(join(tmpdir(), 'mp-ghc-relay-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir: relayData, password: 'room-password', cloudSecret: secret, appFile: launcher, tap: (raw) => frames.push(raw) });
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const cloudData = mkdtempSync(join(tmpdir(), 'mp-ghc-cloud-'));
  const cloudLog: string[] = [];
  const cloud = await startCloud({
    relay: relayUrl,
    secret,
    publicUrl: cloudUrl,
    anthropicKey: realKey,
    anthropicUrl: model.url,
    statusPassword: 'status-password',
    roomLimitUsd: 5,
    monthlyLimitUsd: 50,
    maxVms: 2,
    idleMs: 60_000,
    dataDir: cloudData,
    port: cloudPort,
    host: '127.0.0.1',
    provider: new BoatProvider({ apiUrl: boat.url, apiKey: boatKey, size: 'small', backstopSeconds: 10_800, pollMs: 25 }),
    tickMs: 100,
    log: (line) => cloudLog.push(line),
    github: { appId: '424242', clientId: 'Iv23liTestClient01', slug: 'co-op-mode-test', privateKey: github.privateKey, clientSecret, apiUrl: github.apiUrl, webUrl: github.url },
  });
  const adaData = mkdtempSync(join(tmpdir(), 'mp-ghc-ada-'));
  const ada = new RoomSession({
    relayUrl,
    name: 'Ada',
    memberKey: `ada-${randomBytes(16).toString('hex')}`,
    target: { create: true, password: 'room-password', cloud: true },
    runner: new SimulatedRunner({ dataDir: adaData }),
    files: new FileCache(adaData),
    client: 'test',
    onMessage: () => {},
  });
  t.after(async () => {
    ada.close();
    await cloud.close();
    await relay.close();
    await boat.close();
    await model.close();
    await github.close();
  });
  await until(() => cloud.link.up, 'the cloud service to connect', 10_000);
  t.diagnostic(boat.users === 'separate' ? "the machine's users were kept apart by the kernel" : "the machine's users were modeled (the fake Boat did not run as root)");

  // Ada makes a room in the cloud, with nothing installed of her own, and connects the repository through GitHub.
  const room = await ada.start();
  assert.equal(room.host?.cloud, true);
  const page = await ada.githubStart('https://github.com/octo/garden');
  const browser = new Browser();
  const intro = await browser.go(page.url);
  const begun = await browser.go(`${cloudUrl}/github/start`, { form: { ticket: Browser.field(intro.text, 'ticket') } });
  const authorize = await browser.go(begun.location!);
  let at = await browser.go(`${github.url}/login/oauth/authorize`, { form: { client_id: Browser.field(authorize.text, 'client_id'), redirect_uri: Browser.field(authorize.text, 'redirect_uri'), state: Browser.field(authorize.text, 'state'), login: 'ada-gh' } });
  for (let hops = 0; at.location && hops < 6; hops++) {
    at = await browser.go(at.location);
    if (/\/installations\/new/.test(at.url) && at.status === 200) at = await browser.go(at.url.split('?')[0]!, { form: { state: Browser.field(at.text, 'state'), repo: 'octo/garden' } });
  }
  assert.match(at.text, /through the Co-op Mode GitHub App, connected by <strong>ada-gh<\/strong>/);
  await until(() => ada.view!.settings.workspace?.access === 'app', 'the room to have its repository through the app');

  // A message makes the room's machine, which clones the repository through the proxy and pushes its turn's commit there.
  ada.sendPrompt(['make a file', `tool:run_command ${JSON.stringify({ command: 'echo made in the cloud > cloud.txt && id -un' })}`].join('\n'));
  const replies = () => ada.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');
  const failed = () => ada.view!.events.filter((e): e is Extract<RoomEvent, { type: 'turn_failed' }> => e.type === 'turn_failed');
  await until(() => replies().length === 1 || failed().length > 0, 'the reply from the machine', 180_000);
  assert.deepEqual(failed(), []);
  const reply = replies()[0]!;
  assert.match(reply.text, /^run_command: coop-room$/m, "the room's commands ran as the room's own user");
  assert.ok(reply.workspace, 'the turn committed');
  const branch = `co-op-mode/${room.id}`;
  assert.equal(git(bare, 'rev-parse', branch), reply.workspace!.rev, "the machine's commit is on the room's branch, on GitHub");
  assert.equal(git(bare, 'show', `${reply.workspace!.rev}:cloud.txt`), 'made in the cloud');
  assert.equal(git(bare, 'rev-parse', 'main'), git(bare, 'rev-parse', 'release'), 'nothing else changed');
  // GitHub saw only the app, with tokens made for this one repository.
  assert.ok(github.gitRequests.length >= 3 && github.gitRequests.every((r) => r.user === 'x-access-token'));
  assert.ok(github.gitRequests.some((r) => r.path.endsWith('git-receive-pack') && r.method === 'POST'), 'pushed');
  assert.ok(github.made.every((m) => m.repositories.join() === 'garden'));
  const counted = cloud.state.git[room.id]!;
  assert.equal(counted.pushes, 1);
  assert.ok(counted.down > 0);

  // On the machine: the host knows where the proxy is, and holds no token. The room's token is read through the
  // launcher, as the room's user, by git, one command at a time: never in the host's files or its processes' environments.
  const box = boat.sandboxes.get(cloud.state.rooms.get(room.id)!.vm!.id)!;
  assert.equal(readFileSync(join(box.dir, 'home', 'coop-host', '.co-op-mode-cloud', 'host.env'), 'utf8'), `CO_OP_MODE_ROOM_USER=coop-room\nCO_OP_MODE_GIT_PROXY=${cloudUrl}/git\n`);
  const token = /^ANTHROPIC_API_KEY=(.+)$/m.exec(readFileSync(join(box.dir, 'usr', 'local', 'libexec', 'co-op-mode', 'room.env'), 'utf8'))![1]!;
  assert.deepEqual(holding(join(box.dir, 'home', 'coop-host'), token), [], "the room's token is in none of the host's files");
  assert.ok(!readFileSync(join(box.dir, 'home', 'coop-host', '.co-op-mode', 'rooms', room.id, 'repo.git', 'config'), 'utf8').includes('credential'), "nothing of it in the host's copy's settings");
  assert.ok(machineEnvs(box.dir).filter((env) => env.includes('CO_OP_MODE_ROOM_USER=coop-room')).every((env) => !env.includes(token)), "nor in the host's environment");
  // No installation token reached the machine, the relay, or a log; nor did the model key.
  for (const ghs of github.tokens) {
    assert.deepEqual(holding(boat.root, ghs), [], 'no installation token on the machine');
    assert.ok(!frames.some((f) => f.includes(ghs)) && !cloudLog.join('\n').includes(ghs));
    assert.deepEqual(holding(relayData, ghs), []);
    assert.deepEqual(holding(cloudData, ghs), []);
  }
  assert.ok(!frames.some((f) => f.includes(token)), "the relay never had the room's token");
  assert.deepEqual(holding(boat.root, realKey), []);

  // The room's token opens the proxy for this room's repository only.
  const proxied = await fetch(`${cloudUrl}/git/${room.id}/octo/garden.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Basic ${Buffer.from(`coop-room:${token}`).toString('base64')}` } });
  assert.equal(proxied.status, 200);
  await proxied.arrayBuffer();
  const elsewhere = await fetch(`${cloudUrl}/git/zzzz-zzzz/octo/garden.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Basic ${Buffer.from(`coop-room:${token}`).toString('base64')}` } });
  assert.equal(elsewhere.status, 403);
  assert.match(await elsewhere.text(), /this pass is for another room/);

  // Ending the room's cloud hosting deletes its machine, and its token opens nothing. The room keeps its repository through
  // the app, now reached from people's own computers with their passes.
  void ada.setHost(false);
  await until(() => !cloud.state.rooms.has(room.id), 'the room to be forgotten by the cloud', 30_000);
  const after = await fetch(`${cloudUrl}/git/${room.id}/octo/garden.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Basic ${Buffer.from(`coop-room:${token}`).toString('base64')}` } });
  assert.equal(after.status, 403);
  assert.match(await after.text(), /this token does not open anything here/);
  assert.ok(cloud.state.grants[room.id], 'the grant is the room\'s, and stays');
  assert.equal(ada.view!.settings.workspace?.access, 'app');
  assert.match((await ada.gitPass()).url, new RegExp(`/git/${room.id}/octo/garden\\.git$`));
});
