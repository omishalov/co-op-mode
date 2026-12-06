import { pointedLabel } from '../pointed.ts';
import type { QueueEntry, RoomEvent } from '../protocol.ts';
import { escapeHtml as esc } from './markdown.ts';
import { since } from './progress.ts';

/*
  The messages waiting for their turn, drawn as a numbered line. The room's page puts it just above the
  message box and the watch page under the conversation. Everyone in the room can read every waiting message,
  move any of them up or down, and give someone else's a +1; someone watching can only read.

  Nothing here touches the page. How long each has waited is left to `tickClocks`, so the same HTML stands
  until the line itself changes, and a button someone is on is not replaced for nothing.
*/

export interface LineUpContext {
  /** The member looking, or null for someone watching through a link, who can only read. */
  me: string | null;
  name: (memberId: string) => string;
  seat: (memberId: string) => number;
  /** The waiting messages whose whole text the reader opened. They stay open when the line is drawn again. */
  opened: ReadonlySet<string>;
}

/** "Lin", "Lin and Sam", "Lin, Sam and Ada". */
const listed = (names: string[]): string => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The element that holds one waiting message's text. Its id lets the button that opens it point at it. */
export const lineUpTextId = (requestId: string): string => `line-up-text-${requestId}`;

/** What kind of turn a waiting message asks for, when it is not an ordinary message to Claude. */
function kindSaid(entry: QueueEntry, whose: string): string {
  if (entry.sync) return "Catches the room's branch up with the branch it started from. Claude is not called.";
  if (entry.pushed) return `Brings in ${whose} own commits from the room's branch. Claude is not called.`;
  if (entry.fresh === 'summary') return entry.text ? 'Compacts the conversation. Claude writes a note to carry on from, asked to keep:' : 'Compacts the conversation. Claude writes a note to carry on from.';
  if (entry.fresh === 'empty') return entry.text ? 'Starts the conversation afresh from this note, without asking Claude:' : 'Starts the conversation afresh from nothing, without asking Claude.';
  if (entry.merge) return 'Asks Claude to merge the branch the room started from into the room\'s branch.';
  return '';
}

/** The files and the things pointed at that go with a waiting message, in a line. */
function withSaid(entry: QueueEntry): string {
  const parts: string[] = [];
  const files = entry.attachments ?? [];
  if (files.length) parts.push(`${files.length === 1 ? '1 file' : `${files.length} files`}: ${files.map((f) => esc(f.name)).join(', ')}`);
  for (const p of entry.pointed ?? []) {
    const { what, says, page } = pointedLabel(p);
    parts.push(`points at <code>${esc(what)}</code>${says ? ` ${esc(p.canvas ? says : `“${says}”`)}` : ''} on ${esc(page)}`);
  }
  if (!parts.length) return '';
  const line = parts.join('; ');
  return `<p class="line-up-with">${line.charAt(0).toUpperCase()}${line.slice(1)}</p>`;
}

/** Who gave a message a +1, as the button's title and the words a screen reader says after its count. */
function plusSaid(entry: QueueEntry, ctx: LineUpContext): string {
  if (!entry.plus.length) return 'No +1 yet';
  return `+1 from ${listed(entry.plus.map((id) => (id === ctx.me ? 'you' : ctx.name(id))))}`;
}

function entryHtml(entry: QueueEntry, index: number, queue: QueueEntry[], ctx: LineUpContext): string {
  const mine = ctx.me !== null && entry.memberId === ctx.me;
  const name = mine ? 'You' : ctx.name(entry.memberId);
  const whose = mine ? 'your' : `${ctx.name(entry.memberId)}'s`;
  const id = esc(entry.requestId);
  const open = ctx.opened.has(entry.requestId);
  const kind = kindSaid(entry, whose);
  const count = entry.plus.length;
  const said = plusSaid(entry, ctx);
  let buttons = '';
  if (ctx.me !== null) {
    const move = (dir: 'up' | 'down', disabled: boolean) =>
      `<button type="button" class="quiet" data-action="line-up-move" data-dir="${dir}" data-request="${id}"${disabled ? ' disabled' : ''}>Move ${dir}<span class="sr"> ${esc(whose)} message</span></button>`;
    const plus = mine
      ? count
        ? `<span class="line-up-count" title="${esc(said)}">+1 <span aria-hidden="true">·</span> ${count}<span class="sr">, ${esc(said)}</span></span>`
        : ''
      : `<button type="button" class="quiet line-up-plus" data-action="line-up-plus" data-request="${id}" aria-pressed="${entry.plus.includes(ctx.me)}" title="${esc(said)}">+1${
          count ? ` <span aria-hidden="true">·</span> ${count}` : ''
        }<span class="sr">, ${esc(said)}</span></button>`;
    buttons = `<div class="line-up-buttons">${plus}${move('up', index === 0)}${move('down', index === queue.length - 1)}${
      mine ? `<button type="button" class="quiet" data-action="line-up-withdraw" data-request="${id}">Withdraw</button>` : ''
    }</div>`;
  } else if (count) {
    buttons = `<div class="line-up-buttons"><span class="line-up-count" title="${esc(said)}">+1 <span aria-hidden="true">·</span> ${count}<span class="sr">, ${esc(said)}</span></span></div>`;
  }
  return `<li class="line-up-entry seat-${ctx.seat(entry.memberId)}" data-request="${id}"${mine ? ' data-mine="true"' : ''}>
    <p class="line-up-who"><span class="line-up-place">${index + 1}</span><span class="chip" aria-hidden="true"></span><strong>${esc(name)}</strong><span class="line-up-time">waiting ${since(entry.queuedAt)}</span></p>
    ${kind ? `<p class="line-up-kind">${kind}</p>` : ''}
    ${
      entry.text
        ? `<div class="line-up-text" id="${esc(lineUpTextId(entry.requestId))}" data-open="${open}">${esc(entry.text)}</div>
    <button type="button" class="line-up-fold" data-action="line-up-fold" data-request="${id}" aria-expanded="${open}" aria-controls="${esc(lineUpTextId(entry.requestId))}"${open ? '' : ' hidden'}>${open ? 'Show less' : 'Show all'}</button>`
        : ''
    }
    ${withSaid(entry)}
    ${buttons}
  </li>`;
}

/** The whole line, or nothing when nothing is waiting. */
export function lineUpHtml(queue: QueueEntry[], ctx: LineUpContext): string {
  if (!queue.length) return '';
  const head = `${queue.length === 1 ? '1 message' : `${queue.length} messages`} waiting their turn`;
  return `<section class="line-up" aria-label="Messages waiting their turn">
    <h2 class="line-up-head">${head}${ctx.me !== null && queue.length > 1 ? '<span class="line-up-hint">Anyone here can change the order.</span>' : ''}</h2>
    <div class="line-up-scroll"><ol class="line-up-list">${queue.map((entry, i) => entryHtml(entry, i, queue, ctx)).join('')}</ol></div>
  </section>`;
}

/**
 * Where a waiting message goes when it is moved up or down one place, as the relay is asked for it: just before
 * the message it should now stand ahead of, or at the end. Null when it is already at that end.
 */
export function moveTarget(queue: QueueEntry[], requestId: string, dir: 'up' | 'down'): { before: string | null } | null {
  const at = queue.findIndex((q) => q.requestId === requestId);
  if (at < 0) return null;
  if (dir === 'up') return at === 0 ? null : { before: queue[at - 1]!.requestId };
  if (at === queue.length - 1) return null;
  return { before: queue[at + 2]?.requestId ?? null };
}

/**
 * The log's line for a move, as plain text: "Hunter moved Dana's message ahead of yours." `me` is the reader,
 * or null for someone watching, who is never "you".
 */
export function movedSaid(event: Extract<RoomEvent, { type: 'moved' }>, name: (memberId: string) => string, me: string | null): string {
  const by = event.memberId === me ? 'You' : name(event.memberId);
  const whose = (id: string): string => (id === me ? 'your' : id === event.memberId ? 'their own' : `${name(id)}'s`);
  const ahead = event.ahead === null ? null : event.ahead === me ? 'yours' : event.ahead === event.memberId ? 'their own' : `${name(event.ahead)}'s`;
  const where = event.place === 1 ? 'to the front of the line' : ahead === null ? 'to the end of the line' : `ahead of ${ahead}`;
  return `${by} moved ${whose(event.owner)} message ${where}.`;
}

/**
 * Marks the part of the line that scrolls with whether there is more of it above or below what shows, so the
 * page can soften that edge: a cut-off entry then reads as scrolled, not as clipped.
 */
export function markScroll(root: ParentNode): void {
  for (const box of root.querySelectorAll<HTMLElement>('.line-up-scroll')) {
    const above = box.scrollTop > 1;
    const below = box.scrollTop + box.clientHeight < box.scrollHeight - 1;
    if ((box.dataset.above === 'true') !== above) box.dataset.above = String(above);
    if ((box.dataset.below === 'true') !== below) box.dataset.below = String(below);
  }
}

/**
 * Shows the button that opens a folded text only where the text really is cut short, which depends on how wide
 * the page is. Called after the line is drawn and when the window changes size.
 */
export function markFolds(root: ParentNode): void {
  for (const text of root.querySelectorAll<HTMLElement>('.line-up-text[data-open="false"]')) {
    const button = text.nextElementSibling;
    if (button instanceof HTMLElement && button.dataset.action === 'line-up-fold') button.hidden = text.scrollHeight <= text.clientHeight + 1;
  }
}
