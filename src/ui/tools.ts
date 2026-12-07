import type { PreviewState } from '../client/app.ts';
import type { HostSignIn } from '../client/runners/types.ts';
import type { CommitChanges, FileChange } from '../client/workspace/changes.ts';
import { AGENT_LEVELS, BROWSER_IMAGE, DEFAULT_IMAGE, OPENAI_NO_HELPERS, TIMING, agentLevel, assistantName, effortsFor, hostSpent, modelLabel, modelsFor, providerOf, roomBranch, type AgentLevel } from '../protocol.ts';
import { memberName, type RoomView } from '../roomState.ts';
import { cloudAwaySaid, isCloudSeat, repositoryRefused } from './cloud.ts';
import { accessChoiceHtml, reachedSaid } from './github.ts';
import { escapeHtml as esc } from './markdown.ts';
import { DEFAULT_NOTIFY, type NotifyPrefs } from './notify.ts';
import { THEME_CHOICES, type ThemeChoice } from './theme.ts';
import { SIZE_CHOICES, sizeLine, sizeTitle, turns, type PreviewSize } from './previewSize.ts';
import { commits, githubPage, pullRequestPage, repoName, sharedFiles, tab, visuals } from './roomData.ts';

/*
  The tools that sit beside the conversation. Each one is an entry in TOOLS: a name and icon for the rail,
  a short note for beside the name, and the card it lays on the table.

  To add a tool, add an entry. The rail, the bench, the slash commands and the narrow layout all read this list.
*/

export type ToolId = 'preview' | 'changes' | 'terminal' | 'tasks' | 'files' | 'visuals' | 'tab' | 'settings';

/** What a tool may look at to draw itself. */
export interface ToolContext {
  view: RoomView;
  me: string | null;
  preview: PreviewState;
  /** Goes up each time the person asks for the preview to be loaded again. */
  previewLoads: number;
  /** The commit the preview's frame was loaded at, while there is a frame. Undefined when there is none. */
  previewShown?: string | null;
  /** The visual being looked at, as "seq/index". Null for the newest. */
  visualPick: string | null;
  visualKey: string;
  changes: ChangesState;
  /** Whether the tab is asking about starting the conversation afresh. */
  freshAsk: boolean;
  /** The Terminal tool: whether a command is running, and whether any has been run. */
  shell: { running: boolean; used: boolean };
  /** The Settings tool: whether it is asking which repository to work in, and why the last change did not go through. */
  setup: { repoAsk: boolean; note: string | null };
  /** Why this computer cannot take turns in a room with a shared repository, or null when it can. */
  workspaceProblem: string | null;
  /** How this person is told about the room while the page is in the background, and whether the browser refuses notifications. */
  notify?: NotifyPrefs & { blocked: boolean };
  /** Light or dark, as this person chose it in this browser. Missing is following the computer. */
  theme?: ThemeChoice;
  /** Whether the person is choosing something in the preview to point at, and why that did not work last time. */
  point?: { on: boolean; note: string | null };
  /** The watch link: the address its page is on (null when the relay cannot be reached by anyone else), and whether this person is being asked to confirm making or cancelling one. */
  watch?: { base: string | null; ask: 'make' | 'cancel' | null };
  /**
   * Who can come in: what the owner is being asked to confirm in Settings (a new code, or handing the room to
   * someone), whom they are being asked about removing there, and how that question is drawn.
   */
  access?: { ask: { what: 'code' } | { what: 'owner'; id: string } | null; remove: string | null; removeAsk(memberId: string): string };
  /** False when the page was opened by a network address, as it is from another device than the one the app runs on. */
  onThisComputer: boolean;
  /** Whether this computer could run every turn in the room, and if not, why not. Used where it cannot be signed in for hosting from here. */
  hosting?: { can: boolean; why: string | null };
  /** How this computer is signed in for hosting, and any sign-in under way. Missing where it cannot be signed in from the page. */
  hostAuth?: HostSignIn | null;
  /** The time by the relay's clock, for saying what a host has spent in the last day. */
  now?: number;
  /** The address the preview can be shown at from where this page is open, or null when it cannot be shown here. */
  previewAt?: string | null;
  /** The size the preview's page is laid out at, the scale its frame is drawn at (null when not scaled), and whether this is a small screen, where it always fits. */
  previewSize?: { size: PreviewSize; scale: number | null; narrow: boolean };
  /** A picture of the preview being taken, and what was said about the last one. */
  picture?: { busy: boolean; note: string | null; trouble: boolean };
  fileUrl(id: string): string;
  /** Where a visual is shown from. Left out, it is the app's own address for it, with `visualKey`. */
  visualUrl?(seq: number, index: number): string;
  seat(memberId: string): number;
  /**
   * Set when the page is a seat in a browser, with nothing installed: it sends and reads, and never runs a turn or
   * hosts. The tools that need a computer of one's own are left out, and Settings says so in a sentence.
   */
  browser?: boolean;
  /** Whether a room's repository can go through the Co-op Mode GitHub App on this relay now, with the app's install link. */
  github?: { install: string } | null;
}

/** What the Changes tool has open, and what it has read so far. */
export interface ChangesState {
  /** Commits the person opened or closed themselves. Left alone, the newest is open and the rest are closed. */
  open: Map<string, boolean>;
  /** Files whose lines are showing, as the commit, a space, and the path. */
  files: Set<string>;
  /** Whether the steps for changing the files yourself are showing. */
  howTo: boolean;
  /** Whether the tool is asking how to catch the room's branch up with the branch it started from. */
  catchUp?: boolean;
  /** What each commit changed, once asked for. */
  read: Map<string, CommitChanges | 'reading' | { error: string }>;
}

export const newChangesState = (): ChangesState => ({ open: new Map(), files: new Set(), howTo: false, read: new Map() });

/** The commits whose files should be showing, newest first. */
export function openCommits(view: RoomView, state: ChangesState): string[] {
  return commits(view)
    .filter((c, index) => state.open.get(c.rev) ?? index === 0)
    .map((c) => c.rev);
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
  /** Tools that work on a copy of the project on this person's own computer, left out of a seat in a browser. */
  needsComputer?: boolean;
  /**
   * How the card sits on the table: 'stage' takes all the room it can get, for something to look at;
   * 'list' is a column of things; 'slip' is narrow, like a receipt.
   */
  shape: 'stage' | 'list' | 'slip';
  /** A list that needs width to be read, such as lines of code. It gets half the table instead of a column at the side. */
  wide?: boolean;
  /** How much there is to see. The rail marks a tool whose count has grown since it was last open. */
  count(ctx: ToolContext): number;
  /** The short note beside the tool's name in the rail. */
  badge(ctx: ToolContext): string;
  /** Buttons and links for the card's top edge. */
  controls(ctx: ToolContext): string;
  body(ctx: ToolContext): string;
  /** A strip along the card's bottom edge, drawn apart from the body so that changing it never disturbs a frame in the body. */
  foot?(ctx: ToolContext): string;
}

const nameOf = (ctx: ToolContext, memberId: string) => memberName(ctx.view, memberId);
/** What the room calls the one who answers: Claude, or Codex in a room on OpenAI. */
const aiOf = (ctx: Pick<ToolContext, 'view'>): string => assistantName(ctx.view.settings);
const onOpenAI = (ctx: Pick<ToolContext, 'view'>): boolean => providerOf(ctx.view.settings) === 'openai';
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

/**
 * Where a running preview can be shown from a page opened at `host`. On the computer the app runs on that
 * is the address the app gives. From another device it is that computer's network name with the same port,
 * and the key the app hands out when it was started to be reached over the network. Null when there is no way.
 */
export function previewShownAt(p: { state: string; address?: string; networkKey?: string }, host: string): string | null {
  if (p.state !== 'on' || !p.address) return null;
  if (host === '127.0.0.1' || host === 'localhost') return p.address;
  if (!p.networkKey) return null;
  try {
    const at = new URL(p.address);
    at.hostname = host;
    at.searchParams.set('__co-op-mode_key', p.networkKey);
    return at.href;
  } catch {
    return null;
  }
}

/** Whether the project has moved to another commit since the preview's frame was loaded. Unknown, with no frame, is no. */
export const previewChanged = (p: { state: string; rev?: string | null }, shown: string | null | undefined): boolean =>
  p.state === 'on' && shown !== undefined && (p.rev ?? null) !== shown;

/** What a project running in a frame may do. It cannot take over the page around it. */
const PREVIEW_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-pointer-lock allow-popups';

const preview: Tool = {
  id: 'preview',
  name: 'Preview',
  about: 'Run the project and show it beside the conversation',
  icon: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/><path d="M8 21h8"/>',
  needsRepo: true,
  needsComputer: true,
  shape: 'stage',
  count: () => 0,
  badge: ({ preview: p }) => (p.state === 'on' ? 'running' : p.state === 'starting' ? 'starting' : p.state === 'failed' ? 'stopped' : ''),
  controls({ preview: p, onThisComputer, previewAt, point, previewShown }) {
    if (p.state !== 'on' || !p.address) return '';
    const at = previewAt === undefined ? (onThisComputer ? p.address : null) : previewAt;
    if (!at) return '<button type="button" class="quiet" data-action="preview-off">Stop</button>';
    return `${
      point?.on
        ? '<span class="card-note pointing-now" role="status">Click something in it. Esc cancels.</span>'
        : point?.note
          ? `<span class="card-note trouble" role="status">${esc(point.note)}</span>`
          : (previewShown ?? p.rev)
            ? `<span class="card-note"${previewChanged(p, previewShown) ? ` title="Loaded at this commit. The project is now at ${p.rev ? `commit ${esc(p.rev.slice(0, 7))}` : 'another commit'}."` : ''}>at commit ${esc((previewShown ?? p.rev)!.slice(0, 7))}</span>`
            : ''
    }
      <button type="button" class="quiet${point?.on ? ' pressed' : ''}" data-action="point" aria-pressed="${point?.on === true}" title="Click something in the running project to send it along with your next message to Claude">${point?.on ? 'Stop pointing' : 'Point at…'}</button>
      ${
        previewChanged(p, previewShown)
          ? '<button type="button" class="quiet" data-action="preview-reload" data-changed title="The project has changed since the preview was loaded. Reload to see it.">Reload<span class="sr">, the project has changed</span></button>'
          : '<button type="button" class="quiet" data-action="preview-reload">Reload</button>'
      }
      <a class="quiet" href="${esc(at)}" target="_blank" rel="noopener noreferrer">Open in a tab</a>
      <button type="button" class="quiet" data-action="preview-off">Stop</button>`;
  },
  body({ preview: p, previewLoads, onThisComputer, previewAt }) {
    const at = previewAt === undefined ? (onThisComputer ? (p.address ?? null) : null) : previewAt;
    if (p.state === 'on' && !at) {
      return `<div class="blank"><p>The preview is running on the computer this app is on, and this page was opened from somewhere it cannot be reached.</p>
        <p>If you are sitting at that computer, open this page at the address its terminal shows after "Chat:", which starts with 127.0.0.1. To see the preview from another device on the same network, start the app there with --lan.</p></div>`;
    }
    if (p.state === 'on' && at) {
      // The frame is made again, which loads the project afresh, only when the person asks or the address changes.
      // A turn that changes the files does not: the Reload button is marked instead.
      // Its size is set on it from the page's script, so that changing the size does not make a new frame.
      return `<div class="pv-stage"><iframe class="stage" src="${esc(at)}" sandbox="${PREVIEW_SANDBOX}" referrerpolicy="no-referrer"
        title="The project, running on this computer" data-loads="${previewLoads}"></iframe></div>`;
    }
    if (p.state === 'starting') return `<div class="blank"><p class="working">${esc(p.note ?? 'Starting the preview')}…</p></div>`;
    if (p.state === 'failed') {
      return `<div class="blank"><p class="trouble">${esc(p.note ?? 'The preview did not start.')}</p>
        <button type="button" class="primary" data-action="preview-on">Try again</button></div>`;
    }
    return `<div class="blank"><p>The project runs on this computer, from the room's files, and shows here. It keeps up as turns change the files.</p>
      <button type="button" class="primary" data-action="preview-on">Start the preview</button></div>`;
  },
  foot({ preview: p, onThisComputer, previewAt, previewSize, picture }) {
    const at = previewAt === undefined ? (onThisComputer ? (p.address ?? null) : null) : previewAt;
    if (p.state !== 'on' || !at) return '';
    const size = previewSize?.size ?? { preset: 'fit', turned: false };
    const line = previewSize && !previewSize.narrow ? sizeLine(size, previewSize.scale) : '';
    return `<div class="pv-foot">${
      previewSize?.narrow
        ? ''
        : `<label class="pv-pick"><span class="sr">Size of the page in the preview</span><select id="preview-size" data-preview-size title="The size the project's page is laid out at">${SIZE_CHOICES.map(
            (c) => `<option value="${c.value}"${c.value === size.preset ? ' selected' : ''}>${c.label}</option>`,
          ).join('')}</select></label>${
            turns(size) ? `<button type="button" class="quiet" data-action="preview-turn" aria-pressed="${size.turned}" title="Turn it on its side">Turn</button>` : ''
          }`
    }${line ? `<span class="card-note pv-line" title="${esc(sizeTitle(size, previewSize?.scale ?? null))}">${esc(line)}</span>` : ''}
      <button type="button" class="quiet" data-action="preview-picture"${picture?.busy ? ' disabled' : ''} title="Attach a picture of what the preview shows to your message">${picture?.busy ? 'Taking the picture…' : 'Attach a picture of this'}</button>
      ${picture?.note ? `<p class="pv-said"${picture.trouble ? ' data-trouble' : ''} role="status">${esc(picture.note)} <button type="button" class="quiet" data-action="preview-picture-ok">OK</button></p>` : ''}</div>`;
  },
};

/** How many lines of one file's diff the page draws. The rest is a link away. */
const PATCH_LINES = 600;

/** One file's changed lines, each marked as added, removed, or a "@@" line that says where in the file it is. */
function patchHtml(patch: string): { html: string; hidden: number } {
  const lines = patch.split('\n');
  const html = lines
    .slice(0, PATCH_LINES)
    .map((line) => `<span class="${line.startsWith('+') ? 'put' : line.startsWith('-') ? 'cut' : line.startsWith('@@') ? 'at' : 'same'}">${esc(line) || ' '}</span>`)
    .join('');
  return { html, hidden: Math.max(0, lines.length - PATCH_LINES) };
}

function fileHtml(rev: string, file: FileChange, state: ChangesState, commitPage: string | null): string {
  const key = `${rev} ${file.path}`;
  const open = state.files.has(key);
  const elsewhere = commitPage ? ` <a href="${esc(commitPage)}" target="_blank" rel="noopener noreferrer">See it on GitHub</a>` : '';
  const counts =
    file.added === null || file.removed === null
      ? '<span class="count">not text</span>'
      : `<span class="count put">+${file.added}</span><span class="count cut">\u2212${file.removed}</span>`;
  const tag = file.kind === 'added' ? 'new' : file.kind === 'deleted' ? 'deleted' : file.kind === 'moved' ? `moved from ${esc(file.from ?? '')}` : '';
  let inside = '';
  if (open) {
    if (file.patch) {
      const { html, hidden } = patchHtml(file.patch);
      inside = `<pre class="patch"><code>${html}</code></pre>${hidden ? `<p class="patch-note">${hidden} more lines are not shown here.${elsewhere}</p>` : ''}`;
    } else if (file.without === 'binary') {
      inside = `<p class="patch-note">This file is not text, so there are no lines to show.${elsewhere}</p>`;
    } else if (file.without === 'large') {
      inside = `<p class="patch-note">This change is too long to show here.${elsewhere}</p>`;
    } else {
      inside = `<p class="patch-note">${file.kind === 'added' ? 'The file is empty.' : file.kind === 'moved' ? 'The file was moved without changing it.' : 'No lines changed, only what the file is allowed to do.'}</p>`;
    }
  }
  return `<li class="changed-file">
    <button type="button" class="file-row" data-action="file-toggle" data-key="${esc(key)}" aria-expanded="${open}">
      ${counts}<span class="path">${esc(file.path)}</span>${tag ? `<span class="kind">${tag}</span>` : ''}
    </button>${inside}
  </li>`;
}

/** The files of one commit, or word of how reading them is going. */
function commitFilesHtml(rev: string, state: ChangesState, commitPage: string | null): string {
  const read = state.read.get(rev);
  if (!read || read === 'reading') return '<p class="patch-note working">Reading the commit…</p>';
  if ('error' in read) {
    return `<p class="patch-note trouble">${esc(read.error)}</p><button type="button" class="quiet" data-action="commit-retry" data-rev="${esc(rev)}">Try again</button>`;
  }
  const more = read.total - read.files.length;
  return `<ul class="changed-files">${read.files.map((f) => fileHtml(rev, f, state, commitPage)).join('')}</ul>${
    more > 0 ? `<p class="patch-note">${plural(more, 'more file')} changed in this commit.${commitPage ? ` <a href="${esc(commitPage)}" target="_blank" rel="noopener noreferrer">See them on GitHub</a>` : ''}</p>` : ''
  }`;
}

const changes: Tool = {
  id: 'changes',
  name: 'Changes',
  about: 'What each turn changed in the files, commit by commit',
  icon: '<circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 8v8M18 11c0 4-6 3-10 5"/>',
  needsRepo: true,
  needsComputer: true,
  shape: 'list',
  wide: true,
  count: ({ view }) => commits(view).length,
  badge: ({ view }) => String(commits(view).length || ''),
  controls({ view }) {
    const page = view.settings.workspace && githubPage(view.settings.workspace.repo);
    const request = pullRequestPage(view);
    return `<button type="button" class="quiet" data-action="catchup-ask" title="Bring the newest commits of the branch this room started from into the room's branch">Catch up with ${esc(view.settings.workspace?.base ?? 'main')}</button>
      <button type="button" class="quiet" data-action="pickup" title="Bring in commits you pushed to the room's branch yourself. Claude is not called.">Bring in my commits</button>${
      request ? `<a class="quiet" href="${esc(request)}" target="_blank" rel="noopener noreferrer" title="Open a pull request on GitHub, from the room's branch into the branch it started from">Open a pull request</a>` : ''
    }${
      page ? `<a class="quiet" href="${esc(`${page}/tree/${roomBranch(view)}`)}" target="_blank" rel="noopener noreferrer">Branch on GitHub</a>` : ''
    }`;
  },
  body(ctx) {
    const { view } = ctx;
    const page = view.settings.workspace && githubPage(view.settings.workspace.repo);
    const made = commits(view);
    const branch = esc(roomBranch(view));
    const lede = `<p class="card-lede">Each turn that changes the files ends as a commit on the branch <code>${branch}</code>.
        <button type="button" class="link" data-action="changes-howto" aria-expanded="${ctx.changes.howTo}">Changing the files yourself</button></p>
      ${
        ctx.changes.howTo
          ? `<div class="howto">
              <p>Work in your own copy of the repository, with your own editor, on the room's branch:</p>
              <pre><code>git fetch origin ${branch}\ngit switch ${branch}\n# change files, then commit\ngit push origin ${branch}</code></pre>
              <p>Then press <strong>Bring in my commits</strong>. The room moves to your commits, everyone's files follow, and Claude is told what you changed with the next message to it.</p>
              <p>Push and bring them in between turns. If Claude finishes a turn first, its commit replaces what the room has not brought in, and you have to pull, put your commits on top, and push again.</p>
            </div>`
          : ''
      }`;
    const baseName = view.settings.workspace?.base ? `<code>${esc(view.settings.workspace.base)}</code>` : "the repository's main branch";
    const busy = view.turn !== null;
    const catchUp = ctx.changes.catchUp
      ? `<div class="howto catchup">
          <p>This brings the newest commits on ${baseName} into the room's branch, as a merge. Do it after a pull request from this room, or from anywhere else, has been merged there, so that the room's next pull request holds only what is new.</p>
          <div class="set-buttons">
            <button type="button" class="primary" data-action="catchup-go"${busy ? ' disabled' : ''}>Merge it</button>
            <button type="button" class="quiet" data-action="catchup-claude"${busy ? ' disabled' : ''}>Have Claude merge it</button>
            <button type="button" class="quiet" data-action="catchup-cancel">Cancel</button>
          </div>
          <p class="hint"><strong>Merge it</strong> calls nobody and costs nothing. If the two sides changed the same lines, nothing happens and you are told which files. <strong>Have Claude merge it</strong> runs a turn on your account, and Claude works the conflicts out.${busy ? ' Both wait for the turn that is running.' : ''}</p>
        </div>`
      : '';
    if (!made.length) return `${lede}${catchUp}<p class="none">No changes yet. The first turn that edits a file shows up here.</p>`;
    const open = new Set(openCommits(view, ctx.changes));
    return `${lede}${catchUp}<ol class="commits">${made
      .map((c) => {
        const short = esc(c.rev.slice(0, 7));
        const commitPage = page ? `${page}/commit/${c.rev}` : null;
        const shown = open.has(c.rev);
        return `<li class="seat-${ctx.seat(c.memberId)}">
          <button type="button" class="commit-line" data-action="commit-toggle" data-rev="${esc(c.rev)}" aria-expanded="${shown}">
            <code class="rev">${short}</code><span>${plural(c.filesChanged, 'file')} changed</span><span class="when">${clock(c.ts)}</span>
          </button>
          <p class="ask"><span class="chip" aria-hidden="true"></span><span>${
            c.sync
              ? `Caught up with the branch the room started from, by ${mine(ctx, c.memberId) ? 'you' : esc(nameOf(ctx, c.memberId))}.`
              : c.own
              ? `${mine(ctx, c.memberId) ? 'Your' : `${esc(nameOf(ctx, c.memberId))}'s`} own commits, brought in.`
              : `${mine(ctx, c.memberId) ? 'You' : esc(nameOf(ctx, c.memberId))} asked: ${esc(c.ask.length > 160 ? `${c.ask.slice(0, 160)}…` : c.ask) || 'a message with only files'}`
          }${
            commitPage ? ` <a href="${esc(commitPage)}" target="_blank" rel="noopener noreferrer">On GitHub</a>` : ''
          }</span></p>
          ${shown ? commitFilesHtml(c.rev, ctx.changes, commitPage) : ''}
        </li>`;
      })
      .join('')}</ol>`;
  },
};

const terminal: Tool = {
  id: 'terminal',
  name: 'Terminal',
  about: 'Run a command yourself, in your own container',
  icon: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 10l3 2-3 2M13 15h4"/>',
  needsRepo: true,
  needsComputer: true,
  shape: 'stage',
  count: () => 0,
  badge: ({ shell }) => (shell.running ? 'running' : ''),
  controls: ({ shell }) =>
    `${shell.running ? '<button type="button" class="quiet" data-action="shell-stop">Stop</button>' : ''}
    <button type="button" class="quiet" data-action="shell-log" title="Show the end of what the previewed project has printed"${shell.running ? ' disabled' : ''}>Preview log</button>
    ${shell.used && !shell.running ? '<button type="button" class="quiet" data-action="shell-clear">Clear</button>' : ''}`,
  // What the commands print is drawn into this by the page itself, so that typing is never interrupted.
  body: () => `<div class="term">
    <div class="term-out" id="term-out" role="log" aria-label="What the commands printed" tabindex="0">
      <p class="term-hint" id="term-hint">Commands run in your own container, in the project folder, the way Claude's do. Nobody else sees them, and no turn is spent.
        Files you change here are put back when the next turn starts. A program that waits for typing will wait until you stop it.</p>
    </div>
    <form class="term-entry" id="term-form">
      <label class="sr" for="term-cmd">Command</label>
      <span class="term-prompt" aria-hidden="true">$</span>
      <input id="term-cmd" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="npm test" />
      <button class="primary">Run</button>
    </form>
  </div>`,
};

const tasksTool: Tool = {
  id: 'tasks',
  name: 'Tasks',
  about: 'A to-do list the room shares with Claude',
  icon: '<path d="M4 6l2 2 3-3M4 13l2 2 3-3M13 7h7M13 14h7M4 20h16"/>',
  needsRepo: false,
  shape: 'list',
  count: ({ view }) => view.tasks.length,
  badge: ({ view }) => String(view.tasks.filter((t) => !t.done).length || ''),
  controls: () => '',
  body(ctx) {
    const { view } = ctx;
    const row = (task: (typeof view.tasks)[number]) => `<li class="task${task.done ? ' done' : ''} seat-${ctx.seat(task.by)}">
      <button type="button" class="task-check" data-action="task-toggle" data-id="${esc(task.id)}" aria-pressed="${task.done}" aria-label="${task.done ? 'Finished' : 'Not finished'}: ${esc(task.text)}"></button>
      <span class="task-text"><span class="task-n">${esc(task.id)}.</span> ${esc(task.text)}
        <span class="task-by">${task.byClaude ? `${aiOf(ctx)}, for ${mine(ctx, task.by) ? 'you' : esc(nameOf(ctx, task.by))}` : mine(ctx, task.by) ? 'you' : esc(nameOf(ctx, task.by))}</span></span>
      <button type="button" class="task-remove" data-action="task-remove" data-id="${esc(task.id)}" aria-label="Remove task ${esc(task.id)}">Remove</button>
    </li>`;
    const open = view.tasks.filter((t) => !t.done);
    const done = view.tasks.filter((t) => t.done);
    return `<form class="task-add" id="task-form">
        <label class="sr" for="task-new">A new task</label>
        <input id="task-new" maxlength="300" autocomplete="off" placeholder="Add a task" />
        <button class="primary">Add</button>
      </form>
      ${
        view.tasks.length
          ? `<ul class="tasks">${open.map(row).join('')}${done.map(row).join('')}</ul>`
          : '<p class="none">Nothing on the list yet.</p>'
      }
      <p class="card-lede task-lede">${aiOf(ctx)} is shown this list with every message, and can add to it and tick things off when asked or when its own work finishes one.</p>`;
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
      `${f.fromClaude ? `${aiOf(ctx)}, for ${mine(ctx, f.memberId) ? 'you' : esc(nameOf(ctx, f.memberId))}` : mine(ctx, f.memberId) ? 'You' : esc(nameOf(ctx, f.memberId))}, ${clock(f.ts)}`;
    const pictures = all.filter((f) => f.file.kind === 'image');
    const others = all.filter((f) => f.file.kind !== 'image');
    return `${
      pictures.length
        ? `<ul class="shelf">${pictures
            .map(
              (f) => `<li class="seat-${ctx.seat(f.memberId)}"><a class="thumb"${at(ctx, f.file.id, 'href')} data-file="${esc(f.file.id)}" target="_blank" rel="noopener noreferrer" title="${esc(f.file.name)}"><img${at(ctx, f.file.id, 'src')} data-file="${esc(f.file.id)}" alt="${esc(f.file.name)}" loading="lazy" /></a>
              <p class="from"><span class="chip" aria-hidden="true"></span>${from(f)}</p></li>`,
            )
            .join('')}</ul>`
        : ''
    }${
      others.length
        ? `<ul class="papers">${others
            .map(
              (f) => `<li class="seat-${ctx.seat(f.memberId)}"><a${at(ctx, f.file.id, 'href')} data-file="${esc(f.file.id)}" download="${esc(f.file.name)}">${esc(f.file.name)}</a><span class="size">${fileSize(f.file.size)}</span>
              <p class="from"><span class="chip" aria-hidden="true"></span>${from(f)}</p></li>`,
            )
            .join('')}</ul>`
        : ''
    }`;
  },
};

/**
 * A file's address as an attribute, or nothing while the file is not here yet: a seat in a browser fetches a file over
 * its connection and fills the address in once it has come. An empty address would point back at the page itself.
 */
function at(ctx: ToolContext, id: string, attribute: 'href' | 'src'): string {
  const url = ctx.fileUrl(id);
  return url ? ` ${attribute}="${url}"` : '';
}

/** Where a visual is shown from, as the page that is open says. */
const visualAt = (ctx: ToolContext, seq: number, index: number): string => (ctx.visualUrl ? ctx.visualUrl(seq, index) : `/visual/${seq}/${index}?k=${encodeURIComponent(ctx.visualKey)}`);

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
      <a class="quiet" href="${esc(visualAt(ctx, shown.seq, shown.index))}" target="_blank" rel="noopener noreferrer">Open in a tab</a>`;
  },
  body(ctx) {
    const { shown } = pickedVisual(ctx);
    if (!shown) return `<div class="blank"><p>No visuals yet. Ask ${aiOf(ctx)} to draw something: a chart, a diagram, a small page you can click around in.</p></div>`;
    return `<iframe class="stage" src="${esc(visualAt(ctx, shown.seq, shown.index))}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Visual from ${aiOf(ctx)}"></iframe>
      <p class="stage-note">From ${aiOf(ctx)}'s reply to ${mine(ctx, shown.memberId) ? 'you' : esc(nameOf(ctx, shown.memberId))}, ${clock(shown.ts)}</p>`;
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
    if (!total.priced) return total.tokens ? tokens(total.tokens) : '';
    return total.cost > 0 && total.cost < 0.01 ? '<$0.01' : `$${total.cost.toFixed(2)}`;
  },
  controls: () => '',
  body(ctx) {
    const { view } = ctx;
    const { rows, hosted, context, afresh } = tab(view);
    const most = Math.max(1, ...[...rows.values()].map((r) => r.tokens));
    const host = view.host;
    const onHost = host !== null && host.memberId !== ctx.me;
    // What a host ran is paid by its key, whoever asked. It is listed by asker, so that people can settle up.
    const hostedHtml = !hosted.total.turns
      ? ''
      : `<h3 class="set-head">${host?.cloud ? "On the relay operator's key" : "On a host's key"}</h3>
        <ul class="ledger hosted">
          ${[...hosted.rows]
            .map(([memberId, row]) => `<li class="seat-${ctx.seat(memberId)}"><div class="line"><span class="chip" aria-hidden="true"></span><strong>${esc(nameOf(ctx, memberId))}</strong> asked</div><div class="detail">${plural(row.turns, 'message')}${row.priced ? `, ${row.estimated ? 'about ' : ''}${dollars(row.cost)}` : ''}</div></li>`)
            .join('')}
        </ul>
        <p class="context">${
          hosted.total.priced
            ? `<strong>${hosted.total.estimated ? 'About ' : ''}${dollars(hosted.total.cost)}</strong> in all, ${hosted.total.estimated ? "worked out from OpenAI's published prices for the tokens Codex reported." : "by Claude Code's own count of each reply."}`
            : `${plural(hosted.total.turns, 'message')} in all.`
        }${host ? ` ${hostSpentSaid(ctx)}` : ''}</p>`;
    const freshHtml = !rows.size || afresh
      ? ''
      : ctx.freshAsk
        ? `<div class="fresh-ask">
            <p>${aiOf(ctx)} writes a note of where things stand, ${onHost ? 'on the host' : 'on your account'}, and the conversation carries on from that note. Everything said so far stays readable here, but ${aiOf(ctx)} stops re-reading it, so the messages after cost less. The files and the task list are not touched.</p>
            <label class="field">Anything the note must be sure to keep <span class="optional">optional</span>
              <textarea id="fresh-keep" rows="2" maxlength="4000"></textarea>
            </label>
            <div class="fresh-buttons">
              <button type="button" class="primary" data-action="fresh-go">Compact</button>
              <button type="button" class="quiet" data-action="fresh-cancel">Cancel</button>
            </div>
            <button type="button" class="fresh-other" data-action="fresh-empty" title="Use this if ${aiOf(ctx)} cannot write the note, as when the conversation has grown too long for it to read">Or start without asking ${aiOf(ctx)}, carrying over only what you wrote above</button>
          </div>`
        : '<button type="button" class="quiet fresh-open" data-action="fresh-ask">Compact the conversation</button>';
    const anyPriced = [...rows.values()].some((r) => r.priced && !r.estimated);
    const anyEstimated = [...rows.values(), hosted.total].some((r) => r.estimated);
    const anyPlan = [...rows.values()].some((r) => r.plan);
    return `<p class="card-lede">${
      host
        ? `${host.cloud ? "While the room is hosted in the cloud, every message is charged to whoever runs the relay, by its cloud service." : "While the room has a host, every message is charged to the host's API key."} ${rows.size ? 'Before that, each was charged to the person who sent it.' : ''}`
        : `Each message is charged to the person who sent it.${hosted.total.turns ? ' While the room had a host, messages were charged to its API key.' : ''}`
    }</p>
      ${hostedHtml}
      ${hosted.total.turns ? '<h3 class="set-head">On each person\'s own account</h3>' : ''}
      <ul class="ledger">
        ${view.members
          // A room's machine in the cloud is nobody's account: it sends nothing of its own.
          .filter((m) => rows.has(m.id) || !isCloudSeat(view, m.id))
          .map((m) => {
            const row = rows.get(m.id);
            const onPlan = row?.plan ? (row.plan === row.turns ? ', on a ChatGPT plan' : `, ${row.plan} of them on a ChatGPT plan`) : '';
            const detail = row ? `${plural(row.turns, 'message')}, ${tokens(row.tokens)} tokens${row.priced ? `, ${approx(row.cost)}${row.estimated ? " by OpenAI's prices" : ''}` : ''}${onPlan}` : 'Nothing sent yet';
            return `<li class="seat-${ctx.seat(m.id)}">
              <div class="line"><span class="chip" aria-hidden="true"></span><strong>${esc(m.name)}</strong></div>
              <div class="bar"><span class="share" data-share="${row ? row.tokens / most : 0}"></span></div>
              <div class="detail">${detail}</div>
            </li>`;
          })
          .join('')}
      </ul>
      ${
        afresh
          ? '<p class="context">The conversation was started afresh, so the next message re-reads only the note it continues from.</p>'
          : context
            ? `<p class="context"><strong>${tokens(context)} tokens</strong> in the conversation so far. ${host ? 'The host re-reads all of it with each message.' : 'Whoever sends next re-reads all of it on their own account.'}</p>`
            : '<p class="context">The conversation is empty, so the first message costs very little.</p>'
      }
      ${freshHtml}
      ${anyPriced ? `<p class="fine">Dollar figures are Claude Code's own estimate at API prices. On a subscription, a turn counts against your plan's limits instead.</p>` : ''}
      ${anyEstimated ? `<p class="fine">Codex reports tokens, not dollars, so the dollars for turns on an API key are an estimate this app works out from OpenAI's published prices. Web searches cost a little more than that.</p>` : ''}
      ${anyPlan ? `<p class="fine">A turn on a ChatGPT plan shows no dollars: it counts against that plan's limits, by the tokens shown.</p>` : ''}`;
  },
};

const dollars = (n: number): string => `$${n.toFixed(2)}`;

/** "$1.20 of $10.00 spent in the last 24 hours." for the room's host, or what it has spent when it has no limit. */
function hostSpentSaid({ view, now }: ToolContext): string {
  const host = view.host;
  if (!host) return '';
  const spent = hostSpent(view.events, host.memberId, now ?? Date.now());
  // Codex reports tokens, not dollars, so in a room on OpenAI what the host has spent is this app's estimate.
  const tiny = spent > 0 && spent < 0.01;
  const about = view.settings.provider === 'openai' && spent > 0 && !tiny ? 'About ' : '';
  const amount = tiny ? 'Under $0.01' : dollars(spent);
  return host.limitUsd === null
    ? `${about}${amount} spent in the last 24 hours. No limit is set.`
    : `${about}${amount} of ${dollars(host.limitUsd)} spent in the last 24 hours.`;
}

/**
 * The part of Settings about where turns run: on each sender's own computer, or all on one host. Anyone can
 * put the room back to each on their own. Only a computer signed in with an API key is offered the button to host.
 */
function hostHtml(ctx: ToolContext): string {
  const { view, me } = ctx;
  const head = '<h3 class="set-head">Where turns run</h3>';
  const host = view.host;
  const auth = ctx.hostAuth ?? null;
  // A room hosted in the cloud is said the same way to the app and to a seat in a browser: nobody's computer runs it.
  if (host?.cloud) return `${head}${cloudHostHtml(ctx)}`;
  if (ctx.browser) return `${head}${browserHostHtml(ctx)}`;
  const openai = onOpenAI(ctx);
  const program = openai ? 'Codex' : 'Claude Code';
  if (!host) {
    const now = `${head}<p class="repo-now">On each sender's own computer, on their own ${openai ? 'Codex sign-in' : 'Claude account'}.</p>`;
    // Where this computer can be signed in for hosting from here, the steps to it are shown in place of the old note.
    if (auth) return `${now}${openai ? codexHostSignInHtml(ctx, auth) : hostSignInHtml(ctx, auth)}`;
    const can = ctx.hosting?.can === true;
    return `${now}
      <p class="hint">One computer can run every turn instead, whoever asks, so that nobody else needs anything running. It has to be signed in with an API key, which then pays for everyone's messages. A ${openai ? 'ChatGPT' : 'Claude'} plan cannot be used for this.</p>
      ${
        can
          ? `<form id="host-form" class="host-form">
              <label class="field">Most to spend in any 24 hours, in dollars
                <input id="host-limit" value="10" inputmode="decimal" autocomplete="off" />
              </label>
              <p class="hint">${program} on this computer is signed in with an API key. Every message to ${aiOf(ctx)} in this room, from anyone, would run here and be paid by that key, until the room is put back.</p>
              <button class="quiet">Host this room on this computer</button>
            </form>`
          : `<p class="hint">${esc(ctx.hosting?.why ?? 'This computer cannot host.')}</p>
            <p class="hint">A computer that is set up for it hosts this room with: <code>co-op-mode host --room ${esc(view.code || view.id)}</code></p>`
      }`;
  }
  const here = host.memberId === me;
  return `${head}<p class="repo-now"><strong>${here ? 'On this computer, which is the room\'s host.' : `On the room's host, ${esc(nameOf(ctx, host.memberId))}.`}</strong>${host.away ? ` It is away, and messages to ${aiOf(ctx)} wait until it is back.` : ''}</p>
    <p class="hint">Every message to ${aiOf(ctx)} runs ${here ? 'here' : 'there'}, whoever sends it, and is paid by ${here ? (auth ? 'the API key this computer uses for hosting' : `the API key ${program} is signed in with here`) : "the host's API key"}. ${hostSpentSaid(ctx)}</p>
    ${here ? `<p class="hint">Hosting stops while the app is closed, and messages to ${aiOf(ctx)} wait until it is back.</p>` : ''}
    ${
      here
        ? `<form id="host-form" class="host-form">
            <label class="field">Most to spend in any 24 hours, in dollars
              <input id="host-limit" value="${host.limitUsd ?? 0}" inputmode="decimal" autocomplete="off" />
            </label>
            <div class="set-buttons">
              <button class="quiet">Change the limit</button>
              <button type="button" class="quiet" data-action="host-off">Stop hosting</button>
            </div>
          </form>`
        : `<button type="button" class="quiet" data-action="host-off">Stop using the host</button>
          <p class="hint">Anyone in the room can do that. Each message then runs on its sender's own computer and account again, which needs the app and ${program} there.</p>`
    }`;
}

/**
 * Where turns run, for a seat in a browser: on the host, or nowhere until there is one. Such a seat never runs a turn and
 * never hosts, and what needs a computer of one's own is said in one sentence. Anyone may still put the room back to
 * each on their own, as anyone with the app may.
 */
/**
 * Where turns run in a room hosted in the cloud: on the room's own machine, paid by whoever runs the relay. It sleeps
 * when the room is quiet. Stopping it is for good, and in a browser it leaves this seat's messages with nothing to run on.
 */
function cloudHostHtml(ctx: ToolContext): string {
  const host = ctx.view.host!;
  const ai = aiOf(ctx);
  return `<p class="repo-now"><strong>On the room's own machine in the cloud.</strong>${host.away ? ` ${cloudAwaySaid(ctx.view)}` : ''}</p>
    <p class="hint">Every message to ${ai} runs there, whoever sends it${ctx.browser ? ', yours too' : ''}, and is paid by whoever runs the relay, through its cloud service. ${hostSpentSaid(ctx)}</p>
    ${ctx.browser ? '<p class="hint">This page is a seat in a browser: it sends messages and never runs them. Nothing needs installing anywhere while the room is hosted in the cloud.</p>' : ''}
    <p class="hint">Stopping it puts the room back to each person's own computer and account for good: the room's machine is deleted, with anything on it that was not committed.${
      ctx.browser ? ' Your messages would then wait until someone hosts the room from the app.' : ''
    }</p>
    <button type="button" class="quiet" data-action="host-off">Stop hosting in the cloud</button>`;
}

function browserHostHtml(ctx: ToolContext): string {
  const host = ctx.view.host;
  const ai = aiOf(ctx);
  // A room on OpenAI is hosted on Codex, and its host's spending is worked out from OpenAI's prices, as the app says.
  const openai = onOpenAI(ctx);
  const signedIn = openai ? 'with Codex signed in for hosting with an API key from OpenAI' : 'with Claude Code signed in for hosting with an API key';
  const needs = `<p class="hint">This page is a seat in a browser: it sends messages and never runs them. Hosting${
    ctx.view.settings.workspace ? ', the preview of the project, the terminal and the Changes tool need' : ' needs'
  } the app, on a computer of your own.</p>`;
  if (!host) {
    return `<p class="repo-now"><strong>The room has no host.</strong> Each message to ${ai} runs on its sender's own computer, with the app${openai ? ' and Codex' : ''}.</p>
      <p class="hint">Your messages to ${ai} wait in line until a host joins, or until someone with the app sends them from their own computer, as their own. A computer with the app, ${signedIn}, hosts this room with: <code>co-op-mode host --room ${esc(ctx.view.code || ctx.view.id)}</code></p>
      ${needs}`;
  }
  return `<p class="repo-now"><strong>On the room's host, ${esc(nameOf(ctx, host.memberId))}.</strong>${host.away ? ` It is away, and messages to ${ai} wait until it is back.` : ''}</p>
    <p class="hint">Every message to ${ai} runs there, yours too, and is paid by the host's API key${openai ? " from OpenAI. Codex reports tokens, not dollars, so what the host spends is worked out from OpenAI's published prices" : ''}. ${hostSpentSaid(ctx)}</p>
    ${needs}
    <button type="button" class="quiet" data-action="host-off">Stop using the host</button>
    <p class="hint">Anyone in the room can do that. Each message then runs on its sender's own computer and account again, and yours wait until there is a host again.</p>`;
}

/** How Claude Code names a sign-in, in words. */
function signInSaid(auth: HostSignIn): string {
  switch (auth.method) {
    case 'api_key':
      return 'an API key';
    case 'api_key_helper':
      return 'an API key from a helper program';
    case 'third_party':
      return "a cloud provider's account";
    case 'claude.ai':
      return 'a Claude plan';
    case 'oauth_token':
      return 'a token made from a Claude plan';
    default:
      return auth.method ? `what Claude Code calls "${esc(auth.method)}"` : 'something Claude Code did not name';
  }
}

/** The email and the organization Claude Code named for the sign-in, under the line that says what it is. */
function signedInAs(auth: HostSignIn): string {
  const parts = [auth.email ? `as ${esc(auth.email)}` : '', auth.organization ? `in ${esc(auth.organization)}` : ''].filter(Boolean);
  return parts.length ? `<span class="host-who">${parts.join(', ')}</span>` : '';
}

const SIGN_OUT = '<button type="button" class="quiet" data-action="host-signout">Sign out of hosting</button>';

/**
 * Where turns run, before the room has a host, on a computer that can be signed in for hosting from this page. The
 * sign-in is Claude Code's own, in a folder kept for hosting. This page only starts it, and shows what Claude Code says.
 */
function hostSignInHtml(ctx: ToolContext, auth: HostSignIn): string {
  const note = auth.note ? `<p class="hint trouble" role="alert">${esc(auth.note)}</p>` : '';
  if (auth.signingIn) {
    const { link, refused } = auth.signingIn;
    return `<div class="watch-ask host-signin" role="group" aria-label="Signing in for hosting">
        <p><strong>Finish signing in on the page that opened in your browser.</strong></p>
        ${
          link
            ? `<p class="host-link"><a class="quiet" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Open the sign-in page</a></p>`
            : refused
              ? '<p class="hint">Claude Code named a sign-in page that is not on one of Anthropic\'s own sites, so it is not linked here. Use the page that opened in your browser.</p>'
              : ''
        }
        <p class="hint">${ctx.onThisComputer ? '' : 'The page opens on the computer this app runs on. '}If it asks you to paste a code, this cannot finish here. Cancel, and sign in from a terminal as the README says.</p>
        <div class="set-buttons"><button type="button" class="quiet" data-action="host-signin-cancel">Cancel</button></div>
      </div>`;
  }
  if (auth.status === 'checking') return '<p class="hint">Checking how this computer is signed in for hosting…</p>';
  if (auth.problem) {
    return `<p class="hint">This computer cannot host: ${esc(auth.problem)}</p>
      <p class="hint">A computer that is set up for it hosts this room with: <code>co-op-mode host --room ${esc(ctx.view.code || ctx.view.id)}</code></p>`;
  }
  if (auth.status === 'key') {
    return `<p class="repo-now"><strong>Signed in for hosting</strong> with ${signInSaid(auth)}.${signedInAs(auth)}</p>
      ${note}
      <form id="host-form" class="host-form">
        <label class="field">Most to spend in any 24 hours, in dollars
          <input id="host-limit" value="10" inputmode="decimal" autocomplete="off" />
        </label>
        <p class="hint">Every message to Claude in this room, from anyone, would run here and be paid by that key, until the room is put back.</p>
        <div class="set-buttons">
          <button class="quiet">Host this room on this computer</button>
          ${SIGN_OUT}
        </div>
      </form>`;
  }
  if (auth.status === 'plan') {
    return `<p class="repo-now"><strong>Signed in for hosting</strong> with ${signInSaid(auth)}.${signedInAs(auth)}</p>
      <p class="hint">Hosting needs an API key, not a plan. A plan is for its own subscriber, and a host runs messages that other people send. Sign out, then sign in again with a key from Anthropic's Console.</p>
      ${note}
      ${SIGN_OUT}`;
  }
  if (auth.status === 'unknown' && auth.method) {
    return `<p class="repo-now"><strong>Signed in for hosting</strong> with ${signInSaid(auth)}.${signedInAs(auth)}</p>
      <p class="hint">Claude Code does not say that this is an API key, so this computer cannot host on it. Sign out, then sign in again with a key from Anthropic's Console.</p>
      ${note}
      ${SIGN_OUT}`;
  }
  return `<p class="hint">This computer can run every turn in the room instead, whoever asks, so that nobody else needs anything running. That is hosting.</p>
    <p class="hint">Hosting is paid by an API key from Anthropic's Console, for every message anyone sends, and not by a Claude plan. Set a spend limit for the key in the Console first.</p>
    ${auth.status === 'unknown' ? '<p class="hint">Claude Code did not say whether this computer is signed in for hosting.</p>' : ''}
    ${note}
    <div class="set-buttons"><button type="button" class="quiet" data-action="host-signin">Sign in for hosting</button></div>
    ${auth.apart ? '<p class="hint">This sign-in is kept apart from your own Claude Code sign-in, which stays as it is.</p>' : ''}`;
}

/**
 * Where turns run, before a room on OpenAI has a host, on a computer whose Codex can be asked how it is signed in for
 * hosting. Codex signs in with an API key only from a terminal, reading the key itself, so the page shows the one
 * command to run there, with the folder kept for hosting filled in, and asks Codex again when told to.
 */
function codexHostSignInHtml(ctx: ToolContext, auth: HostSignIn): string {
  const note = auth.note ? `<p class="hint trouble" role="alert">${esc(auth.note)}</p>` : '';
  const check = '<button type="button" class="quiet" data-action="host-check">Check again</button>';
  const signOut = '<button type="button" class="quiet" data-action="host-signout">Sign out of hosting</button>';
  if (auth.status === 'checking') return '<p class="hint">Checking how Codex is signed in for hosting…</p>';
  if (auth.problem) {
    return `<p class="hint">This computer cannot host: ${esc(auth.problem)}</p>
      <p class="hint">A computer that is set up for it hosts this room with: <code>co-op-mode host --room ${esc(ctx.view.code || ctx.view.id)}</code></p>`;
  }
  if (auth.status === 'key') {
    return `<p class="repo-now"><strong>Signed in for hosting</strong> with an API key.</p>
      ${note}
      <form id="host-form" class="host-form">
        <label class="field">Most to spend in any 24 hours, in dollars
          <input id="host-limit" value="10" inputmode="decimal" autocomplete="off" />
        </label>
        <p class="hint">Every message to Codex in this room, from anyone, would run here and be paid by that key, until the room is put back. Codex reports tokens, not dollars, so what the host spends is worked out from OpenAI's published prices.</p>
        <div class="set-buttons">
          <button class="quiet">Host this room on this computer</button>
          ${signOut}
        </div>
      </form>`;
  }
  if (auth.status === 'plan') {
    return `<p class="repo-now"><strong>Signed in for hosting</strong> with a ChatGPT plan.</p>
      <p class="hint">Hosting needs an API key, not a plan. A plan is for its own subscriber, and a host runs messages that other people send. Sign out, then sign in with a key from OpenAI's API platform.</p>
      ${note}
      <div class="set-buttons">${signOut}</div>`;
  }
  if (auth.status === 'unknown' && auth.method) {
    return `<p class="repo-now"><strong>Signed in for hosting</strong>, in a way Codex does not call an API key.</p>
      <p class="hint">This computer cannot host on it. Sign out, then sign in with a key from OpenAI's API platform.</p>
      ${note}
      <div class="set-buttons">${signOut}</div>`;
  }
  return `<p class="hint">This computer can run every turn in the room instead, whoever asks, so that nobody else needs anything running. That is hosting.</p>
    <p class="hint">Hosting is paid by an API key from OpenAI's API platform, for every message anyone sends, and not by a ChatGPT plan. Set a spend limit for the key on the platform first.</p>
    <p class="hint">Codex signs in with a key only from a terminal, where it reads the key itself. In a terminal where OPENAI_API_KEY holds the key, run:</p>
    ${auth.command ? `<pre class="host-command"><code>${esc(auth.command)}</code></pre>` : ''}
    <p class="hint">Then come back here and press Check again.${auth.status === 'unknown' ? ' Codex did not say whether this computer is signed in for hosting.' : ''}</p>
    ${note}
    <div class="set-buttons">${check}</div>
    ${auth.apart ? '<p class="hint">This sign-in is kept apart from your own Codex sign-in, which stays as it is.</p>' : ''}`;
}

/** How the three choices for helpers are put to the room. */
const AGENT_CHOICE: Record<AgentLevel, string> = {
  off: 'None: Claude does the work itself',
  subagents: 'Subagents',
  workflows: 'Subagents and workflows',
};

const people = (n: number): string => (n === 1 ? '1 person is' : `${n} people are`);

/** The part of Settings about who can read the room from outside it. Anyone in the room can make the link or cancel it, and everyone sees which it is. */
function watchHtml({ view, watch }: ToolContext): string {
  const head = '<h3 class="set-head">Watching</h3>';
  const now = view.watch ?? { key: null, watching: 0 };
  const ask = watch?.ask ?? null;
  if (!now.key) {
    if (!watch?.base) {
      return `${head}<p class="hint">A watch link lets people read along in a browser without the app. This room is on a relay that only this computer can reach, so there is nobody to give one to.</p>`;
    }
    if (ask === 'make') {
      return `${head}<div class="watch-ask" role="group" aria-label="Make a watch link">
        <p>Anyone who has the link can read this room as it happens: the conversation with ${assistantName(view.settings)}, the room chat, the task list, and the pictures and visuals in them. They cannot write anything, and they do not see the files, the terminal or the preview.</p>
        <p class="hint">Everyone here is told that the link exists and how many people are watching. Anyone here can cancel it.</p>
        <div class="set-buttons">
          <button type="button" class="primary" data-action="watch-make">Make the link</button>
          <button type="button" class="quiet" data-action="watch-back">Cancel</button>
        </div>
      </div>`;
    }
    return `${head}<p class="repo-now">Nobody outside the room can see it.</p>
      <p class="hint">A watch link lets people read along in a browser, on a phone too, without the app and without being able to write.</p>
      <button type="button" class="quiet" data-action="watch-ask">Make a watch link</button>`;
  }
  const link = watch?.base ? `${watch.base}/watch#${now.key}` : null;
  return `${head}<p class="repo-now"><strong>This room has a watch link.</strong> ${now.watching ? `${people(now.watching)} watching now.` : 'Nobody is watching right now.'}</p>
    ${link ? `<input class="watch-link" id="watch-link" readonly value="${esc(link)}" aria-label="The watch link" spellcheck="false" />` : ''}
    <p class="hint">Whoever has this link can read the room, and cannot write in it. Give it only to people you would show the whole conversation to.</p>
    ${
      ask === 'cancel'
        ? `<div class="watch-ask" role="group" aria-label="Cancel the watch link">
            <p>The link stops working for everyone who has it${now.watching ? `, and the ${now.watching === 1 ? 'person' : `${now.watching} people`} watching now ${now.watching === 1 ? 'is' : 'are'} turned away` : ''}. A link made later is a different one.</p>
            <div class="set-buttons">
              <button type="button" class="primary" data-action="watch-end">Cancel the link</button>
              <button type="button" class="quiet" data-action="watch-back">Keep it</button>
            </div>
          </div>`
        : `<div class="set-buttons">
            ${link ? '<button type="button" class="quiet" data-action="watch-copy">Copy watch link</button>' : ''}
            <button type="button" class="quiet" data-action="watch-ask-end">Cancel the link</button>
          </div>`
    }`;
}

/**
 * The part of Settings about who can come in: the room's code, and its owner. Only the owner may change the
 * code, remove people or hand the room over. Anyone may take over a room whose owner has been away a week.
 */
function accessHtml(ctx: ToolContext): string {
  const { view, me } = ctx;
  const head = '<h3 class="set-head">Who can come in</h3>';
  const code = view.code || view.id;
  const ownerId = view.ownerId ?? null;
  const owner = ownerId ? view.members.find((m) => m.id === ownerId) : undefined;
  const mineToRun = ownerId !== null && ownerId === me;
  const ask = ctx.access?.ask ?? null;
  const others = view.members.filter((m) => !m.gone && m.id !== me);
  // The branch is named after the room's id. While the code is the id, anyone who can see the repository can read it.
  const exposed = view.settings.workspace && code === view.id;
  const branchHint = exposed
    ? `<p class="hint trouble">This room's code is also in the name of its branch in the repository, <code>${esc(roomBranch(view))}</code>, which anyone who can see the repository can read. ${
        mineToRun ? 'Changing the code fixes that: the branch keeps its name, and the name no longer lets anyone in.' : 'Changing the code fixes that, and only the owner can.'
      }</p>`
    : '';
  const codeHtml = `<p class="repo-now">The room's code is <strong class="code">${esc(code)}</strong></p>
    <p class="hint">Anyone who has the code can come in. People already in the room keep their seats when it changes.</p>
    ${branchHint}`;
  if (!mineToRun) {
    // How long the owner has been gone, by the relay's clock. Someone who is here has been gone no time at all.
    const away = owner && !owner.online && owner.seen !== undefined && ctx.now !== undefined ? ctx.now - owner.seen : 0;
    const longAway = !owner || (!owner.online && away >= TIMING.ownerAwayMs);
    // Only someone who was in the room while the owner was still coming may take it, so an old invitation is no way in.
    const wasHere = !owner || owner.seen === undefined || (view.members.find((m) => m.id === me)?.joined ?? 0) <= owner.seen;
    const canTake = longAway && wasHere;
    return `${head}${codeHtml}
      <p class="repo-now">${owner ? `<strong>${esc(owner.name)}</strong> is the room's owner.` : 'The room has no owner.'}</p>
      <p class="hint">Only the owner can change the code, remove people, or hand the room to someone else.</p>
      ${
        canTake
          ? `<p class="hint">${owner ? `${esc(owner.name)} has not been here for seven days, so anyone who was in the room with ${esc(owner.name)} can become the owner.` : 'Anyone in the room can become the owner.'}</p>
            <button type="button" class="quiet" data-action="owner-take">Become the owner</button>`
          : longAway && owner
            ? `<p class="hint">${esc(owner.name)} has not been here for seven days. Only someone who was in the room with ${esc(owner.name)} can become the owner, and you came in after ${esc(owner.name)} was last here.</p>`
            : ''
      }`;
  }
  let action: string;
  if (ask?.what === 'code') {
    action = `<div class="watch-ask" role="group" aria-label="Change the room's code">
        <p>The room gets a new code, and the old one stops letting anyone in at once, invitation links with it too. Everyone in the room now stays, and is shown the new one.</p>
        <div class="set-buttons">
          <button type="button" class="primary" data-action="code-go">Change the code</button>
          <button type="button" class="quiet" data-action="access-back">Keep it</button>
        </div>
      </div>`;
  } else if (ask?.what === 'owner' && others.some((m) => m.id === ask.id)) {
    const name = esc(nameOf(ctx, ask.id));
    action = `<div class="watch-ask" role="group" aria-label="Hand the room over">
        <p>${name} becomes the room's owner. You can no longer change the code or remove people, unless ${name} hands the room back.</p>
        <div class="set-buttons">
          <button type="button" class="primary" data-action="owner-go" data-member="${esc(ask.id)}">Hand it over</button>
          <button type="button" class="quiet" data-action="access-back">Cancel</button>
        </div>
      </div>`;
  } else {
    action = '<button type="button" class="quiet" data-action="code-ask">Change the code</button>';
  }
  const people = others.length
    ? `<ul class="access-people">${others
        .map(
          (m) => `<li class="seat-${ctx.seat(m.id)}">
            <p class="access-who"><span class="chip" aria-hidden="true"></span><strong>${esc(m.name)}</strong>${m.online ? '' : ' <span class="access-away">away</span>'}</p>
            <div class="access-buttons">
              <button type="button" class="quiet" data-action="owner-ask" data-member="${esc(m.id)}">Make owner</button>
              <button type="button" class="quiet" data-action="remove-ask" data-member="${esc(m.id)}" data-from="settings" aria-expanded="${ctx.access?.remove === m.id}">Remove</button>
            </div>
            ${ctx.access?.remove === m.id ? ctx.access.removeAsk(m.id) : ''}
          </li>`,
        )
        .join('')}</ul>`
    : '<p class="hint">Nobody else is in the room yet.</p>';
  return `${head}${codeHtml}
    ${action}
    <p class="repo-now">You are the room's owner.</p>
    <p class="hint">Only you can change the code, remove people, or hand the room to someone else.</p>
    ${people}`;
}

/** Light or dark, for this browser: three choices as one control, which the arrow keys move along. */
export function themePickHtml(chosen: ThemeChoice = 'system'): string {
  return `<fieldset class="theme-pick">
      <legend>Light or dark</legend>
      <div>${THEME_CHOICES.map(
        (c) => `<label><input type="radio" name="own-theme" id="own-theme-${c.value}" value="${c.value}"${c.value === chosen ? ' checked' : ''} /><span>${c.label}</span></label>`,
      ).join('')}</div>
    </fieldset>`;
}

/** The part of Settings that is this person's alone: how they are called back to the room, and light or dark. It changes nothing for anyone else. */
function ownHtml(notify: NotifyPrefs & { blocked: boolean }, theme: ThemeChoice = 'system', ai = 'Claude'): string {
  const box = (key: keyof NotifyPrefs, label: string) =>
    `<label class="check"><input type="checkbox" id="own-${key}" data-own="${key}"${notify[key] ? ' checked' : ''} /> ${label}</label>`;
  return `<h3 class="set-head">Just for you</h3>
    <p class="hint">While this page is in the background, its tab is marked when ${ai} answers or someone writes in the room chat. It can also:</p>
    ${box('sound', 'Play a sound')}
    ${box('desktop', 'Show a notification on this computer')}
    ${notify.blocked ? '<p class="hint trouble">Your browser is not letting this page show notifications. Allow them for this page in the browser, then tick the box again.</p>' : ''}
    ${box('others', `Do the same when ${ai} answers someone else`)}
    <p class="hint">While you write to ${ai} or in the room chat, the others see that you are writing, never what.</p>
    ${box('typing', 'Show the others when I am writing')}
    ${themePickHtml(theme)}
    <p class="hint">The button beside Leave switches between light and dark too.</p>`;
}

const settingsTool: Tool = {
  id: 'settings',
  name: 'Settings',
  about: "The room's model, effort, web access, helpers and repository, who can come in, where turns run, and who can watch",
  icon: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
  needsRepo: false,
  shape: 'slip',
  // Each change counts, so the rail marks the tool when someone changed something while it was closed.
  count: ({ view }) => view.events.filter((e) => e.type === 'settings' || e.type === 'watch' || e.type === 'host' || e.type === 'code' || e.type === 'owner').length,
  badge: ({ view }) => modelLabel(view.settings.model),

  controls: () => '',
  body(ctx) {
    const { view } = ctx;
    const now = view.settings;
    const repo = now.workspace;
    const busy = view.turn !== null;
    // A room can be on a model this copy of the app does not list. It is offered under its own name.
    const provider = providerOf(now);
    const listed = modelsFor(provider);
    const models = listed.some((m) => m.id === now.model) ? listed : [...listed, { id: now.model, label: now.model }];
    // Each OpenAI model takes only some efforts. One this copy of the app does not know is offered all of them.
    const takes = effortsFor(provider, now.model);
    const efforts = takes.length ? takes : effortsFor('claude', now.model);
    const ai = aiOf(ctx);
    const browser = repo?.image === BROWSER_IMAGE;
    const inCloud = view.host?.cloud === true;
    // How the repository is reached is a choice where the relay's cloud service has the GitHub App, or where the room
    // already reaches it through the app. In a room hosted in the cloud, only through the app.
    const appHere = Boolean(ctx.github) || repo?.access === 'app';
    const viaApp = inCloud || repo?.access === 'app';
    let repository: string;
    if (ctx.setup.repoAsk) {
      const ownImage = repo && repo.image !== DEFAULT_IMAGE && !browser ? repo.image : '';
      repository = `<form id="repo-form" class="repo-ask">
          <label class="field">Repository address
            <input id="set-repo" value="${esc(repo?.repo ?? '')}" placeholder="https://github.com/you/project" autocomplete="off" spellcheck="false" />
          </label>
          ${appHere ? accessChoiceHtml('set-access', { app: viaApp, cloud: inCloud, browser: ctx.browser === true }) : ''}
          <label class="check"><input type="checkbox" id="set-browser"${browser ? ' checked' : ''} /> Give Claude a browser for testing the project</label>
          <details class="more" id="set-more">
            <summary>Branch and container image</summary>
            <label class="field">Start from branch <span class="optional">optional</span>
              <input id="set-base" value="${esc(repo?.base ?? '')}" placeholder="the default branch" autocomplete="off" spellcheck="false" />
            </label>
            <p class="hint">This counts the first time the room works in a repository. After that the room has a branch of its own there and carries on from it.</p>
            <label class="field">Container image <span class="optional">optional</span>
              <input id="set-image" value="${esc(ownImage)}" placeholder="${DEFAULT_IMAGE}" autocomplete="off" spellcheck="false" />
            </label>
          </details>
          <p class="hint">${
            repo
              ? "Each person's container for this room is made again, so anything in the old one that was never committed is lost: installed packages, and files git ignores."
              : "Claude can then read, edit and run the project's files, and each turn ends as a commit on a branch made for this room."
          } The conversation carries on, and Claude is told. ${
            inCloud
              ? "Every message runs on the room's machine in the cloud, so nobody needs anything installed."
              : appHere
                ? `Everyone who runs messages needs Docker and git${ctx.github ? ', and, with their own access, permission to push to the repository' : ''}.`
                : 'Everyone needs Docker, git, and permission to push to the repository.'
          }${appHere && ctx.github ? ' Through the app, the button opens GitHub in a new window, where you sign in and, if GitHub asks, install the app on the repository.' : ''}</p>
          ${ctx.workspaceProblem ? `<p class="hint trouble">This computer cannot run such a room yet. ${esc(ctx.workspaceProblem)}</p>` : ''}
          ${busy ? '<p class="hint trouble">The repository can be changed once the reply under way has finished.</p>' : ''}
          ${ctx.setup.note ? `<p class="hint trouble" role="alert">${esc(ctx.setup.note)}</p>` : ''}
          <div class="set-buttons">
            <button class="primary"${busy ? ' disabled' : ''}>${repoGoSaid(viaApp && Boolean(ctx.github) && !(repo?.access === 'app'), Boolean(repo))}</button>
            <button type="button" class="quiet" data-action="repo-cancel">Cancel</button>
          </div>
          ${repo ? `<button type="button" class="set-other" data-action="repo-none"${busy ? ' disabled' : ''}>Or carry on without a shared repository</button>` : ''}
        </form>`;
    } else {
      repository = `${
        repo
          ? `<p class="repo-now"><strong>${esc(repoName(repo.repo))}</strong>${browser ? ', with a browser for Claude' : ''}<span class="repo-address">${esc(repo.repo)}</span></p>
            <p class="hint repo-reached${repo.access === 'app' ? ' via-app' : ''}">${esc(reachedSaid(repo))}</p>`
          : '<p class="repo-now">None. The room only talks.</p>'
      }
        <button type="button" class="quiet" data-action="repo-ask">${repo ? 'Change repository' : 'Add a repository'}</button>`;
    }
    // A room on OpenAI has no repository and no helpers yet, and a room hosted in the cloud none unless through the
    // GitHub App. It says so, in place of the controls. A cloud room saved with a repository before the relay refused one
    // can still drop it.
    const noRepository = repositoryRefused(provider, inCloud, Boolean(ctx.github) || repo?.access === 'app');
    if (noRepository) {
      repository = repo
        ? `<p class="repo-now"><strong>${esc(repoName(repo.repo))}</strong><span class="repo-address">${esc(repo.repo)}</span></p><p class="hint">${esc(noRepository)}</p>
          <button type="button" class="set-other" data-action="repo-none"${busy ? ' disabled' : ''}>Carry on without a shared repository</button>`
        : `<p class="repo-now">None. The room only talks.</p><p class="hint">${esc(noRepository)}</p>`;
    }
    const helpersHtml =
      provider === 'openai'
        ? `<p class="hint">${esc(OPENAI_NO_HELPERS)}</p>`
        : `<label class="field">Helpers
        <select id="set-agents" data-setting="agents">${AGENT_LEVELS.map((level) => `<option value="${level}"${level === agentLevel(now) ? ' selected' : ''}>${AGENT_CHOICE[level]}</option>`).join('')}</select>
      </label>
      <p class="hint">A subagent is a helper Claude starts for one part of the work. A workflow is a script Claude writes that runs several at once. Both can make a turn use several times as much of ${view.host ? "the host's credit" : "the sender's plan"}, and take longer.</p>`;
    return `<p class="card-lede">These hold for everyone in the room, from the next message sent. A reply under way finishes the way it started.</p>
      <p class="repo-now provider-now">Runs on <strong>${provider === 'openai' ? 'OpenAI, with Codex' : 'Claude, with Claude Code'}</strong>, for the life of the room.</p>
      <div class="pair">
        <label class="field">Model
          <select id="set-model" data-setting="model">${models.map((m) => `<option value="${esc(m.id)}"${m.id === now.model ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}</select>
        </label>
        <label class="field">Effort
          <select id="set-effort" data-setting="effort">${efforts.map((e) => `<option value="${e}"${e === now.effort ? ' selected' : ''}>${e}</option>`).join('')}</select>
        </label>
      </div>
      <label class="check"><input type="checkbox" id="set-web" data-setting="web"${now.web ? ' checked' : ''} /> Let ${ai} search and read the web</label>
      ${provider === 'openai' && now.web ? '<p class="hint">Codex searches and reads the web on OpenAI\'s side, not from your computer.</p>' : ''}
      ${helpersHtml}
      ${ctx.setup.note && !ctx.setup.repoAsk ? `<p class="hint trouble" role="alert">${esc(ctx.setup.note)}</p>` : ''}
      <h3 class="set-head">Shared repository</h3>
      ${repository}
      ${accessHtml(ctx)}
      ${hostHtml(ctx)}
      ${watchHtml(ctx)}
      ${ownHtml(ctx.notify ?? { ...DEFAULT_NOTIFY, blocked: false }, ctx.theme, ai)}`;
  },
};

/** The words on the button that sends the repository form: through GitHub's sign-in, or a plain change. */
export const repoGoSaid = (github: boolean, has: boolean): string => (github ? 'Connect through GitHub' : has ? 'Change repository' : 'Add repository');

/** In the order the rail lists them. */
export const TOOLS: Tool[] = [preview, changes, terminal, tasksTool, files, visualsTool, tabTool, settingsTool];

export const toolById = (id: string): Tool | undefined => TOOLS.find((t) => t.id === id);

/** The tools this room has. A seat in a browser has none of those that work on a copy of the project on one's own computer. */
export const toolsFor = (view: RoomView, browser = false): Tool[] => TOOLS.filter((t) => (!t.needsRepo || view.settings.workspace) && !(browser && t.needsComputer));

export const icon = (inside: string): string =>
  `<svg class="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inside}</svg>`;

export const TALK_ICON = '<path d="M4 5h16v11H9l-5 4z"/>';
export const CHAT_ICON = '<path d="M3 4h11v8H8l-3 3v-3H3z"/><path d="M17 9h4v8h-2v3l-3-3h-5v-2"/>';
