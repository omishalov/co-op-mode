import WebSocket from 'ws';
import { LIMITS, PROTOCOL_VERSION, normalizeRelayUrl, type CloudMessage, type CloudRoom, type RelayMessage } from '../protocol.ts';

export interface RelayLinkOptions {
  /** The relay, as wss://... or https://... */
  relay: string;
  /** The secret the relay was given for its cloud service. */
  secret: string;
  /** The most each cloud room may spend in any 24 hours, which the relay shows as the room host's limit. */
  roomLimitUsd: number;
  /** Where the service has the GitHub App, when it has it: its own address and the app's install link. Told to the relay. */
  github?: { url: string; install: string } | null;
  /** `grants` lists the rooms whose repository goes through the GitHub App, from protocol 18. */
  onWelcome(rooms: CloudRoom[], now: number, grants: { roomId: string; repo: string }[]): void;
  onRoom(room: CloudRoom): void;
  onGone(roomId: string): void;
  /** A room's repository no longer goes through the GitHub App. */
  onUngrant?(roomId: string): void;
  /** The link came up or went down. */
  onStatus?(up: boolean): void;
  log: (line: string) => void;
}

/**
 * The cloud service's connection to its relay. The cloud service always dials the relay, never the other way round,
 * so the relay needs nothing but the secret. It comes back by itself when it drops.
 */
export class RelayLink {
  private ws: WebSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private tries = 0;
  private closed = false;
  /** Questions to the relay waiting for its answer, by their id. Each is answered null when the link drops. */
  private asked = new Map<string, (answer: { ok: boolean; message?: string } | null) => void>();
  /** Set once the relay has taken the secret, until the connection drops. */
  up = false;
  readonly url: string;

  constructor(private opts: RelayLinkOptions) {
    this.url = normalizeRelayUrl(opts.relay);
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
    this.setUp(false);
    this.dropAsked();
  }

  /** Says something to the relay. False when the link is down; what was asked is then asked again from the state next time. */
  send(msg: CloudMessage): boolean {
    if (!this.up || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /**
   * Asks the relay to record a grant, and waits for its answer: null when the link is down, drops, or nothing comes back
   * in time, so that the caller can say nothing was recorded.
   */
  ask(msg: Extract<CloudMessage, { type: 'cloud.grant' }>, ms = 15_000): Promise<{ ok: boolean; message?: string } | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => answer(null), ms);
      const answer = (said: { ok: boolean; message?: string } | null) => {
        clearTimeout(timer);
        this.asked.delete(msg.id);
        resolve(said);
      };
      this.asked.set(msg.id, answer);
      if (!this.send(msg)) answer(null);
    });
  }

  private dropAsked(): void {
    for (const answer of [...this.asked.values()]) answer(null);
  }

  private setUp(up: boolean): void {
    if (this.up === up) return;
    this.up = up;
    this.opts.onStatus?.(up);
  }

  private connect(): void {
    const ws = new WebSocket(this.url, { maxPayload: LIMITS.wsPayloadBytes });
    this.ws = ws;
    let wait: number | null = null;
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'cloud.hello', v: PROTOCOL_VERSION, secret: this.opts.secret, roomLimitUsd: this.opts.roomLimitUsd, ...(this.opts.github ? { github: this.opts.github } : {}) } satisfies CloudMessage)),
    );
    ws.on('message', (raw) => {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(raw.toString()) as RelayMessage;
      } catch {
        return;
      }
      if (msg.type === 'cloud.welcome') {
        this.tries = 0;
        this.setUp(true);
        this.opts.log(`Connected to the relay at ${this.url}.`);
        this.opts.onWelcome(Array.isArray(msg.rooms) ? msg.rooms : [], Number(msg.now) || Date.now(), Array.isArray(msg.grants) ? msg.grants : []);
      } else if (msg.type === 'cloud.room' && this.up) this.opts.onRoom(msg.room);
      else if (msg.type === 'cloud.gone' && this.up) this.opts.onGone(String(msg.roomId));
      else if (msg.type === 'cloud.ungrant' && this.up) this.opts.onUngrant?.(String(msg.roomId));
      else if (msg.type === 'cloud.granted') this.asked.get(String(msg.id))?.({ ok: msg.ok === true, ...(typeof msg.message === 'string' ? { message: msg.message } : {}) });
      else if (msg.type === 'error') {
        // A wrong secret or an older relay will not mend itself quickly: it is said, and tried again slowly.
        this.opts.log(`The relay said: ${msg.message}`);
        if (msg.code === 'cloud_secret' || msg.code === 'version' || msg.code === 'slow_down') wait = 60_000;
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      const was = this.up;
      this.setUp(false);
      this.dropAsked();
      if (was) this.opts.log('Lost the connection to the relay. Trying again.');
      if (this.closed) return;
      const delay = wait ?? Math.min(1000 * 2 ** this.tries++, 30_000);
      this.timer = setTimeout(() => this.connect(), delay);
      this.timer.unref?.();
    });
  }
}
