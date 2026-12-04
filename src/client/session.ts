import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  LIMITS,
  PROTOCOL_VERSION,
  TIMING,
  type ClientMessage,
  type RelayMessage,
  type RoomSettings,
  type RoomSnapshot,
} from '../protocol.ts';
import { applyMessage, memberName, viewFromSnapshot, type RoomView } from '../roomState.ts';
import { TurnError, type HistoryTurn, type TurnRunner } from './runners/types.ts';

export type ConnectionStatus = 'connecting' | 'online' | 'offline';

/** Messages the session adds on top of what the relay sends. */
export type LocalMessage =
  | { type: 'local.status'; status: ConnectionStatus }
  | { type: 'local.pending'; requestId: string; text: string }
  /** A message that was waiting did not run; the UI puts the text back in the composer. */
  | { type: 'local.dropped'; text: string; reason: string }
  | { type: 'local.error'; message: string };

export type SessionMessage = RelayMessage | LocalMessage;

export interface SessionOptions {
  relayUrl: string;
  name: string;
  memberKey: string;
  target: { create: true; settings?: Partial<RoomSettings> } | { join: string };
  runner: TurnRunner;
  client: string;
  onMessage: (msg: SessionMessage) => void;
}

type Grant = Extract<RelayMessage, { type: 'turn.granted' }>;
type TranscriptMessage = Extract<RelayMessage, { type: 'transcript' }>;

/**
 * One person's seat in one room: the relay connection, a live copy of the room,
 * and the code that runs this person's turns on this machine when the relay grants the lock.
 */
export class RoomSession {
  view: RoomView | null = null;
  memberId: string | null = null;
  status: ConnectionStatus = 'connecting';
  pending: { requestId: string; text: string } | null = null;

  private ws: WebSocket | null = null;
  private closed = false;
  private retries = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private running: { turnId: string; abort: AbortController } | null = null;
  private cancelled = new Set<string>();
  private cache: { rev: number; sessionId: string | null; content: string | null } | null = null;
  private transcriptWaiters: ((msg: TranscriptMessage) => void)[] = [];
  private entered: { resolve: (room: RoomSnapshot) => void; reject: (err: Error) => void } | null = null;

  constructor(private opts: SessionOptions) {}

  /** Connects and resolves once the relay has seated us. Rejects if the room can't be created or joined. */
  start(): Promise<RoomSnapshot> {
    return new Promise((resolve, reject) => {
      this.entered = { resolve, reject };
      this.connect();
    });
  }

  sendPrompt(text: string): void {
    if (this.pending || this.running) {
      this.emit({ type: 'local.error', message: 'You already have a message running or waiting.' });
      return;
    }
    if (this.status !== 'online') {
      this.emit({ type: 'local.dropped', text, reason: 'Not connected to the relay right now.' });
      return;
    }
    this.pending = { requestId: randomUUID(), text };
    this.send({ type: 'turn.request', requestId: this.pending.requestId, text });
    this.emit({ type: 'local.pending', ...this.pending });
  }

  /** Stops this person's running turn, or withdraws their waiting message. */
  cancel(): void {
    if (this.running) {
      this.running.abort.abort();
    } else if (this.pending) {
      const { requestId, text } = this.pending;
      this.pending = null;
      this.cancelled.add(requestId);
      this.send({ type: 'turn.cancel', requestId });
      this.emit({ type: 'local.dropped', text, reason: 'Withdrawn.' });
    }
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.running?.abort.abort();
    this.ws?.close();
  }

  private connect(): void {
    this.setStatus('connecting');
    const ws = new WebSocket(this.opts.relayUrl, { maxPayload: LIMITS.wsPayloadBytes });
    this.ws = ws;
    ws.on('open', () => {
      this.send({
        type: 'hello',
        v: PROTOCOL_VERSION,
        room: this.view ? { join: this.view.id } : this.opts.target,
        name: this.opts.name,
        memberKey: this.opts.memberKey,
        client: this.opts.client,
      });
    });
    ws.on('message', (raw) => {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(raw.toString()) as RelayMessage;
      } catch {
        return;
      }
      this.handle(msg);
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closed) return;
      this.setStatus('offline');
      if (this.entered) {
        const { reject } = this.entered;
        this.entered = null;
        this.closed = true;
        reject(new Error(`Could not reach the relay at ${this.opts.relayUrl}.`));
        return;
      }
      const delay = Math.min(1000 * 2 ** this.retries++, 10_000);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private handle(msg: RelayMessage): void {
    switch (msg.type) {
      case 'welcome': {
        this.memberId = msg.memberId;
        this.view = viewFromSnapshot(msg.room);
        this.retries = 0;
        this.setStatus('online');
        this.emit(msg);
        this.entered?.resolve(msg.room);
        this.entered = null;
        // The relay forgets waiting messages when their sender disconnects.
        if (this.pending && !this.running && !msg.room.queue.some((q) => q.requestId === this.pending!.requestId)) {
          const { text } = this.pending;
          this.pending = null;
          this.emit({ type: 'local.dropped', text, reason: 'The connection dropped before your turn came up.' });
        }
        return;
      }
      case 'error': {
        if (this.entered) {
          const { reject } = this.entered;
          this.entered = null;
          this.closed = true;
          reject(new Error(msg.message));
          this.ws?.close();
          return;
        }
        if (msg.code === 'replaced') this.closed = true;
        if (this.pending && ['empty', 'too_long', 'already_waiting'].includes(msg.code)) {
          const { text } = this.pending;
          this.pending = null;
          this.emit({ type: 'local.dropped', text, reason: msg.message });
          return;
        }
        this.emit({ type: 'local.error', message: msg.message });
        return;
      }
      case 'turn.granted': {
        if (this.pending?.requestId === msg.requestId) {
          const { text } = this.pending;
          this.pending = null;
          void this.executeTurn(msg, text);
        } else {
          // A grant for a message we withdrew, or one this process no longer knows about. Free the lock at once.
          const reason = this.cancelled.delete(msg.requestId) ? 'Cancelled by the sender.' : "The sender's client lost track of this message.";
          this.send({ type: 'turn.fail', turnId: msg.turnId, reason });
        }
        return;
      }
      case 'transcript': {
        this.cache = { rev: msg.rev, sessionId: msg.sessionId, content: msg.content };
        for (const waiter of this.transcriptWaiters.splice(0)) waiter(msg);
        return;
      }
      default:
        if (this.view) applyMessage(this.view, msg);
        this.emit(msg);
    }
  }

  private async executeTurn(grant: Grant, text: string): Promise<void> {
    const view = this.view!;
    const turnId = grant.turnId;
    const abort = new AbortController();
    this.running = { turnId, abort };

    // Show our own turn as running straight away; the relay's copy of this state follows.
    const started = { type: 'turn.state' as const, turn: { turnId, memberId: this.memberId!, startedAt: Date.now(), partial: '', activity: null }, queue: view.queue };
    applyMessage(view, started);
    this.emit(started);

    let unsent = '';
    const flush = () => {
      if (!unsent) return;
      this.send({ type: 'turn.delta', turnId, text: unsent });
      unsent = '';
    };
    const beat = setInterval(() => this.send({ type: 'turn.heartbeat', turnId }), TIMING.heartbeatMs);
    const flusher = setInterval(flush, 60);

    try {
      const transcript = await this.fetchTranscript(grant.transcriptRev);
      const result = await this.opts.runner.runTurn(
        {
          roomId: view.id,
          speaker: this.opts.name,
          prompt: text,
          model: view.settings.model,
          effort: view.settings.effort,
          web: view.settings.web,
          transcript: transcript.content,
          sessionId: transcript.sessionId,
          history: this.history(),
        },
        {
          // The relay does not echo our own stream back, so update our copy and UI here as well.
          text: (delta) => {
            unsent += delta;
            const local = { type: 'turn.delta' as const, turnId, text: delta };
            if (this.view) applyMessage(this.view, local);
            this.emit(local);
          },
          activity: (label) => {
            flush();
            const local = { type: 'turn.activity' as const, turnId, text: label };
            this.send(local);
            if (this.view) applyMessage(this.view, local);
            this.emit(local);
          },
        },
        abort.signal,
      );
      flush();
      this.cache = { rev: grant.transcriptRev + 1, sessionId: result.sessionId, content: result.transcript };
      const sent = await this.sendWhenOnline({
        type: 'turn.commit',
        turnId,
        text: result.text,
        transcript: result.transcript,
        sessionId: result.sessionId,
        usage: result.usage,
        model: result.model,
        mode: result.mode,
        ...(result.notice ? { notice: result.notice } : {}),
      });
      if (!sent) this.emit({ type: 'local.error', message: 'The reply finished, but the relay could not be reached to share it.' });
    } catch (err) {
      flush();
      const reason = err instanceof TurnError ? err.message : `Unexpected error: ${(err as Error).message}`;
      this.send({ type: 'turn.fail', turnId, reason });
    } finally {
      clearInterval(beat);
      clearInterval(flusher);
      this.running = null;
    }
  }

  /** The committed transcript for this revision. Reuses our copy when we were the last to commit. */
  private fetchTranscript(rev: number): Promise<{ sessionId: string | null; content: string | null }> {
    if (this.cache && this.cache.rev === rev) return Promise.resolve(this.cache);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new TurnError('Could not download the session from the relay.')), 30_000);
      this.transcriptWaiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.send({ type: 'transcript.get' });
    });
  }

  private history(): HistoryTurn[] {
    const view = this.view!;
    const turns: HistoryTurn[] = [];
    for (const event of view.events) {
      if (event.type !== 'reply') continue;
      const prompt = view.events.find((e) => e.type === 'prompt' && e.turnId === event.turnId);
      if (prompt?.type === 'prompt') {
        turns.push({ speaker: memberName(view, prompt.memberId), prompt: prompt.text, reply: event.text });
      }
    }
    return turns;
  }

  private send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /** For the one message that must not be lost: wait through a brief disconnect before giving up. */
  private async sendWhenOnline(msg: ClientMessage, waitMs = 20_000): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    while (!this.closed) {
      if (this.status === 'online' && this.send(msg)) return true;
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ type: 'local.status', status });
  }

  private emit(msg: SessionMessage): void {
    this.opts.onMessage(msg);
  }
}
