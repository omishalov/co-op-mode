import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  APP_NEEDS_GITHUB,
  APP_NEEDS_GRANT,
  APP_NOT_HERE,
  CLOUD_APP_ONLY,
  CLOUD_NO_REPOSITORY,
  LIMITS,
  OPENAI_NO_CLOUD,
  PROTOCOL_VERSION,
  githubAddress,
  githubFullName,
  githubOffered,
  githubRepoFrom,
  normalizeRoomCode,
  parseSettings,
  parseSettingsChange,
  providerOf,
  roomBranch,
  type ClientMessage,
  type CloudMessage,
  type CloudRoom,
  type RoomSettings,
  type RelayMessage,
} from '../protocol.ts';
import { makePass, makeTicket } from '../passes.ts';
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
  /**
   * The secret a cloud service shows to connect to this relay (CO_OP_MODE_CLOUD_SECRET). With it, and a password for
   * making rooms, people with that password can make rooms hosted in the cloud. The relay holds no model key either way.
   */
  cloudSecret?: string | null;
  /** Every message the relay receives, as it arrived. For tests that check what reaches the relay. */
  tap?: (raw: string) => void;
}

/** What the relay says when a room cannot be hosted in the cloud. */
export const NO_CLOUD = 'This relay is not connected to a cloud service right now, so it cannot host a room in the cloud. Make the room without it, or try again later.';
export const CLOUD_NEEDS_PASSWORD = 'Only a relay with a password for making rooms can host rooms in the cloud, since whoever runs it pays for them.';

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
  /** Whether a cloud service is connected now. */
  cloudConnected(): boolean;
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
    room.onCloud = () => cloudPush(room.id);
    room.onCloudEnded = () => cloudSend({ type: 'cloud.gone', roomId: room.id });
    room.onUngrant = () => cloudSend({ type: 'cloud.ungrant', roomId: room.id });
    room.githubOpen = () => Boolean(cloud?.github);
    rooms.set(room.id, room);
    return room;
  };

  /*
    The cloud service, when there is one. It connects to the relay, never the other way round, and shows the secret the
    relay was given. It is told which rooms are hosted in the cloud and how each one stands, and it tells the relay when
    it puts a room's machine to sleep or wakes it. It never sends the relay a model key, and the relay never asks for one.
  */
  const cloudHash = opts.cloudSecret ? createHash('sha256').update(opts.cloudSecret).digest() : null;
  /** `github` is where the cloud service has the GitHub App, when it has it: its own address and the app's install link. */
  let cloud: { conn: Conn; roomLimitUsd: number | null; github: { url: string; install: string } | null } | null = null;
  const cloudTimers = new Map<string, NodeJS.Timeout>();
  const cloudSend = (msg: RelayMessage): void => cloud?.conn.send(msg);
  /** Tells the cloud service how a room stands, a moment after it changed, so that a burst of changes is one message. */
  const cloudPush = (id: string): void => {
    if (!cloud || cloudTimers.has(id)) return;
    cloudTimers.set(
      id,
      setTimeout(() => {
        cloudTimers.delete(id);
        const room = rooms.get(id)?.cloudState();
        if (room) cloudSend({ type: 'cloud.room', room });
      }, 50),
    );
  };
  const cloudRooms = (): CloudRoom[] => [...rooms.values()].flatMap((r) => r.cloudState() ?? []);
  /** Every room whose repository goes through the GitHub App, for the cloud service to keep its grants for and no others. */
  const appRooms = (): { roomId: string; repo: string }[] => [...rooms.values()].flatMap((r) => (r.appRepo ? [{ roomId: r.id, repo: githubFullName(r.appRepo) }] : []));
  /** Whether a room can be made in the cloud now: the relay has a password, and a cloud service is connected. */
  const cloudOpen = (): boolean => cloud !== null && passwordHash !== null;
  function cloudHandle(msg: CloudMessage): void {
    const room = 'roomId' in msg ? rooms.get(String(msg.roomId)) : undefined;
    if (msg.type === 'cloud.grant') {
      // The cloud service has checked, with GitHub, that someone who can push to the repository connected it, and holds
      // the grant. The room records it by its own rules, or says why not, for the person's page.
      const id = String(msg.id ?? '').slice(0, 64);
      try {
        if (!room) throw new RelayError('no_room', 'That room is no longer on the relay, so nothing was connected.');
        const repo = githubRepoFrom(msg.repo);
        if (!repo) throw new RelayError('bad_settings', APP_NEEDS_GITHUB);
        room.applyGrant(String(msg.memberId ?? ''), repo, String(msg.login ?? ''), typeof msg.base === 'string' ? msg.base : null, typeof msg.image === 'string' ? msg.image : '');
        log(`room ${room.id}: its repository, ${githubFullName(repo)}, now goes through the GitHub App`);
        cloudSend({ type: 'cloud.granted', id, ok: true });
      } catch (err) {
        cloudSend({ type: 'cloud.granted', id, ok: false, message: err instanceof RelayError ? err.message : 'The relay could not record it.' });
      }
      return;
    }
    if (!room) return;
    switch (msg.type) {
      case 'cloud.ack':
        return room.cloudAcked();
      case 'cloud.sleep': {
        room.cloudSleep();
        const state = room.cloudState();
        if (state) cloudSend({ type: 'cloud.room', room: state });
        return;
      }
      case 'cloud.wake':
        return room.cloudWake();
      case 'cloud.fail':
        return room.cloudFail(String(msg.turnId ?? ''), String(msg.reason ?? '') || "The room's cloud computer stopped before the reply was finished.");
    }
  }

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
    ...(cloudHash ? { cloudRooms: () => cloudOpen(), github: () => (cloud?.github ? { install: cloud.github.install } : false) } : {}),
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
    /** Set for the cloud service's own connection. */
    let cloudConn: Conn | null = null;

    const conn: Conn = {
      send: (msg: RelayMessage) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      },
      close: () => socket.close(),
    };
    const helloTimer = setTimeout(() => {
      if (!room && !watching && !cloudConn) socket.close();
    }, 10_000);

    socket.on('message', (raw) => {
      let msg: ClientMessage;
      try {
        if (opts.tap) opts.tap(raw.toString());
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }
      try {
        if (cloudConn) {
          if (cloud?.conn === cloudConn) cloudHandle(msg as CloudMessage);
          return;
        }
        if (!room && !watching && msg.type === 'cloud.hello') {
          if (msg.v !== PROTOCOL_VERSION) throw new RelayError('version', `This relay speaks protocol ${PROTOCOL_VERSION} and the cloud service speaks ${msg.v}. Update the older one.`);
          notTooMany(address);
          const given = typeof msg.secret === 'string' ? msg.secret : '';
          if (!cloudHash || !timingSafeEqual(createHash('sha256').update(given).digest(), cloudHash)) {
            guesses.fail(address);
            throw new RelayError('cloud_secret', cloudHash ? 'That is not the secret this relay was given for its cloud service.' : 'This relay was started without a secret for a cloud service.');
          }
          // One cloud service at a time. A new connection replaces the old one, which may be a connection that died quietly.
          if (cloud) {
            cloud.conn.send({ type: 'error', code: 'replaced', message: 'Another connection from the cloud service took over.' });
            cloud.conn.close();
          }
          cloudConn = conn;
          const limit = Number(msg.roomLimitUsd);
          // Only addresses are taken from it, and only of the shape a web address has: they go into links people open.
          const said = msg.github && typeof msg.github === 'object' ? msg.github : null;
          const github =
            said && typeof said.url === 'string' && /^https?:\/\/[^\s"'<>]+$/.test(said.url) && githubOffered({ install: said.install })
              ? { url: said.url.replace(/\/+$/, ''), install: said.install }
              : null;
          cloud = { conn, roomLimitUsd: Number.isFinite(limit) && limit > 0 ? Math.round(limit * 100) / 100 : null, github };
          log('A cloud service connected. Rooms can be hosted in the cloud' + (passwordHash ? '.' : ' once the relay has a password for making rooms.'));
          if (github) log('Its GitHub App is set up: a room can reach its repository through it.');
          conn.send({ type: 'cloud.welcome', rooms: cloudRooms(), now: Date.now(), grants: appRooms() });
          // A connection that stops answering is let go, so that a new one is not refused while it lingers.
          let answered = true;
          socket.on('pong', () => (answered = true));
          const beat = setInterval(() => {
            if (!answered) return socket.terminate();
            answered = false;
            socket.ping();
          }, WATCH_PING_MS);
          socket.on('close', () => clearInterval(beat));
          return;
        }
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
          // Whether it runs on OpenAI is said too, as it is in the room's settings, and whether its host is its machine in
          // the cloud, as the room's host is: anyone with the code may join and read those. Nothing of the cloud beyond that.
          conn.send({
            type: 'peeked',
            host: found.hostNow(),
            ...(providerOf(found.settings) === 'openai' ? { provider: 'openai' as const } : {}),
            ...(found.cloudState() ? { cloud: true as const } : {}),
            // Whether its repository goes through the GitHub App, so that the page can say nobody needs access of their own.
            ...(found.appRepo ? { app: true as const } : {}),
          });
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
        if (msg.type === 'github.start' || msg.type === 'git.pass') return answerGitHub(room, memberId, msg);
        room.handle(memberId, msg);
      } catch (err) {
        if (err instanceof RelayError) {
          conn.send({ type: 'error', code: err.code, message: err.message });
          if (!room && !watching && !cloudConn) socket.close();
        } else {
          log(`error handling ${msg?.type}: ${(err as Error).stack ?? err}`);
          conn.send({ type: 'error', code: 'internal', message: 'The relay hit an unexpected error.' });
        }
      }
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (cloudConn && cloud?.conn === cloudConn) {
        cloud = null;
        log('The cloud service disconnected. Rooms hosted in the cloud wait until it is back.');
      }
      if (room && memberId) room.disconnect(memberId, conn);
      if (watchBeat) clearInterval(watchBeat);
      watching?.removeWatcher(conn);
    });
    socket.on('error', () => socket.close());

    /**
     * The GitHub App's two questions from someone in a room: the page that connects a repository through it, and a pass
     * for the git proxy. Both are signed here with a key made from the cloud secret and checked by the cloud service; the
     * relay holds no GitHub credential, and keeps nothing of either.
     */
    function answerGitHub(room: Room, memberId: string, msg: Extract<ClientMessage, { type: 'github.start' | 'git.pass' }>): void {
      const id = String(msg.id ?? '').slice(0, 64);
      const refuse = (refused: string) => conn.send({ type: msg.type, id, refused });
      const github = cloud?.github;
      if (!github || !opts.cloudSecret) return refuse(APP_NOT_HERE);
      if (msg.type === 'github.start') {
        const why = room.mayConnect(memberId);
        if (why) return refuse(why);
        const repo = githubRepoFrom(msg.repo);
        if (!repo) return refuse(APP_NEEDS_GITHUB);
        // What it would start from and run in is checked now, by the rules a change follows, so that the page never
        // takes someone to GitHub for a change the room would refuse anyway.
        let asked: RoomSettings;
        try {
          asked = parseSettingsChange(room.settings, { workspace: { repo: githubAddress(repo), base: typeof msg.base === 'string' ? msg.base : null, image: typeof msg.image === 'string' ? msg.image : undefined, access: 'app' } });
        } catch (err) {
          return refuse((err as Error).message);
        }
        const made = makeTicket(opts.cloudSecret, { roomId: room.id, memberId, repo: githubFullName(repo), branch: roomBranch({ id: room.id, branch: room.branch }), base: asked.workspace!.base, image: asked.workspace!.image });
        return conn.send({ type: 'github.start', id, url: `${github.url}/github/start?ticket=${encodeURIComponent(made.ticket)}`, repo: githubFullName(repo), expiresAt: made.expiresAt });
      }
      const why = room.mayFetch(memberId);
      if (why) return refuse(why);
      const repo = room.appRepo!;
      const made = makePass(opts.cloudSecret, room.id, memberId);
      conn.send({ type: 'git.pass', id, url: `${github.url}/git/${room.id}/${repo.owner}/${repo.name}.git`, pass: made.pass, expiresAt: made.expiresAt });
    }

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
        // A room in the cloud is paid by whoever runs the relay, so it is only made where making rooms needs the password.
        const inCloud = msg.room.cloud === true;
        if (inCloud && !passwordHash) throw new RelayError('no_cloud', CLOUD_NEEDS_PASSWORD);
        if (inCloud && !cloud) throw new RelayError('no_cloud', NO_CLOUD);
        if (rooms.size >= MAX_ROOMS) throw new RelayError('full', 'This relay has no space for new rooms.');
        let settings: RoomSettings;
        try {
          settings = parseSettings(msg.room.settings);
        } catch (err) {
          throw new RelayError('bad_settings', (err as Error).message);
        }
        // A room's machine in the cloud runs Claude Code only, so a room on OpenAI is not made there, and nothing is made.
        if (inCloud && providerOf(settings) === 'openai') throw new RelayError('bad_settings', OPENAI_NO_CLOUD);
        // Nor a room with a shared repository: its machine holds nobody's git sign-in, and a repository goes through the
        // GitHub App only by a grant, which comes once the room is made.
        if (inCloud && settings.workspace) throw new RelayError('bad_settings', cloud?.github ? CLOUD_APP_ONLY : CLOUD_NO_REPOSITORY);
        if (settings.workspace?.access === 'app') throw new RelayError('bad_settings', APP_NEEDS_GRANT);
        // The id names the room's folders and its branch, which can end up where others read them, so the code
        // that lets people in is a separate secret.
        let id = newRoomId();
        while (taken(id)) id = newRoomId();
        let code = newRoomCode();
        while (code === id || taken(code)) code = newRoomCode();
        target = keep(new Room(id, settings, Date.now, () => scheduleSave(id), store, code));
        if (inCloud) {
          // The seat for the app on the room's machine. Its key goes to the cloud service, and the relay keeps it only
          // until the cloud service says it has it.
          target.makeCloud(randomBytes(24).toString('hex'), cloud!.roomLimitUsd);
          const state = target.cloudState();
          if (state) cloudSend({ type: 'cloud.room', room: state });
        }
        log(`room ${id} created (${settings.provider ?? 'claude'}, ${settings.model}, ${settings.effort} effort${inCloud ? ', hosted in the cloud' : ''})`);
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
      const wasCloud = room.cloudState() !== null;
      const wasApp = room.appRepo !== null;
      room.destroy();
      rooms.delete(id);
      if (opts.dataDir) rmSync(join(opts.dataDir, `${id}.json`), { force: true });
      if (wasCloud) cloudSend({ type: 'cloud.gone', roomId: id });
      if (wasApp) cloudSend({ type: 'cloud.ungrant', roomId: id });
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
        cloudConnected: () => cloud !== null,
        close: () =>
          new Promise<void>((done) => {
            for (const timer of cloudTimers.values()) clearTimeout(timer);
            cloudTimers.clear();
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
