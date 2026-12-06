import { pointedLabel } from '../pointed.ts';
import { LIMITS, type Member, type QueueEntry, type RoomEvent } from '../protocol.ts';
import { CLOUD_LINE_WAKING, type CloudNow } from './cloud.ts';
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
  /** The reader's own waiting message, while they change its words. Left out when they are not. */
  editing?: LineUpEdit | null;
  /** What the room calls the one who answers. Claude when not said. */
  ai?: string;
  /**
   * Whether a message waits for a host: one sent from a browser, in a room that has none, which has nothing to run on.
   * Left out where none does.
   */
  waits?: (entry: QueueEntry) => boolean;
  /** Whether the reader, who has the app, may take such a message to send from their own computer as their own. */
  take?: (entry: QueueEntry) => boolean;
  /** The program such a message then runs on, on the reader's computer: Claude Code, or Codex in a room on OpenAI. */
  program?: string;
  /** How the room's machine in the cloud is, in a room hosted there: the line says when it waits for the machine to wake. */
  cloud?: CloudNow | null;
}

/**
 * Changing the words of one's own waiting message, as the page keeps it while the box is open. `at` is where the
 * message was shown when the box was opened: it stays there while the box is open, whatever the order does, so
 * that what the person is typing in does not move under them.
 */
export interface LineUpEdit {
  requestId: string;
  draft: string;
  /** Sent to the relay, and not yet answered. */
  saving: boolean;
  at: number;
  /** Why the last try did not go through, to be put right in the box. */
  note: string | null;
  /** Whether the keys are a Mac's, where Command takes the place of Control. */
  mac?: boolean;
}

/** Whether a waiting message's words may be changed by its sender: only one that asks Claude something. */
export const editable = (entry: QueueEntry): boolean => !entry.fresh && !entry.pushed && !entry.sync && !entry.merge;

/** The id of the box the words are changed in. There is one at most, and its id keeps the cursor when the line is drawn again. */
export const LINE_UP_DRAFT = 'line-up-draft';

/** The note on a message whose words its sender changed, with when as its title. */
function editedHtml(entry: QueueEntry): string {
  if (!entry.edited) return '';
  const when = new Date(entry.edited).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `<span class="line-up-edited" title="Edited at ${esc(when)}">edited</span>`;
}

/** The box the sender changes the words in, with what pressing what does. */
function editorHtml(edit: LineUpEdit): string {
  const keys = edit.mac ? 'Command+Enter' : 'Ctrl+Enter';
  return `<div class="line-up-editor"${edit.saving ? ' data-saving="true"' : ''}>
      <label class="sr" for="${LINE_UP_DRAFT}">The words of your waiting message</label>
      <textarea id="${LINE_UP_DRAFT}" rows="3" maxlength="${LIMITS.promptChars}"${edit.saving ? ' readonly' : ''}>${esc(edit.draft)}</textarea>
      ${edit.note ? `<p class="line-up-edit-note" role="alert">${esc(edit.note)}</p>` : ''}
      <p class="line-up-edit-keys">${keys} saves, Escape cancels. Its files, its place and its +1s stay as they are.</p>
    </div>`;
}

/** "Lin", "Lin and Sam", "Lin, Sam and Ada". */
const listed = (names: string[]): string => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The element that holds one waiting message's text. Its id lets the button that opens it point at it. */
export const lineUpTextId = (requestId: string): string => `line-up-text-${requestId}`;

/** What kind of turn a waiting message asks for, when it is not an ordinary message to Claude. */
function kindSaid(entry: QueueEntry, whose: string, ai = 'Claude'): string {
  if (entry.sync) return "Catches the room's branch up with the branch it started from. Claude is not called.";
  if (entry.pushed) return `Brings in ${whose} own commits from the room's branch. Claude is not called.`;
  if (entry.fresh === 'summary') return entry.text ? `Compacts the conversation. ${ai} writes a note to carry on from, asked to keep:` : `Compacts the conversation. ${ai} writes a note to carry on from.`;
  if (entry.fresh === 'empty') return entry.text ? `Starts the conversation afresh from this note, without asking ${ai}:` : `Starts the conversation afresh from nothing, without asking ${ai}.`;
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
  const kind = kindSaid(entry, whose, ctx.ai);
  const count = entry.plus.length;
  const said = plusSaid(entry, ctx);
  const edit = mine && ctx.editing?.requestId === entry.requestId ? ctx.editing : null;
  let buttons = '';
  if (edit) {
    // While the words are being changed, the box's own two buttons are all there is to press on it.
    const counted = count ? `<span class="line-up-count" title="${esc(said)}">+1 <span aria-hidden="true">·</span> ${count}<span class="sr">, ${esc(said)}</span></span>` : '';
    buttons = `<div class="line-up-buttons">${counted}<button type="button" class="primary" data-action="line-up-save" data-request="${id}"${edit.saving ? ' disabled' : ''}>${edit.saving ? 'Saving' : 'Save'}</button><button type="button" class="quiet" data-action="line-up-cancel" data-request="${id}"${edit.saving ? ' disabled' : ''}>Cancel</button></div>`;
  } else if (ctx.me !== null) {
    const move = (dir: 'up' | 'down', disabled: boolean) =>
      `<button type="button" class="quiet" data-action="line-up-move" data-dir="${dir}" data-request="${id}"${disabled ? ' disabled' : ''}>Move ${dir}<span class="sr"> ${esc(whose)} message</span></button>`;
    const plus = mine
      ? count
        ? `<span class="line-up-count" title="${esc(said)}">+1 <span aria-hidden="true">·</span> ${count}<span class="sr">, ${esc(said)}</span></span>`
        : ''
      : `<button type="button" class="quiet line-up-plus" data-action="line-up-plus" data-request="${id}" aria-pressed="${entry.plus.includes(ctx.me)}" title="${esc(said)}">+1${
          count ? ` <span aria-hidden="true">·</span> ${count}` : ''
        }<span class="sr">, ${esc(said)}</span></button>`;
    const take = !mine && ctx.take?.(entry)
      ? `<button type="button" class="quiet" data-action="line-up-take" data-request="${id}" title="It becomes your own message, in the same place in the line. It runs on your computer, with your own ${esc(ctx.program ?? 'Claude Code')}, and your account pays for it.">Send it from my computer<span class="sr">, as your own</span></button>`
      : '';
    buttons = `<div class="line-up-buttons">${plus}${take}${move('up', index === 0)}${move('down', index === queue.length - 1)}${
      mine && editable(entry) ? `<button type="button" class="quiet" data-action="line-up-edit" data-request="${id}">Edit<span class="sr"> your message</span></button>` : ''
    }${
      mine ? `<button type="button" class="quiet" data-action="line-up-withdraw" data-request="${id}">Withdraw</button>` : ''
    }</div>`;
  } else if (count) {
    buttons = `<div class="line-up-buttons"><span class="line-up-count" title="${esc(said)}">+1 <span aria-hidden="true">·</span> ${count}<span class="sr">, ${esc(said)}</span></span></div>`;
  }
  return `<li class="line-up-entry seat-${ctx.seat(entry.memberId)}" data-request="${id}"${mine ? ' data-mine="true"' : ''}${edit ? ' data-editing="true"' : ''}>
    <p class="line-up-who"><span class="line-up-place">${index + 1}</span><span class="chip" aria-hidden="true"></span><strong>${esc(name)}</strong>${editedHtml(entry)}<span class="line-up-time">waiting ${since(entry.queuedAt)}</span></p>
    ${kind ? `<p class="line-up-kind">${kind}</p>` : ''}
    ${ctx.waits?.(entry) ? `<p class="line-up-kind">${mine ? 'Sent from this browser' : 'Sent from a browser'}, so it waits until the room has a host, or until someone with the app sends it from their own computer.</p>` : ''}
    ${
      edit
        ? editorHtml(edit)
        : entry.text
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
    <h2 class="line-up-head">${head}${ctx.cloud === 'waking' ? `<span class="line-up-hint">${esc(CLOUD_LINE_WAKING)}</span>` : ''}${ctx.me !== null && queue.length > 1 ? '<span class="line-up-hint">Anyone here can change the order.</span>' : ''}</h2>
    <div class="line-up-scroll"><ol class="line-up-list">${shownOrder(queue, ctx).map((entry) => entryHtml(entry, queue.indexOf(entry), queue, ctx)).join('')}</ol></div>
  </section>`;
}

/**
 * The order the line is shown in: the room's, except that a message whose words are being changed stays where it
 * was when the box was opened. Each still shows its own place in the room's line.
 */
export function shownOrder(queue: QueueEntry[], ctx: Pick<LineUpContext, 'me' | 'editing'>): QueueEntry[] {
  const held = ctx.editing ? queue.find((q) => q.requestId === ctx.editing!.requestId && q.memberId === ctx.me) : undefined;
  if (!held) return queue;
  const rest = queue.filter((q) => q !== held);
  rest.splice(Math.max(0, Math.min(ctx.editing!.at, rest.length)), 0, held);
  return rest;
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
 * Whether this member's waiting message waits for a host: it was sent from a browser, which never runs a turn, and the
 * room has none. The room's page and the watch page say so in the same words.
 */
export const waitsForHost = (view: { members: Pick<Member, 'id' | 'browser'>[]; host?: unknown }, memberId: string): boolean =>
  !view.host && view.members.some((m) => m.id === memberId && m.browser === true);

/**
 * "Cy took Sam's message, which was waiting for a host, to send it from their own computer, with their own Codex, on
 * their own account." Said to `me`, or with `me` null to someone watching. `program` is what the room runs on.
 */
export function takenSaid(event: Extract<RoomEvent, { type: 'taken' }>, name: (memberId: string) => string, me: string | null, program = 'Claude Code'): string {
  const who = event.memberId === me ? 'You' : name(event.memberId);
  const whose = event.from === me ? 'your' : `${name(event.from)}'s`;
  const own = event.memberId === me ? 'your own' : 'their own';
  return `${who} took ${whose} message, which was waiting for a host, to send it from ${own} computer, with ${own} ${program}, on ${own} account.`;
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
