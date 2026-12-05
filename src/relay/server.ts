import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
import { BUILD, type BuildStamp } from '../build.ts';
import { createHandout, type WatchAssets } from './handout.ts';

declare const __WATCH_ASSETS__: WatchAssets | undefined;

/** How often someone watching is asked whether they are still there. */
const WATCH_PING_MS = 30_000;
import { MemoryFileStore, RelayError, Room, newRoomCode, type Conn, type FileStore, type PersistedRoom } from './room.ts';

export interface RelayOptions {
  port: number;
  host: string;
  /** Rooms are saved here so a relay restart keeps them. Omit to keep rooms in memory only. */
  dataDir?: string | null;
  version?: string;
  log?: (line: string) => void;
  /** The most this relay will hold in attached files, across all rooms. Defaults to 2 GB. */
  maxFilesBytes?: number;
  /** Rooms nobody has used for this many days are removed. Defaults to 60. */
  roomIdleDays?: number;
  /** The built app this relay runs as, and its stamp, so the relay can hand the app out. Left out when run from source. */
  appFile?: string | null;
  build?: BuildStamp;
  /** The page a watch link opens. The built app carries it; a relay run from source has none unless it is given here. */
  watchAssets?: WatchAssets | null;
}

/** Keeps attached files as plain files under the data folder, so they use disk and not memory. */
class DiskFileStore implements FileStore {
  private total = 0;
  constructor(
    private dir: string,
    private limit: number,
  ) {
    mkdirSync(dir, { recursive: true });
    for (const room of readdirSync(dir)) {
      for (const file of readdirSync(join(dir, room))) this.total += statSync(join(dir, room, file)).size;
    }
  }
  put(roomId: string, fileId: string, data: Buffer): void {
    if (this.total + data.length > this.limit) throw new Error('This relay has no space left for attached files.');
    mkdirSync(join(this.dir, roomId), { recursive: true });
    writeFileSync(join(this.dir, roomId, fileId), data);
    this.total += data.length;
  }
  get(roomId: string, fileId: string): Buffer | null {
    const file = join(this.dir, roomId, fileId);
    return existsSync(file) ? readFileSync(file) : null;
  }
  remove(roomId: string, fileId: string): void {
    const file = join(this.dir, roomId, fileId);
    if (!existsSync(file)) return;
    this.total -= statSync(file).size;
    rmSync(file, { force: true });
  }
}

/** The same limit for a relay that keeps nothing on disk. */
class CappedMemoryStore extends MemoryFileStore {
  private total = 0;
  constructor(private limit: number) {
    super();
  }
  override put(roomId: string, fileId: string, data: Buffer): void {
    if (this.total + data.length > this.limit) throw new Error('This relay has no space left for attached files.');
    super.put(roomId, fileId, data);
    this.total += data.length;
  }
  override remove(roomId: string, fileId: string): void {
    this.total -= this.get(roomId, fileId)?.length ?? 0;
    super.remove(roomId, fileId);
  }
}

export interface RunningRelay {
  port: number;
  rooms: Map<string, Room>;
  close(): Promise<void>;
}

const MAX_ROOMS = 2000;

/**
 * The relay: an HTTP server with one WebSocket endpoint at /ws.
 * It passes messages between room members and stores each room's event log and transcript.
 */
export function startRelay(opts: RelayOptions): Promise<RunningRelay> {
  const log = opts.log ?? (() => {});
  const rooms = new Map<string, Room>();
  const saveTimers = new Map<string, NodeJS.Timeout>();
  /** Whether a string is already some room's id or code here. Ids and codes look alike, so neither may repeat the other. */
  const taken = (value: string): boolean => rooms.has(value) || [...rooms.values()].some((r) => r.admits(value));
  /** A room as the relay keeps it: able to tell when a new code of its own would clash with another room. */
  const keep = (room: Room): Room => {
    room.codeTaken = taken;
    rooms.set(room.id, room);
    return room;
  };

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

  const maxFilesBytes = opts.maxFilesBytes ?? 2 * 1024 * 1024 * 1024;
  if (opts.dataDir) mkdirSync(opts.dataDir, { recursive: true });
  const store: FileStore = opts.dataDir ? new DiskFileStore(join(opts.dataDir, 'files'), maxFilesBytes) : new CappedMemoryStore(maxFilesBytes);

  if (opts.dataDir) {
    for (const name of readdirSync(opts.dataDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(readFileSync(join(opts.dataDir, name), 'utf8')) as PersistedRoom;
        keep(Room.fromJSON(data, Date.now, () => scheduleSave(data.id), store));
      } catch (err) {
        log(`skipped unreadable room file ${name}: ${(err as Error).message}`);
      }
    }
    if (rooms.size) log(`restored ${rooms.size} room(s)`);
  }

  // Besides rooms, the relay hands out the app itself and says how to install it.
  const handout = createHandout({
    version: opts.version ?? '',
    build: opts.build ?? BUILD,
    appFile: opts.appFile ?? null,
    watch: opts.watchAssets ?? (typeof __WATCH_ASSETS__ === 'undefined' ? null : __WATCH_ASSETS__),
    visual: (visualsKey, seq, index) => [...rooms.values()].find((r) => r.visualsKey === visualsKey)?.visual(seq, index) ?? null,
  });
  const http: Server = createServer((req, res) => {
    try {
      if (!handout(req, res)) res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
      else res.end();
    }
  });

  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: LIMITS.wsPayloadBytes });
  // The WebSocket server repeats the HTTP server's errors; they are handled once, where listen() is called.
  wss.on('error', () => {});

  wss.on('connection', (socket: WebSocket) => {
    let room: Room | null = null;
    let memberId: string | null = null;
    /** Set for someone who came by a watch link. They read the room, and are never seated in it. */
    let watching: Room | null = null;
    let watchBeat: ReturnType<typeof setInterval> | null = null;

    const conn: Conn = {
      send: (msg: RelayMessage) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      },
      close: () => socket.close(),
    };
    const helloTimer = setTimeout(() => {
      if (!room && !watching) socket.close();
    }, 10_000);

    socket.on('message', (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }
      try {
        if (watching) {
          // Pictures in the conversation are all a watcher may ask for.
          if (msg.type === 'file.get') watching.watcherFile(conn, String(msg.fileId));
          return;
        }
        if (!room && msg.type === 'watch') {
          if (msg.v !== PROTOCOL_VERSION) throw new RelayError('version', 'The relay has moved on to a newer build. Load this page again.');
          const found = [...rooms.values()].find((r) => r.watchedBy(String(msg.key)));
          if (!found) throw new RelayError('no_watch', 'It may have been cancelled, or not copied in full. Ask someone in the room for a new one.');
          if (!found.addWatcher(conn)) throw new RelayError('watch_full', 'Load this page again in a while, when someone has stopped watching.');
          watching = found;
          // A phone that goes to sleep does not say goodbye. A watcher that stops answering is let go, so
          // the count the room is shown stays true.
          let answered = true;
          socket.on('pong', () => (answered = true));
          watchBeat = setInterval(() => {
            if (!answered) return socket.terminate();
            answered = false;
            socket.ping();
          }, WATCH_PING_MS);
          return;
        }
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
          if (!room && !watching) socket.close();
        } else {
          log(`error handling ${msg?.type}: ${(err as Error).stack ?? err}`);
          conn.send({ type: 'error', code: 'internal', message: 'The relay hit an unexpected error.' });
        }
      }
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (room && memberId) room.disconnect(memberId, conn);
      if (watchBeat) clearInterval(watchBeat);
      watching?.removeWatcher(conn);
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
        // The id names the room's folders and its branch, which can end up where others read them, so the code
        // that lets people in is a separate secret.
        let id = newRoomCode();
        while (taken(id)) id = newRoomCode();
        let code = newRoomCode();
        while (code === id || taken(code)) code = newRoomCode();
        target = keep(new Room(id, settings, Date.now, () => scheduleSave(id), store, code));
        log(`room ${id} created (${settings.model}, ${settings.effort} effort)`);
      } else {
        // The code lets anyone in. The id lets in only someone who already has a seat, coming back. To anyone
        // else an id is answered exactly as a code that does not exist, so the relay never says which ids do.
        const asked = normalizeRoomCode(String(msg.room.join ?? ''));
        const byId = rooms.get(asked);
        target = [...rooms.values()].find((r) => r.admits(asked)) ?? (byId?.seated(keyHash) ? byId : undefined);
        if (!target) throw new RelayError('no_room', 'No room with that code exists on this relay.');
      }
      return { room: target, memberId: target.join(keyHash, name, conn) };
    }
  });

  // On a relay that keeps its rooms across restarts they would otherwise pile up for ever.
  const idleMs = (opts.roomIdleDays ?? 60) * 24 * 60 * 60 * 1000;
  const sweep = () => {
    for (const [id, room] of rooms) {
      if (room.occupied || Date.now() - room.lastActivity() < idleMs) continue;
      room.destroy();
      rooms.delete(id);
      if (opts.dataDir) rmSync(join(opts.dataDir, `${id}.json`), { force: true });
      log(`removed room ${id}, unused for ${opts.roomIdleDays ?? 60} days`);
    }
  };
  sweep();
  const sweeper = setInterval(sweep, 6 * 60 * 60 * 1000);
  sweeper.unref();

  const ticker = setInterval(() => {
    for (const room of rooms.values()) room.tick();
  }, 2_000);

  return new Promise((resolve, reject) => {
    http.once('error', (err) => {
      clearInterval(ticker);
      clearInterval(sweeper);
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
      clearInterval(sweeper);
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
