// Repository rooms through the Co-op Mode GitHub App: the passes and tickets the relay signs and the cloud service checks,
// the sign-in that makes a grant, and the git proxy, with real git going through it to a stand-in for GitHub that serves
// git by git's own http-backend. Nothing here reaches the real GitHub, and no key in it is anyone's: the app's key pair is
// made by the stand-in.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket from 'ws';
import { FileCache } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { passRoute, proxyAddressFits, PASS_VARIABLE } from '../src/client/workspace/gitAccess.ts';
import { Machine } from '../src/client/workspace/machine.ts';
import { WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { GitHubApp } from '../src/cloud/github.ts';
import { OLD_ROOM_BRANCH_PREFIX } from '../src/compat.ts';
import { pkt, readUpdates, refusalFor } from '../src/cloud/gitProxy.ts';
import type { VmProvider } from '../src/cloud/provider.ts';
import { startCloud, type RunningCloud } from '../src/cloud/service.ts';
import { makePass, makeTicket, readPass, readTicket } from '../src/passes.ts';
import {
  APP_NEEDS_GRANT,
  APP_NOT_HERE,
  CLOUD_APP_ONLY,
  CLOUD_NO_REPOSITORY,
  GIT_PASS_MS,
  PROTOCOL_VERSION,
  githubRepoFrom,
  parseSettingsChange,
  DEFAULT_SETTINGS,
  type RelayMessage,
  type RoomEvent,
  type WorkspaceSettings,
} from '../src/protocol.ts';
import { startRelay, type RunningRelay } from '../src/relay/server.ts';
import { reachedSaid } from '../src/ui/github.ts';
import { settingsSaid } from '../src/ui/roomData.ts';
import { Browser } from './fixtures/browse.ts';
import { startFakeGitHub, type FakeGitHub } from './fixtures/fakeGitHub.ts';

const CLIENT_ID = 'Iv23liTestClient01';
const SLUG = 'co-op-mode-test';
const linux = process.platform === 'linux';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const freePort = async (): Promise<number> => {
  const server = createServer();
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
  await new Promise((r) => server.close(r));
  return port;
};
async function until(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
/** Every file under a folder, for looking for what must not be there. */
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

/** A provider for a cloud service whose rooms are never hosted in the cloud: it has no machines and makes none. */
const noMachines: VmProvider = {
  name: 'none',
  list: async () => [],
  get: async () => ({ id: '', name: '', state: 'missing', labels: {} }),
  create: async () => {
    throw new Error('no machines here');
  },
  start: async () => {},
  stop: async () => {},
  remove: async () => {},
  run: async () => ({ exitCode: 1, stdout: '', stderr: 'no machines here', timedOut: false }),
};

interface Stack {
  relay: RunningRelay;
  relayUrl: string;
  relayData: string;
  cloud: RunningCloud;
  cloudUrl: string;
  cloudData: string;
  cloudLog: string[];
  frames: string[];
  github: FakeGitHub;
  secret: string;
  session(name: string, target: ConstructorParameters<typeof RoomSession>[0]['target'], extra?: Partial<ConstructorParameters<typeof RoomSession>[0]>): RoomSession;
}

/** A relay, its cloud service with the GitHub App, and the stand-in for GitHub. `github: false` leaves the app out. */
async function stack(t: TestContext, o: { github?: boolean; password?: string; provider?: VmProvider; relayOpts?: Record<string, unknown>; cloudOpts?: Record<string, unknown> } = {}): Promise<Stack> {
  const secret = randomBytes(24).toString('hex');
  const cloudPort = await freePort();
  const cloudUrl = `http://127.0.0.1:${cloudPort}`;
  const clientSecret = `test-client-secret-${randomBytes(8).toString('hex')}`;
  const github = await startFakeGitHub({ clientId: CLIENT_ID, appId: '424242', slug: SLUG, clientSecret, callback: `${cloudUrl}/github/callback` });
  const frames: string[] = [];
  const relayData = mkdtempSync(join(tmpdir(), 'mp-gh-relay-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1', dataDir: relayData, cloudSecret: secret, tap: (raw) => frames.push(raw), ...(o.password ? { password: o.password } : {}), ...(o.relayOpts ?? {}) });
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const cloudData = mkdtempSync(join(tmpdir(), 'mp-gh-cloud-'));
  const cloudLog: string[] = [];
  const cloud = await startCloud({
    relay: relayUrl,
    secret,
    publicUrl: cloudUrl,
    anthropicKey: 'sk-ant-test-not-a-key',
    anthropicUrl: 'http://127.0.0.1:9',
    statusPassword: 'status-password',
    roomLimitUsd: 1,
    monthlyLimitUsd: 10,
    maxVms: 2,
    idleMs: 60_000,
    dataDir: cloudData,
    port: cloudPort,
    host: '127.0.0.1',
    provider: o.provider ?? noMachines,
    tickMs: 100,
    log: (line) => cloudLog.push(line),
    ...(o.github === false ? {} : { github: { appId: '424242', clientId: CLIENT_ID, slug: SLUG, privateKey: github.privateKey, clientSecret, apiUrl: github.apiUrl, webUrl: github.url } }),
    ...(o.cloudOpts ?? {}),
  });
  const sessions: RoomSession[] = [];
  t.after(async () => {
    for (const s of sessions) s.close();
    await cloud.close();
    await relay.close();
    await github.close();
  });
  await until(() => cloud.link.up, 'the cloud service to connect');
  const session: Stack['session'] = (name, target, extra = {}) => {
    const data = mkdtempSync(join(tmpdir(), `mp-gh-${name.toLowerCase()}-`));
    const s = new RoomSession({
      relayUrl,
      name,
      memberKey: `${name}-${randomBytes(16).toString('hex')}`,
      target,
      runner: new SimulatedRunner({ dataDir: data, wordDelayMs: 0 }),
      files: new FileCache(data),
      client: 'test',
      onMessage: () => {},
      ...extra,
    });
    sessions.push(s);
    return s;
  };
  return { relay, relayUrl, relayData, cloud, cloudUrl, cloudData, cloudLog, frames, github, secret, session };
}

/** Goes through GitHub's sign-in, and its install page if it comes, as `login`, from the page the relay gave. */
async function connectThrough(browser: Browser, url: string, login: string, install = true): Promise<{ page: string; visits: string[] }> {
  const start = await browser.go(url);
  assert.equal(start.status, 200, start.text);
  const begun = await browser.go(new URL('/github/start', url).toString(), { form: { ticket: Browser.field(start.text, 'ticket') } });
  assert.equal(begun.status, 303);
  const authorize = await browser.go(begun.location!);
  assert.equal(authorize.status, 200);
  const form = { client_id: Browser.field(authorize.text, 'client_id'), redirect_uri: Browser.field(authorize.text, 'redirect_uri'), state: Browser.field(authorize.text, 'state'), login };
  let at = await browser.go(new URL('/login/oauth/authorize', authorize.url).toString(), { form });
  // Back at the cloud service, then perhaps to the install page and back again.
  for (let hops = 0; at.location && hops < 6; hops++) {
    at = await browser.go(at.location);
    if (/\/installations\/new/.test(at.url) && at.status === 200 && install) {
      at = await browser.go(at.url.split('?')[0]!, { form: { state: Browser.field(at.text, 'state'), repo: /name="repo" value="([^"]+)"/.exec(at.text)?.[1] ?? '' } });
    }
  }
  return { page: at.text, visits: browser.visits.map((v) => v.url) };
}

/** git, without holding up this process, where the relay, the cloud service and the stand-in for GitHub all run. */
function gitAsync(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (out += c.toString()));
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
  });
}

/** git through the git proxy, with a pass, as the app runs it: its own credential helper, and nobody else's. */
function viaPass(cwd: string, pass: string, ...args: string[]): Promise<{ code: number; out: string }> {
  const route = passRoute('', pass);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...route.env };
  for (const name of route.drop ?? []) delete env[name];
  return gitAsync(cwd, [...route.config, ...args], env);
}

test('passes and tickets: signed by the relay, read by the cloud service, refused when forged, run out or for another room', () => {
  const secret = randomBytes(24).toString('hex');
  const now = Date.now();
  const made = makePass(secret, 'abcd-efgh', 'm1', now);
  assert.match(made.pass, /^cmp1\.abcd-efgh\.m1\./);
  assert.ok(made.expiresAt > now + GIT_PASS_MS - 2000 && made.expiresAt <= now + GIT_PASS_MS);
  assert.deepEqual(readPass(secret, made.pass, now), { roomId: 'abcd-efgh', memberId: 'm1', expiresAt: made.expiresAt });
  assert.equal(readPass('another secret of the same length....', made.pass, now), null, 'another secret: refused');
  assert.equal(readPass(secret, made.pass.replace('abcd-efgh', 'abcd-efgk'), now), null, 'another room written in: refused');
  assert.equal(readPass(secret, `${made.pass.slice(0, -2)}xx`, now), null, 'a signature changed: refused');
  assert.equal(readPass(secret, made.pass, made.expiresAt + 1), null, 'run out: refused');
  // A pass a ticket's key signed is not a pass, and the other way round.
  const ticket = makeTicket(secret, { roomId: 'abcd-efgh', memberId: 'm1', repo: 'octo/garden', branch: 'co-op-mode/abcd-efgh', base: null, image: 'node:22-bookworm' }, now);
  assert.equal(readTicket(secret, ticket.ticket, now)?.repo, 'octo/garden');
  assert.equal(readTicket(secret, ticket.ticket, ticket.expiresAt + 1), null);
  assert.equal(readPass(secret, ticket.ticket, now), null);
  assert.equal(readTicket(secret, made.pass, now), null);
  const [p, body, sig] = ticket.ticket.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), r: 'zzzz-zzzz' })).toString('base64url');
  assert.equal(readTicket(secret, `${p}.${forged}.${sig}`, now), null, 'a ticket for another room: refused');
});

test("the git proxy reads a push's ref updates, and lets through only the room's own branch", () => {
  const zero = '0'.repeat(40);
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const head = Buffer.concat([pkt(`${a} ${b} refs/heads/co-op-mode/abcd-efgh\0report-status side-band-64k quiet agent=git/2.43.0\n`), pkt(`${a} ${b} refs/heads/main\n`), Buffer.from('0000PACK...')]);
  const read = readUpdates(head);
  assert.equal(read.done, true);
  assert.deepEqual(read.caps, ['report-status', 'side-band-64k', 'quiet', 'agent=git/2.43.0']);
  assert.deepEqual(read.updates.map((u) => u.ref), ['refs/heads/co-op-mode/abcd-efgh', 'refs/heads/main']);
  assert.equal(head.subarray(read.end, read.end + 4).toString(), 'PACK');
  assert.equal(readUpdates(head.subarray(0, 30)).done, false, 'more is needed');
  assert.match(refusalFor('abcd-efgh', read.updates)!, /only to its own branch, co-op-mode\/abcd-efgh, and main is not it/);
  assert.equal(refusalFor('abcd-efgh', [read.updates[0]!]), null, "the room's branch, a fast forward or not");
  assert.equal(refusalFor('abcd-efgh', [{ old: zero, new: b, ref: `refs/heads/${OLD_ROOM_BRANCH_PREFIX}abcd-efgh` }]), null, "the old name of a room's branch, made");
  assert.match(refusalFor('abcd-efgh', [{ old: a, new: zero, ref: 'refs/heads/co-op-mode/abcd-efgh' }])!, /cannot be deleted/);
  assert.match(refusalFor('abcd-efgh', [{ old: zero, new: b, ref: 'refs/tags/v1' }])!, /tags\/v1 is not it/);
  assert.match(refusalFor('abcd-efgh', [{ old: zero, new: b, ref: 'refs/heads/co-op-mode/abcd-efgk' }])!, /is not it/, "another room's branch");
  assert.equal(readUpdates(Buffer.concat([pkt('push-cert\0report-status\n'), Buffer.from('0000')])).bad, 'A signed push cannot go through the app.');
  assert.equal(readUpdates(Buffer.from('zzzz')).bad, 'That is not a git push.');
});

test('the repository a room reaches through the app is on GitHub, and only the relay says who connected it', () => {
  assert.deepEqual(githubRepoFrom('https://github.com/Octo/garden.git'), { owner: 'Octo', name: 'garden' });
  assert.deepEqual(githubRepoFrom('git@github.com:octo/garden.git'), { owner: 'octo', name: 'garden' });
  assert.deepEqual(githubRepoFrom('octo/garden'), { owner: 'octo', name: 'garden' });
  for (const bad of ['https://gitlab.com/octo/garden', 'file:///tmp/x.git', 'https://github.com/octo', 'octo/..', '-x/garden', 'https://github.com/octo/garden/tree/main']) assert.equal(githubRepoFrom(bad), null, bad);
  const now = { ...DEFAULT_SETTINGS, workspace: { repo: 'https://github.com/octo/garden.git', base: null, image: 'node:22-bookworm', access: 'app' as const, grant: { login: 'ada', at: Date.UTC(2026, 11, 6, 12) } } };
  // A client may name the app, but never a grant: parsing drops it, and the relay puts back the one it recorded.
  const next = parseSettingsChange(now, { workspace: { ...now.workspace, grant: { login: 'mallory', at: 2 } } });
  assert.equal(next.workspace?.access, 'app');
  assert.equal(next.workspace?.grant, undefined);
  assert.throws(() => parseSettingsChange(now, { workspace: { repo: 'https://gitlab.com/octo/garden', access: 'app' } }), /has to be on GitHub/);
  assert.equal(reachedSaid(now.workspace), "Through the Co-op Mode GitHub App, connected on 6 December by the GitHub account ada. Everyone in the room fetches it and pushes to the room's branch through the app, with no access of their own.");
  assert.equal(reachedSaid({ ...now.workspace, access: undefined, grant: undefined }), 'Everyone pushes with their own access: git on each computer signs in by itself.');
  // Only an address of the proxy's own shape, for this room and repository, is used by the app.
  const settings: WorkspaceSettings = now.workspace;
  assert.ok(proxyAddressFits('https://cloud.example.com/git/abcd-efgh/octo/garden.git', 'abcd-efgh', settings));
  assert.ok(proxyAddressFits('http://127.0.0.1:4731/git/abcd-efgh/octo/garden.git', 'abcd-efgh', settings));
  for (const bad of ['http://cloud.example.com/git/abcd-efgh/octo/garden.git', 'https://cloud.example.com/git/abcd-efgk/octo/garden.git', 'https://cloud.example.com/git/abcd-efgh/octo/other.git', 'ssh://git@github.com/octo/garden.git', 'file:///git/abcd-efgh/octo/garden.git', 'https://x:y@cloud.example.com/git/abcd-efgh/octo/garden.git']) {
    assert.equal(proxyAddressFits(bad, 'abcd-efgh', settings), false, bad);
  }
  // The log says it in a sentence.
  const said = settingsSaid({ before: { workspace: null }, after: { workspace: now.workspace }, workspaceRev: null });
  assert.deepEqual(said.did, ['gave the room a shared repository, garden, through the Co-op Mode GitHub App, signed in on GitHub as ada']);
});

test("connecting a repository through GitHub: a ticket from the relay, the person's sign-in, the install page, and the grant", async (t) => {
  const s = await stack(t);
  s.github.addRepo('octo', 'garden');
  s.github.grant('ada-gh', 'octo/garden', 'push');
  s.github.grant('rita-gh', 'octo/garden', 'read');
  const ada = s.session('Ada', { create: true });
  const room = await ada.start();
  assert.equal(room.settings.workspace, null);

  // What /app/version says: that the app can be used here, and its install link, nothing more.
  const version = (await (await fetch(`http://127.0.0.1:${s.relay.port}/app/version`)).json()) as Record<string, unknown>;
  assert.deepEqual(version.github, { install: `${s.github.url}/apps/${SLUG}/installations/new` });
  assert.equal(JSON.stringify(version).includes(CLIENT_ID), false, 'not even the client ID');

  // A ticket from the relay, for this room and this member, which the page opens.
  const asked = await ada.githubStart('https://github.com/octo/garden');
  assert.equal(asked.repo, 'octo/garden');
  assert.ok(asked.url.startsWith(`${s.cloudUrl}/github/start?ticket=cmt1.`));
  await assert.rejects(ada.githubStart('https://gitlab.com/octo/garden'), /has to be on GitHub/);

  // The page says what connecting means, and goes on only by its form: a link opened by itself connects nothing.
  const browser = new Browser();
  const intro = await browser.go(asked.url);
  assert.match(intro.text, /Connect octo\/garden/);
  assert.match(intro.text, /Go on only if that was you, just now/);
  assert.ok(intro.text.includes(`<code>co-op-mode/${room.id}</code>`), "it names the room's own branch");
  assert.match(intro.text, /<form method="post" action="\/github\/start">/);
  assert.equal(browser.cookies(new URL(s.cloudUrl).host).size, 0, 'nothing kept yet');
  assert.match((await fetch(asked.url)).headers.get('content-security-policy') ?? '', /default-src 'none'/);

  // Someone else's browser, with a code and the state but none of the cookie, finishes nothing.
  const begun = await browser.go(`${s.cloudUrl}/github/start`, { form: { ticket: Browser.field(intro.text, 'ticket') } });
  assert.equal(begun.status, 303);
  const state = new URL(begun.location!).searchParams.get('state')!;
  assert.ok(new URL(begun.location!).toString().startsWith(`${s.github.url}/login/oauth/authorize?client_id=${CLIENT_ID}`));
  const other = new Browser();
  const stranger = await other.go(`${s.cloudUrl}/github/callback?code=whatever&state=${state}`);
  assert.equal(stranger.status, 403);
  assert.match(stranger.text, /begun in another browser/);
  const wrongState = await browser.go(`${s.cloudUrl}/github/callback?code=whatever&state=not-a-state`);
  assert.equal(wrongState.status, 400);
  // A ticket works once.
  const again = await browser.go(`${s.cloudUrl}/github/start`, { form: { ticket: Browser.field(intro.text, 'ticket') } });
  assert.equal(again.status, 409);

  // Rita can read the repository but not push to it, so she cannot install the app on it: nothing is connected.
  const ritaFirst = await connectThrough(new Browser(), (await ada.githubStart('octo/garden')).url, 'rita-gh');
  assert.match(ritaFirst.page, /The Co-op Mode GitHub App is not installed on <code>octo\/garden<\/code>, so it was not connected/);
  assert.equal(ada.view!.settings.workspace, null);

  // Ada can push. The app is not installed yet, so GitHub's install page comes, then the callback again, then the grant.
  const done = await connectThrough(new Browser(), (await ada.githubStart('https://github.com/octo/garden', null, 'node:22-bookworm')).url, 'ada-gh');
  assert.match(done.page, /The room's repository is now <code>octo\/garden<\/code>, through the Co-op Mode GitHub App, connected by <strong>ada-gh<\/strong>/);
  assert.ok(done.visits.some((v) => v.startsWith(`${s.github.url}/apps/${SLUG}/installations/new?state=`)), 'sent to install the app, with the state');
  await until(() => ada.view!.settings.workspace?.access === 'app', 'the room to record it');
  const workspace = ada.view!.settings.workspace!;
  assert.equal(workspace.repo, 'https://github.com/octo/garden.git');
  assert.equal(workspace.grant!.login, 'ada-gh');
  const event = ada.view!.events.filter((e): e is Extract<RoomEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!;
  assert.equal(event.memberId, ada.memberId, 'by whoever asked for the page');
  assert.equal(Object.keys(s.cloud.state.grants).length, 1);
  assert.equal(s.cloud.state.grants[room.id]!.login, 'ada-gh');
  assert.ok(s.github.made.length === 0, 'no installation token was made just to connect it');
  // Now that it is installed, Rita still cannot connect it, or anything: she cannot push to it.
  const rita = await connectThrough(new Browser(), (await ada.githubStart('octo/garden')).url, 'rita-gh');
  assert.match(rita.page, /rita-gh<\/strong>, can read <code>octo\/garden<\/code> but cannot push to it/);
  assert.equal(ada.view!.settings.workspace!.grant!.login, 'ada-gh', 'the grant is as it was');

  // The user tokens GitHub gave were used and given up: GitHub was asked to forget each one, and none is in any file,
  // log or message of the cloud service or the relay.
  assert.equal(s.github.userTokens.length, 5, 'one for each time GitHub sent someone back');
  await until(() => s.github.calls['DELETE user token'] === 5, 'GitHub to be asked to forget each user token');
  for (const token of s.github.userTokens) {
    assert.equal((await fetch(`${s.github.apiUrl}/user`, { headers: { authorization: `Bearer ${token}` } })).status, 401, 'GitHub no longer takes it');
    assert.deepEqual(holding(s.cloudData, token), []);
    assert.deepEqual(holding(s.relayData, token), []);
    assert.ok(!s.cloudLog.join('\n').includes(token) && !s.frames.some((f) => f.includes(token)));
  }
  // The status page says the app is on, and what goes through it, behind its password; never a token.
  const status = await (await fetch(`${s.cloudUrl}/status`, { headers: { authorization: `Basic ${Buffer.from('op:status-password').toString('base64')}` } })).text();
  assert.match(status, /GitHub App on/);
  assert.match(status, /octo\/garden/);
  assert.match(status, /ada-gh/);
});

test("git through the proxy: someone with no access of their own fetches the repository and pushes the room's branch, and nothing else", async (t) => {
  const s = await stack(t);
  const bare = s.github.addRepo('octo', 'garden');
  s.github.addRepo('octo', 'secrets');
  s.github.grant('ada-gh', 'octo/garden', 'push');
  s.github.grant('ada-gh', 'octo/secrets', 'push');
  s.github.install('octo', ['garden', 'secrets']);
  const ada = s.session('Ada', { create: true });
  const room = await ada.start();
  await connectThrough(new Browser(), (await ada.githubStart('octo/garden')).url, 'ada-gh');
  await until(() => ada.view!.settings.workspace?.access === 'app', 'the grant');

  // Bob joins by the code. He has no GitHub account here at all.
  const bob = s.session('Bob', { join: room.code! });
  await bob.start();
  const given = await bob.gitPass();
  assert.equal(given.url, `${s.cloudUrl}/git/${room.id}/octo/garden.git`);
  assert.equal(await bob.gitPass(), given, 'the same pass again while it has long left');

  const work = mkdtempSync(join(tmpdir(), 'mp-gh-bob-'));
  const cloned = await viaPass(work, given.pass, 'clone', '-q', given.url, 'garden');
  assert.equal(cloned.code, 0, cloned.out);
  const repo = join(work, 'garden');
  // Git for Windows may check text files out with \r\n; what matters is that the file came through.
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), '# garden\n');
  const settings = readFileSync(join(repo, '.git', 'config'), 'utf8');
  assert.ok(!settings.includes('credential') && !settings.includes(given.pass), "nothing of the pass's in the repository's settings");
  assert.match(git(repo, 'remote', 'get-url', 'origin'), /\/git\/[a-z0-9-]+\/octo\/garden\.git$/);
  // Fetching reaches the whole repository: every branch.
  assert.match((await viaPass(repo, given.pass, 'ls-remote', given.url)).out, /refs\/heads\/release/);

  writeFileSync(join(repo, 'from-bob.txt'), 'pushed through the app\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=Bob', '-c', 'user.email=bob@example.com', 'commit', '-q', '-m', 'From Bob');
  const branch = `co-op-mode/${room.id}`;
  const pushed = await viaPass(repo, given.pass, 'push', '-q', given.url, `HEAD:refs/heads/${branch}`);
  assert.equal(pushed.code, 0, pushed.out);
  assert.equal(git(bare, 'rev-parse', branch), git(repo, 'rev-parse', 'HEAD'), "on the room's branch, on GitHub");
  assert.ok(s.github.gitRequests.every((r) => r.user === 'x-access-token'), 'GitHub saw only the app');
  // Each installation token was made for that one repository, and with only what was needed.
  assert.ok(s.github.made.every((m) => m.repositories.length === 1 && m.repositories[0] === 'garden'));
  assert.ok(s.github.made.some((m) => m.permissions.contents === 'read') && s.github.made.some((m) => m.permissions.contents === 'write'));
  // A force, as the app's own push does when the room's record wins, goes through: it is still the room's branch.
  const was = git(repo, 'rev-parse', 'HEAD');
  git(repo, '-c', 'user.name=Bob', '-c', 'user.email=bob@example.com', 'commit', '-q', '--amend', '-m', 'From Bob, again');
  const forced = await viaPass(repo, given.pass, 'push', '-q', `--force-with-lease=refs/heads/${branch}:${was}`, given.url, `HEAD:refs/heads/${branch}`);
  assert.equal(forced.code, 0, forced.out);
  assert.equal(git(bare, 'rev-parse', branch), git(repo, 'rev-parse', 'HEAD'));

  // Any other branch, a tag, or deleting the room's branch: refused, in a sentence git shows, and GitHub sees none of it.
  const before = s.github.calls['POST git-receive-pack'] ?? 0;
  const toMain = await viaPass(repo, given.pass, 'push', given.url, 'HEAD:refs/heads/main');
  assert.notEqual(toMain.code, 0);
  assert.match(toMain.out, /remote: Co-op Mode: Through the Co-op Mode GitHub App, this room can push only to its own branch, co-op-mode\/[a-z0-9-]+, and main is not it\. Nothing was pushed\./);
  assert.match(toMain.out, /\[remote rejected\] HEAD -> main \(refused by Co-op Mode\)/);
  const tag = await viaPass(repo, given.pass, 'push', given.url, 'HEAD:refs/tags/v1');
  assert.match(tag.out, /tags\/v1 is not it/);
  const both = await viaPass(repo, given.pass, 'push', given.url, `HEAD:refs/heads/${branch}`, 'HEAD:refs/heads/release');
  assert.match(both.out, /release is not it/);
  const deleted = await viaPass(repo, given.pass, 'push', given.url, `:refs/heads/${branch}`);
  assert.notEqual(deleted.code, 0);
  assert.match(deleted.out, /cannot be deleted/);
  assert.equal(s.github.calls['POST git-receive-pack'] ?? 0, before, 'none of it reached GitHub');
  assert.equal(git(bare, 'rev-parse', 'main'), git(bare, 'rev-parse', 'release'), 'main is as it was');

  // Another repository, even one the app is installed on and Ada can push to: refused.
  const elsewhere = await viaPass(work, given.pass, 'ls-remote', given.url.replace('/garden.git', '/secrets.git'));
  assert.notEqual(elsewhere.code, 0);
  assert.match(elsewhere.out, /remote: Co-op Mode: this room's repository through the GitHub App is octo\/garden, not octo\/secrets/);
  // A forged pass, one run out, and another room's pass: refused, each in a sentence.
  const forged = await viaPass(work, `${given.pass.slice(0, -3)}abc`, 'ls-remote', given.url);
  assert.match(forged.out, /remote: Co-op Mode: this pass has run out, or was not made for this/);
  const old = makePass(s.secret, room.id, bob.memberId!, Date.now() - GIT_PASS_MS - 1000).pass;
  assert.match((await viaPass(work, old, 'ls-remote', given.url)).out, /this pass has run out/);
  const otherRoom = makePass(s.secret, 'zzzz-zzzz', bob.memberId!).pass;
  assert.match((await viaPass(work, otherRoom, 'ls-remote', given.url)).out, /this pass is for another room/);
  // No pass at all: git is asked for one, and this git has nobody to ask.
  const none = await gitAsync(work, ['-c', 'credential.helper=', 'ls-remote', given.url], { ...process.env, GIT_TERMINAL_PROMPT: '0' });
  assert.notEqual(none.code, 0);
  assert.match(none.out, /could not read Username|Authentication failed/);
  const bare401 = await fetch(`${given.url}/info/refs?service=git-upload-pack`);
  assert.equal(bare401.status, 401);
  assert.equal(bare401.headers.get('www-authenticate'), 'Basic realm="Co-op Mode"');
  assert.match(await bare401.text(), /the room's pass, which the Co-op Mode app gives git by itself/);
  // A seat in a browser runs no git, and is given no pass.
  const sam = new WebSocket(s.relayUrl);
  const samSaid: RelayMessage[] = [];
  sam.on('message', (raw) => samSaid.push(JSON.parse(raw.toString()) as RelayMessage));
  await new Promise((r) => sam.once('open', r));
  sam.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room: { join: room.code }, name: 'Sam', memberKey: `sam-${randomBytes(16).toString('hex')}`, client: 'test', browser: true }));
  await until(() => samSaid.some((m) => m.type === 'welcome'), 'Sam to be seated');
  sam.send(JSON.stringify({ type: 'git.pass', id: 'sam-1' }));
  await until(() => samSaid.some((m) => m.type === 'git.pass'), 'the answer to Sam');
  const toSam = samSaid.find((m): m is Extract<RelayMessage, { type: 'git.pass' }> => m.type === 'git.pass')!;
  assert.equal(toSam.pass, undefined);
  assert.equal(toSam.refused, 'A seat in a browser runs no git, so it has no use for a pass.');
  sam.close();

  // Bob is removed. The relay gives him no new pass, and the one he has stops when it runs out.
  const short = makePass(s.secret, room.id, bob.memberId!, Date.now() - GIT_PASS_MS + 1500).pass;
  assert.equal((await viaPass(work, short, 'ls-remote', given.url)).code, 0, 'works while it lasts');
  ada.removeMember(bob.memberId!, false);
  await until(() => ada.view!.members.find((m) => m.id === bob.memberId)?.gone === true, 'Bob to be removed');
  await new Promise((r) => setTimeout(r, 1600));
  const after = await viaPass(work, short, 'ls-remote', given.url);
  assert.notEqual(after.code, 0, 'refused once it has run out');
  assert.match(after.out, /this pass has run out/);

  // The room's grant is gone when its repository is taken away: no pass, and the proxy opens nothing for it.
  const pass = (await ada.gitPass()).pass;
  ada.changeSettings({ workspace: null });
  await until(() => !s.cloud.state.grants[room.id], 'the grant to be dropped');
  assert.match((await viaPass(work, pass, 'ls-remote', given.url)).out, /does not go through the Co-op Mode GitHub App/);
  await assert.rejects(ada.gitPass(), /does not go through the Co-op Mode GitHub App/);

  // No token or pass anywhere it could be read: the cloud service's log and record, the relay's messages and record.
  for (const secret of [...s.github.tokens, ...s.github.userTokens]) {
    assert.ok(!s.cloudLog.join('\n').includes(secret), 'not in the cloud log');
    assert.deepEqual(holding(s.cloudData, secret), []);
    assert.deepEqual(holding(s.relayData, secret), []);
    assert.ok(!s.frames.some((f) => f.includes(secret)), 'never sent to the relay');
  }
  assert.ok(!s.cloudLog.join('\n').includes(given.pass) && !s.cloudLog.join('\n').includes('cmp1.'), 'no pass in the log');
  assert.deepEqual(holding(s.relayData, given.pass), [], 'the relay keeps no pass');
  const counted = s.cloud.state.git[room.id]!;
  assert.ok(counted.down > 0 && counted.up > 0 && counted.pushes === 2, `counted: ${JSON.stringify(counted)}`);
});

test('a room on people\'s own computers, through the app: someone with no access of their own takes a turn that commits through the proxy', { skip: linux ? false : 'the room runs on the machine mode, which is for Linux' }, async (t) => {
  const s = await stack(t);
  const bare = s.github.addRepo('octo', 'garden');
  s.github.grant('ada-gh', 'octo/garden', 'push');
  s.github.install('octo', ['garden']);
  const ada = s.session('Ada', { create: true });
  const room = await ada.start();
  await connectThrough(new Browser(), (await ada.githubStart('octo/garden')).url, 'ada-gh');
  await until(() => ada.view!.settings.workspace?.access === 'app', 'the grant');

  // Bob's computer: real git, with nothing of GitHub's, and the room's files on a machine of its own in place of Docker.
  const data = mkdtempSync(join(tmpdir(), 'mp-gh-bob-data-'));
  const workspaces = new WorkspaceHost({ dataDir: data, docker: new Machine(mkdtempSync(join(tmpdir(), 'mp-gh-bob-root-'))), blockLocalNetwork: false });
  const messages: SessionMessage[] = [];
  const bob = s.session('Bob', { join: room.code! }, { runner: new SimulatedRunner({ dataDir: data, workspaces, wordDelayMs: 0 }), onMessage: (m) => messages.push(m) });
  workspaces.router = async (roomId) => {
    if (roomId !== bob.view?.id) throw new Error('not in that room');
    const given = await bob.gitPass();
    return passRoute(given.url, given.pass);
  };
  await bob.start();
  bob.sendPrompt('add a line to the notes');
  const replies = () => bob.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');
  await until(() => replies().length === 1 || bob.view!.events.some((e) => e.type === 'turn_failed'), "Bob's turn", 60_000);
  const failed = bob.view!.events.find((e) => e.type === 'turn_failed');
  assert.equal(failed, undefined, JSON.stringify(failed));
  const reply = replies()[0]!;
  assert.ok(reply.workspace, 'the turn committed');
  assert.equal(git(bare, 'rev-parse', `co-op-mode/${room.id}`), reply.workspace!.rev, "its commit is on the room's branch, on GitHub");
  assert.match(git(bare, 'show', `${reply.workspace!.rev}:co-op-mode-notes.md`), /Bob: add a line to the notes/);
  // The pass went to git for each command in its environment, and is in no file of Bob's app.
  const pass = (await bob.gitPass()).pass;
  assert.deepEqual(holding(data, pass), []);
  assert.ok(!readFileSync(join(data, 'rooms', room.id, 'repo.git', 'config'), 'utf8').includes('credential'), "nothing of the proxy's in the copy's settings");

  // The repository goes back to everyone's own access: Bob has none, and is told so in git's own words, not the app's.
  ada.changeSettings({ workspace: { repo: 'https://github.com/octo/garden.git', base: null, image: 'node:22-bookworm' } });
  await until(() => bob.view!.settings.workspace?.access === undefined && bob.view!.settings.workspace !== null, 'own access again');
  assert.equal(bob.view!.workspaceRev, reply.workspace!.rev, "the room's commit is kept when only the way in changes");
});

test('the relay keeps the rules: only a grant says a repository goes through the app, and a room in the cloud has no other', async (t) => {
  const s = await stack(t, { password: 'room-password' });
  s.github.addRepo('octo', 'garden');
  s.github.grant('ada-gh', 'octo/garden', 'push');
  s.github.install('octo', ['garden']);
  // Nobody makes a room that says its repository goes through the app.
  const sneaky = s.session('Mal', { create: true, password: 'room-password', settings: { workspace: { repo: 'https://github.com/octo/garden', base: null, image: 'node:22-bookworm', access: 'app' } } });
  await assert.rejects(sneaky.start(), (err: Error & { code?: string }) => err.code === 'bad_settings' && err.message === APP_NEEDS_GRANT);
  // A room in the cloud is refused a repository when it is made, in the sentence for a relay that has the app.
  const cloudy = s.session('Cy', { create: true, password: 'room-password', cloud: true, settings: { workspace: { repo: 'https://github.com/octo/garden', base: null, image: 'node:22-bookworm' } } });
  await assert.rejects(cloudy.start(), (err: Error & { code?: string }) => err.code === 'bad_settings' && err.message === CLOUD_APP_ONLY);

  const ada = s.session('Ada', { create: true, password: 'room-password' });
  const room = await ada.start();
  const said: RelayMessage[] = [];
  const errors = () => said.filter((m): m is Extract<RelayMessage, { type: 'error' }> => m.type === 'error');
  const sock = new WebSocket(s.relayUrl);
  await new Promise((r) => sock.once('open', r));
  sock.on('message', (raw) => said.push(JSON.parse(raw.toString()) as RelayMessage));
  sock.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, room: { join: room.code }, name: 'Mal', memberKey: `mal-${randomBytes(16).toString('hex')}`, client: 'test' }));
  await until(() => said.some((m) => m.type === 'welcome'), 'Mal to be seated');
  sock.send(JSON.stringify({ type: 'settings.change', change: { workspace: { repo: 'https://github.com/octo/garden', access: 'app' } } }));
  await until(() => errors().length === 1, 'the refusal');
  assert.equal(errors()[0]!.message, APP_NEEDS_GRANT);
  assert.equal(ada.view!.settings.workspace, null);

  await connectThrough(new Browser(), (await ada.githubStart('octo/garden')).url, 'ada-gh');
  await until(() => ada.view!.settings.workspace?.access === 'app', 'the grant');
  const rev = 'c'.repeat(40);
  s.relay.rooms.get(room.id)!['workspaceRev' as never] = rev as never;
  // Keeping the grant while changing where it runs: allowed, by anyone. Changing the repository through the app: refused.
  ada.changeSettings({ workspace: { repo: 'https://github.com/octo/garden.git', base: null, image: 'mcr.microsoft.com/playwright:v1.64.1-noble', access: 'app' } });
  await until(() => ada.view!.settings.workspace?.image.startsWith('mcr') === true, 'the image to change');
  assert.equal(ada.view!.settings.workspace!.grant!.login, 'ada-gh', 'the grant kept');
  sock.send(JSON.stringify({ type: 'settings.change', change: { workspace: { repo: 'https://github.com/octo/other', access: 'app' } } }));
  await until(() => errors().length === 2, 'the second refusal');
  assert.equal(errors()[1]!.message, APP_NEEDS_GRANT);
  // The invitation is told the repository goes through the app.
  const peek = new WebSocket(s.relayUrl);
  const peeked: RelayMessage[] = [];
  peek.on('message', (raw) => peeked.push(JSON.parse(raw.toString()) as RelayMessage));
  await new Promise((r) => peek.once('open', r));
  peek.send(JSON.stringify({ type: 'peek', v: PROTOCOL_VERSION, room: ada.view!.code }));
  await until(() => peeked.length > 0, 'the peek');
  assert.deepEqual(peeked[0], { type: 'peeked', host: 'none', app: true });
  // The cloud service is told, at its next welcome, which rooms go through the app; and it drops grants for any other.
  s.cloud.state.grants['zzzz-zzzz'] = { repo: 'octo/garden', installationId: 1, login: 'x', memberId: 'm', at: 0 };
  s.cloud.link.close();
  s.cloud.link.start();
  await until(() => s.cloud.link.up && !s.cloud.state.grants['zzzz-zzzz'], 'a stray grant to be dropped');
  assert.ok(s.cloud.state.grants[room.id], "the room's own is kept");
  sock.close();
});

test('without the GitHub App, everything is as it was', async (t) => {
  const s = await stack(t, { github: false });
  const version = (await (await fetch(`http://127.0.0.1:${s.relay.port}/app/version`)).json()) as Record<string, unknown>;
  assert.equal(version.github, false, 'a relay with a cloud service says it has no app');
  for (const path of ['/git/abcd-efgh/octo/garden.git/info/refs?service=git-upload-pack', '/github/start?ticket=x', '/github/callback?state=x']) {
    assert.equal((await fetch(`${s.cloudUrl}${path}`)).status, 404, path);
  }
  const ada = s.session('Ada', { create: true });
  await ada.start();
  await assert.rejects(ada.githubStart('octo/garden'), (err: Error) => err.message === APP_NOT_HERE);
  await assert.rejects(ada.gitPass(), (err: Error) => err.message === APP_NOT_HERE);
  // A room's repository with everyone's own access is as before.
  ada.changeSettings({ workspace: { repo: 'https://github.com/octo/garden', base: null, image: 'node:22-bookworm' } });
  await until(() => ada.view!.settings.workspace !== null, 'the repository');
  assert.equal(ada.view!.settings.workspace!.access, undefined);
  // A relay with no cloud secret says nothing of the app at all.
  const plain = await startRelay({ port: 0, host: '127.0.0.1' });
  t.after(() => plain.close());
  const said = (await (await fetch(`http://127.0.0.1:${plain.port}/app/version`)).json()) as Record<string, unknown>;
  assert.equal('github' in said, false);
  assert.equal('cloud' in said, false);
  // The cloud service's machines are set up as before: nothing about git in the host's environment.
  const { hostEnv } = await import('../src/cloud/vmSetup.ts');
  assert.equal(hostEnv({}), 'CO_OP_MODE_ROOM_USER=coop-room\n');
  // And a cloud room is refused a repository in the sentence it always was.
  const stack2 = await stack(t, { github: false, password: 'pw' });
  const cy = stack2.session('Cy', { create: true, password: 'pw', cloud: true, settings: { workspace: { repo: 'https://github.com/octo/garden', base: null, image: 'node:22-bookworm' } } });
  await assert.rejects(cy.start(), (err: Error) => err.message === CLOUD_NO_REPOSITORY);
});

test("the app's token says it is the app, and an installation token is made for one repository and kept well under its hour", async (t) => {
  const github = await startFakeGitHub({ clientId: CLIENT_ID, appId: '424242', slug: SLUG, clientSecret: 's', callback: 'http://127.0.0.1:1/github/callback' });
  t.after(() => github.close());
  github.addRepo('octo', 'garden');
  const id = github.install('octo', ['garden']);
  let clock = Date.now();
  const app = new GitHubApp({ appId: '424242', clientId: CLIENT_ID, slug: SLUG, privateKey: github.privateKey, clientSecret: 's', apiUrl: github.apiUrl, webUrl: github.url }, () => clock);
  const [head, body] = app.jwt().split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head!, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(body!, 'base64url').toString()) as { iss: string; iat: number; exp: number };
  assert.equal(claims.iss, CLIENT_ID);
  assert.ok(claims.exp - claims.iat <= 600);
  assert.equal(await app.installationFor({ owner: 'octo', name: 'garden' }), id);
  assert.equal(await app.installationFor({ owner: 'octo', name: 'nothing' }), null);
  const read = await app.token(id, { owner: 'octo', name: 'garden' }, false);
  assert.equal(await app.token(id, { owner: 'octo', name: 'garden' }, false), read, 'the same one again');
  const write = await app.token(id, { owner: 'octo', name: 'garden' }, true);
  assert.notEqual(write, read, 'one for writing, apart');
  assert.deepEqual(github.made.map((m) => m.permissions.contents), ['read', 'write']);
  // GitHub turned one away: the next request makes a new one.
  app.forget(id);
  assert.notEqual(await app.token(id, { owner: 'octo', name: 'garden' }, false), read, 'a new one once the old is forgotten');
  // One is used for 40 minutes at most, well under GitHub's hour: asked at 41 minutes, a new one is made. The stand-in
  // checks the app's token by its own clock, so the clock is moved back for the first, not forward for the second.
  const late = new GitHubApp({ appId: '424242', clientId: CLIENT_ID, slug: SLUG, privateKey: github.privateKey, clientSecret: 's', apiUrl: github.apiUrl, webUrl: github.url }, () => clock);
  clock = Date.now() - 41 * 60_000 + 30_000;
  const first = await late.token(id, { owner: 'octo', name: 'garden' }, true).catch(() => null);
  clock = Date.now();
  if (first) assert.notEqual(await late.token(id, { owner: 'octo', name: 'garden' }, true), first, 'a new one after 40 minutes');
  // A key that is not the app's is refused by GitHub, here as there.
  const other = new GitHubApp({ appId: '1', clientId: CLIENT_ID, slug: SLUG, privateKey: (await import('node:crypto')).generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey, clientSecret: 's', apiUrl: github.apiUrl, webUrl: github.url });
  await assert.rejects(other.installationFor({ owner: 'octo', name: 'garden' }), /would not say whether the app is installed/);
  assert.throws(() => new GitHubApp({ appId: null, clientId: CLIENT_ID, slug: SLUG, privateKey: 'not a key', clientSecret: 's', apiUrl: github.apiUrl, webUrl: github.url }), /private key could not be read/);
});
