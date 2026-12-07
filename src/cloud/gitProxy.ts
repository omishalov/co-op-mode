import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { githubFullName, newRoomBranch, sameGitHubRepo, type GitHubRepo } from '../protocol.ts';
import { OLD_ROOM_BRANCH_PREFIX } from '../compat.ts';

/*
  The git proxy. Git's smart HTTP, for one room's repository on GitHub, pushed and fetched with the Co-op Mode GitHub App's
  access instead of anyone's own:

    GET  /git/<room id>/<owner>/<name>.git/info/refs?service=git-upload-pack | git-receive-pack
    POST /git/<room id>/<owner>/<name>.git/git-upload-pack
    POST /git/<room id>/<owner>/<name>.git/git-receive-pack

  Each request carries a credential, by HTTP Basic (git's credential helper) or as a bearer token: a member's pass from
  the relay, or a cloud room's own room token. It has to be for the room in the address, and the room has to have a grant
  for the repository in the address. Then the request goes on to GitHub, https://github.com/<owner>/<name>.git, with an
  installation token made for that one repository: contents read for fetching, contents write for pushing.

  Fetching reaches the whole repository, every branch: git asks for objects by name, and nothing short of the repository's
  history could say which names lie on which branch. Pushing reaches only the room's own branch. The ref updates at the
  start of a push are read here first; a push that would change any other ref, or delete the room's branch, is refused
  whole, in git's own report, so git shows the person why, and nothing of it reaches GitHub. An update that is not a fast
  forward is let through: the app needs it, when the room's record of its files wins over a commit pushed to its branch
  by hand, and when it takes back a turn the relay did not accept (both with --force-with-lease, which GitHub checks).

  Bodies are streamed, both ways, and bounded. Bytes are counted per room for the status page. Neither a credential nor
  a token is ever logged or sent back.
*/

/** The largest push let through. GitHub's own limit for one push is 2 GB. */
export const MAX_PUSH_BYTES = 1024 * 1024 * 1024;
/** The largest request to fetch: what git says it wants and has. The pack itself comes back, and is not bounded here. */
export const MAX_FETCH_REQUEST_BYTES = 64 * 1024 * 1024;
/** The most of a push that is read before its ref updates have to have ended. */
const MAX_COMMANDS_BYTES = 1024 * 1024;

const SERVICES = new Set(['git-upload-pack', 'git-receive-pack']);
const ZERO = /^0+$/;

export type GitAccess = { ok: true; installationId: number; repo: GitHubRepo } | { ok: false; status: number; message: string };

export interface GitProxyOptions {
  /** Whether `credential` opens git for `roomId`: the room's grant, or why not, in a sentence. */
  access(credential: string, roomId: string): GitAccess;
  /** An installation token for the repository, to read it or, with `write`, to push to it. */
  token(installationId: number, repo: GitHubRepo, write: boolean): Promise<string>;
  /** GitHub has refused a token: the next request asks for a new one. */
  refused?(installationId: number): void;
  /** Where GitHub's git is: https://github.com unless a test says otherwise. */
  gitUrl: string;
  /** Counts what went through for a room: `up` is pushed, `down` fetched. */
  count(roomId: string, direction: 'up' | 'down', bytes: number, push?: 'push'): void;
  log?: (line: string) => void;
}

/** A plain answer, which git shows the person a line at a time, as "remote: ...", when it is the answer to info/refs. */
function say(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra }).end(`${message}\n`);
}

/** The credential a request carries: the password of HTTP Basic, which git's credential helper fills in, or a bearer token. */
export function credentialOf(req: IncomingMessage): string {
  const header = String(req.headers.authorization ?? '');
  const bearer = /^Bearer\s+(\S+)$/i.exec(header);
  if (bearer) return bearer[1]!;
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  if (!basic) return '';
  const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
  return decoded.slice(decoded.indexOf(':') + 1);
}

/** One pkt-line, as git frames everything it says over smart HTTP. */
export const pkt = (data: string | Buffer): Buffer => {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, '0'), 'ascii'), bytes]);
};
const FLUSH = Buffer.from('0000', 'ascii');

export interface RefUpdate {
  old: string;
  new: string;
  ref: string;
}

/**
 * The ref updates at the start of a push: pkt-lines up to the first flush, the first of them carrying the client's
 * capabilities after a NUL, after any "shallow" lines. `done` is false while more is needed; `bad` says why it is not a
 * push this proxy lets through at all; `end` is where the updates end in `head`.
 */
export function readUpdates(head: Buffer): { done: boolean; updates: RefUpdate[]; caps: string[]; end: number; bad?: string } {
  const updates: RefUpdate[] = [];
  let caps: string[] = [];
  let at = 0;
  while (at + 4 <= head.length) {
    const size = head.toString('latin1', at, at + 4);
    if (!/^[0-9a-f]{4}$/i.test(size)) return { done: true, updates, caps, end: at, bad: 'That is not a git push.' };
    const length = parseInt(size, 16);
    if (length === 0) return { done: true, updates, caps, end: at + 4 };
    if (length < 5) return { done: true, updates, caps, end: at, bad: 'That is not a git push.' };
    if (at + length > head.length) break;
    let line = head.toString('latin1', at + 4, at + length);
    at += length;
    if (line.endsWith('\n')) line = line.slice(0, -1);
    if (line.startsWith('shallow ')) continue;
    if (line.startsWith('push-cert')) return { done: true, updates, caps, end: at, bad: 'A signed push cannot go through the app.' };
    const nul = line.indexOf('\0');
    if (nul >= 0) {
      if (!updates.length) caps = line.slice(nul + 1).split(' ').filter(Boolean);
      line = line.slice(0, nul);
    }
    const update = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (refs\/[^\s\0]+)$/.exec(line);
    if (!update) return { done: true, updates, caps, end: at, bad: 'That is not a git push.' };
    updates.push({ old: update[1]!, new: update[2]!, ref: update[3]! });
  }
  return { done: false, updates, caps, end: at };
}

/** The refs a room may push to: its branch, by either of the names a room's branch has had. */
export const roomRefs = (roomId: string): string[] => [`refs/heads/${newRoomBranch(roomId)}`, `refs/heads/${OLD_ROOM_BRANCH_PREFIX}${roomId}`];

/** Why a push may not go through for this room, or null when it may. */
export function refusalFor(roomId: string, updates: RefUpdate[]): string | null {
  const mine = roomRefs(roomId);
  const branch = mine[0]!.slice('refs/heads/'.length);
  for (const update of updates) {
    if (!mine.includes(update.ref)) return `Through the Co-op Mode GitHub App, this room can push only to its own branch, ${branch}, and ${update.ref.replace(/^refs\/heads\//, '')} is not it. Nothing was pushed.`;
    if (ZERO.test(update.new)) return `Through the Co-op Mode GitHub App, the room's branch, ${branch}, cannot be deleted. Nothing was pushed.`;
  }
  return null;
}

/**
 * Refuses a push in git's own report, so that git shows why: every ref it named is rejected with a short reason, and,
 * where git takes progress messages, the whole sentence comes first, as "remote: Co-op Mode: ...".
 */
function refusePush(res: ServerResponse, caps: string[], updates: RefUpdate[], message: string): void {
  if (!caps.includes('report-status') && !caps.includes('report-status-v2')) return say(res, 403, `Co-op Mode: ${message}`);
  const report = Buffer.concat([pkt('unpack ok\n'), ...updates.map((u) => pkt(`ng ${u.ref} refused by Co-op Mode\n`)), FLUSH]);
  const band = caps.includes('side-band-64k') || caps.includes('side-band');
  const body = band ? Buffer.concat([pkt(Buffer.concat([Buffer.from([2]), Buffer.from(`Co-op Mode: ${message}\n`, 'utf8')])), pkt(Buffer.concat([Buffer.from([1]), report])), FLUSH]) : report;
  res.writeHead(200, { 'content-type': 'application/x-git-receive-pack-result', 'cache-control': 'no-cache' }).end(body);
}

/** Reads and drops the rest of a request, up to `max` bytes in all, so that git reads the answer instead of a broken connection. */
function drain(req: IncomingMessage, seen: number, max: number): Promise<void> {
  return new Promise((done) => {
    if (req.readableEnded) return done();
    let size = seen;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) req.destroy();
    });
    req.on('end', done);
    req.on('close', done);
    req.on('error', () => done());
    req.resume();
  });
}

/**
 * Answers a request under /git, with `path` the part after /git. Returns when the answer has been sent in full, or
 * the connection has gone.
 */
export async function proxyGit(opts: GitProxyOptions, req: IncomingMessage, res: ServerResponse, path: string, search: string): Promise<void> {
  const asked = /^\/([a-z0-9]{4}(?:-[a-z0-9]{4}){1,2})\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(path);
  if (!asked) {
    req.resume();
    return say(res, 404, 'Co-op Mode: there is no repository here. The app reaches a room\'s repository at /git/<room>/<owner>/<name>.git by itself.');
  }
  const [, roomId = '', owner = '', name = '', rest = ''] = asked;
  const query = new URLSearchParams(search);
  const service = rest === 'info/refs' ? (query.get('service') ?? '') : rest;
  if (!SERVICES.has(service)) {
    req.resume();
    return say(res, 403, "Co-op Mode: only git's own smart HTTP goes through here: fetching and pushing.");
  }
  if ((rest === 'info/refs' && req.method !== 'GET') || (rest !== 'info/refs' && req.method !== 'POST')) {
    req.resume();
    return say(res, 405, 'Co-op Mode: not that way.');
  }
  if (rest !== 'info/refs' && req.headers['content-type'] !== `application/x-${service}-request`) {
    req.resume();
    return say(res, 415, 'Co-op Mode: that is not a request git makes.');
  }

  const credential = credentialOf(req);
  if (!credential) {
    // git asks its credential helper only after this, which the app sets to hand over the room's pass, and nothing else.
    req.resume();
    return say(res, 401, "Co-op Mode: this needs the room's pass, which the Co-op Mode app gives git by itself. Run git through the app.", { 'www-authenticate': 'Basic realm="Co-op Mode"' });
  }
  const access = opts.access(credential, roomId);
  if (!access.ok) {
    // A credential that came and opens nothing is refused outright: git would only ask again for the same one.
    req.resume();
    return say(res, access.status, `Co-op Mode: ${access.message}`);
  }
  const repo = { owner, name };
  if (!sameGitHubRepo(access.repo, repo)) {
    req.resume();
    return say(res, 403, `Co-op Mode: this room's repository through the GitHub App is ${githubFullName(access.repo)}, not ${owner}/${name}. Nothing else is reached through it.`);
  }
  const write = service === 'git-receive-pack';

  // A push is read up to the end of its ref updates before anything goes on to GitHub.
  let head: Buffer = Buffer.alloc(0);
  if (rest === 'git-receive-pack') {
    const read = await new Promise<{ head: Buffer; ended: boolean } | null>((resolve) => {
      const parts: Buffer[] = [];
      let size = 0;
      const stop = (value: { head: Buffer; ended: boolean } | null) => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.pause();
        resolve(value);
      };
      const onData = (chunk: Buffer) => {
        parts.push(chunk);
        size += chunk.length;
        const so = Buffer.concat(parts);
        if (readUpdates(so).done || size > MAX_COMMANDS_BYTES) stop({ head: so, ended: false });
      };
      const onEnd = () => stop({ head: Buffer.concat(parts), ended: true });
      const onError = () => stop(null);
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    });
    if (!read) return;
    head = read.head;
    const updates = readUpdates(head);
    const why = updates.bad ?? (updates.done ? refusalFor(roomId, updates.updates) : 'The push was too long before its first change.');
    if (why) {
      opts.log?.(`git proxy: refused a push in room ${roomId} to ${githubFullName(repo)}: ${why}`);
      if (!read.ended) await drain(req, head.length, MAX_PUSH_BYTES);
      return refusePush(res, updates.caps, updates.updates, why);
    }
  }

  let token: string;
  try {
    token = await opts.token(access.installationId, access.repo, write);
  } catch (err) {
    req.resume();
    return say(res, 502, `Co-op Mode: ${(err as Error).message} The app may have been taken off the repository, on GitHub. Connect it again in the room's Settings.`);
  }

  const upstream = new URL(`${opts.gitUrl.replace(/\/+$/, '')}/${access.repo.owner}/${access.repo.name}.git/${rest}${search}`);
  const headers: Record<string, string> = {
    authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    'user-agent': typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : 'git/co-op-mode',
  };
  for (const header of ['accept', 'accept-encoding', 'content-type', 'content-encoding', 'git-protocol', 'content-length']) {
    const value = req.headers[header];
    if (typeof value === 'string') headers[header] = value;
  }
  const max = write ? MAX_PUSH_BYTES : MAX_FETCH_REQUEST_BYTES;
  const kind = rest === 'git-receive-pack' ? 'push' : rest === 'git-upload-pack' ? 'fetch' : undefined;
  await new Promise<void>((done) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      done();
    };
    const up = (upstream.protocol === 'https:' ? httpsRequest : httpRequest)(upstream, { method: req.method, headers }, (answer) => {
      const status = answer.statusCode ?? 502;
      if (rest === 'info/refs' && (status === 401 || status === 403 || status === 404)) {
        // GitHub turned the app away: said in a sentence of the room's, never GitHub's answer to the token.
        answer.resume();
        opts.refused?.(access.installationId);
        say(res, 403, `Co-op Mode: GitHub refused the Co-op Mode GitHub App's access to ${githubFullName(access.repo)} (it answered ${status}). The app may have been taken off the repository, or the repository moved or renamed. Connect it again in the room's Settings.`);
        return finish();
      }
      const back: Record<string, string> = {};
      for (const header of ['content-type', 'content-encoding', 'content-length', 'cache-control', 'expires', 'pragma']) {
        const value = answer.headers[header];
        if (typeof value === 'string') back[header] = value;
      }
      res.writeHead(status, back);
      answer.on('data', (chunk: Buffer) => opts.count(roomId, 'down', chunk.length));
      answer.pipe(res);
      answer.on('end', finish);
      answer.on('error', () => {
        res.destroy();
        finish();
      });
    });
    up.on('error', (err) => {
      opts.log?.(`git proxy: GitHub could not be reached for room ${roomId}: ${err.message}`);
      say(res, 502, 'Co-op Mode: GitHub could not be reached from the cloud service. Try again in a moment.');
      req.resume();
      finish();
    });
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
      finish();
    });
    let sent = head.length;
    if (head.length) up.write(head);
    // A push is counted once, by its one request that carries the pack. Fetching is counted only in bytes: git asks
    // several times for one fetch.
    opts.count(roomId, 'up', head.length, kind === 'push' ? 'push' : undefined);
    req.on('data', (chunk: Buffer) => {
      sent += chunk.length;
      opts.count(roomId, 'up', chunk.length);
      if (sent > max) {
        opts.log?.(`git proxy: a request in room ${roomId} was larger than ${Math.round(max / 1024 / 1024)} MB, and was stopped`);
        up.destroy();
        req.destroy();
        say(res, 413, `Co-op Mode: that is more than ${Math.round(max / 1024 / 1024)} MB in one go, which is the most the app takes.`);
        return finish();
      }
      if (!up.write(chunk)) {
        req.pause();
        up.once('drain', () => req.resume());
      }
    });
    req.on('end', () => up.end());
    req.on('error', () => up.destroy());
    req.resume();
  });
}
