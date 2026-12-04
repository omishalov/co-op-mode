import type { PreviewState } from '../client/app.ts';
import { roomBranch } from '../protocol.ts';
import { memberName, type RoomView } from '../roomState.ts';
import { escapeHtml as esc } from './markdown.ts';
import { commits, githubPage, sharedFiles, tab, visuals } from './roomData.ts';

/*
  The tools that sit beside the conversation. Each one is an entry in TOOLS: a name and icon for the rail,
  a short note for beside the name, and the card it lays on the table.

  To add a tool, add an entry. The rail, the bench, the slash commands and the narrow layout all read this list.
*/

export type ToolId = 'preview' | 'changes' | 'files' | 'visuals' | 'tab';

/** What a tool may look at to draw itself. */
export interface ToolContext {
  view: RoomView;
  me: string | null;
  preview: PreviewState;
  /** Goes up each time the person asks for the preview to be loaded again. */
  previewLoads: number;
  /** The visual being looked at, as "seq/index". Null for the newest. */
  visualPick: string | null;
  visualKey: string;
  /** False when the page is open on another device than the one the app runs on, where the preview cannot be reached. */
  onThisComputer: boolean;
  fileUrl(id: string): string;
  seat(memberId: string): number;
}

export interface Tool {
  id: ToolId;
  name: string;
  /** One line saying what it is for. Shown in the slash menu and as the rail's tooltip. */
  about: string;
  /** The inside of a 24 by 24 line drawing. */
  icon: string;
  /** Tools that need a shared repository are left out of rooms that only talk. */
  needsRepo: boolean;
  /**
   * How the card sits on the table: 'stage' takes all the room it can get, for something to look at;
   * 'list' is a column of things; 'slip' is narrow, like a receipt.
   */
  shape: 'stage' | 'list' | 'slip';
  /** How much there is to see. The rail marks a tool whose count has grown since it was last open. */
  count(ctx: ToolContext): number;
  /** The short note beside the tool's name in the rail. */
  badge(ctx: ToolContext): string;
  /** Buttons and links for the card's top edge. */
  controls(ctx: ToolContext): string;
  body(ctx: ToolContext): string;
}

const nameOf = (ctx: ToolContext, memberId: string) => memberName(ctx.view, memberId);
const mine = (ctx: ToolContext, memberId: string) => memberId === ctx.me;
const clock = (ts: number): string => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
export const approx = (n: number): string => (n > 0 && n < 0.01 ? 'under $0.01' : `about $${n.toFixed(2)}`);
export const fileSize = (bytes: number) => (bytes < 1000 ? `${bytes} bytes` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`);

/** What a project running in a frame may do. It cannot take over the page around it. */
const PREVIEW_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-pointer-lock allow-popups';

const preview: Tool = {
  id: 'preview',
  name: 'Preview',
  about: 'Run the project and show it beside the conversation',
  icon: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/><path d="M8 21h8"/>',
  needsRepo: true,
  shape: 'stage',
  count: () => 0,
  badge: ({ preview: p }) => (p.state === 'on' ? 'running' : p.state === 'starting' ? 'starting' : p.state === 'failed' ? 'stopped' : ''),
  controls({ preview: p, onThisComputer }) {
    if (p.state !== 'on' || !p.address) return '';
    if (!onThisComputer) return '<button type="button" class="quiet" data-action="preview-off">Stop</button>';
    return `${p.rev ? `<span class="card-note">at commit ${esc(p.rev.slice(0, 7))}</span>` : ''}
      <button type="button" class="quiet" data-action="preview-reload">Reload</button>
      <a class="quiet" href="${esc(p.address)}" target="_blank" rel="noopener noreferrer">Open in a tab</a>
      <button type="button" class="quiet" data-action="preview-off">Stop</button>`;
  },
  body({ preview: p, previewLoads, onThisComputer }) {
    if (p.state === 'on' && !onThisComputer) {
      return '<div class="blank"><p>The preview is running on the computer this app is on. It can only be opened there, not from this device.</p></div>';
    }
    if (p.state === 'on' && p.address) {
      // The frame is made again when the files change or the person asks, which loads the project afresh.
      return `<iframe class="stage" src="${esc(p.address)}" sandbox="${PREVIEW_SANDBOX}" referrerpolicy="no-referrer"
        title="The project, running on this computer" data-rev="${esc(p.rev ?? '')}" data-loads="${previewLoads}"></iframe>`;
    }
    if (p.state === 'starting') return `<div class="blank"><p class="working">${esc(p.note ?? 'Starting the preview')}…</p></div>`;
    if (p.state === 'failed') {
      return `<div class="blank"><p class="trouble">${esc(p.note ?? 'The preview did not start.')}</p>
        <button type="button" class="primary" data-action="preview-on">Try again</button></div>`;
    }
    return `<div class="blank"><p>The project runs on this computer, from the room's files, and shows here. It keeps up as turns change the files.</p>
      <button type="button" class="primary" data-action="preview-on">Start the preview</button></div>`;
  },
};

const changes: Tool = {
  id: 'changes',
  name: 'Changes',
  about: 'The commits this room has made',
  icon: '<circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 8v8M18 11c0 4-6 3-10 5"/>',
  needsRepo: true,
  shape: 'list',
  count: ({ view }) => commits(view).length,
  badge: ({ view }) => String(commits(view).length || ''),
  controls({ view }) {
    const page = view.settings.workspace && githubPage(view.settings.workspace.repo);
    return page ? `<a class="quiet" href="${esc(`${page}/tree/${roomBranch(view.id)}`)}" target="_blank" rel="noopener noreferrer">Branch on GitHub</a>` : '';
  },
  body(ctx) {
    const { view } = ctx;
    const page = view.settings.workspace && githubPage(view.settings.workspace.repo);
    const made = commits(view);
    const lede = `<p class="card-lede">Each turn that changes the files ends as a commit on the branch <code>${esc(roomBranch(view.id))}</code>.</p>`;
    if (!made.length) return `${lede}<p class="none">No changes yet. The first turn that edits a file shows up here.</p>`;
    return `${lede}<ol class="commits">${made
      .map((c) => {
        const short = esc(c.rev.slice(0, 7));
        const rev = page ? `<a href="${esc(`${page}/commit/${c.rev}`)}" target="_blank" rel="noopener noreferrer">${short}</a>` : short;
        return `<li class="seat-${ctx.seat(c.memberId)}">
          <div class="commit-line"><code class="rev">${rev}</code><span>${plural(c.filesChanged, 'file')} changed</span><span class="when">${clock(c.ts)}</span></div>
          <p class="ask"><span class="chip" aria-hidden="true"></span>${mine(ctx, c.memberId) ? 'You' : esc(nameOf(ctx, c.memberId))} asked: ${esc(c.ask.length > 160 ? `${c.ask.slice(0, 160)}…` : c.ask) || 'a message with only files'}</p>
        </li>`;
      })
      .join('')}</ol>`;
  },
};

const files: Tool = {
  id: 'files',
  name: 'Files',
  about: 'Everything attached or shared in this room',
  icon: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  needsRepo: false,
  shape: 'list',
  count: ({ view }) => sharedFiles(view).length,
  badge: ({ view }) => String(sharedFiles(view).length || ''),
  controls: () => '<button type="button" class="quiet" data-action="attach">Attach files</button>',
  body(ctx) {
    const all = sharedFiles(ctx.view);
    if (!all.length) {
      return `<p class="none">No files yet. Attach one to a message${ctx.view.settings.workspace ? ', or ask Claude to share one from the project' : ''}.</p>`;
    }
    const from = (f: (typeof all)[number]) =>
      `${f.fromClaude ? `Claude, for ${mine(ctx, f.memberId) ? 'you' : esc(nameOf(ctx, f.memberId))}` : mine(ctx, f.memberId) ? 'You' : esc(nameOf(ctx, f.memberId))}, ${clock(f.ts)}`;
    const pictures = all.filter((f) => f.file.kind === 'image');
    const others = all.filter((f) => f.file.kind !== 'image');
    return `${
      pictures.length
        ? `<ul class="shelf">${pictures
            .map(
              (f) => `<li class="seat-${ctx.seat(f.memberId)}"><a class="thumb" href="${ctx.fileUrl(f.file.id)}" target="_blank" rel="noopener noreferrer" title="${esc(f.file.name)}"><img src="${ctx.fileUrl(f.file.id)}" alt="${esc(f.file.name)}" loading="lazy" /></a>
              <p class="from"><span class="chip" aria-hidden="true"></span>${from(f)}</p></li>`,
            )
            .join('')}</ul>`
        : ''
    }${
      others.length
        ? `<ul class="papers">${others
            .map(
              (f) => `<li class="seat-${ctx.seat(f.memberId)}"><a href="${ctx.fileUrl(f.file.id)}" download="${esc(f.file.name)}">${esc(f.file.name)}</a><span class="size">${fileSize(f.file.size)}</span>
              <p class="from"><span class="chip" aria-hidden="true"></span>${from(f)}</p></li>`,
            )
            .join('')}</ul>`
        : ''
    }`;
  },
};

/** The visual the tool is showing, and where it is among the room's visuals. */
function pickedVisual(ctx: ToolContext) {
  const all = visuals(ctx.view);
  const at = all.findIndex((v) => `${v.seq}/${v.index}` === ctx.visualPick);
  const index = at < 0 ? all.length - 1 : at;
  return { all, index, shown: all[index] };
}

const visualsTool: Tool = {
  id: 'visuals',
  name: 'Visuals',
  about: 'The charts, diagrams and small pages Claude has drawn',
  icon: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  needsRepo: false,
  shape: 'stage',
  count: ({ view }) => visuals(view).length,
  badge: ({ view }) => String(visuals(view).length || ''),
  controls(ctx) {
    const { all, index, shown } = pickedVisual(ctx);
    if (!shown) return '';
    const step = (to: number, label: string) =>
      `<button type="button" class="quiet" data-action="visual-pick" data-pick="${all[to] ? `${all[to]!.seq}/${all[to]!.index}` : ''}"${all[to] ? '' : ' disabled'}>${label}</button>`;
    return `<span class="card-note">${index + 1} of ${all.length}</span>${all.length > 1 ? step(index - 1, 'Older') + step(index + 1, 'Newer') : ''}
      <a class="quiet" href="/visual/${shown.seq}/${shown.index}?k=${encodeURIComponent(ctx.visualKey)}" target="_blank" rel="noopener noreferrer">Open in a tab</a>`;
  },
  body(ctx) {
    const { shown } = pickedVisual(ctx);
    if (!shown) return '<div class="blank"><p>No visuals yet. Ask Claude to draw something: a chart, a diagram, a small page you can click around in.</p></div>';
    return `<iframe class="stage" src="/visual/${shown.seq}/${shown.index}?k=${encodeURIComponent(ctx.visualKey)}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Visual from Claude"></iframe>
      <p class="stage-note">From Claude's reply to ${mine(ctx, shown.memberId) ? 'you' : esc(nameOf(ctx, shown.memberId))}, ${clock(shown.ts)}</p>`;
  },
};

const tabTool: Tool = {
  id: 'tab',
  name: 'The tab',
  about: 'What each person has paid for',
  icon: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  needsRepo: false,
  shape: 'slip',
  count: () => 0,
  badge({ view }) {
    const { total } = tab(view);
    return total.priced ? `$${total.cost.toFixed(2)}` : total.tokens ? tokens(total.tokens) : '';
  },
  controls: () => '',
  body(ctx) {
    const { view } = ctx;
    const { rows, context } = tab(view);
    const most = Math.max(1, ...[...rows.values()].map((r) => r.tokens));
    const anyPriced = [...rows.values()].some((r) => r.priced);
    return `<p class="card-lede">Each message is charged to the person who sent it.</p>
      <ul class="ledger">
        ${view.members
          .map((m) => {
            const row = rows.get(m.id);
            const detail = row ? `${plural(row.turns, 'message')}, ${tokens(row.tokens)} tokens${row.priced ? `, ${approx(row.cost)}` : ''}` : 'Nothing sent yet';
            return `<li class="seat-${ctx.seat(m.id)}">
              <div class="line"><span class="chip" aria-hidden="true"></span><strong>${esc(m.name)}</strong></div>
              <div class="bar"><span class="share" data-share="${row ? row.tokens / most : 0}"></span></div>
              <div class="detail">${detail}</div>
            </li>`;
          })
          .join('')}
      </ul>
      ${
        context
          ? `<p class="context"><strong>${tokens(context)} tokens</strong> in the conversation so far. Whoever sends next re-reads all of it on their own account.</p>`
          : '<p class="context">The conversation is empty, so the first message costs very little.</p>'
      }
      ${anyPriced ? `<p class="fine">Dollar figures are Claude Code's own estimate at API prices. On a subscription, a turn counts against your plan's limits instead.</p>` : ''}`;
  },
};

/** In the order the rail lists them. */
export const TOOLS: Tool[] = [preview, changes, files, visualsTool, tabTool];

export const toolById = (id: string): Tool | undefined => TOOLS.find((t) => t.id === id);

/** The tools this room has. */
export const toolsFor = (view: RoomView): Tool[] => TOOLS.filter((t) => !t.needsRepo || view.settings.workspace);

export const icon = (inside: string): string =>
  `<svg class="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inside}</svg>`;

export const TALK_ICON = '<path d="M4 5h16v11H9l-5 4z"/>';
