import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { GIT_PASS_MS, GITHUB_TICKET_MS } from './protocol.ts';

/*
  What the relay hands out and the cloud service checks, with nothing stored on either side: signed with a key that
  each works out from the secret they already share (CO_OP_MODE_CLOUD_SECRET), one key for each purpose, so that one kind
  of paper can never be taken for the other.

  - A pass opens the cloud service's git proxy for one room's repository. The relay gives it to a member of a room whose
    repository goes through the GitHub App, and only while they are a member; it says which room and which member, and
    until when. The cloud service checks the signature and the time, and needs no list of members: a removed member's
    pass stops working when it runs out, GIT_PASS_MS after it was made at the latest.
  - A ticket starts connecting a repository to a room through GitHub. The relay makes it for a member who asks, in a room
    whose settings they may change; it names the room, the member, the repository and what the room's repository is to
    start from, and lasts GITHUB_TICKET_MS. The cloud service takes each one once.

  Neither is a GitHub credential. The relay never holds one.
*/

const PASS_PREFIX = 'cmp1';
const TICKET_PREFIX = 'cmt1';

const keyFor = (secret: string, purpose: 'git pass' | 'github ticket'): Buffer => createHmac('sha256', secret).update(`co-op-mode ${purpose} v1`).digest();
const sign = (key: Buffer, text: string): string => createHmac('sha256', key).update(text).digest('base64url');
function same(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface Pass {
  roomId: string;
  memberId: string;
  /** When it stops working, in milliseconds since 1970, to the second. */
  expiresAt: number;
}

/** A pass for `memberId` in `roomId`, good for GIT_PASS_MS from `now`. */
export function makePass(secret: string, roomId: string, memberId: string, now = Date.now()): { pass: string; expiresAt: number } {
  const seconds = Math.floor((now + GIT_PASS_MS) / 1000);
  const body = `${roomId}.${memberId}.${seconds.toString(36)}`;
  return { pass: `${PASS_PREFIX}.${body}.${sign(keyFor(secret, 'git pass'), body)}`, expiresAt: seconds * 1000 };
}

/** Whether a string is shaped like a pass, without checking it. */
export const looksLikePass = (text: string): boolean => text.startsWith(`${PASS_PREFIX}.`);

/** What a pass says, if the relay made it with this secret and it has not run out; null otherwise. */
export function readPass(secret: string, text: string, now = Date.now()): Pass | null {
  if (typeof text !== 'string' || text.length > 200) return null;
  const parts = text.split('.');
  if (parts.length !== 5 || parts[0] !== PASS_PREFIX) return null;
  const [, roomId = '', memberId = '', seconds = '', signature = ''] = parts;
  if (!/^[a-z0-9-]{4,40}$/.test(roomId) || !/^[a-z0-9]{1,40}$/.test(memberId) || !/^[a-z0-9]{1,12}$/.test(seconds)) return null;
  if (!same(signature, sign(keyFor(secret, 'git pass'), `${roomId}.${memberId}.${seconds}`))) return null;
  const expiresAt = parseInt(seconds, 36) * 1000;
  // Made by this secret, so never further ahead than a pass is made for; past its time, it opens nothing.
  if (!(expiresAt > now) || expiresAt > now + GIT_PASS_MS + 60_000) return null;
  return { roomId, memberId, expiresAt };
}

export interface Ticket {
  roomId: string;
  memberId: string;
  /** "owner/name" on GitHub. */
  repo: string;
  /** The room's own branch, the one push that goes through the app, to say on the page. */
  branch: string;
  /** What the room's repository is to start from and run in, once connected. */
  base: string | null;
  image: string;
  expiresAt: number;
  /** Names this ticket, so that it is taken only once. */
  nonce: string;
}

/** A ticket for connecting `repo` to `roomId`, asked for by `memberId`, good for GITHUB_TICKET_MS from `now`. */
export function makeTicket(secret: string, ticket: Omit<Ticket, 'expiresAt' | 'nonce'>, now = Date.now()): { ticket: string; expiresAt: number } {
  const expiresAt = now + GITHUB_TICKET_MS;
  const body = Buffer.from(JSON.stringify({ r: ticket.roomId, m: ticket.memberId, g: ticket.repo, h: ticket.branch, b: ticket.base, i: ticket.image, e: expiresAt, n: randomBytes(12).toString('base64url') })).toString('base64url');
  return { ticket: `${TICKET_PREFIX}.${body}.${sign(keyFor(secret, 'github ticket'), body)}`, expiresAt };
}

/** What a ticket says, if the relay made it with this secret and it has not run out; null otherwise. */
export function readTicket(secret: string, text: string, now = Date.now()): Ticket | null {
  if (typeof text !== 'string' || text.length > 2000) return null;
  const parts = text.split('.');
  if (parts.length !== 3 || parts[0] !== TICKET_PREFIX) return null;
  const [, body = '', signature = ''] = parts;
  if (!same(signature, sign(keyFor(secret, 'github ticket'), body))) return null;
  let raw: { r?: unknown; m?: unknown; g?: unknown; h?: unknown; b?: unknown; i?: unknown; e?: unknown; n?: unknown };
  try {
    raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as typeof raw;
  } catch {
    return null;
  }
  const expiresAt = Number(raw.e);
  if (!(expiresAt > now) || expiresAt > now + GITHUB_TICKET_MS + 60_000) return null;
  if (typeof raw.r !== 'string' || typeof raw.m !== 'string' || typeof raw.g !== 'string' || typeof raw.h !== 'string' || typeof raw.i !== 'string' || typeof raw.n !== 'string') return null;
  if (raw.b !== null && typeof raw.b !== 'string') return null;
  return { roomId: raw.r, memberId: raw.m, repo: raw.g, branch: raw.h, base: raw.b, image: raw.i, expiresAt, nonce: raw.n };
}
