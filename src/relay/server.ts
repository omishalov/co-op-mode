import { createHash, randomInt } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  LIMITS,
  PROTOCOL_VERSION,
  normalizeRoomCode,
  parseSettings,
  type ClientMessage,
  type RoomSettings,
  type RelayMessage,
} from '../protocol.ts';
import { RelayError, Room, type Conn, type PersistedRoom } from './room.ts';

export interface RelayOptions {
  port: number;
  host: string;
  /** Rooms are saved here so a relay restart keeps them. Omit to keep rooms in memory only. */
  dataDir?: string | null;
  version?: string;
  log?: (line: string) => void;
}

export interface RunningRelay {
  port: number;
  rooms: Map<string, Room>;
  close(): Promise<void>;
}

const MAX_ROOMS = 2000;
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function newRoomCode(): string {
  let raw = '';
  for (let i = 0; i < 8; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return normalizeRoomCode(raw);
}

/**
 * The relay: an HTTP server with one WebSocket endpoint at /ws.
 * It passes messages between room members and stores each room's event log and transcript.
 */
export function startRelay(opts: RelayOptions): Promise<RunningRelay> {
  const log = opts.log ?? (() => {});
  const rooms = new Map<string, Room>();
  const saveTimers = new Map<string, NodeJS.Timeout>();

  const saveNow = (room: Room) => {
    if (!opts.dataDir) return;
    const file = join(opts.dataDir, `${room.id}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(room.toJSON()));
    renameSync(`${file}.tmp`, file);
  };
  const scheduleSave = (id: string) => {
    if (!opts.dataDir || saveTimers.has(id)) return;
    saveTimers.set(
      id,
      setTimeout(() => {
        saveTimers.delete(id);
        const room = rooms.get(id);
        if (room) {
          try {
            saveNow(room);
          } catch (err) {
            log(`could not save room ${id}: ${(err as Error).message}`);
          }
        }
      }, 300),
    );
  };

  if (opts.dataDir) {
    mkdirSync(opts.dataDir, { recursive: true });
    for (const name of readdirSync(opts.dataDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(readFileSync(join(opts.dataDir, name), 'utf8')) as PersistedRoom;
        rooms.set(data.id, Room.fromJSON(data, Date.now, () => scheduleSave(data.id)));
      } catch (err) {
        log(`skipped unreadable room file ${name}: ${(err as Error).message}`);
      }
    }
    if (rooms.size) log(`restored ${rooms.size} room(s)`);
  }

  const http: Server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    } else if (req.url === '/') {
      res
        .writeHead(200, { 'content-type': 'text/plain' })
        .end(`multiplayer relay ${opts.version ?? ''}\nConnect a client with --relay pointing at this address.\n`);
    } else {
      res.writeHead(404).end();
    }
  });

  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: LIMITS.wsPayloadBytes });
  // The WebSocket server repeats the HTTP server's errors; they are handled once, where listen() is called.
  wss.on('error', () => {});

  wss.on('connection', (socket: WebSocket) => {
    let room: Room | null = null;
    let memberId: string | null = null;

    const conn: Conn = {
      send: (msg: RelayMessage) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      },
      close: () => socket.close(),
    };
    const helloTimer = setTimeout(() => {
      if (!room) socket.close();
    }, 10_000);

    socket.on('message', (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }
      try {
        if (!room || !memberId) {
          if (msg.type !== 'hello') return;
          const seated = seat(msg);
          room = seated.room;
          memberId = seated.memberId;
          return;
        }
        room.handle(memberId, msg);
      } catch (err) {
        if (err instanceof RelayError) {
          conn.send({ type: 'error', code: err.code, message: err.message });
          if (!room) socket.close();
        } else {
          log(`error handling ${msg?.type}: ${(err as Error).stack ?? err}`);
          conn.send({ type: 'error', code: 'internal', message: 'The relay hit an unexpected error.' });
        }
      }
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (room && memberId) room.disconnect(memberId, conn);
    });
    socket.on('error', () => socket.close());

    function seat(msg: Extract<ClientMessage, { type: 'hello' }>): { room: Room; memberId: string } {
      if (msg.v !== PROTOCOL_VERSION) {
        throw new RelayError(
          'version',
          `This relay speaks protocol ${PROTOCOL_VERSION} and your client speaks ${msg.v}. Update the older one.`,
        );
      }
      if (typeof msg.memberKey !== 'string' || msg.memberKey.length < 16) {
        throw new RelayError('bad_key', 'Missing member key.');
      }
      const name = (typeof msg.name === 'string' ? msg.name.trim() : '').slice(0, LIMITS.nameChars) || 'Guest';
      const keyHash = createHash('sha256').update(msg.memberKey).digest('hex');

      let target: Room | undefined;
      if ('create' in msg.room) {
        if (rooms.size >= MAX_ROOMS) throw new RelayError('full', 'This relay has no space for new rooms.');
        let settings: RoomSettings;
        try {
          settings = parseSettings(msg.room.settings);
        } catch (err) {
          throw new RelayError('bad_settings', (err as Error).message);
        }
        let id = newRoomCode();
        while (rooms.has(id)) id = newRoomCode();
        const created = new Room(id, settings, Date.now, () => scheduleSave(id));
        rooms.set(id, created);
        target = created;
        log(`room ${id} created (${settings.model}, ${settings.effort} effort)`);
      } else {
        target = rooms.get(normalizeRoomCode(String(msg.room.join ?? '')));
        if (!target) throw new RelayError('no_room', 'No room with that code exists on this relay.');
      }
      return { room: target, memberId: target.join(keyHash, name, conn) };
    }
  });

  const ticker = setInterval(() => {
    for (const room of rooms.values()) room.tick();
  }, 2_000);

  return new Promise((resolve, reject) => {
    http.once('error', (err) => {
      clearInterval(ticker);
      reject(err);
    });
    http.listen(opts.port, opts.host, () => {
      const address = http.address();
      const port = typeof address === 'object' && address ? address.port : opts.port;
      resolve({
        port,
        rooms,
        close: () =>
          new Promise<void>((done) => {
            clearInterval(ticker);
            for (const [id, timer] of saveTimers) {
              clearTimeout(timer);
              const room = rooms.get(id);
              if (room) saveNow(room);
            }
            saveTimers.clear();
            for (const client of wss.clients) client.terminate();
            wss.close(() => http.close(() => done()));
          }),
      });
    });
  });
}
