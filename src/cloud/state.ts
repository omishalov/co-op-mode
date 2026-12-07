import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudRoom } from '../protocol.ts';

/** How finely spending is kept for the 24-hour limit: in five-minute pieces. */
export const BUCKET_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** What the cloud service knows about one room hosted in the cloud. Written to disk, so that a restart keeps it. */
export interface RoomRecord {
  id: string;
  /** The Cloud seat in the room, and its key, which the app on the room's machine joins with. */
  hostId: string;
  hostKey: string | null;
  /** The most the room may spend in any 24 hours, as the relay says, or null for the service's own limit. */
  limitUsd: number | null;
  /** The hash of the token the room's machine reaches the model proxy with, and when it was made. Never the token. */
  tokenHash: string | null;
  tokenAt: number | null;
  /** The room's machine, once there is one. `setup` is 'pending' until the app on it has been set up and started. */
  vm: { id: string; made: number; setup: 'pending' | 'done'; /** Set up with the git proxy's address, for the GitHub App. */ git?: boolean } | null;
  /** How many machines have been made for the room. It names each one's request to the provider, so that one is never made twice. */
  generation: number;
  /** The generation of a request to make a machine that has not been answered yet. Asked again, it gets the same machine. */
  creating: number | null;
  /** What the service last heard of the machine's state, and when it was last woken. */
  vmState: 'none' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  awakeSince: number | null;
  /** When a message last waited or a turn last ran. A machine that has been idle long enough is put to sleep. */
  lastBusy: number;
  /** When the service last moved the provider's own auto-stop on, while the room was busy. */
  extendedAt: number | null;
  /** How the room stands, as the relay last said. */
  live: CloudRoom | null;
  /** Since when the relay has not listed the room. After a day it is taken to be gone. */
  missingSince: number | null;
  /** The relay said the room is gone. Its machine is deleted, then this record. */
  gone: boolean;
  /** Spending: by five-minute piece for the last day, and by calendar month (UTC). */
  spend: { buckets: Record<string, number>; months: Record<string, number> };
  /** Models the price table did not know, counted at the dearest rates. */
  unknownModels: string[];
  /** The last thing worth telling the operator about this room, such as an error, with when. */
  note: { at: number; text: string } | null;
}

/**
 * A room whose repository goes through the GitHub App: which repository, the installation of the app that reaches it, and
 * who connected it. Any room on the relay may have one, hosted in the cloud or not. Never a token.
 */
export interface GrantRecord {
  /** "owner/name", as GitHub writes it. */
  repo: string;
  installationId: number;
  /** The GitHub account that signed in and showed it can push to the repository. */
  login: string;
  /** The member of the room who asked for it, by the relay's id. */
  memberId: string;
  at: number;
}

/** What went through the git proxy for a room, in bytes: `up` is pushed, `down` fetched. */
export interface GitCount {
  up: number;
  down: number;
  pushes: number;
  lastAt: number | null;
}

interface Saved {
  rooms: Record<string, RoomRecord>;
  /** All spending, by calendar month (UTC). */
  months: Record<string, number>;
  /** Machines the provider has that belong to no known room, with when they were first seen so. */
  orphans: Record<string, { since: number; room: string | null }>;
  /** Rooms whose repository goes through the GitHub App, by room id. */
  grants?: Record<string, GrantRecord>;
  /** What went through the git proxy, by room id. */
  git?: Record<string, GitCount>;
}

export const monthOf = (at: number): string => new Date(at).toISOString().slice(0, 7);
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** The cloud service's record, in one file, written whole each time it changes. It is small: a few rooms, and numbers. */
export class CloudState {
  rooms = new Map<string, RoomRecord>();
  months: Record<string, number> = {};
  orphans: Record<string, { since: number; room: string | null }> = {};
  grants: Record<string, GrantRecord> = {};
  git: Record<string, GitCount> = {};
  private file: string | null;

  constructor(dir: string | null) {
    this.file = dir ? join(dir, 'cloud-state.json') : null;
    if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (this.file && existsSync(this.file)) {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>;
      for (const [id, room] of Object.entries(saved.rooms ?? {})) this.rooms.set(id, { ...blank(id, room.hostId ?? ''), ...room });
      this.months = saved.months ?? {};
      this.orphans = saved.orphans ?? {};
      this.grants = saved.grants ?? {};
      this.git = saved.git ?? {};
    }
  }

  /** The room's record, made blank the first time. */
  room(id: string, hostId = ''): RoomRecord {
    let room = this.rooms.get(id);
    if (!room) {
      room = blank(id, hostId);
      this.rooms.set(id, room);
    }
    return room;
  }

  save(): void {
    if (!this.file) return;
    const saved: Saved = { rooms: Object.fromEntries(this.rooms), months: this.months, orphans: this.orphans, grants: this.grants, git: this.git };
    // Only the operator's account may read it: it holds the keys to the Cloud seats.
    writeFileSync(`${this.file}.tmp`, JSON.stringify(saved), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Counts what a room spent, at `at`. */
  charge(roomId: string, usd: number, at: number): void {
    if (!(usd > 0)) return;
    const room = this.room(roomId);
    const bucket = String(Math.floor(at / BUCKET_MS));
    room.spend.buckets[bucket] = (room.spend.buckets[bucket] ?? 0) + usd;
    const month = monthOf(at);
    room.spend.months[month] = (room.spend.months[month] ?? 0) + usd;
    this.months[month] = (this.months[month] ?? 0) + usd;
    // Pieces older than a day and a bit are of no more use.
    for (const key of Object.keys(room.spend.buckets)) if (Number(key) * BUCKET_MS < at - DAY_MS - BUCKET_MS) delete room.spend.buckets[key];
  }

  /** What a room spent in the 24 hours up to `at`, to within five minutes. */
  spentDay(roomId: string, at: number): number {
    const room = this.rooms.get(roomId);
    if (!room) return 0;
    let sum = 0;
    for (const [key, usd] of Object.entries(room.spend.buckets)) if ((Number(key) + 1) * BUCKET_MS > at - DAY_MS) sum += usd;
    return sum;
  }

  /** What all rooms spent in the calendar month (UTC) that `at` is in. */
  spentMonth(at: number): number {
    return this.months[monthOf(at)] ?? 0;
  }

  /** Counts what went through the git proxy for a room. */
  countGit(roomId: string, direction: 'up' | 'down', bytes: number, push: boolean, at: number): void {
    const count = (this.git[roomId] ??= { up: 0, down: 0, pushes: 0, lastAt: null });
    count[direction] += bytes;
    if (push) count.pushes += 1;
    count.lastAt = at;
  }

  /** The room whose current token this is, or null. */
  roomByToken(token: string): RoomRecord | null {
    const hash = hashToken(token);
    for (const room of this.rooms.values()) if (room.tokenHash === hash && !room.gone) return room;
    return null;
  }
}

function blank(id: string, hostId: string): RoomRecord {
  return {
    id,
    hostId,
    hostKey: null,
    limitUsd: null,
    tokenHash: null,
    tokenAt: null,
    vm: null,
    generation: 0,
    creating: null,
    vmState: 'none',
    awakeSince: null,
    lastBusy: 0,
    extendedAt: null,
    live: null,
    missingSince: null,
    gone: false,
    spend: { buckets: {}, months: {} },
    unknownModels: [],
    note: null,
  };
}
