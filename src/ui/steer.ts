import { providerOf, type Provider, type RoomEvent } from '../protocol.ts';
import type { RoomView } from '../roomState.ts';
import { escapeHtml as esc } from './markdown.ts';

/*
  Steering: while a person's own turn is running, they can add words to it, which Claude reads after the step it
  is on. The room's page and the watch page show those words inside the reply, where they came in. Nothing here
  touches the page.
*/

export type SteerEvent = Extract<RoomEvent, { type: 'steer' }>;

/** The words added to one turn, in the order they reached Claude. */
export const steersOf = (events: RoomEvent[], turnId: string): SteerEvent[] => events.filter((e): e is SteerEvent => e.type === 'steer' && e.turnId === turnId);

/**
 * Whether `me` can steer the turn that is running: it is theirs, and it asks Claude something. A turn that starts
 * the conversation afresh, or brings in commits, has nothing to add to.
 */
export function canSteer(view: Pick<RoomView, 'turn' | 'events'> & { settings?: { provider?: Provider } }, me: string | null): boolean {
  const turn = view.turn;
  if (!turn || !me || turn.memberId !== me) return false;
  // Codex takes a turn's words once, when it starts, so a room on OpenAI has no steering at all.
  if (view.settings && providerOf(view.settings) === 'openai') return false;
  const asked = view.events.find((e) => e.type === 'prompt' && e.turnId === turn.turnId);
  return asked?.type === 'prompt' && !asked.fresh && !asked.pushed;
}

/** The words of a "/steer" typed into the message box, or null when the draft is not one. */
export function steerDraft(draft: string): string | null {
  const found = /^\/steer(?:\s+([\s\S]*))?$/i.exec(draft.trim());
  return found ? (found[1] ?? '').trim() : null;
}

/**
 * Where in a reply the words added at `at` are shown: at the end of the paragraph that was being written, since
 * Claude reads them after the step it is on. Never inside a fenced block of code. The end of the text when the
 * paragraph has not ended yet.
 */
export function steerPlace(text: string, at: number): number {
  let fenced = false;
  let start = 0;
  for (const line of text.split('\n')) {
    const end = start + line.length;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && !line.trim() && start >= at && start > 0) return start;
    start = end + 1;
  }
  return text.length;
}

/** "You added, while Claude was working:" for one's own words, and the person's name for anyone else, or for someone watching. */
export const steerSaid = (steer: SteerEvent, name: (memberId: string) => string, me: string | null): string => `${steer.memberId === me ? 'You' : name(steer.memberId)} added, while Claude was working:`;

/** The words added, as they stand in the reply. */
export function steerHtml(steer: SteerEvent, name: (memberId: string) => string, me: string | null, seat: (memberId: string) => number): string {
  return `<div class="steer-said seat-${seat(steer.memberId)}"><p class="steer-who">${esc(steerSaid(steer, name, me))}</p><p class="steer-text">${esc(steer.text)}</p></div>`;
}

/**
 * A reply with the words added to it shown where they came in. `render` draws one piece of the reply's text;
 * `from` is where that piece starts in the whole text, so that a visual in it keeps its number.
 */
export function withSteers(text: string, steers: SteerEvent[], render: (piece: string, from: number) => string, said: (steer: SteerEvent) => string): string {
  if (!steers.length) return render(text, 0);
  let html = '';
  let from = 0;
  for (const steer of [...steers].sort((a, b) => a.at - b.at)) {
    const cut = Math.max(from, steerPlace(text, steer.at));
    if (cut > from) html += render(text.slice(from, cut), from);
    html += said(steer);
    from = cut;
  }
  if (from < text.length) html += render(text.slice(from), from);
  return html;
}
