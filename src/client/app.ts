import spawn from 'cross-spawn';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { LIMITS, normalizeRoomCode, type RoomSettings, type RoomSnapshot } from '../protocol.ts';
import type { RunnerInfo, TurnRunner } from './runners/types.ts';
import { RoomSession, type ConnectionStatus, type SessionMessage } from './session.ts';

declare const __UI_ASSETS__: Record<string, string> | undefined;

export interface ClientOptions {
  relayUrl: string;
  port: number;
  dataDir: string;
  runner: TurnRunner;
  version: string;
  name?: string;
  /** Join this room as soon as the client starts. */
  room?: string;
  open: boolean;
  /**
   * This computer's addresses on the local network. When given, the chat page also listens on them,
   * so the same person can use it from another device. Anyone who has the printed link can send turns.
   */
  networkAddresses?: string[];
  log: (line: string) => void;
}

export interface RunningClient {
  url: string;
  /** The same page at each network address, when the client was started with some. */
  networkUrls: string[];
  port: number;
  close(): Promise<void>;
}

/** What the browser UI may ask the local client to do. */
export type UiCommand =
  | { type: 'ui.hello' }
  | { type: 'ui.create'; name: string; model?: string; effort?: string; web?: boolean; repo?: string; base?: string; image?: string }
  | { type: 'ui.join'; code: string; name: string }
  | { type: 'ui.send'; text: string }
  | { type: 'ui.cancel' }
  /** Stop someone else's turn that has been running for a long time. */
  | { type: 'ui.stop' }
  | { type: 'ui.leave' };

/** What the local client tells the browser UI, on top of forwarded session messages. */
export type UiMessage =
  | SessionMessage
  | {
      type: 'local.init';
      version: string;
      relayUrl: string;
      name: string;
      runner: RunnerInfo;
      room: { memberId: string; snapshot: RoomSnapshot; status: ConnectionStatus; pendingText: string | null } | null;
    }
  | { type: 'local.left' };

interface Config {
  name: string;
  /** One secret per room, so this computer keeps its seat across restarts. */
  memberKeys: Record<string, string>;
}

const MIME: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
};

/**
 * The local half of the app: a small web server on this computer (and, if asked, its local network), which serves the chat UI
 * to the browser and connects it to the room session that runs this person's turns.
 */
export async function startClient(opts: ClientOptions): Promise<RunningClient> {
  if (typeof __UI_ASSETS__ === 'undefined') throw new Error('The UI is only available in the built app. Run "npm run build" first.');
  const assets = __UI_ASSETS__;
  mkdirSync(opts.dataDir, { recursive: true });
  const configPath = join(opts.dataDir, 'config.json');
  const config: Config = { name: '', memberKeys: {}, ...(existsSync(configPath) ? safeJson(readFileSync(configPath, 'utf8')) : {}) };
  if (opts.name) config.name = opts.name;
  const saveConfig = () => writeFileSync(configPath, JSON.stringify(config, null, 2));

  // Any page open in the browser can try to reach a local port, so the UI must present this per-launch token.
  const token = randomBytes(16).toString('hex');
  let runnerInfo = await opts.runner.info();
  const sockets = new Set<WebSocket>();
  let session: RoomSession | null = null;
  let entering = false;

  const broadcast = (msg: UiMessage) => {
    const data = JSON.stringify(msg);
    for (const socket of sockets) if (socket.readyState === socket.OPEN) socket.send(data);
  };

  const initMessage = (): UiMessage => ({
    type: 'local.init',
    version: opts.version,
    relayUrl: opts.relayUrl,
    name: config.name,
    runner: runnerInfo,
    room:
      session?.view && session.memberId
        ? {
            memberId: session.memberId,
            status: session.status,
            pendingText: session.pending?.text ?? null,
            snapshot: {
              ...session.view,
              protocol: 0,
              createdAt: 0,
              sessionId: null,
              workspaceRev: null,
            },
          }
        : null,
  });

  async function enter(target: { create: true; settings?: Partial<RoomSettings> } | { join: string }, name: string): Promise<void> {
    if (session || entering) throw new Error('Already in a room. Leave it first.');
    const cleanName = name.trim().slice(0, LIMITS.nameChars);
    if (!cleanName) throw new Error('Enter a name first.');
    entering = true;
    try {
      config.name = cleanName;
      const code = 'join' in target ? normalizeRoomCode(target.join) : null;
      const memberKey = (code && config.memberKeys[code]) || randomBytes(24).toString('hex');
      const next = new RoomSession({
        relayUrl: opts.relayUrl,
        name: cleanName,
        memberKey,
        target: code ? { join: code } : target,
        runner: opts.runner,
        client: `multiplayer/${opts.version}`,
        onMessage: (msg) => {
          if (session === next) broadcast(msg);
        },
      });
      const room = await next.start();
      config.memberKeys[room.id] = memberKey;
      saveConfig();
      session = next;
      // Docker may have been started since this app was, so look again before saying a workspace room can't run here.
      if (room.settings.workspace && !runnerInfo.workspace.ready) runnerInfo = await opts.runner.info();
      broadcast(initMessage());
      opts.log(`joined room ${room.id} as ${cleanName}`);
    } finally {
      entering = false;
    }
  }

  function onCommand(cmd: UiCommand, socket: WebSocket): void {
    const fail = (message: string) => socket.send(JSON.stringify({ type: 'local.error', message } satisfies UiMessage));
    switch (cmd.type) {
      case 'ui.hello':
        socket.send(JSON.stringify(initMessage()));
        return;
      case 'ui.create': {
        // The relay checks these; anything left out gets the default.
        const repo = typeof cmd.repo === 'string' ? cmd.repo.trim() : '';
        const workspace = repo ? { repo, base: cmd.base || null, image: cmd.image || undefined } : null;
        const settings = { model: cmd.model, effort: cmd.effort, web: cmd.web, workspace } as Partial<RoomSettings>;
        enter({ create: true, settings }, String(cmd.name ?? '')).catch((err: Error) => fail(err.message));
        return;
      }
      case 'ui.join':
        enter({ join: String(cmd.code ?? '') }, String(cmd.name ?? '')).catch((err: Error) => fail(err.message));
        return;
      case 'ui.send': {
        if (!session) return fail('Join a room first.');
        if (!runnerInfo.ready) return fail(runnerInfo.problems[0] ?? 'The runner is not ready.');
        const current = session;
        const text = String(cmd.text ?? '');
        if (!current.view?.settings.workspace || runnerInfo.workspace.ready) return current.sendPrompt(text);
        // A room with a workspace needs Docker and git here. Check again in case they were started just now.
        void opts.runner.info().then((info) => {
          runnerInfo = info;
          broadcast(initMessage());
          if (info.workspace.ready) current.sendPrompt(text);
          else fail(info.workspace.problems[0] ?? 'This computer cannot run a room with a shared repository.');
        });
        return;
      }
      case 'ui.cancel':
        session?.cancel();
        return;
      case 'ui.stop':
        session?.stopOther();
        return;
      case 'ui.leave': {
        const roomId = session?.view?.id;
        session?.close();
        session = null;
        if (roomId) void opts.runner.release?.(roomId);
        broadcast({ type: 'local.left' });
        return;
      }
    }
  }

  const networkAddresses = opts.networkAddresses ?? [];
  // Only names this server answers to are accepted, so a page on another site cannot reach it through DNS rebinding.
  const hostNames = ['127.0.0.1', 'localhost', ...networkAddresses];
  const knownHost = (req: IncomingMessage, port: number) => hostNames.some((name) => req.headers.host === `${name}:${port}`);

  const http = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    const name = path === '/' ? 'index.html' : path.slice(1);
    const body = assets[name];
    if (name === 'favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (!knownHost(req, boundPort) || req.method !== 'GET' || body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        'content-type': MIME[name] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'content-security-policy': `default-src 'self'; connect-src 'self' ${hostNames.map((name) => `ws://${name}:*`).join(' ')}; base-uri 'none'; form-action 'none'`,
        'x-content-type-options': 'nosniff',
      })
      .end(body);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const origin = req.headers.origin ?? '';
    const originOk = hostNames.some((name) => origin === `http://${name}:${boundPort}`);
    if (url.pathname !== '/ui' || url.searchParams.get('t') !== token || !originOk || !knownHost(req, boundPort)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      ws.on('error', () => ws.close());
      ws.on('message', (raw) => {
        try {
          onCommand(JSON.parse(raw.toString()) as UiCommand, ws);
        } catch (err) {
          opts.log(`bad UI command: ${(err as Error).message}`);
        }
      });
    });
  });

  let boundPort = opts.port;
  await listenOnFreePort(http, opts.port, networkAddresses.length ? '0.0.0.0' : '127.0.0.1', (port) => (boundPort = port));
  const url = `http://127.0.0.1:${boundPort}/?t=${token}`;
  const networkUrls = networkAddresses.map((address) => `http://${address}:${boundPort}/?t=${token}`);

  if (opts.room) {
    if (config.name) enter({ join: opts.room }, config.name).catch((err: Error) => opts.log(`could not join ${opts.room}: ${err.message}`));
    else opts.log('--room needs a name: pass --name too, or join from the browser.');
  }
  if (opts.open) openBrowser(url);

  return {
    url,
    networkUrls,
    port: boundPort,
    close: () =>
      new Promise<void>((done) => {
        session?.close();
        for (const socket of sockets) socket.terminate();
        const released = opts.runner.release?.().catch(() => {}) ?? Promise.resolve();
        void released.then(() => wss.close(() => http.close(() => done())));
      }),
  };
}

function safeJson(text: string): Partial<Config> {
  try {
    const parsed = JSON.parse(text) as Partial<Config>;
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

function listenOnFreePort(server: ReturnType<typeof createServer>, first: number, host: string, onBound: (port: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let port = first;
    const attempt = () => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && first !== 0 && port < first + 20) {
          port += 1;
          attempt();
        } else {
          reject(err);
        }
      });
      server.listen(port, host, () => {
        server.removeAllListeners('error');
        const address = server.address();
        onBound(typeof address === 'object' && address ? address.port : port);
        resolve();
      });
    };
    attempt();
  });
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    /* the URL is printed in the terminal as well */
  }
}
