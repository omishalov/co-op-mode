import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  LIMITS,
  PROTOCOL_VERSION,
  normalizeRoomCode,
  parseSettings,
  providerOf,
  type ClientMessage,
  type RoomSettings,
  type RelayMessage,
} from '../protocol.ts';
import { BUILD, type BuildStamp } from '../build.ts';
import { createHandout, type SeatAssets, type WatchAssets } from './handout.ts';
import { clientAddress, forwardedEntries } from './address.ts';
import { GuessLimit, slowDownMessage } from './guesses.ts';

declare const __WATCH_ASSETS__: WatchAssets | undefined;
declare const __SEAT_ASSETS__: SeatAssets | undefined;

/** How often someone watching is asked whether they are still there. */
const WATCH_PING_MS = 30_000;
import { MemoryFileStore, RelayError, Room, newRoomCode, newRoomId, type Conn, type FileStore, type PersistedRoom } from './room.ts';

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
  /** Saved rooms made before this moment are deleted at startup instead of restored. See forgetRooms. */
  forgetBefore?: number;
  /** The built app this relay runs as, and its stamp, so the relay can hand the app out. Left out when run from source. */
  appFile?: string | null;
  build?: BuildStamp;
  /** The page a watch link opens. The built app carries it; a relay run from source has none unless it is given here. */
  watchAssets?: WatchAssets | null;
  /** The page that seats someone in a room from a browser, with nothing installed. Carried and left out as the watch page is. */
  seatAssets?: SeatAssets | null;
  /**
   * A password that making a room on this relay needs. Joining a room needs only its code. Empty or left out
   * for a relay where anyone who can reach it can make rooms. It is never written anywhere.
   */
  password?: string | null;
  /**
   * How many proxies sit in front of the relay. Wrong guesses are counted by the address the furthest of
   * them reports. 0, the default, reads no forwarding header and counts by the socket's own address.
   */
  trustProxies?: number;
  /** The clock the limit on guessing counts by. Tests move it on instead of waiting. */
  now?: () => number;
}

/** What the relay says when making a room needs its password and none came, and when the one that came is wrong. */
export const PASSWORD_NEEDED = 'This relay asks for a password to make a room. Ask whoever runs it for the password. Joining a room needs only its code.';
export const PASSWORD_WRONG = "That is not this relay's password. Check it with whoever runs the relay.";

/**
 * Deletes the saved rooms that were made before a given moment, with their attached files. It is for starting a
 * relay again empty when its disk cannot be reached any other way: name the moment, start the relay, and every
 * older room is gone for good. A room made after that moment is never touched, so leaving the setting in place
 * afterwards deletes nothing more.
 */
function forgetRooms(dataDir: string, before: number, log: (line: string) => void): void {
  let gone = 0;
  for (const name of readdirSync(dataDir)) {
    if (!name.endsWith('.json')) continue;
    let made: unknown;
    try {
      made = (JSON.parse(readFileSync(join(dataDir, name), 'utf8')) as { createdAt?: unknown }).createdAt;
    } catch {
      continue; // An unreadable file is left where it is, to be reported as skipped like any other.
    }
    if (typeof made !== 'number' || made >= before) continue;
    rmSync(join(dataDir, name), { force: true });
    // A room's files sit in a folder named after its id, and the id is taken from the file's own name, never from
    // what is written inside it.
    const id = name.slice(0, -'.json'.length);
    if (/^[a-z0-9-]+$/.test(id)) rmSync(join(dataDir, 'files', id), { recursive: true, force: true });
    gone++;
  }
  if (gone) log(`deleted ${gone} room(s) made before ${new Date(before).toISOString()}, as this relay was started to do`);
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

/**
 * Whether a WebSocket request may be taken: one that names no site, as the app's and a host's do not, or one from a page
 * on the very address it was sent to, by the Host header or, behind a proxy, the address the proxy says it was asked for.
 * A browser cannot set either header itself.
 */
export function sameSite(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  let site: URL;
  try {
    site = new URL(origin);
  } catch {
    return false;
  }
  if (site.protocol !== 'http:' && site.protocol !== 'https:') return false;
  const asked = [req.headers.host, String(req.headers['x-forwarded-host'] ?? '').split(',')[0]!.trim()].filter((h): h is string => typeof h === 'string' && h !== '');
  return asked.some((host) => {
    try {
      return new URL(`${site.protocol}//${host}`).host === site.host;
    } catch {
      return false;
    }
  });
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
  // Only a hash of the password is kept, and each one given is hashed too, so the comparison takes the same
  // time whatever was sent and says nothing about the password's length.
  const passwordHash = opts.password ? createHash('sha256').update(opts.password).digest() : null;
  const rightPassword = (given: string): boolean => timingSafeEqual(createHash('sha256').update(given).digest(), passwordHash!);
  log(passwordHash ? "Making a room on this relay needs its password. Joining a room needs only the room's code." : 'Anyone who can reach this relay can make rooms on it.');
  const trust = Math.max(0, Math.floor(opts.trustProxies ?? 0));
  if (trust) log(`Wrong guesses are counted by the address that the ${trust === 1 ? 'proxy' : `${trust} proxies`} in front of the relay report${trust === 1 ? 's' : ''}.`);
  const guesses = new GuessLimit({ now: opts.now });
  /** Where a request came from, for counting its wrong guesses. */
  const from = (req: IncomingMessage): string => clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], trust);
  /**
   * Behind a proxy, with the relay not told about it, every visitor has the proxy's address and so they all share
   * one count. That is said once, with how many addresses the header named, never which. An honest header names
   * one address per proxy and a made-up one can only be longer, so it is said again only for a shorter one.
   */
  let proxySeen = Infinity;
  const noticeProxy = (req: IncomingMessage): void => {
    if (trust) return;
    const count = forwardedEntries(req.headers['x-forwarded-for']).length;
    if (!count || count >= proxySeen) return;
    proxySeen = count;
    log(
      `Requests are arriving through a proxy (forwarding header naming ${count} ${count === 1 ? 'address' : 'addresses'}). ` +
        'Until --trust-proxy is set, everyone behind it shares one guess limit. Set it to the smallest number this line reports.',
    );
  };
  /** Refuses, without looking at the secret, an address that has had too many wrong ones lately. */
  const notTooMany = (address: string): void => {
    const wait = guesses.wait(address);
    if (wait) throw new RelayError('slow_down', slowDownMessage(wait));
  };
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
  // Before the file store adds up what is on disk, so that it never counts files that are about to go.
  if (opts.dataDir && opts.forgetBefore !== undefined) forgetRooms(opts.dataDir, opts.forgetBefore, log);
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
    makeRoomPassword: passwordHash !== null,
    watch: opts.watchAssets ?? (typeof __WATCH_ASSETS__ === 'undefined' ? null : __WATCH_ASSETS__),
    seat: opts.seatAssets ?? (typeof __SEAT_ASSETS__ === 'undefined' ? null : __SEAT_ASSETS__),
    visual: (visualsKey, seq, index) => [...rooms.values()].find((r) => r.visualsKey === visualsKey)?.visual(seq, index) ?? null,
    seatVisual: (key, seq, index) => [...rooms.values()].find((r) => r.seatVisuals(key))?.visual(seq, index) ?? null,
  });
  const http: Server = createServer((req, res) => {
    noticeProxy(req);
    try {
      if (visualGuess(req, res)) return;
      if (!handout(req, res)) res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
      else res.end();
    }
  });

  /**
   * A visual's address holds a key made from the room's watch link, or, for a seat in a browser, from that seat's key.
   * A wrong key counts as a guess, and an address that has guessed too much is turned away before its key is looked
   * at. True when the request was answered here.
   */
  function visualGuess(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const asked = /^\/(watch|room)-visual\/([^/]*)\//.exec(new URL(req.url ?? '/', 'http://relay').pathname);
    if (!asked) return false;
    const address = from(req);
    const wait = guesses.wait(address);
    if (wait) {
      res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'retry-after': String(Math.ceil(wait / 1000)) }).end(`${slowDownMessage(wait)}\n`);
      return true;
    }
    const key = asked[2]!;
    const known = asked[1] === 'watch' ? [...rooms.values()].some((r) => r.visualsKey !== null && r.visualsKey === key) : [...rooms.values()].some((r) => r.seatVisuals(key));
    if (!known) guesses.fail(address);
    return false;
  }

  /**
   * Said once, when a page in a browser is turned away for coming from another address than the one it asked for. That
   * is a page on another site, or a proxy in front of the relay that does not pass on the address it was asked for.
   */
  let originRefused = false;
  const wss = new WebSocketServer({
    server: http,
    path: '/ws',
    maxPayload: LIMITS.wsPayloadBytes,
    // A page in a browser says which site it is on, and may talk to the relay only from the relay's own pages: the watch
    // page and the seat in a browser. Otherwise any site its visitors opened could make their browsers guess room codes
    // from their own addresses, round the limit on wrong guesses. The app and a host are not browsers and say nothing.
    verifyClient: (info: { origin?: string; req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
      if (sameSite(info.req)) return done(true);
      if (!originRefused) {
        originRefused = true;
        log('A page in a browser was turned away because the site it is on is not this relay. If this relay\'s own pages cannot connect, the proxy in front of it has to pass on the Host header, or set X-Forwarded-Host.');
      }
      done(false, 403, 'Forbidden');
    },
  });
  // The WebSocket server repeats the HTTP server's errors; they are handled once, where listen() is called.
  wss.on('error', () => {});

  wss.on('connection', (socket: WebSocket, req: IncomingMessage) => {
    noticeProxy(req);
    const address = from(req);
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
        if (!room && msg.type === 'peek') {
          // An invitation page asking whether the room has a host and what it runs on, to offer the right way in. Nobody is seated, and the
          // connection ends with the answer. A code that opens nothing counts as a wrong guess, as for "hello".
          if (msg.v !== PROTOCOL_VERSION) throw new RelayError('version', 'The relay has moved on to a newer build. Load this page again.');
          notTooMany(address);
          const found = [...rooms.values()].find((r) => r.admits(normalizeRoomCode(String(msg.room ?? ''))));
          if (!found) {
            guesses.fail(address);
            throw new RelayError('no_room', 'No room with that code exists on this relay.');
          }
          // Whether it runs on OpenAI is said too, as it is in the room's settings: anyone with the code may read those.
          conn.send({ type: 'peeked', host: found.hostNow(), ...(providerOf(found.settings) === 'openai' ? { provider: 'openai' as const } : {}) });
          socket.close();
          return;
        }
        if (!room && msg.type === 'watch') {
          if (msg.v !== PROTOCOL_VERSION) throw new RelayError('version', 'The relay has moved on to a newer build. Load this page again.');
          notTooMany(address);
          const found = [...rooms.values()].find((r) => r.watchedBy(String(msg.key)));
          if (!found) guesses.fail(address);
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
        if (passwordHash) {
          const given = msg.room.password;
          if (typeof given !== 'string' || !given) throw new RelayError('password', PASSWORD_NEEDED);
          notTooMany(address);
          if (!rightPassword(given)) {
            guesses.fail(address);
            throw new RelayError('password', PASSWORD_WRONG);
          }
        }
        if (rooms.size >= MAX_ROOMS) throw new RelayError('full', 'This relay has no space for new rooms.');
        let settings: RoomSettings;
        try {
          settings = parseSettings(msg.room.settings);
        } catch (err) {
          throw new RelayError('bad_settings', (err as Error).message);
        }
        // The id names the room's folders and its branch, which can end up where others read them, so the code
        // that lets people in is a separate secret.
        let id = newRoomId();
        while (taken(id)) id = newRoomId();
        let code = newRoomCode();
        while (code === id || taken(code)) code = newRoomCode();
        target = keep(new Room(id, settings, Date.now, () => scheduleSave(id), store, code));
        log(`room ${id} created (${settings.provider ?? 'claude'}, ${settings.model}, ${settings.effort} effort)`);
      } else {
        // The code lets anyone in. The id lets in only someone who already has a seat, coming back. To anyone
        // else an id is answered exactly as a code that does not exist, so the relay never says which ids do.
        const asked = normalizeRoomCode(String(msg.room.join ?? ''));
        const byId = rooms.get(asked);
        const byCode = [...rooms.values()].find((r) => r.admits(asked));
        // Someone coming back to a seat they hold, by the room's id or its code, is never slowed down: a
        // reconnect must not wait because others on the same network typed codes wrong.
        const back = byCode?.seated(keyHash) ? byCode : byId?.seated(keyHash) ? byId : undefined;
        if (!back) notTooMany(address);
        target = byCode ?? back;
        if (!target) {
          guesses.fail(address);
          throw new RelayError('no_room', 'No room with that code exists on this relay.');
        }
      }
      return { room: target, memberId: target.join(keyHash, name, conn, msg.browser === true) };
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
