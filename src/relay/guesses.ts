import { LIMITS } from '../protocol.ts';

/*
  A limit on guessing. A room code is about 40 bits, short enough to read out, so without a limit someone
  could try codes until one opened a room. The relay counts wrong answers by network address: a code that
  opens nothing, a watch link that opens nothing, a wrong relay password. After too many in a short time,
  that address is told to wait, and what it sends is not checked at all until then, so the guessing stops.

  Right answers neither count nor wipe the count, so a guesser cannot mix in a known code to keep going.
  Nothing here is saved: a restart forgets every count.
*/

export interface GuessLimitOptions {
  /** The clock, so tests can move time on without waiting. */
  now?: () => number;
  failures?: number;
  windowMs?: number;
  /** How many addresses are remembered at once. The oldest is forgotten to make room. */
  addresses?: number;
}

export class GuessLimit {
  /** The times of each address's recent wrong answers, oldest first. The address that failed last is last. */
  private failures = new Map<string, number[]>();
  private sweptAt = 0;
  private readonly now: () => number;
  private readonly max: number;
  private readonly windowMs: number;
  private readonly cap: number;

  constructor(opts: GuessLimitOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.max = opts.failures ?? LIMITS.guessFailures;
    this.windowMs = opts.windowMs ?? LIMITS.guessWindowMs;
    this.cap = opts.addresses ?? LIMITS.guessAddresses;
  }

  /** How many addresses have a count. */
  get size(): number {
    return this.failures.size;
  }

  /** How long `address` must wait before anything it sends is checked again, in milliseconds. 0 when it need not. */
  wait(address: string): number {
    const recent = this.recent(address);
    if (recent.length < this.max) return 0;
    // It may try again when enough of its wrong answers have aged out to bring it under the limit.
    return Math.max(1, recent[recent.length - this.max]! + this.windowMs - this.now());
  }

  /** Counts one wrong answer from `address`. */
  fail(address: string): void {
    const now = this.now();
    if (now - this.sweptAt > this.windowMs) this.sweep();
    const times = this.recent(address);
    times.push(now);
    // Only the last `max` matter for when it may try again.
    if (times.length > this.max) times.splice(0, times.length - this.max);
    // Taken out and put back, so the map stays in the order addresses last failed and the oldest is first.
    this.failures.delete(address);
    this.failures.set(address, times);
    while (this.failures.size > this.cap) this.failures.delete(this.failures.keys().next().value!);
  }

  /** The wrong answers from `address` that still count. */
  private recent(address: string): number[] {
    const times = this.failures.get(address);
    if (!times) return [];
    const since = this.now() - this.windowMs;
    const kept = times.filter((t) => t > since);
    if (!kept.length) this.failures.delete(address);
    else if (kept.length !== times.length) this.failures.set(address, kept);
    return kept;
  }

  /** Forgets every address whose wrong answers have all aged out. */
  private sweep(): void {
    this.sweptAt = this.now();
    const since = this.sweptAt - this.windowMs;
    for (const [address, times] of this.failures) if (times[times.length - 1]! <= since) this.failures.delete(address);
  }
}

/** What the relay says to an address that has to wait. */
export function slowDownMessage(waitMs: number): string {
  const minutes = Math.ceil(waitMs / 60_000);
  return `Too many wrong room codes or passwords have come from your network. Wait about ${minutes === 1 ? 'a minute' : `${minutes} minutes`}, then try again.`;
}
