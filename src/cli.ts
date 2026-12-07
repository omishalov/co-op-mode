import spawn from 'cross-spawn';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { PRODUCT } from './brand.ts';
import { BUILD } from './build.ts';
import { startClient } from './client/app.ts';
import { fetchUpdate, httpBase, relayBuild, worthOffering } from './client/update.ts';
import { setting } from './env.ts';
import { NAMES, defaultDataDir, installApp, installedSummary, rememberedRelay } from './install.ts';
import { isNewInstall, isOldInstall, moveInstall } from './move.ts';
import { ClaudeCodeRunner } from './client/runners/claudeCode.ts';
import { CodexRunner } from './client/runners/codex.ts';
import { NotHere, ProviderRunners } from './client/runners/providers.ts';
import { SimulatedRunner } from './client/runners/simulated.ts';
import type { TurnRunner } from './client/runners/types.ts';
import { Docker } from './client/workspace/docker.ts';
import { Machine } from './client/workspace/machine.ts';
import { ROOM_LAUNCHER, RoomUser } from './client/workspace/roomUser.ts';
import { serveTools } from './client/workspace/tools.ts';
import { WorkspaceHost } from './client/workspace/workspace.ts';
import { launcherRoute } from './client/workspace/gitAccess.ts';
import { normalizeRelayUrl, normalizeRoomCode } from './protocol.ts';
import { startRelay } from './relay/server.ts';
import { BoatProvider } from './cloud/boat.ts';
import { startCloud } from './cloud/service.ts';
import type { GitHubAppSettings } from './cloud/github.ts';

declare const __VERSION__: string | undefined;
const VERSION = typeof __VERSION__ === 'undefined' ? '0.0.0-dev' : __VERSION__;
/**
 * The built app's own file. Null when this runs from source, where there is no one file to hand out, install or replace.
 * It changes once, when an install from before the rename moves while it runs: from then on the file is in the new folder.
 */
let SELF: string | null = typeof __VERSION__ === 'undefined' ? null : __filename;


const HELP = `${PRODUCT} ${VERSION}
Several people share one conversation with Claude Code, or with OpenAI's Codex. Each turn runs on the sender's
own computer and login.

Usage
  co-op-mode [options]          Start the chat on this computer and open it in the browser
  co-op-mode host [options]     Run every turn of one room on this computer, on an API key, with nobody at it
  co-op-mode relay [options]    Run only the relay, for hosting it where everyone can reach it
  co-op-mode cloud [options]    Run the cloud service: a machine of its own for each room hosted in the cloud
  co-op-mode install [options]  Put the app in place, remember a relay, and make a shortcut to start it with
  co-op-mode update             Fetch the newer build of the app from your relay, if it has one
  co-op-mode doctor             Check that Claude Code and Codex are installed and signed in here
  co-op-mode clean              Remove the containers and files that rooms with a shared repository left on this computer

Chat options
  --relay <url>      Relay to use, such as wss://example.onrender.com. Without it, the relay remembered when
                     the app was installed is used, and with none remembered a relay starts on this computer.
  --local            Start a relay on this computer, whatever relay is remembered
  --lan              Let other computers on your network reach the relay started here, and this chat page
  --name <name>      Your name in the room
  --room <code>      Join this room straight away (needs --name the first time). The room's code, or its id
                     for a room this computer already has a seat in
  --port <n>         Port for the local chat page (default 4317)
  --runner <kind>    "claude" (default: Claude Code for Claude rooms, Codex for rooms on OpenAI) or "sim" for
                     canned replies with no model calls
  --claude <path>    Path to the claude program, if it is not on PATH
  --codex <path>     Path to the codex program, if it is not on PATH
  --keep-stream      Keep what Claude Code printed during the last turn in each room, in last-turn.jsonl
                     in the room's folder on this computer. For finding out why a turn went as it did.
  --docker <path>    Path to the docker program, if it is not on PATH
  --allow-local-network
                     In rooms with a shared repository, let the container reach your home or office network.
                     By default it can reach the internet but not private addresses.
  --data <dir>       Where to keep settings and room folders (default ~/.co-op-mode)
  --no-open          Do not open the browser
  --claude-config <dir>
                     A folder for Claude Code's sign-in, used for every turn in place of the usual one.
                     Without it, the turns this computer runs as a room's host use <data>/host-claude, which
                     Settings signs in with an API key under "Where turns run", and your own turns use your
                     usual sign-in. For rooms on OpenAI the folder for hosting is <data>/host-codex, which
                     Codex signs in to from a terminal (Settings shows the command).

Host options (and the chat options above)
  --room <code>      The room to host, by its code. Needed.
  --name <name>      What the host is called in the room (default Host)
  --limit <dollars>  The most the host spends in the room in any 24 hours (default 10; 0 for no limit)
                     Claude Code has to be signed in with an API key in <data>/host-claude, or in the folder
                     --claude-config names: sign in from the app's Settings, or run "claude auth login --console"
                     with CLAUDE_CONFIG_DIR set to that folder. A host signed in with a Claude plan refuses to start.
                     For a room on OpenAI, Codex has to be signed in with an API key in <data>/host-codex: run
                     "codex login --with-api-key" with CODEX_HOME set to that folder and the key on its input.
                     A host signed in there with a ChatGPT plan refuses to host.
  --machine          This computer is the room's own, such as its machine in the cloud: a room with a
                     repository works directly in /workspace here, with no Docker. The cloud service starts
                     its hosts this way. With CO_OP_MODE_ROOM_USER set to a user that sudo lets this one start
                     ${ROOM_LAUNCHER} as (the cloud's setup makes one), Claude Code and everything it
                     runs run as that user, which cannot read this app's files.

Install options
  --relay <url>      The relay to use from now on, without typing it again
  --room <code>      Open with this room code filled in, for someone who was invited to a room
  --no-shortcut      Do not make a shortcut on the Desktop or in the applications menu
  --no-start         Do not start the app once it is installed
  --data <dir>       Where to keep settings and the app itself (default ~/.co-op-mode)

Relay options
  --port <n>         Port to listen on (default: $PORT, or 8787)
  --host <addr>      Address to bind (default: 0.0.0.0 when $PORT is set, otherwise 127.0.0.1)
  --data <dir>       Where to save rooms (default ./relay-data)
  --password <text>  A password that making a room on this relay needs. Joining a room needs only its code.
                     Better set as CO_OP_MODE_RELAY_PASSWORD: a flag can be seen in the list of running
                     programs. The flag wins if both are set. Empty means no password.
  --trust-proxy <n>  How many proxies sit in front of the relay (default 0, also CO_OP_MODE_TRUST_PROXY).
                     Wrong room codes are counted by network address, and behind a proxy that address is
                     read from the X-Forwarded-For header. Leave it at 0 for a relay people reach directly.
                     The relay's log says how many to set when requests arrive through a proxy.
  --forget-rooms-before <when>
                     Delete every saved room made before this moment, with its files, when the relay
                     starts (also CO_OP_MODE_FORGET_ROOMS_BEFORE). A date and time that has passed, such
                     as 2026-12-06T02:00:00Z. For starting again with an empty relay. It cannot be undone.
  CO_OP_MODE_CLOUD_SECRET, in the environment only: the secret a cloud service shows to connect. With it and a
                     password, people with the password can make rooms hosted in the cloud.

Cloud service options (each also from the environment; secrets only from there)
  --relay <url>      The relay to serve (CO_OP_MODE_CLOUD_RELAY), such as wss://relay.example.com
  --url <url>        This service's own public address (CO_OP_MODE_CLOUD_URL), which rooms' machines reach
                     the model proxy at, such as https://cloud.example.com
  --port <n>         Port to listen on (default: $PORT, or 8788)
  --data <dir>       Where to keep its record of rooms, machines and spending (default ./cloud-data)
  Secrets, from the environment only: CO_OP_MODE_CLOUD_SECRET (the same as the relay's), ANTHROPIC_API_KEY,
  BOAT_API_KEY, and CO_OP_MODE_CLOUD_STATUS_PASSWORD for the page at /status.
  Limits: CO_OP_MODE_CLOUD_ROOM_LIMIT (dollars a room in any 24 hours, default 5), CO_OP_MODE_CLOUD_MONTHLY_LIMIT
  (dollars in all each calendar month, default 50), CO_OP_MODE_CLOUD_MAX_VMS (machines awake at once, default 3),
  CO_OP_MODE_CLOUD_IDLE_MINUTES (default 15), CO_OP_MODE_CLOUD_VM_SIZE (Boat's small, default, large; default small).
`;

const BOOLEAN_FLAGS = new Set(['lan', 'no-open', 'help', 'version', 'allow-local-network', 'local', 'no-shortcut', 'no-start', 'keep-stream', 'machine']);

function parseArgs(argv: string[]): { command: string; flags: Record<string, string | true> } {
  const flags: Record<string, string | true> = {};
  let command = 'start';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h') flags.help = true;
    else if (arg === '-v') flags.version = true;
    else if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=', 2) as [string, string | undefined];
      if (BOOLEAN_FLAGS.has(key)) flags[key] = true;
      else {
        const value = inline ?? argv[++i];
        if (value === undefined) throw new Error(`--${key} needs a value.`);
        flags[key] = value;
      }
    } else if (i === 0) command = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  return { command, flags };
}

const str = (v: string | true | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
const log = (line: string) => console.log(`  ${line}`);

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a!.address);
}

async function runRelay(flags: Record<string, string | true>): Promise<void> {
  const hosted = Boolean(process.env.PORT);
  const port = Number(str(flags.port) ?? process.env.PORT ?? 8787);
  const host = str(flags.host) ?? (hosted ? '0.0.0.0' : '127.0.0.1');
  const dataDir = resolve(str(flags.data) ?? 'relay-data');
  // The flag wins over the environment, and an empty value is no password. The password is never printed.
  const password = str(flags.password) ?? setting('RELAY_PASSWORD') ?? '';
  const trustText = (str(flags['trust-proxy']) ?? setting('TRUST_PROXY') ?? '0').trim() || '0';
  if (!/^\d{1,2}$/.test(trustText)) throw new Error('--trust-proxy (or CO_OP_MODE_TRUST_PROXY) is how many proxies sit in front of the relay: 0, 1, 2 and so on.');
  // For starting again with an empty relay: rooms made before this moment are deleted when the relay starts.
  const forgetText = (str(flags['forget-rooms-before']) ?? setting('FORGET_ROOMS_BEFORE') ?? '').trim();
  const forgetBefore = forgetText ? Date.parse(forgetText) : undefined;
  if (forgetBefore !== undefined && Number.isNaN(forgetBefore)) {
    throw new Error('--forget-rooms-before (or CO_OP_MODE_FORGET_ROOMS_BEFORE) takes a date and time, such as 2026-12-06T02:00:00Z.');
  }
  // A moment still to come would go on deleting new rooms at every restart until it arrived.
  if (forgetBefore !== undefined && forgetBefore > Date.now()) {
    throw new Error('--forget-rooms-before (or CO_OP_MODE_FORGET_ROOMS_BEFORE) must be a moment that has already passed.');
  }
  // The relay hands out the very file it runs, so whoever installs from it gets a build that speaks its protocol.
  // The secret a cloud service shows to connect. Only the environment holds it: a flag can be read in the list of programs.
  const cloudSecret = (setting('CLOUD_SECRET') ?? '').trim();
  if (cloudSecret && cloudSecret.length < 16) throw new Error('CO_OP_MODE_CLOUD_SECRET is too short to keep a cloud service apart from a guess. Use at least 16 characters, such as the output of "openssl rand -hex 32".');
  const relay = await startRelay({ port, host, dataDir, version: VERSION, log, appFile: SELF, build: BUILD, password, trustProxies: Number(trustText), ...(forgetBefore === undefined ? {} : { forgetBefore }), ...(cloudSecret ? { cloudSecret } : {}) });
  console.log(`${PRODUCT} relay ${VERSION} listening on ${host}:${relay.port}`);
  if (cloudSecret) log(password ? 'A cloud service may connect, with the secret this relay was given. People with the password can then host rooms in the cloud.' : 'A cloud service may connect, but rooms are hosted in the cloud only on a relay with a password for making rooms.');
  console.log(`  rooms are saved in ${dataDir}`);
  const stop = () => void relay.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

/**
 * The cloud service. Every secret comes from the environment, where a host such as Render keeps it, and the two keys are
 * taken out of this program's own environment once read, so that nothing it starts could inherit them.
 */
async function runCloud(flags: Record<string, string | true>): Promise<void> {
  const env = (name: string): string => (process.env[name] ?? '').trim();
  const need = (value: string, what: string): string => {
    if (!value) throw new Error(`${what} is not set.`);
    return value;
  };
  const number = (name: string, fallback: number, check: (n: number) => boolean): number => {
    const text = (setting(name) ?? '').trim();
    const value = text ? Number(text) : fallback;
    if (!Number.isFinite(value) || !check(value)) throw new Error(`CO_OP_MODE_${name} is not a number that makes sense here.`);
    return value;
  };
  const relay = need(str(flags.relay) ?? (setting('CLOUD_RELAY') ?? '').trim(), 'The relay (--relay, or CO_OP_MODE_CLOUD_RELAY)');
  const publicUrl = need(str(flags.url) ?? (setting('CLOUD_URL') ?? '').trim(), "This service's own address (--url, or CO_OP_MODE_CLOUD_URL)");
  if (!/^https?:\/\/[^\s/]+/.test(publicUrl)) throw new Error("This service's own address must start with https:// (or http:// for a test on one computer).");
  const secret = need((setting('CLOUD_SECRET') ?? '').trim(), 'CO_OP_MODE_CLOUD_SECRET');
  if (secret.length < 16) throw new Error('CO_OP_MODE_CLOUD_SECRET is too short. Use at least 16 characters, such as the output of "openssl rand -hex 32".');
  const anthropicKey = need(env('ANTHROPIC_API_KEY'), 'ANTHROPIC_API_KEY, the key every room in the cloud spends,');
  const boatKey = need(env('BOAT_API_KEY'), 'BOAT_API_KEY, for making the rooms\' machines,');
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.BOAT_API_KEY;
  const github = githubAppSettings();
  const hosted = Boolean(process.env.PORT);
  const provider = new BoatProvider({
    apiUrl: env('BOAT_API_URL') || 'https://boat.dev/api/v1',
    apiKey: boatKey,
    size: (setting('CLOUD_VM_SIZE') ?? '').trim() || 'small',
    backstopSeconds: Math.round(number('CLOUD_BACKSTOP_HOURS', 3, (n) => n > 0 && n <= 24 * 30) * 3600),
  });
  const trustText = (setting('TRUST_PROXY') ?? '0').trim() || '0';
  const cloud = await startCloud({
    relay,
    secret,
    publicUrl,
    anthropicKey,
    anthropicUrl: (setting('CLOUD_ANTHROPIC_URL') ?? '').trim() || 'https://api.anthropic.com',
    statusPassword: (setting('CLOUD_STATUS_PASSWORD') ?? '') || null,
    roomLimitUsd: number('CLOUD_ROOM_LIMIT', 5, (n) => n > 0),
    monthlyLimitUsd: number('CLOUD_MONTHLY_LIMIT', 50, (n) => n > 0),
    maxVms: Math.floor(number('CLOUD_MAX_VMS', 3, (n) => n >= 1)),
    idleMs: number('CLOUD_IDLE_MINUTES', 15, (n) => n > 0) * 60_000,
    dataDir: resolve(str(flags.data) ?? ((setting('CLOUD_DATA') ?? '').trim() || 'cloud-data')),
    port: Number(str(flags.port) ?? process.env.PORT ?? 8788),
    host: str(flags.host) ?? (hosted ? '0.0.0.0' : '127.0.0.1'),
    trustProxies: /^\d{1,2}$/.test(trustText) ? Number(trustText) : 0,
    provider,
    github,
    log,
  });
  console.log(`${PRODUCT} cloud service ${VERSION} listening on port ${cloud.port}, for the relay at ${cloud.link.url}`);
  log(`Rooms' machines reach the model at ${publicUrl.replace(/\/+$/, '')}/model, on ${provider.name}.`);
  log(setting('CLOUD_STATUS_PASSWORD') ? 'The status page is at /status, behind its password.' : 'The status page is off: set CO_OP_MODE_CLOUD_STATUS_PASSWORD to see it.');
  const stop = () => void cloud.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

/**
 * The Co-op Mode GitHub App, for the cloud service, from its settings: none of them set, there is no app, and nothing
 * changes. The two secrets, the private key and the client secret, are read once and taken out of this program's
 * environment, as the model key is. The key comes as PEM text, with "\n" for line breaks where a dashboard cannot hold
 * them, or as a file, such as one of Render's secret files under /etc/secrets.
 */
function githubAppSettings(): GitHubAppSettings | null {
  const env = (name: string): string => (process.env[name] ?? '').trim();
  const keyFile = env('GITHUB_APP_PRIVATE_KEY_FILE');
  const keyText = (process.env.GITHUB_APP_PRIVATE_KEY ?? '').trim();
  const clientSecret = env('GITHUB_APP_CLIENT_SECRET');
  delete process.env.GITHUB_APP_PRIVATE_KEY;
  delete process.env.GITHUB_APP_CLIENT_SECRET;
  const appId = (setting('GITHUB_APP_ID') ?? '').trim();
  const clientId = (setting('GITHUB_CLIENT_ID') ?? '').trim();
  const slug = (setting('GITHUB_APP_SLUG') ?? '').trim();
  const given = { CO_OP_MODE_GITHUB_CLIENT_ID: clientId, CO_OP_MODE_GITHUB_APP_SLUG: slug, 'GITHUB_APP_PRIVATE_KEY (or GITHUB_APP_PRIVATE_KEY_FILE)': keyText || keyFile, GITHUB_APP_CLIENT_SECRET: clientSecret };
  const set = Object.entries(given).filter(([, value]) => value);
  if (!set.length && !appId) return null;
  const missing = Object.entries(given).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) throw new Error(`The GitHub App is half set up: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. Set all of them, or none, to run without it.`);
  if (!/^[A-Za-z0-9.]{8,60}$/.test(clientId)) throw new Error('CO_OP_MODE_GITHUB_CLIENT_ID does not look like a GitHub App\'s client ID, such as Iv23li...');
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) throw new Error('CO_OP_MODE_GITHUB_APP_SLUG is the app\'s name in its address, github.com/apps/<slug>, in lower case.');
  if (appId && !/^\d{1,12}$/.test(appId)) throw new Error('CO_OP_MODE_GITHUB_APP_ID is a number, shown on the app\'s page on GitHub.');
  let privateKey = keyText;
  if (!privateKey) {
    try {
      privateKey = readFileSync(keyFile, 'utf8');
    } catch (err) {
      throw new Error(`GITHUB_APP_PRIVATE_KEY_FILE could not be read: ${(err as Error).message}`);
    }
  }
  // A key pasted into one line of a dashboard keeps its line breaks as "\n".
  privateKey = privateKey.replace(/\\n/g, '\n').trim();
  return {
    appId: appId || null,
    clientId,
    slug,
    privateKey,
    clientSecret,
    apiUrl: ((setting('GITHUB_API_URL') ?? '').trim() || 'https://api.github.com').replace(/\/+$/, ''),
    webUrl: ((setting('GITHUB_URL') ?? '').trim() || 'https://github.com').replace(/\/+$/, ''),
  };
}

/** Started by Claude Code in a workspace room: serves the tools that run inside the room's container. */
async function runTools(flags: Record<string, string | true>): Promise<void> {
  const container = str(flags.container);
  if (!container) throw new Error('tools needs --container.');
  // On a host whose machine is the room's, the tools work on the machine itself. There the tool server runs as the
  // room's own user, which is who it was started as, with the helpers in the folder the host put them in.
  const engine = str(flags['machine-root']) ? new Machine(str(flags['machine-root']), { binDir: str(flags['machine-bin']) }) : new Docker(str(flags.docker));
  await serveTools({ docker: engine, container, outbox: str(flags.outbox) });
}

/** Frees the disk space workspace rooms have used on this computer. */
async function runClean(flags: Record<string, string | true>): Promise<void> {
  const workspaces = new WorkspaceHost({ dataDir: resolve(str(flags.data) ?? defaultDataDir()), docker: new Docker(str(flags.docker)) });
  const result = await workspaces.clean();
  if (result.problem) throw new Error(result.problem);
  console.log(
    result.containers
      ? `Removed ${result.containers} ${result.containers === 1 ? 'container' : 'containers'} and their files. Shared repositories were not touched, so each room carries on from its last commit.`
      : 'There was nothing to remove.',
  );
}

async function runDoctor(flags: Record<string, string | true>): Promise<void> {
  const dataDir = resolve(str(flags.data) ?? defaultDataDir());
  const workspaces = new WorkspaceHost({ dataDir, docker: new Docker(str(flags.docker)) });
  const claudeConfig = str(flags['claude-config']) ? resolve(str(flags['claude-config'])!) : undefined;
  const runner = new ClaudeCodeRunner({ dataDir, claudePath: str(flags.claude), workspaces, claudeConfig });
  const info = await runner.info();
  const codex = await new CodexRunner({ dataDir, codexPath: str(flags.codex), hostHome: join(dataDir, 'host-codex') }).info();
  const report = { 'co-op-mode': VERSION, node: process.version, platform: process.platform, runner: info, codex };
  console.log(`${PRODUCT} ${VERSION} on ${process.platform}, Node ${process.version}`);
  console.log(`  ${info.summary}`);
  const program = info.details.program;
  if (typeof program === 'string' && program !== 'claude') console.log(`  Found at ${program}, which is not on PATH. That is fine: it will be used from there.`);
  for (const problem of info.problems) console.log(`  Problem: ${problem}`);
  console.log(info.ready ? '  Ready to run turns on this computer.' : '  Not ready yet. Fix the problem above and run this again.');
  console.log(
    info.workspace.ready
      ? `  Rooms with a shared repository: ready (Docker ${info.details.docker}, git ${info.details.git}).`
      : `  Rooms with a shared repository: not ready. ${info.workspace.problems.join(' ')}`,
  );
  // Codex is needed only for rooms on OpenAI, so a computer without it is still ready for Claude rooms.
  console.log(`  For rooms on OpenAI: ${codex.summary}`);
  const codexProgram = codex.details.program;
  if (typeof codexProgram === 'string' && codexProgram !== 'codex') console.log(`  Found at ${codexProgram}, which is not on PATH. That is fine: it will be used from there.`);
  for (const problem of codex.problems) console.log(`  Problem: ${problem}`);
  console.log(codex.ready ? '  Ready to run turns in rooms on OpenAI.' : '  Not ready for rooms on OpenAI. Claude rooms are not affected.');
  writeFileSync('co-op-mode-doctor.json', JSON.stringify(report, null, 2));
  console.log('  Wrote co-op-mode-doctor.json');
  process.exitCode = info.ready || codex.ready ? 0 : 1;
}

/**
 * Moves an install from before the rename to the new folder, when this is the app that install put in place, or
 * when this is the installer. Says in one line what a person needs to know, and nothing when there is nothing to say.
 */
function settleInstall(opts: { shortcuts?: boolean; installing?: boolean }): void {
  if (!SELF) return;
  const home = homedir();
  const fromOld = isOldInstall(SELF, home);
  if (!opts.installing && !fromOld && !isNewInstall(SELF, home)) return;
  // CO_OP_MODE_NO_SHORTCUT, which the install scripts read, also keeps a move from making shortcuts.
  const moved = moveInstall({ home, shortcuts: opts.shortcuts !== false && !setting('NO_SHORTCUT') });
  if (moved.state === 'failed') console.log(moved.line);
  else if (moved.state === 'both' && fromOld) console.log(`Both ${moved.old} and ${moved.fresh} are here. Co-op Mode uses ${moved.fresh}, and leaves ${moved.old} as it is.`);
  else if (moved.state === 'moved') {
    console.log(`Co-op Mode moved its folder from ${moved.old} to ${moved.fresh}, with your settings and rooms.`);
    for (const note of moved.notes) console.log(note);
    // The file this is running from has moved with the folder. Updates and restarts use where it is now.
    if ((fromOld || isNewInstall(SELF, home)) && moved.appFile) SELF = moved.appFile;
  }
}

/** Puts the app in place on this computer, with a shortcut, and starts it. The install scripts a relay hands out end here. */
async function runInstall(flags: Record<string, string | true>): Promise<void> {
  if (!SELF) throw new Error(`install works from the built app, dist/${NAMES.app}. Run "npm run build" first.`);
  // An install from before the rename is moved first, so that it is not installed a second time, empty.
  if (!str(flags.data)) settleInstall({ shortcuts: !flags['no-shortcut'], installing: true });
  const dataDir = resolve(str(flags.data) ?? defaultDataDir());
  const done = installApp({ dataDir, self: SELF, relay: str(flags.relay) ?? null, shortcuts: !flags['no-shortcut'] });
  for (const line of installedSummary(done)) console.log(line);
  const room = str(flags.room) ? normalizeRoomCode(str(flags.room)!) : '';
  if (flags['no-start']) {
    // Not started, so the code an invitation brought would be lost unless it is said here.
    if (room) console.log(`To join the room you were invited to, start ${PRODUCT} and enter ${room} under "Someone gave you a code".`);
    return;
  }
  console.log('');
  // Started from where it now lives, so that an update later replaces the right file.
  const args = [done.appFile, ...(str(flags.data) ? ['--data', dataDir] : []), ...(room ? ['--room', room] : [])];
  const child = spawn(process.execPath, args, { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {});
  await new Promise<void>((done) => child.on('exit', (code) => ((process.exitCode = code ?? 0), done())));
}

/** Fetches the relay's build when it is a later one. Running this is the person saying yes to it. */
async function runUpdate(flags: Record<string, string | true>): Promise<void> {
  if (!SELF) throw new Error('update works from the built app, not from source.');
  const dataDir = resolve(str(flags.data) ?? defaultDataDir());
  const relay = str(flags.relay) ? normalizeRelayUrl(str(flags.relay)!) : rememberedRelay(dataDir);
  if (!relay) throw new Error('No relay is remembered on this computer. Say which one with --relay.');
  const offered = await relayBuild(relay);
  if (!offered) throw new Error(`The relay at ${relay} could not be reached, or has no build of the app to hand out.`);
  if (!worthOffering(offered)) return void console.log('This is already the latest build your relay has.');
  await fetchUpdate(relay, offered, SELF);
  console.log(`Updated to the build from ${new Date(offered.time * 1000).toLocaleDateString()}. Start ${PRODUCT} again to use it.`);
}

async function runChat(flags: Record<string, string | true>): Promise<void> {
  const dataDir = resolve(str(flags.data) ?? defaultDataDir());
  console.log(`${PRODUCT} ${VERSION}`);

  const hosting = flags.hosting === true;
  if (flags.machine === true && !hosting) throw new Error('--machine is for a host, whose computer is the room\'s own: co-op-mode host --machine.');
  // --machine: this computer is the room's own, such as its VM in the cloud, so a room with a repository works on it
  // directly, in /workspace, with no Docker. The machine is the sandbox, so there is no network block either.
  // CO_OP_MODE_ROOM_USER: the machine was set up with two users (see src/cloud/vmSetup.ts). This program is the host's;
  // Claude Code and every command it runs are the room user's, which reaches none of this program's files, and this
  // program reaches the room's files only as that user.
  const machineRoot = setting('MACHINE_ROOT') || '/';
  const roomUserName = flags.machine === true ? (setting('ROOM_USER') ?? '').trim() : '';
  let roomUser: RoomUser | null = null;
  if (roomUserName) {
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(roomUserName)) throw new Error('CO_OP_MODE_ROOM_USER is not a user name.');
    // The launcher is where the machine's setup put it. A test machine's "/" is a folder of its own.
    roomUser = new RoomUser({ name: roomUserName, launcher: machineRoot === '/' ? ROOM_LAUNCHER : join(machineRoot, ROOM_LAUNCHER), path: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' });
    await roomUser.ready();
  }
  const roomData = roomUser ? join(roomUser.home, '.co-op-mode') : null;
  // Claude Code is told which folder to keep its sign-in in each time it is started, never for the whole app, and
  // nothing in the folder is read here. The turns this computer runs as a room's host use a folder kept for hosting,
  // signed in with an API key while its owner's usual sign-in stays as it is. --claude-config names one folder for
  // everything. An app started only to host runs nothing but hosted turns, so the folder for hosting is its only one.
  // As the room's user, Claude Code's folder is that user's, and the room's token is its sign-in.
  const hostFolder = roomData ? join(roomData, 'claude') : join(dataDir, 'host-claude');
  const claudeConfig = roomData ? hostFolder : str(flags['claude-config']) ? resolve(str(flags['claude-config'])!) : hosting ? hostFolder : undefined;
  // The same for Codex, in rooms on OpenAI: its folder for hosting, given as CODEX_HOME to the turns this computer hosts.
  const codexHostFolder = join(dataDir, 'host-codex');
  if (hosting && !str(flags.room)) throw new Error('Say which room to host with --room.');
  const limit = str(flags.limit) === undefined ? 10 : Number(str(flags.limit));
  if (hosting && !(Number.isFinite(limit) && limit >= 0)) throw new Error('--limit is a number of dollars, such as 10. Use 0 for no limit.');

  let relayUrl: string;
  let ownRelay: Awaited<ReturnType<typeof startRelay>> | null = null;
  const remembered = flags.local || flags.lan ? null : rememberedRelay(dataDir);
  if (str(flags.relay)) {
    relayUrl = normalizeRelayUrl(str(flags.relay)!);
    log(`Relay:  ${relayUrl}`);
  } else if (remembered) {
    relayUrl = remembered;
    log(`Relay:  ${relayUrl}`);
    log('        remembered from when the app was installed. Use --local for a relay on this computer.');
  } else {
    const port = 8787;
    try {
      ownRelay = await startRelay({
        port,
        host: flags.lan ? '0.0.0.0' : '127.0.0.1',
        dataDir: join(dataDir, 'relay-data'),
        version: VERSION,
        log,
        appFile: SELF,
        build: BUILD,
      });
      log(`Relay:  started on this computer, port ${port}`);
      if (flags.lan) for (const ip of lanAddresses()) log(`        others on your network can use --relay ${ip}:${port}`);
      else log('        only this computer can reach it. Use --lan, or --relay with a hosted relay, to bring someone else in.');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      log(`Relay:  port ${port} is already in use, so using the relay that is running there`);
    }
    relayUrl = `ws://127.0.0.1:${port}/ws`;
  }

  const kind = str(flags.runner) ?? 'claude';
  if (kind !== 'claude' && kind !== 'sim') throw new Error('--runner must be "claude" or "sim".');
  const machine = flags.machine === true ? new Machine(machineRoot, roomUser && roomData ? { room: roomUser, binDir: join(roomData, 'bin') } : {}) : null;
  const workspaces = machine
    ? new WorkspaceHost({ dataDir, docker: machine, blockLocalNetwork: false })
    : new WorkspaceHost({ dataDir, docker: new Docker(str(flags.docker)), blockLocalNetwork: !flags['allow-local-network'] });
  // On a room's machine in the cloud, a repository that goes through the GitHub App is reached at the cloud service's git
  // proxy, which the machine's setup named, with the room's token, which git asks the launcher for as the room's user.
  const gitProxy = (setting('GIT_PROXY') ?? '').trim();
  if (roomUser && gitProxy) {
    if (!/^https?:\/\/[^\s]+$/.test(gitProxy)) throw new Error('CO_OP_MODE_GIT_PROXY is not an address.');
    workspaces.router = async (roomId, settings) => launcherRoute(gitProxy, roomId, settings, roomUser!);
  } else if (roomUser) {
    workspaces.router = async () => {
      throw new Error("This room's machine was set up before its cloud service had the GitHub App, so it does not know where the git proxy is. It is set up again the next time it wakes.");
    };
  }
  const simCost = Number(str(flags['sim-cost']));
  const runner: TurnRunner =
    kind === 'sim'
      ? new SimulatedRunner({ dataDir, workspaces, ...(simCost > 0 ? { costUsd: simCost } : {}) })
      : new ProviderRunners(
          new ClaudeCodeRunner({
            dataDir,
            claudePath: str(flags.claude),
            workspaces,
            log,
            keepStream: flags['keep-stream'] === true,
            claudeConfig,
            hostConfig: hostFolder,
            ...(roomUser && roomData ? { room: { user: roomUser, dataDir: roomData } } : {}),
          }),
          // A room's machine in the cloud runs Claude rooms only, and everything there that reads the room's words runs as
          // the room's own user. Codex has no way to run as that user yet, so it is not run there at all.
          roomUser
            ? new NotHere('codex', "A room's machine in the cloud runs Claude only, so it cannot host a room on OpenAI.")
            : new CodexRunner({ dataDir, codexPath: str(flags.codex), log, keepStream: flags['keep-stream'] === true, ...(hosting ? { codexHome: codexHostFolder } : { hostHome: codexHostFolder }) }),
        );
  const info = await runner.info();
  log(`Runner: ${info.summary}`);
  for (const problem of info.problems) log(`        Problem: ${problem}`);
  const codexInfo = info.providers?.openai;
  if (codexInfo) {
    log(`        For rooms on OpenAI: ${codexInfo.summary}`);
    for (const problem of codexInfo.problems) log(`        Problem: ${problem}`);
  }
  // A host that can host a room on OpenAI, with Codex signed in with a key, is checked once it knows the room it is in.
  const codexHosts = hosting && codexInfo?.paidBy === 'key';
  if (hosting && !codexHosts) {
    // Said before anything is joined, so that a computer signed in the wrong way never offers to host at all.
    const there = kind === 'claude' && claudeConfig ? ` with CLAUDE_CONFIG_DIR set to ${claudeConfig}` : '';
    // Which room it is, and so which program it runs on, is known only once it is joined: the sentence for Codex goes with Claude's.
    const codexToo = codexInfo && !roomUser
      ? ` For a room on OpenAI, Codex has to be signed in with an API key in ${codexHostFolder}${codexInfo.paidBy === 'plan' ? ', and it is signed in there with a ChatGPT plan, which cannot host' : ''}: pipe the key to "codex login --with-api-key" with CODEX_HOME set to that folder.`
      : '';
    if (info.paidBy === 'plan') {
      throw new Error(
        'Claude Code is signed in for hosting with a Claude plan. A host runs turns that other people asked for, and a plan is for its own subscriber. ' +
          `Sign out and sign in again with an API key: in the app's Settings, under "Where turns run", or run "claude auth logout" and then "claude auth login --console"${there}.${codexToo}`,
      );
    }
    if (info.paidBy !== 'key' && info.paidBy !== 'nothing') {
      throw new Error(
        (info.details.loggedIn === false
          ? `Claude Code is not signed in for hosting on this computer. Sign in with an API key in the app's Settings, under "Where turns run", or run "claude auth login --console"${there}.`
          : 'Claude Code did not say how it is signed in, so this computer cannot host. Run "claude auth status" to see.') + codexToo,
      );
    }
  }
  if (hosting && kind === 'claude' && !roomUser) log(codexHosts ? '        Rooms on OpenAI: Codex is signed in for hosting with an API key.' : '        Rooms on OpenAI: Codex is not signed in for hosting with an API key, so a room on OpenAI cannot be hosted here.');
  if (hosting) {
    log(`Host:   every turn in room ${str(flags.room)} runs here, ${info.paidBy === 'key' || codexHosts ? 'on the API key used here for hosting' : 'with canned replies'}`);
    log(`        ${limit > 0 ? `at most $${limit.toFixed(2)} in any 24 hours` : 'with no limit on spending'}`);
  }
  if (flags['allow-local-network']) log('        Containers in rooms with a shared repository may reach your local network.');

  // An invitation is a page on the relay, so it needs an address other people can open.
  const lan = flags.lan ? lanAddresses()[0] : undefined;
  const inviteBase = ownRelay ? (lan ? `http://${lan}:8787` : null) : httpBase(relayUrl);
  // After an update the app starts itself again with the same page address, so the page that is open carries on.
  const restart = (room: string | null): void => {
    const drop = new Set(['--room', '--port']);
    const kept: string[] = [];
    const given = process.argv.slice(2);
    for (let i = 0; i < given.length; i++) {
      const arg = given[i]!;
      if (arg === '--no-open' || [...drop].some((flag) => arg.startsWith(`${flag}=`))) continue;
      if (drop.has(arg)) i += 1;
      else kept.push(arg);
    }
    const args = [SELF!, ...kept, '--port', String(client.port), '--no-open', ...(room ? ['--room', room] : [])];
    void Promise.all([client.close(), ownRelay?.close()]).then(() => {
      process.removeAllListeners('SIGINT');
      process.removeAllListeners('SIGTERM');
      // This process stays only to hand the window over. Stopping reaches the new one directly.
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {});
      const child = spawn(process.execPath, args, { stdio: 'inherit', env: { ...process.env, CO_OP_MODE_TOKEN: client.token } });
      child.on('exit', (code) => process.exit(code ?? 0));
    });
  };

  const client = await startClient({
    workspaces,
    relayUrl,
    // An app that has not updated since the rename passes it under the old name when it restarts as this one.
    token: setting('TOKEN'),
    inviteBase,
    // A relay started here runs this same file, so it has nothing newer to offer.
    update: SELF && !ownRelay ? { self: SELF, restart } : undefined,
    port: Number(str(flags.port) ?? 4317),
    dataDir,
    runner,
    version: VERSION,
    name: str(flags.name) ?? (hosting ? 'Host' : undefined),
    room: str(flags.room),
    ...(hosting
      ? {
          host: {
            room: str(flags.room)!,
            limitUsd: limit > 0 ? limit : null,
            failed: (why: string) => {
              console.error(`co-op-mode: the host could not join room ${str(flags.room)}: ${why}`);
              process.exit(1);
            },
          },
        }
      : {}),
    open: !flags['no-open'],
    networkAddresses: flags.lan ? lanAddresses() : undefined,
    log,
  });
  // On a room's own machine nobody opens the page, and its key is not for the machine's log.
  log(flags.machine === true ? `Chat:   on port ${client.port} of this machine, with its key kept off this log` : `Chat:   ${client.url}`);
  for (const networkUrl of client.networkUrls) log(`        from another device on your network: ${networkUrl}`);
  if (client.networkUrls.length) log('        Anyone with this link can send messages that run on your Claude Code. Share it only with yourself.');
  console.log('Press Ctrl+C to stop.');

  const stop = () => void Promise.all([client.close(), ownRelay?.close()]).then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === 'help') return void console.log(HELP);
  if (flags.version) return void console.log(VERSION);
  // Started from where an install from before the rename put it: the install moves first. Never from anywhere else.
  if ((command === 'start' || command === 'host' || command === 'update') && !str(flags.data)) settleInstall({});
  if (command === 'relay') return runRelay(flags);
  if (command === 'cloud') return runCloud(flags);
  if (command === 'tools') return runTools(flags);
  if (command === 'clean') return runClean(flags);
  if (command === 'doctor') return runDoctor(flags);
  if (command === 'install') return runInstall(flags);
  if (command === 'update') return runUpdate(flags);
  if (command === 'start') return runChat(flags);
  // The app with nobody at it: it joins the one room and runs that room's turns.
  if (command === 'host') return runChat({ ...flags, hosting: true, 'no-open': true });
  throw new Error(`Unknown command "${command}". Run with --help to see the options.`);
}

main().catch((err: Error) => {
  console.error(`co-op-mode: ${err.message}`);
  process.exit(1);
});
