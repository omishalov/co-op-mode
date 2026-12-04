import { randomBytes } from 'node:crypto';
import {
  DEFAULT_SETTINGS,
  LIMITS,
  PROTOCOL_VERSION,
  TIMING,
  type ActiveTurn,
  type ClientMessage,
  type Member,
  type QueueEntry,
  type RelayMessage,
  type RoomEvent,
  type RoomSettings,
  type RoomSnapshot,
} from '../protocol.ts';

/** One connected client, as the room sees it. The transport lives in server.ts. */
export interface Conn {
  send(msg: RelayMessage): void;
  close(): void;
}

export class RelayError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

interface MemberRec {
  id: string;
  name: string;
  keyHash: string;
  conn: Conn | null;
}

type QueuedRequest = QueueEntry & { text: string };
type LiveTurn = ActiveTurn & { lastBeat: number };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewEvent = DistributiveOmit<RoomEvent, 'seq' | 'ts'>;

export interface PersistedRoom {
  workspaceRev?: string | null;
  id: string;
  createdAt: number;
  /** Absent in rooms saved before settings existed. */
  settings?: RoomSettings;
  seq: number;
  members: { id: string; name: string; keyHash: string }[];
  events: RoomEvent[];
  transcript: string | null;
  transcriptRev: number;
  sessionId: string | null;
}

const newId = (bytes = 6) => randomBytes(bytes).toString('hex');

/**
 * All state for one shared session: who is here, the visible event log, whose turn it is,
 * and the canonical Claude Code transcript. The room never calls a model and never sees a credential.
 *
 * The transcript only changes when a turn commits, so a turn that fails or times out
 * rolls back for free: the next sender starts from the last committed revision.
 */
export class Room {
  readonly createdAt: number;
  private members = new Map<string, MemberRec>();
  private events: RoomEvent[] = [];
  private seq = 0;
  private turn: LiveTurn | null = null;
  private queue: QueuedRequest[] = [];
  private transcript: string | null = null;
  private transcriptRev = 0;
  private sessionId: string | null = null;
  private workspaceRev: string | null = null;
  /**
   * Transcript length at each recent revision, for as long as every commit since has only added text.
   * It lets a member who has an older revision download just the part they are missing.
   */
  private lengths = new Map<number, number>();

  constructor(
    readonly id: string,
    /** Fixed for the life of the room: there is no message that changes them. */
    readonly settings: RoomSettings = DEFAULT_SETTINGS,
    private now: () => number = Date.now,
    private onChange: () => void = () => {},
  ) {
    this.createdAt = now();
  }

  /** Seats a connection. The same memberKey always gets the same seat, so reconnects keep identity. */
  join(keyHash: string, name: string, conn: Conn): string {
    let member = [...this.members.values()].find((m) => m.keyHash === keyHash);
    if (member) {
      if (member.conn && member.conn !== conn) {
        member.conn.send({ type: 'error', code: 'replaced', message: 'This seat was opened from another window.' });
        member.conn.close();
      }
      member.name = name;
    } else {
      member = { id: newId(4), name, keyHash, conn: null };
      this.members.set(member.id, member);
      this.append({ type: 'joined', memberId: member.id, name });
    }
    member.conn = conn;
    conn.send({ type: 'welcome', memberId: member.id, room: this.snapshot() });
    this.broadcast({ type: 'members', members: this.memberList() }, member.id);
    this.onChange();
    return member.id;
  }

  disconnect(memberId: string, conn: Conn): void {
    const member = this.members.get(memberId);
    if (!member || member.conn !== conn) return;
    member.conn = null;
    // A queued request can't be granted to someone who isn't here. A running turn gets until the heartbeat timeout.
    this.queue = this.queue.filter((q) => q.memberId !== memberId);
    this.broadcast({ type: 'members', members: this.memberList() });
    this.broadcastTurnState();
  }

  handle(memberId: string, msg: ClientMessage): void {
    const member = this.members.get(memberId);
    if (!member?.conn) return;
    switch (msg.type) {
      case 'turn.request': {
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!text) throw new RelayError('empty', 'The message is empty.');
        if (text.length > LIMITS.promptChars) throw new RelayError('too_long', 'The message is too long.');
        if (this.turn?.memberId === memberId || this.queue.some((q) => q.memberId === memberId)) {
          throw new RelayError('already_waiting', 'You already have a message running or waiting.');
        }
        this.queue.push({ requestId: String(msg.requestId), memberId, queuedAt: this.now(), text });
        this.pump();
        this.broadcastTurnState();
        return;
      }
      case 'turn.cancel': {
        const before = this.queue.length;
        this.queue = this.queue.filter((q) => !(q.memberId === memberId && q.requestId === msg.requestId));
        if (this.queue.length !== before) this.broadcastTurnState();
        return;
      }
      case 'turn.delta': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (!turn || typeof msg.text !== 'string') return;
        turn.lastBeat = this.now();
        turn.activity = null;
        if (turn.partial.length < LIMITS.partialChars) turn.partial += msg.text;
        this.broadcast({ type: 'turn.delta', turnId: turn.turnId, text: msg.text }, memberId);
        return;
      }
      case 'turn.activity': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (!turn || typeof msg.text !== 'string') return;
        turn.lastBeat = this.now();
        turn.activity = msg.text.slice(0, LIMITS.activityChars);
        this.broadcast({ type: 'turn.activity', turnId: turn.turnId, text: turn.activity }, memberId);
        return;
      }
      case 'turn.heartbeat': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (turn) turn.lastBeat = this.now();
        return;
      }
      case 'turn.stop': {
        const turn = this.turn;
        if (!turn || turn.turnId !== msg.turnId || turn.memberId === memberId) return;
        if (this.now() - turn.startedAt < TIMING.stopByOthersAfterMs) {
          throw new RelayError('too_soon', "A turn can be stopped by someone else once it has run for two minutes.");
        }
        this.members.get(turn.memberId)?.conn?.send({ type: 'turn.stop', turnId: turn.turnId, by: member.name });
        return;
      }
      case 'turn.commit': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (!turn) throw new RelayError('not_holder', 'That turn is no longer active, so its reply was not saved.');
        let next: string;
        const append = msg.transcriptAppend;
        if (append && typeof append.text === 'string') {
          if (append.baseRev !== this.transcriptRev || this.transcript === null) {
            throw new RelayError('stale_transcript', 'The session changed while this turn ran, so its reply was not saved.');
          }
          next = this.transcript + append.text;
        } else if (typeof msg.transcript === 'string') {
          next = msg.transcript;
          this.lengths.clear();
        } else {
          throw new RelayError('bad_commit', 'The turn was sent without a session transcript.');
        }
        if (Buffer.byteLength(next) > LIMITS.transcriptBytes) {
          throw new RelayError('transcript_too_large', 'The session transcript is too large for this relay.');
        }
        const workspace = msg.workspace && /^[0-9a-f]{40,64}$/.test(String(msg.workspace.rev)) ? { rev: String(msg.workspace.rev), filesChanged: Number(msg.workspace.filesChanged) || 0 } : null;
        if (workspace) this.workspaceRev = workspace.rev;
        this.transcript = next;
        this.transcriptRev += 1;
        this.lengths.set(this.transcriptRev, next.length);
        for (const rev of this.lengths.keys()) if (rev < this.transcriptRev - 50) this.lengths.delete(rev);
        this.sessionId = String(msg.sessionId);
        this.turn = null;
        this.append({
          type: 'reply',
          turnId: turn.turnId,
          memberId,
          text: String(msg.text ?? ''),
          usage: msg.usage,
          model: msg.model ?? null,
          mode: msg.mode,
          ...(msg.notice ? { notice: String(msg.notice) } : {}),
          ...(workspace ? { workspace } : {}),
        });
        member.conn.send({ type: 'turn.committed', turnId: turn.turnId, transcriptRev: this.transcriptRev });
        this.pump();
        this.broadcastTurnState();
        return;
      }
      case 'turn.fail': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (turn) this.failTurn(String(msg.reason || 'The turn failed.').slice(0, 2000));
        return;
      }
      case 'transcript.get': {
        const have = msg.have;
        const base = { type: 'transcript' as const, rev: this.transcriptRev, sessionId: this.sessionId };
        // Their copy is a true beginning of ours only if nothing but appends happened since their revision.
        if (have && this.transcript !== null && have.rev < this.transcriptRev && this.lengths.get(have.rev) === have.length) {
          member.conn.send({ ...base, content: null, append: { baseRev: have.rev, text: this.transcript.slice(have.length) } });
        } else {
          member.conn.send({ ...base, content: this.transcript });
        }
        return;
      }
      case 'hello':
        return;
    }
  }

  /** Called on a timer. Frees the lock when the turn holder has gone silent. */
  tick(): void {
    if (this.turn && this.now() - this.turn.lastBeat > TIMING.turnTimeoutMs) {
      this.failTurn('Timed out: the sender stopped responding, so the turn was rolled back.');
    }
  }

  snapshot(): RoomSnapshot {
    return {
      id: this.id,
      protocol: PROTOCOL_VERSION,
      createdAt: this.createdAt,
      settings: this.settings,
      members: this.memberList(),
      events: this.events,
      turn: this.publicTurn(),
      queue: this.publicQueue(),
      transcriptRev: this.transcriptRev,
      sessionId: this.sessionId,
      workspaceRev: this.workspaceRev,
    };
  }

  get memberCount(): number {
    return this.members.size;
  }

  toJSON(): PersistedRoom {
    return {
      id: this.id,
      createdAt: this.createdAt,
      settings: this.settings,
      seq: this.seq,
      members: [...this.members.values()].map(({ id, name, keyHash }) => ({ id, name, keyHash })),
      events: this.events,
      transcript: this.transcript,
      transcriptRev: this.transcriptRev,
      sessionId: this.sessionId,
      workspaceRev: this.workspaceRev,
    };
  }

  static fromJSON(data: PersistedRoom, now: () => number = Date.now, onChange: () => void = () => {}): Room {
    const room = new Room(data.id, { ...DEFAULT_SETTINGS, ...data.settings }, now, onChange);
    (room as { createdAt: number }).createdAt = data.createdAt;
    room.seq = data.seq;
    room.events = data.events;
    room.transcript = data.transcript;
    room.transcriptRev = data.transcriptRev;
    room.sessionId = data.sessionId;
    room.workspaceRev = data.workspaceRev ?? null;
    for (const m of data.members) room.members.set(m.id, { ...m, conn: null });
    return room;
  }

  private heldTurn(memberId: string, turnId: string): LiveTurn | null {
    return this.turn && this.turn.memberId === memberId && this.turn.turnId === turnId ? this.turn : null;
  }

  private failTurn(reason: string): void {
    if (!this.turn) return;
    const { turnId, memberId } = this.turn;
    this.turn = null;
    this.append({ type: 'turn_failed', turnId, memberId, reason });
    this.pump();
    this.broadcastTurnState();
  }

  /** Grants the lock to the next person waiting, if it is free. */
  private pump(): void {
    while (!this.turn && this.queue.length > 0) {
      const next = this.queue.shift()!;
      const member = this.members.get(next.memberId);
      if (!member?.conn) continue;
      const turnId = newId();
      this.turn = { turnId, memberId: member.id, startedAt: this.now(), partial: '', activity: null, lastBeat: this.now() };
      this.append({ type: 'prompt', turnId, memberId: member.id, text: next.text });
      member.conn.send({
        type: 'turn.granted',
        requestId: next.requestId,
        turnId,
        transcriptRev: this.transcriptRev,
        sessionId: this.sessionId,
        workspaceRev: this.workspaceRev,
      });
    }
  }

  private append(event: NewEvent): void {
    const full = { ...event, seq: ++this.seq, ts: this.now() } as RoomEvent;
    this.events.push(full);
    this.broadcast({ type: 'event', event: full });
    this.onChange();
  }

  private broadcast(msg: RelayMessage, exceptMemberId?: string): void {
    for (const m of this.members.values()) {
      if (m.conn && m.id !== exceptMemberId) m.conn.send(msg);
    }
  }

  private broadcastTurnState(): void {
    this.broadcast({ type: 'turn.state', turn: this.publicTurn(), queue: this.publicQueue() });
  }

  private memberList(): Member[] {
    return [...this.members.values()].map((m) => ({ id: m.id, name: m.name, online: m.conn !== null }));
  }

  private publicTurn(): ActiveTurn | null {
    if (!this.turn) return null;
    const { turnId, memberId, startedAt, partial, activity } = this.turn;
    return { turnId, memberId, startedAt, partial, activity };
  }

  /** Queued message text stays private until the turn is granted. */
  private publicQueue(): QueueEntry[] {
    return this.queue.map(({ requestId, memberId, queuedAt }) => ({ requestId, memberId, queuedAt }));
  }
}
