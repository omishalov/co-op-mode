import { TIMING, type TypingBox } from '../protocol.ts';
import { escapeHtml as esc } from './markdown.ts';

/*
  The sign that someone is writing, so that two people do not ask Claude for the same thing at once. The others
  read that a person is writing and in which box, never what. Each person can switch it off for themselves.
*/

/** "Sam is writing to Claude…", "Sam and Lin are writing to Claude…"; in the room chat, "Sam is writing…". */
export function writingSaid(names: string[], to: TypingBox): string {
  if (!names.length) return '';
  const who = names.length < 2 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${who} ${names.length < 2 ? 'is' : 'are'} writing${to === 'claude' ? ' to Claude' : ''}…`;
}

/** The quiet line that says it, or nothing. */
export function writingHtml(names: string[], to: TypingBox): string {
  const said = writingSaid(names, to);
  return said ? `<span class="typing-sign-dots" aria-hidden="true"></span>${esc(said)}` : '';
}

/**
 * When one box's page says the person is writing. While they type it says so at most every `typingEveryMs`, so
 * the others' pages keep the sign up; it says they stopped once they have not typed for `typingIdleMs`, when the
 * box is emptied or sent, and when they switch the sign off. It says "stopped" only after it said "writing".
 */
export class TypingSignal {
  private on = false;
  private saidAt = 0;
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private say: (on: boolean) => void,
    private now: () => number = Date.now,
    private timers: { set: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>; clear: (t: ReturnType<typeof setTimeout>) => void } = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) },
  ) {}

  /** The person typed. `hasText` is whether the box has anything in it now; `allowed` is their switch. */
  input(hasText: boolean, allowed: boolean): void {
    if (!hasText || !allowed) return this.stop();
    if (!this.on || this.now() - this.saidAt >= TIMING.typingEveryMs) {
      this.on = true;
      this.saidAt = this.now();
      this.say(true);
    }
    if (this.idle) this.timers.clear(this.idle);
    this.idle = this.timers.set(() => this.stop(), TIMING.typingIdleMs);
  }

  /** The person stopped, sent, emptied the box or switched the sign off. */
  stop(): void {
    if (this.idle) this.timers.clear(this.idle);
    this.idle = null;
    if (!this.on) return;
    this.on = false;
    this.say(false);
  }
}
