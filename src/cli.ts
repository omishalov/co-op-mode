import { writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { startClient } from './client/app.ts';
import { ClaudeCodeRunner } from './client/runners/claudeCode.ts';
import { SimulatedRunner } from './client/runners/simulated.ts';
import type { TurnRunner } from './client/runners/types.ts';
import { Docker } from './client/workspace/docker.ts';
import { serveTools } from './client/workspace/tools.ts';
import { WorkspaceHost } from './client/workspace/workspace.ts';
import { normalizeRelayUrl } from './protocol.ts';
import { startRelay } from './relay/server.ts';

declare const __VERSION__: string | undefined;
const VERSION = typeof __VERSION__ === 'undefined' ? '0.0.0-dev' : __VERSION__;

const HELP = `multiplayer ${VERSION}
Several people share one Claude Code conversation. Each turn runs on the sender's own computer and login.

Usage
  multiplayer [options]          Start the chat on this computer and open it in the browser
  multiplayer relay [options]    Run only the relay, for hosting it where everyone can reach it
  multiplayer doctor             Check that Claude Code is installed and signed in here
  multiplayer clean              Remove the containers and files that rooms with a shared repository left on this computer

Chat options
  --relay <url>      Relay to use, such as wss://example.onrender.com. Without it, a relay starts on this computer.
  --lan              Let other computers on your network reach the relay started here, and this chat page
  --name <name>      Your name in the room
  --room <code>      Join this room straight away (needs --name the first time)
  --port <n>         Port for the local chat page (default 4317)
  --runner <kind>    "claude" (default) or "sim" for canned replies with no model calls
  --claude <path>    Path to the claude program, if it is not on PATH
  --docker <path>    Path to the docker program, if it is not on PATH
  --allow-local-network
                     In rooms with a shared repository, let the container reach your home or office network.
                     By default it can reach the internet but not private addresses.
  --data <dir>       Where to keep settings and room folders (default ~/.multiplayer)
  --no-open          Do not open the browser

Relay options
  --port <n>         Port to listen on (default: $PORT, or 8787)
  --host <addr>      Address to bind (default: 0.0.0.0 when $PORT is set, otherwise 127.0.0.1)
  --data <dir>       Where to save rooms (default ./relay-data)
`;

const BOOLEAN_FLAGS = new Set(['lan', 'no-open', 'help', 'version', 'allow-local-network']);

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
  const relay = await startRelay({ port, host, dataDir, version: VERSION, log });
  console.log(`multiplayer relay ${VERSION} listening on ${host}:${relay.port}`);
  console.log(`  rooms are saved in ${dataDir}`);
  const stop = () => void relay.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

/** Started by Claude Code in a workspace room: serves the tools that run inside the room's container. */
async function runTools(flags: Record<string, string | true>): Promise<void> {
  const container = str(flags.container);
  if (!container) throw new Error('tools needs --container.');
  await serveTools({ docker: new Docker(str(flags.docker)), container, outbox: str(flags.outbox) });
}

/** Frees the disk space workspace rooms have used on this computer. */
async function runClean(flags: Record<string, string | true>): Promise<void> {
  const workspaces = new WorkspaceHost({ dataDir: str(flags.data) ?? join(homedir(), '.multiplayer'), docker: new Docker(str(flags.docker)) });
  const result = await workspaces.clean();
  if (result.problem) throw new Error(result.problem);
  console.log(
    result.containers
      ? `Removed ${result.containers} ${result.containers === 1 ? 'container' : 'containers'} and their files. Shared repositories were not touched, so each room carries on from its last commit.`
      : 'There was nothing to remove.',
  );
}

async function runDoctor(flags: Record<string, string | true>): Promise<void> {
  const dataDir = join(homedir(), '.multiplayer');
  const workspaces = new WorkspaceHost({ dataDir, docker: new Docker(str(flags.docker)) });
  const runner = new ClaudeCodeRunner({ dataDir, claudePath: str(flags.claude), workspaces });
  const info = await runner.info();
  const report = { multiplayer: VERSION, node: process.version, platform: process.platform, runner: info };
  console.log(`multiplayer ${VERSION} on ${process.platform}, Node ${process.version}`);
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
  writeFileSync('multiplayer-doctor.json', JSON.stringify(report, null, 2));
  console.log('  Wrote multiplayer-doctor.json');
  process.exitCode = info.ready ? 0 : 1;
}

async function runChat(flags: Record<string, string | true>): Promise<void> {
  const dataDir = resolve(str(flags.data) ?? join(homedir(), '.multiplayer'));
  console.log(`multiplayer ${VERSION}`);

  let relayUrl: string;
  let ownRelay: Awaited<ReturnType<typeof startRelay>> | null = null;
  if (str(flags.relay)) {
    relayUrl = normalizeRelayUrl(str(flags.relay)!);
    log(`Relay:  ${relayUrl}`);
  } else {
    const port = 8787;
    try {
      ownRelay = await startRelay({
        port,
        host: flags.lan ? '0.0.0.0' : '127.0.0.1',
        dataDir: join(dataDir, 'relay-data'),
        version: VERSION,
        log,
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
  const workspaces = new WorkspaceHost({ dataDir, docker: new Docker(str(flags.docker)), blockLocalNetwork: !flags['allow-local-network'] });
  const runner: TurnRunner =
    kind === 'sim'
      ? new SimulatedRunner({ dataDir, workspaces })
      : new ClaudeCodeRunner({ dataDir, claudePath: str(flags.claude), workspaces, log });
  const info = await runner.info();
  log(`Runner: ${info.summary}`);
  for (const problem of info.problems) log(`        Problem: ${problem}`);
  if (flags['allow-local-network']) log('        Containers in rooms with a shared repository may reach your local network.');

  const client = await startClient({
    workspaces,
    relayUrl,
    port: Number(str(flags.port) ?? 4317),
    dataDir,
    runner,
    version: VERSION,
    name: str(flags.name),
    room: str(flags.room),
    open: !flags['no-open'],
    networkAddresses: flags.lan ? lanAddresses() : undefined,
    log,
  });
  log(`Chat:   ${client.url}`);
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
  if (command === 'relay') return runRelay(flags);
  if (command === 'tools') return runTools(flags);
  if (command === 'clean') return runClean(flags);
  if (command === 'doctor') return runDoctor(flags);
  if (command === 'start') return runChat(flags);
  throw new Error(`Unknown command "${command}". Run with --help to see the options.`);
}

main().catch((err: Error) => {
  console.error(`multiplayer: ${err.message}`);
  process.exit(1);
});
