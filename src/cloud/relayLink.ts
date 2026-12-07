import WebSocket from 'ws';
import { LIMITS, PROTOCOL_VERSION, normalizeRelayUrl, type CloudMessage, type CloudRoom, type RelayMessage } from '../protocol.ts';

export interface RelayLinkOptions {
  /** The relay, as wss://... or https://... */
  relay: string;
  /** The secret the relay was given for its cloud service. */
  secret: string;
  /** The most each cloud room may spend in any 24 hours, which the relay shows as the room host's limit. */
  roomLimitUsd: number;
  onWelcome(rooms: CloudRoom[], now: number): void;
  onRoom(room: CloudRoom): void;
  onGone(roomId: string): void;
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
  }

  /** Says something to the relay. False when the link is down; what was asked is then asked again from the state next time. */
  send(msg: CloudMessage): boolean {
    if (!this.up || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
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
    ws.on('open', () => ws.send(JSON.stringify({ type: 'cloud.hello', v: PROTOCOL_VERSION, secret: this.opts.secret, roomLimitUsd: this.opts.roomLimitUsd } satisfies CloudMessage)));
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
        this.opts.onWelcome(Array.isArray(msg.rooms) ? msg.rooms : [], Number(msg.now) || Date.now());
      } else if (msg.type === 'cloud.room' && this.up) this.opts.onRoom(msg.room);
      else if (msg.type === 'cloud.gone' && this.up) this.opts.onGone(String(msg.roomId));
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
      if (was) this.opts.log('Lost the connection to the relay. Trying again.');
      if (this.closed) return;
      const delay = wait ?? Math.min(1000 * 2 ** this.tries++, 30_000);
      this.timer = setTimeout(() => this.connect(), delay);
      this.timer.unref?.();
    });
  }
}
