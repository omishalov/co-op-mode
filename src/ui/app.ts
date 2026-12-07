import type { KnownRoom, PreviewState, UiCommand, UiMessage } from '../client/app.ts';
import type { HostSignIn } from '../client/runners/types.ts';
import type { CommitChanges } from '../client/workspace/changes.ts';
import { PRODUCT, lockupHtml, markHtml, wordmarkHtml } from '../brand.ts';
import { parsePointed, pointedLabel } from '../pointed.ts';
import { APP_NEEDS_GITHUB, BROWSER_IMAGE, DEFAULT_IMAGE, LIMITS, OPENAI_NO_STEER, PROVIDER_NAMES, TIMING, agentLevel, appRepository, githubRepoFrom, sameGitHubRepo, assistantName, defaultSettings, effortsFor, modelLabel, modelsFor, providerOf, type ActiveTurn, type Attachment, type Pointed, type Provider, type RoomEvent, type RoomSettings, type TurnUsage } from '../protocol.ts';
import { applyMessage, chatFor, chatGiven, memberName, repositoryAt, roomNow, viewFromSnapshot, writersNow, type ChatEvent, type RoomView } from '../roomState.ts';
import { describeTaskChanges, parseTaskChanges } from '../tasks.ts';
import { matchCommands, type Command } from './commands.ts';
import { escapeHtml as esc, renderMarkdown, visualBlocks } from './markdown.ts';
import { helpersDone, liveProgress, tickClocks } from './progress.ts';
import { lineUpHtml, markFolds, markScroll, movedSaid, moveTarget, editable, takenSaid, waitsForHost, LINE_UP_DRAFT, type LineUpEdit } from './queue.ts';
import { TypingSignal, writingHtml } from './typing.ts';
import { canSteer, steerDraft, steerHtml, steersOf, withSteers } from './steer.ts';
import { chime, desktopState, loadPrefs, nudgeFor, savePrefs, showDesktop, wanted, type NotifyPrefs } from './notify.ts';
import { githubPage, pullRequestPage, readTokens, repoName, settingsSaid, tab as tabSummary } from './roomData.ts';
import { appendOutput, endedLine, newShellState, recall, remember } from './shell.ts';
import { CHAT_ICON, TALK_ICON, approx, fileSize, icon, newChangesState, openCommits, previewShownAt, repoGoSaid, toolById, toolsFor, tokens, type ToolContext, type ToolId } from './tools.ts';
import { canFoldTalk, talkNews, talkShownFolded } from './talkFold.ts';
import { chooseTheme, onThemeChange, otherTheme, readChoice, themeButtonHtml, themeChoice, themeShown } from './theme.ts';
import { KEYS, readKept } from './kept.ts';
import { FIT, SIZE_KEY, parseSize, placeFrame, storedSize, type PreviewSize } from './previewSize.ts';
import { PICTURE_WAIT, newAsk, pictureName, pictureSaid, readPictureAnswer, type PictureAsk } from './previewPicture.ts';
import { pageLink } from './link.ts';
import { CLOUD_HOST, CLOUD_WAKING_YOURS, NO_HOST_YET, cloudChoiceHtml, cloudRefused, cloudComposerSaid, cloudHostEventSaid, cloudNow, cloudTag, hostNamed, isCloudSeat, repositoryRefused } from './cloud.ts';
import { CLOUD_APP_NEEDED, accessChoiceHtml, connectStripHtml, reachedShort, repoShown, type GitHubConnect } from './github.ts';
import { DIRECT } from '../fileKind.ts';

type Init = Extract<UiMessage, { type: 'local.init' }>;
type Status = 'connecting' | 'online' | 'offline';

const SEAT_COLORS = 6;
const LINK_LOST = `This page lost contact with the ${PRODUCT} app on your computer. Check that it is still running.`;
const UPDATING = `Updating ${PRODUCT}. This page carries on by itself in a few seconds.`;
/** What to say when the app on this computer is not answering: it is restarting as a newer build, or it is gone. */
const lostText = (): string => (state.updating ? UPDATING : LINK_LOST);

const app = document.getElementById('app')!;
/** What this page talks to: the app on this computer, or, served by the relay, a seat of its own in this browser. */
const link = pageLink();
/**
 * Whether this page is a seat in a browser, with nothing installed. It sends and reads and never runs a turn, so what
 * needs a computer of one's own is left out of it, and what it says about where messages run is said for it.
 */
const inBrowser = link.kind === 'browser';
/** One plain sentence for what a seat in a browser cannot do. */
const NEEDS_APP = 'That needs the app, on a computer of your own.';
const $ = <T extends HTMLElement>(selector: string) => app.querySelector<T>(selector);

const state = {
  init: null as Init | null,
  view: null as RoomView | null,
  me: null as string | null,
  status: 'connecting' as Status,
  pendingText: null as string | null,
  /** A one-off message for the person at this computer: an error, or why a message did not run. */
  note: null as string | null,
  linkLost: false,
  /** The build of the app this page was served by. Talking to another one means the page itself is out of date. */
  build: null as string | null,
  /** True from the moment the app says it is restarting as a newer build until this page is talking to it. */
  updating: false,
  mounted: 'none' as 'none' | 'home' | 'room',
  /** The preview of the room's project on this computer. */
  preview: { state: 'off' } as PreviewState,
  /** Goes up each time the person asks for the preview to be loaded again. */
  previewLoads: 0,
  /** The tools open beside the conversation, in the order they were opened. */
  bench: [] as ToolId[],
  /** The room the bench was set up for. A different room starts with its own. */
  benchRoom: null as string | null,
  /** How much each tool held when it was last looked at, to mark the ones with something new. */
  seen: {} as Partial<Record<ToolId, number>>,
  /** The visual the Visuals tool is showing, as "seq/index". Null for the newest. */
  visualPick: null as string | null,
  /** What the Changes tool has open and has read. */
  changes: newChangesState(),
  /** The commands run in the Terminal tool, and what they printed. */
  shell: newShellState(),
  /** The slash menu: which command is picked, and a draft the person closed the menu on. */
  slash: { pick: 0, closedOn: null as string | null },
  /** On a small screen, whether the room chat is showing in place of the conversation. On a large one it always shows. */
  chatTab: false,
  /** The newest chat message the person has had in front of them, for counting the ones they have not. */
  chatSeen: 0,
  /** Whether the tab is asking about starting the conversation afresh. */
  freshAsk: false,
  /**
   * The Settings tool: whether it is asking which repository to work in, why the last change did not go
   * through, and whether a change this person asked for has yet to be answered.
   */
  setup: { repoAsk: false, note: null as string | null, waiting: 0 },
  /**
   * A repository being connected through the Co-op Mode GitHub App from this page: the window opened for GitHub's sign-in,
   * what was asked, and how far it has got. Null when none is.
   */
  github: null as (GitHubConnect & { window: Window | null; asked: { repo: string; base?: string; image?: string; browser?: boolean } }) | null,
  /** How this person is told about the room while the page is in the background. Kept in their browser. */
  notify: loadPrefs(),
  /** True once the browser has refused to let this page show notifications. */
  notifyBlocked: false,
  /** How many things happened in the room since the person last looked at this page. */
  unseen: 0,
  /** On the start page: the rooms the person is being asked about forgetting. */
  forgetting: null as string | null,
  /** On the start page: the form last sent, so the answer to it is shown in it, and that answer. */
  lastForm: null as 'create' | 'join' | null,
  formNote: null as { form: 'create' | 'join'; message: string; password: boolean } | null,
  /** True while the page is asking whether to leave with a reply under way. */
  leaving: false,
  /** The newest event already drawn in the log, so older ones are not drawn again. */
  drawnSeq: -1,
  visualKey: '',
  /**
   * Pointing at something in the preview. `on` while the person is choosing; `from` is the frame's page
   * that last said it can be pointed at, so a frame showing something else is not asked.
   */
  point: { on: false, from: null as MessageEventSource | null, note: null as string | null },
  /** What the person has pointed at, to go with their next message, and what went with the one being sent. */
  pointed: [] as Pointed[],
  sentPointed: [] as Pointed[],
  /** Whether the left side, with the tools and the room chat, is folded down to a strip of icons. Each browser keeps its own. */
  folded: (() => {
    try {
      return readKept(localStorage, KEYS.folded) === '1';
    } catch {
      return false;
    }
  })(),
  /** Whether the conversation with Claude is folded down to a strip, to give the open tools its width. Each browser keeps its own. */
  talkFolded: (() => {
    try {
      return readKept(localStorage, KEYS.talkFolded) === '1';
    } catch {
      return false;
    }
  })(),
  /** Whether something has arrived in the conversation since it was folded. */
  talkNews: false,
  /** The commit the preview's frame was loaded at, while there is a frame. The frame is not loaded again when the project changes. */
  previewShown: undefined as string | null | undefined,
  /** Whether Settings is asking this person to confirm making the watch link, or cancelling it. */
  watchAsk: null as 'make' | 'cancel' | null,
  /**
   * The owner is being asked to confirm removing someone: who, and where it was asked, the people at the top of
   * the room or the list in Settings, so the question is put where the button was.
   */
  removeAsk: null as { id: string; from: 'top' | 'settings' } | null,
  /** Settings is asking the owner to confirm a new code, or handing the room to the member named. */
  accessAsk: null as { what: 'code' } | { what: 'owner'; id: string } | null,
  /** Files attached to the message being written. */
  files: [] as Chip[],
  /** The files of the message that is on its way, kept so they can be put back if it does not go through. */
  sentFiles: [] as Chip[],
  /** The waiting messages whose whole text this person opened in the line above the message box. */
  lineUpOpen: new Set<string>(),
  /** The size the preview's page is laid out at. Each browser keeps its own. */
  previewSize: (() => {
    try {
      return parseSize(readKept(localStorage, SIZE_KEY));
    } catch {
      return FIT;
    }
  })() as PreviewSize,
  /** The scale the preview's frame is drawn at, when it is drawn smaller than its page. */
  previewScale: null as number | null,
  /** A picture of the preview: the question put to its frame, and what was said about the last one. */
  picture: { ask: null as PictureAsk | null, timer: 0, size: FIT, note: null as string | null, trouble: false },
  /** This person's own waiting message, while they change its words: with when it was sent and the words it had then. */
  lineUpEdit: null as (LineUpEdit & { queuedAt: number; original: string }) | null,
  /** How this computer is signed in for hosting, as the app last said. Null where it cannot be signed in from here. */
  hostAuth: null as HostSignIn | null,
  /** The same for Codex, which hosts rooms on OpenAI. */
  codexHostAuth: null as HostSignIn | null,
};

/** One file in the composer. It has an id once this computer's app has taken it in. */
interface Chip {
  key: number;
  name: string;
  size: number;
  id: string | null;
}
let chipKeys = 0;

/** True while the room chat is following its newest message. */
let chatFollowing = true;
let liveFrame = 0;
/** The live reply's text as last drawn, so that a step beginning or ending does not redraw text that has not changed. */
let liveText = '';
let shellFrame = 0;

function send(cmd: UiCommand): void {
  // What was being written has gone, so the others no longer read that it is being written.
  if (cmd.type === 'ui.send' || cmd.type === 'ui.steer') typing.claude.stop();
  if (cmd.type === 'ui.chat') typing.chat.stop();
  link.send(cmd);
}

function connect(): void {
  link.connect({
    open: () => {
      state.linkLost = false;
      send({ type: 'ui.hello' });
    },
    message: onMessage,
    close: () => {
      state.linkLost = true;
      render();
      setTimeout(connect, 2000);
    },
  });
}

function onMessage(msg: UiMessage): void {
  foldNews(msg);
  switch (msg.type) {
    case 'local.preview':
      state.preview = { state: msg.state, address: msg.address, note: msg.note, rev: msg.rev, networkKey: msg.networkKey };
      // A preview that is not running has nothing to point at, or to take a picture of.
      if (msg.state !== 'on') {
        stopPointing();
        if (state.picture.ask) {
          state.note = 'The preview stopped before the picture was taken, so nothing was attached.';
          if (state.view) renderComposer();
        }
        pictureDone(null, false);
      }
      if (state.view) renderTools();
      return;
    case 'local.init':
      // The app behind this page is a newer build than the one that served it. Load the page that belongs to it.
      if (state.build !== null && state.build !== msg.build) return location.reload();
      state.build = msg.build;
      state.updating = false;
      state.init = msg;
      state.visualKey = msg.visualKey;
      state.preview = msg.preview;
      forgetLog();
      state.view = msg.room ? viewFromSnapshot(msg.room.snapshot) : null;
      state.me = msg.room?.memberId ?? null;
      state.status = msg.room?.status ?? 'connecting';
      state.pendingText = msg.room?.pendingText ?? null;
      state.hostAuth = msg.hostAuth ?? null;
      state.codexHostAuth = msg.codexHostAuth ?? null;
      if (msg.room) state.note = null;
      render();
      // A command may be running that this page has not heard of, as after the page was opened again.
      for (const run of state.shell.runs) {
        if (run.running && run.id !== msg.shell?.id) Object.assign(run, { running: false, ended: 'Ended while this page was not connected.' });
      }
      if (msg.shell && !state.shell.runs.some((r) => r.id === msg.shell!.id)) {
        state.shell.runs.push({ id: msg.shell.id, command: msg.shell.command, output: '', note: 'Running. What it printed before this page was opened is not shown.', running: true, ended: '', failed: false });
      }
      if (state.view) renderTools();
      return;
    case 'welcome':
      forgetLog();
      state.view = viewFromSnapshot(msg.room);
      state.me = msg.memberId;
      render();
      return;
    case 'local.update':
      if (state.init) state.init.update = msg.update;
      return renderUpdate();
    case 'local.restarting':
      state.updating = true;
      renderUpdate();
      if (state.view) renderComposer();
      return;
    case 'local.left':
      state.view = null;
      state.me = null;
      state.pendingText = null;
      state.note = null;
      state.github = null;
      render();
      return;
    case 'local.github': {
      // The page that connects a repository through GitHub, for the window this page opened, or why there is none.
      const connect = state.github;
      if (!connect) return;
      if (msg.url) {
        connect.url = msg.url;
        connect.error = null;
        if (msg.repo) connect.repo = msg.repo;
        if (connect.window && !connect.window.closed) {
          try {
            connect.window.location.href = msg.url;
          } catch {
            connect.opened = false;
          }
        } else connect.opened = false;
      } else {
        connect.error = msg.error ?? 'The relay gave no page to open.';
        try {
          connect.window?.close();
        } catch {
          /* gone already */
        }
        connect.window = null;
      }
      if (state.view) renderGitHub();
      return;
    }
    case 'local.shell': {
      let run = state.shell.runs.find((r) => r.id === msg.id);
      if (!run) {
        run = { id: msg.id, command: msg.phase === 'start' ? msg.command : '', output: '', note: '', running: true, ended: '', failed: false };
        state.shell.runs.push(run);
        if (state.shell.runs.length > 30) state.shell.runs.shift();
      }
      if (msg.phase === 'note') run.note = `${msg.text}…`;
      else if (msg.phase === 'out') {
        run.note = '';
        run.output = appendOutput(run.output, msg.text);
      } else if (msg.phase === 'end') {
        run.running = false;
        run.note = '';
        run.failed = msg.code !== 0;
        run.ended = endedLine(msg.code, msg.note, run.output);
      }
      // The Stop button and the "running" mark change when a command starts or ends. Output alone only needs drawing.
      if (msg.phase === 'start' || msg.phase === 'end') renderTools();
      else if (!shellFrame) shellFrame = requestAnimationFrame(drawShell);
      return;
    }
    case 'local.status':
      state.status = msg.status;
      renderComposer();
      return;
    case 'local.taken':
      // The room's host has this person's message and is running it.
      state.pendingText = null;
      state.sentFiles = [];
      renderHeader();
      return renderComposer();
    case 'host':
      if (!state.view) return;
      applyMessage(state.view, msg);
      renderHeader();
      renderTools();
      return renderComposer();
    case 'local.hostAuth':
      // Signing in for hosting moved on: started, finished, cancelled, or Claude Code said something new about it.
      if (msg.provider === 'openai') state.codexHostAuth = msg.hostAuth;
      else state.hostAuth = msg.hostAuth;
      if (state.view) renderTools();
      return;
    case 'local.pending': {
      state.pendingText = msg.text;
      state.note = null;
      if (msg.fresh || msg.pushed || msg.merge) {
        // Asked for with a button, not typed. Whatever is being written to Claude stays where it is.
        renderHeader();
        return renderComposer();
      }
      state.sentFiles = state.files;
      state.files = [];
      state.sentPointed = state.pointed;
      state.pointed = [];
      const draft = $<HTMLTextAreaElement>('#draft');
      if (draft) draft.value = '';
      renderFiles();
      renderHeader();
      renderComposer();
      return;
    }
    case 'local.dropped': {
      if (msg.steer) {
        // Words meant for the running turn that did not reach Claude. They go back in the box, and nothing else is touched.
        state.note = `Your words were not added to the turn. ${msg.reason}`;
        const draft = $<HTMLTextAreaElement>('#draft');
        if (draft && !draft.value) draft.value = msg.text;
        return renderComposer();
      }
      state.pendingText = null;
      if (msg.fresh || msg.pushed) {
        state.note = `${msg.sync ? "The room's branch was not caught up." : msg.pushed ? 'Your commits were not brought in.' : 'The conversation was not started afresh.'} ${msg.reason}`;
        return renderComposer();
      }
      if (msg.merge) {
        state.note = `Claude was not asked to merge. ${msg.reason}`;
        return renderComposer();
      }
      state.note = `Your message was not sent. ${msg.reason}`;
      const draft = $<HTMLTextAreaElement>('#draft');
      if (draft && !draft.value) draft.value = msg.text;
      if (!state.files.length) state.files = state.sentFiles;
      state.sentFiles = [];
      if (!state.pointed.length) state.pointed = state.sentPointed;
      state.sentPointed = [];
      renderFiles();
      renderComposer();
      return;
    }
    case 'local.error':
      if (!state.view && msg.form && msg.form === state.lastForm) {
        // The answer to the form just sent on the start page goes in that form, beside what it is about.
        state.formNote = { form: msg.form, message: msg.message, password: msg.field === 'password' };
        state.note = null;
        renderHome();
        if (msg.field === 'password') {
          const box = $<HTMLInputElement>('#relay-password');
          if (box) {
            box.value = '';
            box.focus();
          }
        }
        return;
      }
      if (state.view && state.setup.waiting && state.bench.includes('settings')) {
        // The answer to a change of settings this person just asked for. It is shown where they asked.
        settled();
        state.setup.note = msg.message;
        return redrawTool('settings');
      }
      state.note = msg.message;
      if (state.view) renderComposer();
      else render();
      return;
    case 'turn.delta':
    case 'turn.activity':
    case 'turn.progress':
      if (!state.view) return;
      applyMessage(state.view, msg);
      if (!liveFrame) liveFrame = requestAnimationFrame(updateLive);
      return;
    case 'event':
      if (!state.view) return;
      applyMessage(state.view, msg);
      tellAway(msg.event);
      if (msg.event.type === 'prompt' && msg.event.memberId === state.me) {
        state.pendingText = null;
        state.sentFiles = [];
      }
      if (msg.event.type === 'settings') {
        if (msg.event.memberId === state.me) settled();
        state.setup.note = null;
        if ('workspace' in msg.event.after) {
          // Another repository: the question is answered, and what was read of the old one's commits no longer applies.
          state.setup.repoAsk = false;
          state.changes = newChangesState();
          // The repository being connected through GitHub from here is: the strip has nothing more to say.
          if (state.github && sameGitHubRepo(appRepository(msg.event.after.workspace), githubRepoFrom(state.github.repo))) {
            state.github = null;
            renderGitHub();
          }
        }
      }
      if (msg.event.type === 'removed' || msg.event.type === 'owner' || msg.event.type === 'code') settleAccess(msg.event);
      if (msg.event.type === 'chat') {
        // Chat only touches its own pane, and the count on its tab when the pane is out of sight.
        renderChat();
        if (chatHidden()) renderTools();
        return;
      }
      renderHeader();
      renderLog();
      renderTools();
      renderChat();
      renderComposer();
      return;
    case 'members':
      if (!state.view) return;
      applyMessage(state.view, msg);
      renderHeader();
      renderLog();
      renderTools();
      renderChat();
      renderLineUp();
      return;
    case 'tasks':
      if (!state.view) return;
      applyMessage(state.view, msg);
      renderTools();
      return;
    case 'watch.state':
      if (!state.view) return;
      applyMessage(state.view, msg);
      // A question about a link that someone else has since made or cancelled no longer fits.
      if ((state.watchAsk === 'make') === (msg.key !== null)) state.watchAsk = null;
      renderHeader();
      renderTools();
      return;
    case 'turn.state':
      if (!state.view) return;
      applyMessage(state.view, msg);
      renderHeader();
      renderLog();
      // Whether a turn is running decides what the Settings tool offers.
      renderTools();
      renderChat();
      renderComposer();
      return;
    case 'turn.committed':
      if (state.view) applyMessage(state.view, msg);
      return;
    case 'typing':
      if (!state.view) return;
      applyMessage(state.view, msg);
      return renderWriting();
    case 'local.edit': {
      const edit = state.lineUpEdit;
      // A box that has closed already said what happened when it closed.
      if (!edit || edit.requestId !== msg.requestId) return;
      // Gone from the line: the box closes, and says why, as the line is drawn.
      if (msg.ok || !state.view?.queue.some((q) => q.requestId === msg.requestId)) return renderComposer();
      edit.saving = false;
      edit.note = msg.reason ?? 'The change was not made.';
      editFocus = `#${LINE_UP_DRAFT}`;
      return renderComposer();
    }
    case 'code':
      // The owner gave the room a new code. Only the people in the room are told it.
      if (!state.view) return;
      applyMessage(state.view, msg);
      renderTools();
      return;
    default:
      return;
  }
}

/* ---------- helpers ---------- */

const seat = (memberId: string): number => {
  const index = state.view?.members.findIndex((m) => m.id === memberId) ?? -1;
  return (index < 0 ? 0 : index) % SEAT_COLORS;
};
const nameOf = (memberId: string): string => (state.view ? memberName(state.view, memberId) : 'Someone');
const whose = (memberId: string): string => (memberId === state.me ? 'your' : `${nameOf(memberId)}'s`);
/** Whether this room's turns are run by a host that is some other computer than this one. */
const hostedElsewhere = (): boolean => !!state.view?.host && state.view.host.memberId !== state.me;
/** A tool's one line about itself, which names Claude, said of the one who answers in this room. */
const aboutTool = (about: string): string => about.replace(/\bClaude\b/g, ai());
/** What the room calls the one who answers: Claude, or Codex in a room on OpenAI. */
const ai = (): string => (state.view ? assistantName(state.view.settings) : 'Claude');
/** The provider of the room this page is in. */
const roomProvider = (): Provider => (state.view ? providerOf(state.view.settings) : 'claude');
/** What this computer has for the room's provider: Claude Code for a Claude room, Codex for one on OpenAI. */
const roomRunner = () => state.init!.runner.providers?.[roomProvider()] ?? state.init!.runner;
/** "the room's host, Boat" for everyone else, and "this computer, the room's host" for the person whose computer it is. */
const hostSaid = (hostId: string): string => (hostId === state.me ? "this computer, the room's host" : hostNamed(state.view ?? { queue: [] }, hostId, nameOf(hostId)));
const dollars = (n: number): string => `$${n.toFixed(2)}`;

/** "2 web searches, 3 pages read. " or nothing. Older replies have no counts. */
function webLine(u: TurnUsage): string {
  const parts: string[] = [];
  if (u.webSearches) parts.push(`${u.webSearches} web ${u.webSearches === 1 ? 'search' : 'searches'}`);
  if (u.webFetches) parts.push(`${u.webFetches} ${u.webFetches === 1 ? 'page' : 'pages'} read`);
  // Helpers are what make a turn cost more than its reply suggests, so the room is told when any were used.
  if (u.subagents) parts.push(`${u.subagents} ${u.subagents === 1 ? 'subagent' : 'subagents'}`);
  if (u.workflows) parts.push(`${u.workflows} ${u.workflows === 1 ? 'workflow' : 'workflows'}`);
  return parts.length ? `${parts.join(', ')}. ` : '';
}

/**
 * What a reply cost, after its tokens: Claude Code's own figure at API rates, the host's key, an estimate from OpenAI's
 * prices where Codex reported only tokens, or a ChatGPT plan, which reports no dollars.
 */
function paidSaid(u: TurnUsage, host: string | undefined): string {
  if (u.plan) return ', on a ChatGPT plan';
  if (u.costUsd === null) return '';
  // A room's machine in the cloud spends the key of whoever runs the relay, through its cloud service.
  const key = host && state.view && isCloudSeat(state.view, host) ? "the relay operator's key" : "the host's key";
  // An estimate is said as one, as on one's own account: "under $0.01" for a short turn, never "about $0.00".
  if (host) return u.estimated ? `, ${approx(u.costUsd)} from ${key}, by OpenAI's prices` : `, ${dollars(u.costUsd)} from ${key}`;
  return u.estimated ? `, ${approx(u.costUsd)} by OpenAI's prices` : `, ${approx(u.costUsd)} at API rates`;
}

/** ", with subagents" for the lines that say what a message in this room runs with. Nothing when Claude works alone. */
const helpersSaid = (settings: Pick<RoomSettings, 'agents'>): string => (agentLevel(settings) === 'workflows' ? ', subagents and workflows' : agentLevel(settings) === 'subagents' ? ', subagents' : '');
/** A link to the commit on GitHub, when the room's repository is there. */
function commitLink(repo: string, rev: string): string {
  const short = rev.slice(0, 7);
  const page = githubPage(repo);
  return page ? `commit <a href="${page}/commit/${rev}" target="_blank" rel="noopener noreferrer">${short}</a>` : `commit ${short}`;
}

const clock = (ts: number): string => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** "Hunter", "Hunter and Dana", "Hunter, Dana and Sam". */
function listed(names: string[]): string {
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** "today", "3 days ago", or the date once it is a while back. */
function ago(ts: number): string {
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((day(Date.now()) - day(ts)) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  return `on ${new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

/** Sets an element's content, unless it already has it. A frame or a focused button is then left alone. */
const painted = new WeakMap<Element, string>();
function paint(el: Element | null, html: string): void {
  if (!el || painted.get(el) === html) return;
  painted.set(el, html);
  // Whatever the person is typing in this part of the page survives its being drawn again, cursor included.
  type Field = HTMLInputElement | HTMLTextAreaElement;
  const fields = [...el.querySelectorAll<Field>('input[id]:not([type=checkbox]):not([type=file]), textarea[id]')].map((f) => ({ id: f.id, value: f.value }));
  const active = document.activeElement as Field | null;
  const typing = active && active.id && el.contains(active) && 'selectionStart' in active ? { id: active.id, start: active.selectionStart, end: active.selectionEnd } : null;
  // So does a box the person ticked in a form they have not sent yet, and a section they opened. A box that shows
  // one of the room's settings is not theirs to keep: it shows what the room has.
  const ticks = [...el.querySelectorAll<HTMLInputElement>('input[type=checkbox][id]:not([data-setting]):not([data-own]), input[type=radio][id]:not([data-setting]):not([data-own])')].map((f) => ({ id: f.id, checked: f.checked }));
  const opened = [...el.querySelectorAll<HTMLDetailsElement>('details[id][open]')].map((d) => d.id);
  el.innerHTML = html;
  for (const { id, value } of fields) {
    const field = el.querySelector<Field>(`#${CSS.escape(id)}`);
    if (field) field.value = value;
  }
  for (const { id, checked } of ticks) {
    const box = el.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`);
    if (box) box.checked = checked;
  }
  for (const id of opened) el.querySelector<HTMLDetailsElement>(`#${CSS.escape(id)}`)?.setAttribute('open', '');
  if (typing) {
    const field = el.querySelector<Field>(`#${CSS.escape(typing.id)}`);
    field?.focus();
    try {
      field?.setSelectionRange(typing.start, typing.end);
    } catch {
      // Some kinds of box have no cursor position to put back.
    }
  }
}

const narrow = (): boolean => matchMedia('(max-width: 900px)').matches;

/* ---------- the start page ---------- */

/**
 * What the start page says about this page under the name: how the app's Claude Code and Codex are set up, or, for a
 * seat in a browser, that nothing is installed and what the browser keeps.
 */
function youHtml(init: Init): string {
  if (inBrowser) {
    return init.browser?.storage === false
      ? '<p class="runner bad">This browser keeps nothing for this page, so if you close it or load it again, you come back to a room as someone new.</p>'
      : '<p class="runner ok">Nothing to install. This browser keeps your seat in each room you join, so you come back as the same person. If its saved data is cleared, or you use another browser, you join again as someone new.</p>';
  }
  return runnersHtml(init);
}

function mountHome(): void {
  const init = state.init!;
  app.innerHTML = `
    <div class="home">
      <header class="home-top">
        <div class="masthead">
          <h1>${lockupHtml('felt', 'home-logo', 56, 38)}</h1>
          <p class="lede">${
            inBrowser
              ? "Everyone in a room shares one conversation, with Claude or with OpenAI's Codex. From this browser you need nothing installed: your messages run on the room's host, which pays for them with its API key."
              : "Everyone in a room shares one conversation, with Claude or with OpenAI's Codex. Each message runs on its sender's own Claude Code or Codex, so each person pays for what they send."
          }</p>
        </div>
        <div class="you">
          <label class="field">Your name
            <input id="name" maxlength="40" autocomplete="nickname" value="${esc(init.name)}" />
          </label>
          ${youHtml(init)}
        </div>
      </header>
      <div id="home-update"></div>
      <p class="note" id="home-note" role="alert"></p>
      <section class="rooms" id="rooms" aria-label="Your rooms"></section>
      <div class="desk"${inBrowser && init.invited ? ' data-invited' : ''}>
        <form id="create" class="slip">
          <h2>New room</h2>
          <p class="slip-lede">${
            inBrowser
              ? 'You get a code to pass to the others. Every message in the room uses the model and effort you pick here. Anyone in the room can change these later, under Settings.'
              : 'You get a code to pass to the others. Every message in the room, yours and theirs, uses the model and effort you pick here. Anyone in the room can change these later, under Settings.'
          }</p>
          <fieldset class="provider-pick" id="provider-pick">
            <legend>Runs on</legend>
            <div class="provider-choices">
              ${providerChoice('claude', init)}
              ${providerChoice('openai', init)}
            </div>
            <p class="hint">${
              inBrowser
                ? 'This is kept for the life of the room. From a browser you need neither program: the room\'s host runs every message.'
                : 'This is kept for the life of the room. Everyone who sends a message needs the program it runs on, unless the room has a host.'
            }</p>
          </fieldset>
          <div class="columns">
            <div class="column">
              <h3>The conversation</h3>
              <div class="pair">
                <label class="field">Model
                  <select id="model">${modelOptions('claude', defaultSettings('claude').model)}</select>
                </label>
                <label class="field">Effort
                  <select id="effort">${effortOptions('claude', defaultSettings('claude').model, defaultSettings('claude').effort)}</select>
                </label>
              </div>
              <label class="check"><input type="checkbox" id="web"${defaultSettings('claude').web ? ' checked' : ''} /> <span>Let <span class="ai-name">Claude</span> search and read the web</span></label>
            </div>
            <div class="column" id="repo-column-off" hidden>
              <h3>A shared repository</h3>
              <p class="hint" id="repo-why"></p>
            </div>
            <div class="column" id="repo-column">
              <h3>A shared repository <span class="optional">optional</span></h3>
              <label class="field">Repository address
                <input id="repo" placeholder="https://github.com/you/project" autocomplete="off" spellcheck="false" />
              </label>
              <div id="create-access"></div>
              <p class="hint" id="repo-hint">${repoHintSaid(false, false)}</p>
              ${inBrowser || init.runner.workspace.ready ? '' : `<p class="hint trouble">This computer cannot run such a room yet. ${esc(init.runner.workspace.problems.join(' '))}</p>`}
              <label class="check"><input type="checkbox" id="browser" /> Give Claude a browser for testing the project</label>
              <p class="hint" id="browser-hint">${browserHintSaid(false)}</p>
              <details class="more">
                <summary>Branch and container image</summary>
                <label class="field">Start from branch <span class="optional">optional</span>
                  <input id="base" placeholder="the default branch" autocomplete="off" spellcheck="false" />
                </label>
                <label class="field">Container image <span class="optional">optional</span>
                  <input id="image" placeholder="${DEFAULT_IMAGE}" autocomplete="off" spellcheck="false" />
                </label>
              </details>
            </div>
          </div>
          <div id="create-cloud"></div>
          <div id="create-lock"></div>
          <p class="slip-note" id="create-note" role="alert"></p>
          <button class="primary">Start a room</button>
        </form>
        <form id="join" class="slip">
          <h2>Someone gave you a code</h2>
          ${init.invited ? '<p class="slip-lede">You were invited to this room. Enter your name at the top, then join.</p>' : ''}
          <label class="field">Room code
            <input id="code" placeholder="k7m2-x9qd-4hwn" autocomplete="off" spellcheck="false" />
          </label>
          <p class="slip-note" id="join-note" role="alert"></p>
          <button class="primary">Join room</button>
        </form>
      </div>
      <p class="relay">Relay: ${esc(init.relayUrl)}</p>
    </div>`;
  state.mounted = 'home';
  // Started for a room someone was invited to: the code is filled in, and all that is missing is a name.
  if (init.invited) {
    $<HTMLInputElement>('#code')!.value = init.invited;
    $<HTMLInputElement>('#name')?.focus();
  }

  $<HTMLFormElement>('#create')!.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = yourName();
    if (!name) return;
    state.note = null;
    state.lastForm = 'create';
    state.formNote = null;
    const box = $<HTMLInputElement>('#relay-password');
    if (box && !box.value) {
      state.formNote = { form: 'create', message: "Enter this relay's password. Whoever runs the relay can tell you what it is.", password: true };
      renderHome();
      box.focus();
      return;
    }
    const provider = pickedProvider();
    const cloud = cloudPicked();
    // Through the GitHub App, the room is made first, and the repository connected once it is, from GitHub's sign-in in
    // a window of its own. The window is opened now, while the person's click still allows it.
    const typed = $<HTMLInputElement>('#repo')!.value.trim();
    const throughApp = !repositoryRefused(provider, cloud, appOffered()) && accessPicked() === 'app' && typed !== '';
    if (throughApp && !githubRepoFrom(typed)) {
      state.formNote = { form: 'create', message: APP_NEEDS_GITHUB, password: false };
      renderHome();
      return $<HTMLInputElement>('#repo')?.focus();
    }
    const browser = $<HTMLInputElement>('#browser')!.checked;
    const connect = throughApp ? { repo: typed, base: $<HTMLInputElement>('#base')!.value.trim(), image: $<HTMLInputElement>('#image')!.value.trim(), browser } : null;
    renderHome();
    if (connect) openGitHub(connect);
    send({
      type: 'ui.create',
      name,
      ...(provider === 'openai' ? { provider } : {}),
      model: $<HTMLSelectElement>('#model')!.value,
      effort: $<HTMLSelectElement>('#effort')!.value,
      web: $<HTMLInputElement>('#web')!.checked,
      // A room on OpenAI, or hosted in the cloud without the GitHub App, has no shared repository, so whatever was typed
      // for one is not sent. It stays in its box, for if the choice changes back. One through the app is connected once
      // the room is made, in the window opened for GitHub.
      repo: repositoryRefused(provider, cloud, appOffered()) || connect ? '' : $<HTMLInputElement>('#repo')!.value.trim(),
      ...(connect ? { connect } : {}),
      base: $<HTMLInputElement>('#base')!.value.trim(),
      image: $<HTMLInputElement>('#image')!.value.trim(),
      browser: $<HTMLInputElement>('#browser')!.checked,
      ...(box ? { password: box.value } : {}),
      ...(cloud ? { cloud: true } : {}),
    });
  });
  // Picking what the room runs on changes what it can be: the models and efforts offered, whether it can be hosted in the
  // cloud, and whether it can have a repository.
  $('#provider-pick')!.addEventListener('change', () => {
    const provider = pickedProvider();
    const start = defaultSettings(provider);
    $<HTMLSelectElement>('#model')!.innerHTML = modelOptions(provider, start.model);
    $<HTMLSelectElement>('#effort')!.innerHTML = effortOptions(provider, start.model, start.effort);
    for (const name of document.querySelectorAll('#create .ai-name')) name.textContent = PROVIDER_NAMES[provider].assistant;
    fitCreate();
  });
  // Hosting it in the cloud, or not, decides whether it can have a repository, and how it is reached. The choice is drawn
  // again when the relay's cloud service comes or goes, so it is listened to on the part of the form that holds it.
  $('#create-cloud')!.addEventListener('change', fitRepository);
  // So does how it is reached, for what the part says everyone needs.
  $('#create-access')!.addEventListener('change', fitRepository);
  // A model takes only some efforts. Changing it keeps the effort where the new model takes it, and the nearest one below where not.
  $<HTMLSelectElement>('#model')!.addEventListener('change', () => {
    const provider = pickedProvider();
    const effort = $<HTMLSelectElement>('#effort')!;
    effort.innerHTML = effortOptions(provider, $<HTMLSelectElement>('#model')!.value, effort.value as RoomSettings['effort']);
  });
  $<HTMLFormElement>('#join')!.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = yourName();
    if (!name) return;
    const code = $<HTMLInputElement>('#code')!.value.trim();
    state.lastForm = 'join';
    if (!code) {
      state.formNote = { form: 'join', message: 'Enter the room code you were given.', password: false };
      renderHome();
      return;
    }
    state.note = null;
    state.formNote = null;
    renderHome();
    send({ type: 'ui.join', code, name });
  });
}

/** The name in the box on the start page. Asks for one, and returns nothing, when the box is empty. */
function yourName(): string {
  const box = $<HTMLInputElement>('#name')!;
  const name = box.value.trim();
  if (!name) {
    state.note = 'Enter your name first.';
    renderHome();
    box.focus();
  }
  return name;
}

/** Fits the New room form to what is picked: the cloud to the provider, then the repository to both. */
function fitCreate(): void {
  fitCloudToProvider();
  fitRepository();
}

/**
 * A room on OpenAI cannot be hosted in the cloud yet. Picking OpenAI turns the cloud off on the start page and says why
 * under it; picking Claude again puts it back as it was. The relay refuses the two together in the same sentence.
 */
function fitCloudToProvider(): void {
  const box = $<HTMLInputElement>('#cloud');
  if (!box) return;
  const why = cloudRefused(pickedProvider());
  const other = $<HTMLInputElement>('#cloud-not');
  if (why && !box.disabled) {
    box.dataset.was = String(box.checked);
    box.checked = false;
    box.disabled = true;
    // In a browser the other choice, a room that waits for a host, is what is left.
    if (other) other.checked = true;
  } else if (!why && box.disabled) {
    box.disabled = false;
    box.checked = box.dataset.was === 'true';
  }
  const note = $('#cloud-why');
  if (note) {
    note.textContent = why ?? '';
    note.hidden = !why;
  }
}

/**
 * A room on OpenAI cannot have a shared repository yet, and nor can one hosted in the cloud. Picking either hides the
 * repository part of the start page and says why in its place; picking Claude and a host again puts it back, with
 * whatever was typed in it, which is never sent while it is hidden. The relay refuses each in the same sentence.
 */
function fitRepository(): void {
  const cloud = cloudPicked();
  const why = repositoryRefused(pickedProvider(), cloud, appOffered());
  const on = $('#repo-column');
  const off = $('#repo-column-off');
  if (!on || !off) return;
  on.hidden = why !== null;
  off.hidden = why === null;
  $('#repo-why')!.textContent = why ?? '';
  // A room hosted in the cloud reaches a repository only through the GitHub App: the other way is offered off, and the
  // choice the person made goes back as it was when the cloud is unpicked.
  const own = $<HTMLInputElement>('#access-own');
  const viaApp = $<HTMLInputElement>('#access-app');
  const note = $('#access-why');
  if (!own || !viaApp) return;
  if (cloud && !own.disabled) {
    own.dataset.was = String(own.checked);
    own.disabled = true;
    viaApp.checked = true;
  } else if (!cloud && own.disabled) {
    own.disabled = false;
    if (own.dataset.was === 'true') own.checked = true;
  }
  if (note) {
    note.textContent = cloud ? CLOUD_APP_NEEDED : '';
    note.hidden = !cloud;
  }
  const hint = $('#repo-hint');
  if (hint) hint.textContent = repoHintSaid(cloud, accessPicked() === 'app');
  const browserHint = $('#browser-hint');
  if (browserHint) browserHint.textContent = browserHintSaid(cloud);
}

/** What the repository part of the start page says a room with one needs, by where its messages run and how it reaches it. */
function repoHintSaid(cloud: boolean, app: boolean): string {
  const does = "Claude can then read, edit and run the project's files";
  const commit = 'and each turn ends as a commit on a branch made for this room.';
  if (cloud) return `${does} on the room's machine in the cloud, ${commit} Nobody needs anything installed, or access of their own to the repository.`;
  if (inBrowser) {
    return app
      ? `${does} on the room's host, ${commit} The host needs Docker and git, and so does anyone who runs messages on their own computer; through the app, none of them needs permission of their own to push.`
      : `${does} on the room's host, ${commit} The host needs Docker, git, and permission to push to the repository, and so does anyone who runs messages on their own computer.`;
  }
  return app
    ? `${does}, ${commit} Everyone in the room needs Docker and git; through the app, nobody needs permission of their own to push.`
    : `${does}, ${commit} Everyone in the room needs Docker, git, and permission to push to the repository.`;
}

/** What giving Claude a browser costs, and where. */
const browserHintSaid = (cloud: boolean): string =>
  `Claude can then open the project, click through it and show you screenshots. It is a download of about 2 GB, once on ${cloud ? "the room's machine in the cloud" : inBrowser ? 'the host and on each computer that runs messages' : "each person's computer"}.`;

/** Whether the relay says a room's repository can go through the GitHub App now. */
const appOffered = (): boolean => Boolean(state.init?.relayGitHub);

/** How the start page asks for the new room's repository to be reached: with everyone's own access, or through the app. */
const accessPicked = (): 'own' | 'app' => ($<HTMLInputElement>('#access-app')?.checked ? 'app' : 'own');

/**
 * Starts connecting a repository through the GitHub App: a window is opened at once, while the person's click allows
 * it, and goes to the cloud service's page for it when the relay has given one (local.github). Where the browser does
 * not let the page open it, the strip at the top of the room offers a link instead.
 */
function openGitHub(asked: { repo: string; base?: string; image?: string; browser?: boolean }): void {
  let opened: Window | null = null;
  try {
    opened = window.open('', 'co-op-mode-github');
  } catch {
    opened = null;
  }
  if (opened) {
    // The window is this page's until it goes to GitHub, and has no way back to it after.
    try {
      opened.opener = null;
      opened.document.title = 'Connecting through GitHub';
      opened.document.body.textContent = `Opening GitHub to connect ${repoShown(asked.repo)}…`;
    } catch {
      /* already somewhere else */
    }
  }
  state.github = { repo: repoShown(asked.repo), url: null, error: null, opened: opened !== null, window: opened, asked };
  if (state.view) renderGitHub();
}

/** The strip at the top of the room while a repository is being connected through GitHub from this page. */
function renderGitHub(): void {
  const strip = $('#github-strip');
  if (!strip) return;
  paint(strip, state.github ? connectStripHtml(state.github) : '');
}

/** The provider picked on the start page. */
const pickedProvider = (): Provider => ($<HTMLInputElement>('#provider-openai')?.checked ? 'openai' : 'claude');

/** Whether the start page asks for the new room to be hosted in the cloud: the box ticked in the app, the choice picked in a browser. */
const cloudPicked = (): boolean => $<HTMLInputElement>('#cloud')?.checked === true;

/**
 * One choice of where a new room runs, with what this computer has for it. From a browser, which has nothing installed
 * and never runs a turn, it says what the room's host needs instead, and what anyone with the app may send on.
 */
function providerChoice(provider: Provider, init: Init): string {
  const names = PROVIDER_NAMES[provider];
  const plan = provider === 'openai' ? 'ChatGPT' : 'Claude';
  const info = inBrowser ? null : (init.runner.providers?.[provider] ?? (provider === 'claude' ? init.runner : null));
  const here = info ? `${info.ready ? 'Ready here' : 'Not ready here'}: ${info.summary}` : '';
  const needs = inBrowser
    ? `Messages run on the room's host, which needs the app and ${names.program}, signed in with an API key${provider === 'openai' ? ' from OpenAI' : ''}. Anyone with the app can also send from their own computer, on a ${plan} plan or a key.`
    : `Each person who sends a message needs ${names.program}, signed in. A ${plan} plan or an API key.`;
  return `<label class="provider-choice">
      <input type="radio" name="provider" id="provider-${provider}" value="${provider}"${provider === 'claude' ? ' checked' : ''} />
      <span class="provider-text"><strong>${names.label}</strong>, with ${names.program}
        <span class="hint">${needs}</span>
        ${here ? `<span class="hint provider-here${info!.ready ? '' : ' trouble'}">${esc(here)}</span>` : ''}
      </span>
    </label>`;
}

/** The models a room on this provider can pick from, as options. */
function modelOptions(provider: Provider, chosen: string): string {
  const models = modelsFor(provider);
  const all = models.some((m) => m.id === chosen) ? models : [...models, { id: chosen, label: chosen }];
  return all.map((m) => `<option value="${esc(m.id)}"${m.id === chosen ? ' selected' : ''}>${esc(m.label)}</option>`).join('');
}

/** The efforts a model takes, as options, with the nearest one it takes to `chosen` picked. */
function effortOptions(provider: Provider, model: string, chosen: RoomSettings['effort']): string {
  const efforts = effortsFor(provider, model);
  const list = efforts.length ? efforts : (['low', 'medium', 'high', 'xhigh', 'max'] as const);
  const rank = (e: string) => ['low', 'medium', 'high', 'xhigh', 'max'].indexOf(e);
  const pick = list.includes(chosen) ? chosen : ([...list].reverse().find((e) => rank(e) <= rank(chosen)) ?? list[0]!);
  return list.map((e) => `<option value="${e}"${e === pick ? ' selected' : ''}>${e}</option>`).join('');
}

/** What this computer has for each provider, on the start page: Claude Code, and Codex where this app knows of it. */
function runnersHtml(init: Init): string {
  const each = init.runner.providers ? (['claude', 'openai'] as const).flatMap((p) => (init.runner.providers?.[p] ? [init.runner.providers[p]!] : [])) : [init.runner];
  return each
    .map((info) => `<p class="runner ${info.ready ? 'ok' : 'bad'}">${esc(info.summary)}</p>${info.problems.map((p) => `<p class="problem">${esc(p)}</p>`).join('')}`)
    .join('');
}

/**
 * The relay's password, in the form that makes a room: a box for it when the relay asks for one and none is
 * saved here, or a line saying one is saved, with a way to forget it. The password itself is never on the page.
 */
function lockHtml(asked: Init['relayPassword'], note: string): string {
  if (asked === 'saved') {
    return `<p class="hint relay-lock">This relay's password is saved on this computer, so you are not asked for it again.
      <button type="button" class="quiet" data-action="forget-password">Forget the password</button></p>`;
  }
  if (asked !== 'needed') return note ? `<div class="relay-lock"><p class="slip-note" role="alert">${esc(note)}</p></div>` : '';
  return `<div class="relay-lock">
      <label class="field">Relay password
        <input id="relay-password" type="password" autocomplete="current-password" spellcheck="false" />
      </label>
      <p class="hint">${
        inBrowser
          ? 'Whoever runs this relay set a password for making rooms. This browser does not keep it, so it is asked for each time you make a room here. Joining a room needs only its code.'
          : 'Whoever runs this relay set a password for making rooms. It is kept on this computer after the first time. Joining a room needs only its code.'
      }</p>
      ${note ? `<p class="slip-note" role="alert">${esc(note)}</p>` : ''}
    </div>`;
}

/** One room on the start page, as a card to pick up. */
function roomCard(room: KnownRoom): string {
  const others = room.people.length ? listed(room.people) : '';
  const title = room.repo ? repoName(room.repo) : others ? `Chat with ${others}` : 'Chat, just you so far';
  const asking = state.forgetting === room.id;
  return `<li class="room-card">
    <button type="button" class="room-open" data-action="rejoin" data-code="${esc(room.id)}">
      <span class="room-title">${esc(title)}</span>
      <span class="room-code">${esc(room.code)}</span>
      ${room.repo ? `<span class="room-line">${others ? `With ${esc(others)}` : 'Just you so far'}</span>` : ''}
      <span class="room-line">Last here ${room.lastUsed === null ? 'a while ago' : ago(room.lastUsed)}${room.model ? `, <span class="together">${room.provider === 'openai' ? 'OpenAI ' : ''}${esc(modelLabel(room.model))}</span>` : ''}</span>
    </button>
    ${
      asking
        ? `<p class="room-ask">Forget this room? You would come back to it as a new person.
            <button type="button" class="quiet" data-action="forget-now" data-codes="${esc(room.id)}">Forget it</button>
            <button type="button" class="quiet" data-action="forget-not">Keep it</button></p>`
        : `<button type="button" class="room-forget" data-action="forget" data-codes="${esc(room.id)}" title="Take this room off the list. The room itself stays as it is.">Forget</button>`
    }
  </li>`;
}

function renderHome(): void {
  const init = state.init!;
  const note = $('#home-note');
  if (note) note.textContent = state.linkLost ? lostText() : (state.note ?? '');
  renderUpdate();
  const formNote = state.formNote;
  const said = (form: 'create' | 'join', password: boolean): string => (formNote?.form === form && formNote.password === password ? formNote.message : '');
  paint($('#create-lock'), lockHtml(init.relayPassword, said('create', true)));
  // The choice is drawn only when the relay can host a room in the cloud, and left alone while it can, so a tick stays.
  // In a browser, where nothing can host, a room made without it has no host to begin with, and the page says so.
  const cloudBox = $('#create-cloud');
  if (cloudBox && cloudBox.dataset.on !== String(init.relayCloud)) {
    cloudBox.dataset.on = String(init.relayCloud);
    paint(cloudBox, init.relayCloud ? cloudChoiceHtml(inBrowser) : inBrowser ? `<p class="hint">${esc(NO_HOST_YET)}</p>` : '');
    fitCreate();
  }
  // How the repository is reached is offered only where the relay's cloud service has the GitHub App.
  const accessBox = $('#create-access');
  const offered = String(Boolean(init.relayGitHub));
  if (accessBox && accessBox.dataset.on !== offered) {
    accessBox.dataset.on = offered;
    paint(accessBox, init.relayGitHub ? accessChoiceHtml('access', { app: false, cloud: false, browser: inBrowser }) : '');
    fitCreate();
  }
  const createNote = $('#create-note');
  if (createNote) createNote.textContent = said('create', false);
  const joinNote = $('#join-note');
  if (joinNote) joinNote.textContent = said('join', false);

  const kept = init.rooms.filter((r) => r.lastUsed !== null);
  const older = init.rooms.filter((r) => r.lastUsed === null);
  const rooms = $('#rooms');
  if (!rooms) return;
  rooms.hidden = !init.rooms.length;
  // Rooms are come back to and forgotten by their ids, and shown by their codes.
  const olderCodes = older.map((r) => r.id).join(' ');
  paint(
    rooms,
    !init.rooms.length
      ? ''
      : `<h2>Your rooms</h2>
        ${kept.length ? `<ul class="hand">${kept.map(roomCard).join('')}</ul>` : ''}
        ${
          older.length
            ? `<p class="older">${kept.length ? 'Joined before this list was kept:' : 'Rooms you joined before this list was kept. Some may no longer be on the relay.'}
                ${older.map((r) => `<button type="button" class="quiet code" data-action="rejoin" data-code="${esc(r.id)}">${esc(r.code)}</button>`).join(' ')}
                ${
                  state.forgetting === olderCodes
                    ? `<span class="room-ask">Forget all ${older.length}? <button type="button" class="quiet" data-action="forget-now" data-codes="${esc(olderCodes)}">Forget them</button>
                        <button type="button" class="quiet" data-action="forget-not">Keep them</button></span>`
                    : `<button type="button" class="quiet" data-action="forget" data-codes="${esc(olderCodes)}">Forget these</button>`
                }</p>`
            : ''
        }`,
  );
}

/**
 * The word that the relay has a newer build of the app, with the button that takes it. Nothing is fetched
 * until the button is pressed. Shown on the start page and at the top of a room.
 */
function updateHtml(): string {
  const update = state.init?.update;
  if (state.updating) return `<p class="update working" role="status">${UPDATING}</p>`;
  if (!update) return '';
  if (update.state === 'fetching') return '<p class="update working" role="status">Fetching the new build from your relay…</p>';
  // The app starts again to finish, which would cut a reply short.
  const busy = Boolean(state.view) && (state.view!.turn?.memberId === state.me || state.pendingText !== null);
  const failed = update.state === 'failed';
  return `<p class="update${failed ? ' failed' : ''}" role="status"><span>${
    failed ? `The update did not go through. ${esc(update.note ?? '')}` : `Your relay has a newer build of ${PRODUCT}.`
  }${state.view ? ' Updating restarts the app, and you come back to this room.' : ''}</span>
    <button type="button" class="quiet" data-action="update"${busy ? ' disabled title="Wait for your reply to finish first"' : ''}>${failed ? 'Try again' : 'Update and restart'}</button></p>`;
}

function renderUpdate(): void {
  paint($('#home-update'), updateHtml());
  if (state.view) renderHeader();
}

/* ---------- pictures, opened over the page ---------- */

/**
 * A picture in the conversation or on the Files shelf opens over the page, where it can be looked at and
 * put away again without losing the place. The dialog lives outside the app's own element, which is redrawn.
 */
const lightbox = document.createElement('dialog');
lightbox.className = 'lightbox';
lightbox.setAttribute('aria-label', 'Picture');
lightbox.innerHTML = `<figure>
    <img alt="" />
    <figcaption>
      <span class="lightbox-name"></span>
      <a class="quiet" data-lightbox="tab" target="_blank" rel="noopener noreferrer">Open in a tab</a>
      <a class="quiet" data-lightbox="save">Save</a>
      <button type="button" class="quiet" data-lightbox="close">Close</button>
    </figcaption>
  </figure>`;
document.body.append(lightbox);

function showPicture(src: string, name: string): void {
  const img = lightbox.querySelector('img')!;
  img.src = src;
  img.alt = name;
  lightbox.querySelector('.lightbox-name')!.textContent = name;
  lightbox.querySelector<HTMLAnchorElement>('[data-lightbox="tab"]')!.href = src;
  const save = lightbox.querySelector<HTMLAnchorElement>('[data-lightbox="save"]')!;
  save.href = src;
  save.download = name;
  if (!lightbox.open) lightbox.showModal();
}
lightbox.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  // A click on the dark around the picture puts it away, and so does Close. Esc does by itself.
  if (target === lightbox || target.closest('[data-lightbox="close"]')) lightbox.close();
});
document.addEventListener('click', (e) => {
  const thumb = (e.target as HTMLElement).closest?.<HTMLAnchorElement>('a.thumb');
  // With a key held, or the middle button, the browser's own way of opening a link is what was asked for.
  if (!thumb || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  showPicture(thumb.href, thumb.title || thumb.querySelector('img')?.alt || 'Picture');
});

/* ---------- the room ---------- */

function mountRoom(): void {
  app.innerHTML = `
    <div class="room" id="room">
      <div class="side">
        <nav class="rail" id="rail" aria-label="Room and tools"></nav>
        <section class="chat" id="chat" aria-label="Room chat">
          <header class="chat-top"><h2>Room chat</h2><span>people only</span></header>
          <div class="chat-log" id="chat-log" role="log" aria-live="polite" aria-label="What people said to each other"></div>
          <p class="typing-sign" id="chat-writing"></p>
          <form class="chat-entry" id="chat-form">
            <label for="chat-draft">To the room. ${ai()} is not called.</label>
            <textarea id="chat-draft" rows="1" maxlength="${LIMITS.chatChars}" placeholder="Message the room"></textarea>
            <button class="quiet">Send to the room</button>
          </form>
        </section>
      </div>
      <header class="top" id="top"></header>
      <div class="spread">
        <main class="sheet">
          <div class="talk-fold" id="talk-fold"></div>
          <div id="github-strip"></div>
          <div class="log" id="log" role="log" aria-live="polite" aria-label="Conversation"></div>
          <form class="composer" id="composer">
            <p class="typing-sign" id="writing"></p>
            <div class="line-up-box" id="line-up"></div>
            <p class="status" id="status"></p>
            <ul class="files" id="files" aria-label="Attached files"></ul>
            <div class="entry">
              <ul class="slash" id="slash" role="listbox" aria-label="Commands" hidden></ul>
              <label class="sr" for="draft">Message</label>
              <textarea id="draft" rows="2" placeholder="Ask ${ai()}, or type / for commands" aria-controls="slash" aria-expanded="false"></textarea>
              <div class="buttons">
                <div class="buttons-row">
                  <button type="button" class="attach" data-action="attach">Attach files</button>
                  <button type="button" class="attach" id="compact" data-action="compact" hidden>Compact</button>
                </div>
                <button type="button" class="steer-send" id="steer" data-action="steer" hidden title="Adds what you wrote to your turn that is running. ${ai()} reads it after the step it is on.">Send as steer</button>
                <button class="primary" id="send">Send to ${ai()}</button>
              </div>
            </div>
            <input type="file" id="picker" multiple hidden />
          </form>
        </main>
        <aside class="bench" aria-label="Open tools">
          <p class="clear" id="clear">The table is clear. Pick a tool on the left and it is laid out here, beside the conversation.</p>
          <div class="cards" id="cards"></div>
        </aside>
      </div>
    </div>`;
  state.mounted = 'room';

  const draft = $<HTMLTextAreaElement>('#draft')!;
  const submit = () => {
    const command = slashFound();
    if (command) return runCommand(command[state.slash.pick]!.name);
    // "/steer" and words: the same as the Send as steer button. Enter on anything else never steers.
    const steering = steerDraft(draft.value);
    if (steering !== null) return steerNow(steering);
    const text = draft.value.trim();
    if ((!text && !state.files.length && !state.pointed.length) || $<HTMLButtonElement>('#send')!.disabled) return;
    if (state.files.some((f) => !f.id)) {
      state.note = 'Wait for the files to finish attaching.';
      renderComposer();
      return;
    }
    state.note = null;
    send({ type: 'ui.send', text, attachments: state.files.map((f) => f.id!), ...(state.pointed.length ? { pointed: state.pointed } : {}) });
  };
  const picker = $<HTMLInputElement>('#picker')!;
  picker.addEventListener('change', () => {
    void attach([...(picker.files ?? [])]);
    picker.value = '';
  });
  const log = $('#log')!;
  log.addEventListener('scroll', () => {
    // A log that is not on screen, as when a tool covers it on a phone, has nothing to say about where the reader is.
    if (log.clientHeight) following = nearBottom(log);
  });
  // Files can also be dropped anywhere on the sheet, or pasted into the message.
  const sheet = $('.sheet')!;
  sheet.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  });
  sheet.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    void attach([...e.dataTransfer.files]);
  });
  draft.addEventListener('paste', (e) => {
    if (!e.clipboardData?.files.length) return;
    e.preventDefault();
    void attach([...e.clipboardData.files]);
  });
  renderFiles();
  $<HTMLFormElement>('#composer')!.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  draft.addEventListener('input', () => {
    state.slash.pick = 0;
    renderSlash();
  });
  draft.addEventListener('focus', renderSlash);
  draft.addEventListener('blur', renderSlash);
  // Picking a command with the mouse must not take the cursor out of the message box first.
  $('#slash')!.addEventListener('mousedown', (e) => e.preventDefault());
  draft.addEventListener('keydown', (e) => {
    const found = slashFound();
    if (found && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      state.slash.pick = (state.slash.pick + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length;
      renderSlash();
    } else if (found && e.key === 'Escape') {
      e.preventDefault();
      state.slash.closedOn = draft.value;
      renderSlash();
    } else if (found && e.key === 'Tab') {
      e.preventDefault();
      runCommand(found[state.slash.pick]!.name);
    } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
  // The room chat: Enter sends, Shift and Enter starts a new line.
  const chatDraft = $<HTMLTextAreaElement>('#chat-draft')!;
  const chatLog = $('#chat-log')!;
  const sendChat = () => {
    const text = chatDraft.value.trim();
    if (!text) return;
    send({ type: 'ui.chat', text });
    chatDraft.value = '';
    chatFollowing = true;
  };
  $<HTMLFormElement>('#chat-form')!.addEventListener('submit', (e) => {
    e.preventDefault();
    sendChat();
  });
  chatDraft.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    sendChat();
  });
  chatLog.addEventListener('scroll', () => {
    if (chatLog.clientHeight) chatFollowing = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 60;
  });
  chatFollowing = true;
  if (!narrow()) draft.focus();
}

function renderHeader(): void {
  const view = state.view!;
  const settings = view.settings;
  const owner = view.ownerId === state.me;
  const note = (id: string): string => {
    const tags: string[] = [];
    if (id === state.me) tags.push('you');
    if (view.ownerId === id) tags.push('owner');
    // The room's machine in the cloud is its host; asleep, not away, is its usual state, and a message wakes it.
    const cloud = view.host?.cloud === true && view.host.memberId === id;
    if (view.host?.memberId === id) tags.push(cloud ? CLOUD_HOST : 'host');
    const fromBrowser = view.members.find((m) => m.id === id)?.browser === true;
    if (fromBrowser) tags.push('in a browser');
    const inLine = view.queue.findIndex((q) => q.memberId === id);
    if (view.turn?.memberId === id) tags.push('has the turn');
    // Without a host, a message sent from a browser does not go next: it waits for one.
    else if (inLine >= 0 && waitsForHost(view, id)) tags.push('waiting for a host');
    else if (inLine >= 0) tags.push(inLine === 0 ? 'goes next' : 'waiting');
    if (cloud) {
      const now = cloudTag(view);
      if (now) tags.push(now);
    } else if (!view.members.find((m) => m.id === id)?.online) tags.push('away');
    return tags.length ? ` <span class="tag">${tags.join(', ')}</span>` : '';
  };
  paint(
    $('#top'),
    `<button type="button" class="setup" data-action="settings" title="Every message in this room uses these, whoever sends it. Anyone here can change them.">${providerOf(settings) === 'openai' ? 'OpenAI ' : ''}${esc(modelLabel(settings.model))}, ${esc(settings.effort)} effort, ${settings.web ? 'web access' : 'no web access'}${helpersSaid(settings)}${
      settings.workspace ? `, working in ${esc(repoName(settings.workspace.repo))}${settings.workspace.image === BROWSER_IMAGE ? ' with a browser' : ''}${reachedShort(settings.workspace) ? `, ${reachedShort(settings.workspace)}` : ''}` : ''
    }</button>
    <ul class="seats">
      ${view.members
        .filter((m) => !m.gone)
        .map((m) =>
          // The owner can pick anyone else here to remove them. To everyone else a name is only a name.
          owner && m.id !== state.me
            ? `<li class="seat seat-${seat(m.id)}${m.online ? '' : ' away'}"><button type="button" class="seat-pick" data-action="remove-ask" data-member="${esc(m.id)}" data-from="top" title="Remove ${esc(m.name)} from the room" aria-expanded="${state.removeAsk?.id === m.id && state.removeAsk.from === 'top'}"><span class="chip" aria-hidden="true"></span>${esc(m.name)}</button>${note(m.id)}</li>`
            : `<li class="seat seat-${seat(m.id)}${m.online ? '' : ' away'}"><span class="chip" aria-hidden="true"></span>${esc(m.name)}${note(m.id)}</li>`,
        )
        .join('')}
      ${
        // People who watch have no seat. That the room can be watched, and by how many, is said where the seats are.
        view.watch?.key
          ? `<li class="watched"><button type="button" class="quiet" data-action="watching" title="This room has a watch link: whoever has it can read the room and cannot write in it. Open Settings to copy or cancel it.">${
              view.watch.watching ? `${view.watch.watching} watching` : 'Can be watched'
            }</button></li>`
          : ''
      }
    </ul>
    <div class="actions">
    ${themeButtonHtml(themeShown())}
    ${
      state.leaving
        ? `<span class="leaving">${leavingSaid()}
            <button type="button" class="quiet" data-action="leave-now">${inBrowser ? 'Leave' : 'Stop and leave'}</button>
            <button type="button" class="quiet" data-action="stay">Stay</button></span>`
        : '<button type="button" class="quiet" data-action="leave">Leave</button>'
    }
    </div>
    ${state.removeAsk?.from === 'top' && owner ? removeAskHtml(state.removeAsk.id) : ''}
    ${updateHtml()}`,
  );
}

/** What leaving does to this person's message that is waiting or running, said before they leave. */
function leavingSaid(): string {
  const view = state.view!;
  const running = view.turn?.memberId === state.me;
  // A message sent from a browser only ever runs on a host, so it needs nothing more from this page.
  if (inBrowser) {
    if (running) return `${ai()} is still replying to you, on the host. The reply carries on if you leave.`;
    return view.host ? 'Your message is with the host, and runs whether you stay or leave.' : 'Your message stays in line and waits for a host, whether you stay or leave.';
  }
  if (!running) return hostedElsewhere() ? 'Your message is with the host, and runs whether you stay or leave.' : 'Your message is waiting its turn. Leaving withdraws it.';
  return hostedElsewhere() ? `${ai()} is still replying to you, on the host. The reply carries on if you leave.` : `${ai()} is still replying to you. Leaving stops the reply.`;
}

/**
 * The question put to the owner before someone is removed: what it does, and whether to change the code too.
 * The code is changed unless the owner says otherwise, since with the old one the person could walk straight back in.
 */
function removeAskHtml(memberId: string): string {
  const member = state.view?.members.find((m) => m.id === memberId && !m.gone);
  if (!member) return '';
  const name = esc(member.name);
  return `<div class="remove-ask" role="group" aria-label="Remove ${name}">
    <p>Remove ${name} from the room? ${member.online ? 'Their page is closed and told who removed them. ' : ''}Their seat cannot be used again, and a message of theirs that is waiting or running is stopped. What they said stays in the conversation, under their name.</p>
    <label class="check"><input type="checkbox" id="remove-code" checked /> Also change the room's code, so that they cannot come back in with the one they have</label>
    <div class="set-buttons">
      <button type="button" class="primary" data-action="remove-go" data-member="${esc(member.id)}">Remove ${name}</button>
      <button type="button" class="quiet" data-action="remove-not">Keep them</button>
    </div>
  </div>`;
}

/** A question about who can come in no longer fits once the room has changed under it. */
function settleAccess(event: Extract<RoomEvent, { type: 'removed' | 'owner' | 'code' }>): void {
  if (event.type === 'removed' && state.removeAsk?.id === event.memberId) state.removeAsk = null;
  if (event.type === 'owner') {
    // Only the owner is asked these questions, and the owner has just changed.
    state.removeAsk = null;
    state.accessAsk = null;
  }
  if (event.type === 'code' && state.accessAsk?.what === 'code') state.accessAsk = null;
}

/* ---------- tools: the rail that lists them and the bench they are laid out on ---------- */

const benchKey = KEYS.bench;

/** The tools a room starts with: the ones left open last time, or just the tab. */
function benchFor(view: RoomView): ToolId[] {
  const has = new Set(toolsFor(view, inBrowser).map((t) => t.id));
  try {
    const saved = JSON.parse(readKept(localStorage, benchKey(view.id)) ?? 'null') as unknown;
    if (Array.isArray(saved)) return (saved as ToolId[]).filter((id) => has.has(id)).slice(-2);
  } catch {
    // The browser may keep nothing for this page. The default will do.
  }
  return narrow() ? [] : ['tab'];
}

function keepBench(): void {
  if (!state.view) return;
  try {
    localStorage.setItem(benchKey(state.view.id), JSON.stringify(state.bench));
  } catch {
    // Not being able to remember which tools were open loses nothing that matters.
  }
}

function toolContext(): ToolContext {
  return {
    view: state.view!,
    me: state.me,
    preview: state.preview,
    previewLoads: state.previewLoads,
    previewShown: state.previewShown,
    visualPick: state.visualPick,
    visualKey: state.visualKey,
    changes: state.changes,
    freshAsk: state.freshAsk,
    setup: { repoAsk: state.setup.repoAsk, note: state.setup.note },
    notify: { ...state.notify, blocked: state.notifyBlocked },
    theme: themeChoice(),
    point: { on: state.point.on, note: state.point.note },
    watch: { base: state.init?.inviteBase ?? null, ask: state.watchAsk },
    access: { ask: state.accessAsk, remove: state.removeAsk?.from === 'settings' ? state.removeAsk.id : null, removeAsk: removeAskHtml },
    workspaceProblem: inBrowser || state.init?.runner.workspace.ready ? null : (state.init?.runner.workspace.problems.join(' ') ?? null),
    shell: { running: state.shell.runs.some((r) => r.running), used: state.shell.runs.length > 0 },
    onThisComputer: !inBrowser && ['127.0.0.1', 'localhost'].includes(location.hostname),
    hosting: canHost(),
    hostAuth: roomProvider() === 'openai' ? state.codexHostAuth : state.hostAuth,
    now: roomNow(state.view!),
    previewAt: previewShownAt(state.preview, location.hostname),
    previewSize: { size: state.previewSize, scale: state.previewScale, narrow: narrow() },
    picture: { busy: state.picture.ask !== null, note: state.picture.note, trouble: state.picture.trouble },
    fileUrl,
    visualUrl: link.visualUrl,
    seat,
    browser: inBrowser,
    github: state.init?.relayGitHub ?? null,
  };
}

/**
 * Whether this computer could run every turn in the room, by how its Claude Code is signed in, and if not, why not.
 * Only for an app that cannot be signed in for hosting from this page, such as one with canned replies.
 */
function canHost(): { can: boolean; why: string | null } {
  const runner = state.init ? roomRunner() : undefined;
  if (!runner?.ready) return { can: false, why: `This computer cannot host: ${runner?.problems[0] ?? 'it cannot run turns yet.'}` };
  if (runner.paidBy === 'key' || runner.paidBy === 'nothing') return { can: true, why: null };
  if (roomProvider() === 'openai') {
    return runner.paidBy === 'plan'
      ? { can: false, why: 'This computer cannot host as it is: Codex here is signed in with a ChatGPT plan, which is for your own messages only.' }
      : { can: false, why: 'This computer cannot host: Codex did not say how it is signed in.' };
  }
  if (runner.paidBy === 'plan') {
    return { can: false, why: 'This computer cannot host as it is: Claude Code here is signed in with a Claude plan, which is for your own messages only. To host from here, start the app with --claude-config and a folder signed in with "claude auth login --console".' };
  }
  return { can: false, why: 'This computer cannot host: Claude Code did not say how it is signed in.' };
}

/** Lays a tool out on the bench. With two there already, or on a small screen with one, the oldest makes way. */
function showTool(id: ToolId): void {
  if (!state.view || !toolsFor(state.view, inBrowser).some((t) => t.id === id)) return;
  if (!state.bench.includes(id)) {
    state.bench.push(id);
    while (state.bench.length > (narrow() ? 1 : 2)) state.bench.shift();
  }
  // Asking for the preview is asking to see the project, so it is started if it is not running.
  if (id === 'preview' && (state.preview.state === 'off' || state.preview.state === 'failed')) send({ type: 'ui.preview', on: true });
  // Someone may have signed in or out for hosting from a terminal since the app last asked.
  if (id === 'settings' && state.hostAuth) send({ type: 'ui.hostAuth.status' });
  if (id === 'settings' && state.codexHostAuth && roomProvider() === 'openai') send({ type: 'ui.hostAuth.status', provider: 'openai' });
  keepBench();
  renderTools();
  // On a small screen the tools are a strip that scrolls sideways. Keep the one just opened in sight.
  if (narrow()) $('.tool.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function closeTools(ids: ToolId[]): void {
  state.bench = state.bench.filter((id) => !ids.includes(id));
  keepBench();
  renderTools();
}

/**
 * Calls the person back when something happens in the room while they are looking elsewhere. The tab is
 * always marked. The sound and the notification are theirs to switch on, in Settings.
 */
function tellAway(event: RoomEvent): void {
  if (!document.hidden && document.hasFocus()) return;
  const nudge = nudgeFor(event, state.me, nameOf, ai());
  if (!nudge) return;
  state.unseen += 1;
  document.title = `(${state.unseen}) ${nudge.title}`;
  if (!wanted(nudge, state.notify, event.type === 'chat')) return;
  if (state.notify.sound) chime();
  if (state.notify.desktop) showDesktop(nudge, `co-op-mode-${state.view?.id ?? ''}`);
}

/** The person is looking at the page again, so there is nothing left to call them back for. */
function seenAgain(): void {
  if (document.hidden || !state.unseen) return;
  state.unseen = 0;
  document.title = PRODUCT;
}
window.addEventListener('focus', seenAgain);
document.addEventListener('visibilitychange', seenAgain);

/** Changes one of the person's own switches for being called back. Asking the browser for leave happens here, on their click. */
function setOwn(key: keyof NotifyPrefs, on: boolean): void {
  if (key === 'typing' && !on) stopTyping();
  const keep = (prefs: NotifyPrefs) => {
    state.notify = prefs;
    savePrefs(prefs);
    redrawTool('settings');
  };
  state.notifyBlocked = false;
  if (key === 'sound' && on) chime();
  if (key !== 'desktop' || !on || desktopState() === 'granted') return keep({ ...state.notify, [key]: on });
  if (desktopState() !== 'default') {
    state.notifyBlocked = true;
    return keep({ ...state.notify, desktop: false });
  }
  void Notification.requestPermission().then((answer) => {
    state.notifyBlocked = answer !== 'granted';
    keep({ ...state.notify, desktop: answer === 'granted' });
  });
}

/** Draws a tool's card from scratch, so that a box or a list the person changed goes back to what the room has. */
function redrawTool(id: ToolId): void {
  const body = $(`.card[data-tool="${id}"] .card-body`);
  if (body) painted.delete(body);
  renderTools();
}

/** A change of settings this person asked for has been answered, one way or the other. */
function settled(): void {
  clearTimeout(state.setup.waiting);
  state.setup.waiting = 0;
}

/** Asks for a change to the room's settings. What the relay says about it is shown in the Settings tool. */
function changeSetup(cmd: Extract<UiCommand, { type: 'ui.settings' | 'ui.repository' }>): void {
  settled();
  state.setup.note = null;
  if (!link.open || state.status !== 'online') {
    state.setup.note = state.linkLost ? lostText() : 'Not connected to the relay right now, so nothing was changed.';
    return redrawTool('settings');
  }
  // Asking for what the room already has gets no answer, so the wait for one ends by itself.
  state.setup.waiting = window.setTimeout(() => {
    state.setup.waiting = 0;
    redrawTool('settings');
  }, 4000);
  send(cmd);
  renderTools();
}

function renderTools(): void {
  const view = state.view;
  const cards = $('#cards');
  if (!view || !cards) return;
  const ctx = toolContext();
  const tools = toolsFor(view, inBrowser);
  state.bench = state.bench.filter((id) => tools.some((t) => t.id === id));
  const open = state.bench.map((id) => toolById(id)!);

  // The rail.
  const title = view.settings.workspace ? repoName(view.settings.workspace.repo) : 'Chat room';
  paint(
    $('#rail'),
    `<button type="button" class="fold" data-action="fold" aria-expanded="${!state.folded}" title="${state.folded ? 'Show the room\'s name, tools and chat again' : 'Fold this side away, to give the conversation more room'}">${
      icon(state.folded ? '<path d="M9 6l6 6-6 6"/>' : '<path d="M15 6l-6 6 6 6"/>')
    }<span class="sr">${state.folded ? 'Show the side' : 'Fold the side away'}</span></button>
    <div class="rail-logo" role="img" aria-label="${PRODUCT}">${markHtml('rail-logo-mark', 23, 'hidden')}${wordmarkHtml('rail-logo-name', 20, 'hidden')}</div>
    <div class="room-name">
      ${markHtml('room-name-mark', 20, 'hidden')}<h1>${esc(title)}</h1>
      <p><span class="code">${esc(view.code || view.id)}</span><button type="button" class="quiet" data-action="copy">Copy code</button>${
        state.init?.inviteBase ? '<button type="button" class="quiet" data-action="copy-invite" title="Copy a link that invites someone to this room: they can open it in a browser, or get the app">Copy invite</button>' : ''
      }</p>
    </div>
    <ul class="tools">
      <li class="folded-only"><button type="button" class="tool" data-action="unfold-chat" title="Room chat: what the people say to each other">${icon(CHAT_ICON)}<span class="tool-name">Chat</span>${
        unreadChat() ? `<span class="tool-badge fresh">${unreadChat()}<span class="sr"> new</span></span>` : ''
      }</button></li>
      <li class="narrow-only"><button type="button" class="tool${open.length || state.chatTab ? '' : ' on'}" data-action="talk" aria-pressed="${!open.length && !state.chatTab}">${icon(TALK_ICON)}<span class="tool-name">${ai()}</span></button></li>
      <li class="narrow-only"><button type="button" class="tool${state.chatTab ? ' on' : ''}" data-action="chat-tab" aria-pressed="${state.chatTab}">${icon(CHAT_ICON)}<span class="tool-name">Chat</span>${
        unreadChat() ? `<span class="tool-badge fresh">${unreadChat()}<span class="sr"> new</span></span>` : ''
      }</button></li>
      ${tools
        .map((tool) => {
          const on = state.bench.includes(tool.id);
          const count = tool.count(ctx);
          if (on || state.seen[tool.id] === undefined) state.seen[tool.id] = count;
          const fresh = count > state.seen[tool.id]!;
          return `<li><button type="button" class="tool${on ? ' on' : ''}" data-action="tool" data-tool="${tool.id}" aria-pressed="${on}" title="${esc(aboutTool(tool.about))}">
            ${icon(tool.icon)}<span class="tool-name">${tool.name}</span><span class="tool-badge${fresh ? ' fresh' : ''}">${esc(tool.badge(ctx))}${fresh ? '<span class="sr"> new</span>' : ''}</span>
          </button></li>`;
        })
        .join('')}
    </ul>`,
  );

  // The bench. Its shape decides how the table is divided between it and the conversation.
  $('#room')!.dataset.pane = state.chatTab ? 'chat' : 'talk';
  $('#room')!.dataset.side = state.folded && !narrow() ? 'folded' : 'open';
  $('#room')!.dataset.bench = !open.length ? 'none' : open.some((t) => t.shape === 'stage') ? 'stage' : open.some((t) => t.wide) ? 'wide' : open.some((t) => t.shape === 'list') ? 'list' : 'slip';
  $('#clear')!.hidden = open.length > 0;
  for (const card of cards.querySelectorAll<HTMLElement>('.card')) {
    if (!state.bench.includes(card.dataset.tool as ToolId)) card.remove();
  }
  const rank = { stage: 0, list: 1, slip: 2 };
  for (const tool of open) {
    let card = cards.querySelector<HTMLElement>(`.card[data-tool="${tool.id}"]`);
    if (!card) {
      card = document.createElement('section');
      card.className = `card card-${tool.id} shape-${tool.shape}`;
      card.dataset.tool = tool.id;
      card.setAttribute('aria-label', tool.name);
      card.innerHTML = `<header class="card-top"><h2>${tool.name}</h2><div class="card-controls"></div>
        <button type="button" class="quiet" data-action="tool-close" data-tool="${tool.id}">Close</button></header><div class="card-body"></div>`;
      // Something to look at goes above a list, and a list above the receipt. A card already lying there is never
      // moved, because moving a frame would load it again.
      const below = [...cards.children].find((c) => rank[toolById((c as HTMLElement).dataset.tool!)!.shape] > rank[tool.shape]);
      cards.insertBefore(card, below ?? null);
    }
    card.classList.toggle('newest', tool.id === state.bench.at(-1));
    paint(card.querySelector('.card-controls'), tool.controls(ctx));
    paint(card.querySelector('.card-body'), tool.body(ctx));
    if (tool.foot) paint(card.querySelector('.card-foot') ?? card.appendChild(Object.assign(document.createElement('div'), { className: 'card-foot' })), tool.foot(ctx));
  }
  placePreview();
  // Widths are set from script because the page's content policy does not allow inline styles.
  for (const bar of cards.querySelectorAll<HTMLElement>('.share')) {
    bar.style.width = `${Math.round(Number(bar.dataset.share) * 100)}%`;
  }
  readOpenCommits();
  drawShell();
  if (framed()) return renderTools();
  renderTalk(open.length);
}

/**
 * Draws what the Terminal's commands have printed. Each command keeps its own piece of the page, and only
 * the text that changed is touched, so the command box below is never disturbed while output is arriving.
 */
function drawShell(): void {
  shellFrame = 0;
  const out = $('#term-out');
  if (!out) return;
  const follow = out.scrollHeight - out.scrollTop - out.clientHeight < 60;
  const runs = state.shell.runs;
  $('#term-hint')!.hidden = runs.length > 0;
  for (const piece of out.querySelectorAll<HTMLElement>('.term-run')) {
    if (!runs.some((r) => r.id === piece.dataset.run)) piece.remove();
  }
  for (const run of runs) {
    let piece = out.querySelector<HTMLElement>(`.term-run[data-run="${run.id}"]`);
    if (!piece) {
      piece = document.createElement('div');
      piece.className = 'term-run';
      piece.dataset.run = run.id;
      piece.innerHTML = '<p class="term-cmd"></p><pre class="term-text"></pre><p class="term-end"></p>';
      piece.querySelector('.term-cmd')!.textContent = `$ ${run.command}`;
      out.append(piece);
    }
    const text = piece.querySelector('.term-text')!;
    if (text.textContent !== run.output) text.textContent = run.output;
    piece.querySelector('.term-end')!.textContent = run.running ? run.note || (run.output ? '' : 'Running…') : run.ended;
    piece.classList.toggle('failed', !run.running && run.failed);
    piece.classList.toggle('running', run.running);
  }
  if (follow) out.scrollTop = out.scrollHeight;
}

/** Sends the command in the Terminal's box to be run, and remembers it for the arrow keys. */
function runShell(command: string): void {
  const text = command.trim();
  if (!text) return;
  if (state.shell.runs.some((r) => r.running)) {
    state.note = 'A command is still running in the Terminal. Stop it, or wait for it to end.';
    return renderComposer();
  }
  remember(state.shell, text);
  send({ type: 'ui.shell', command: text });
  const out = $('#term-out');
  if (out) out.scrollTop = out.scrollHeight;
}

/** Asks this computer's app what the open commits changed, for any that have not been asked about yet. */
function readOpenCommits(): void {
  const view = state.view;
  const changes = state.changes;
  if (!view || !state.bench.includes('changes')) return;
  for (const rev of openCommits(view, changes)) {
    if (changes.read.has(rev)) continue;
    changes.read.set(rev, 'reading');
    void (link.changes ? link.changes(rev) : Promise.reject(new Error(NEEDS_APP)))
      .catch((err: Error) => ({ error: err.message || 'The commit could not be read.' }))
      .then((result) => {
        changes.read.set(rev, result);
        // The person may have moved to another room meanwhile, which has a record of its own.
        if (state.changes === changes && state.view) renderTools();
      });
  }
}

/* ---------- slash commands ---------- */

interface RoomCommand extends Command {
  run(): void;
}

/** What the message box can do besides sending a message, in this room, right now. */
function commands(): RoomCommand[] {
  const view = state.view;
  if (!view) return [];
  const mine = view.turn?.memberId === state.me;
  const list: RoomCommand[] = toolsFor(view, inBrowser).map((tool) => ({ name: tool.id, about: aboutTool(tool.about), run: () => showTool(tool.id) }));
  if (view.settings.workspace && !mine && state.pendingText === null && !inBrowser) {
    list.push({ name: 'bring', about: "Bring in commits you pushed to the room's branch yourself", run: () => send({ type: 'ui.pickup' }) });
  }
  if (view.settings.workspace && !inBrowser) {
    list.push({
      name: 'catchup',
      about: "Bring the newest commits of the branch the room started from into the room's branch",
      run: () => {
        showTool('changes');
        state.changes.catchUp = true;
        renderTools();
      },
    });
  }
  const request = pullRequestPage(view);
  if (request) list.push({ name: 'pr', about: "Open a pull request for the room's branch on GitHub", run: () => void window.open(request, '_blank', 'noopener') });
  list.push({ name: 'attach', about: 'Attach files to your message', run: () => $<HTMLInputElement>('#picker')?.click() });
  if (view.settings.workspace && !inBrowser) list.push({ name: 'picture', about: 'Attach a picture of what the Preview shows to your message', run: takePicture });
  if (mine) list.push({ name: 'stop', about: 'Stop the reply to your message', run: () => send({ type: 'ui.cancel' }) });
  if (canSteer(view, state.me)) {
    list.push({
      name: 'steer',
      about: `Add words to the reply ${ai()} is writing for you: /steer and what to add`,
      run: () => {
        const draft = $<HTMLTextAreaElement>('#draft');
        if (!draft) return;
        draft.value = '/steer ';
        draft.focus();
        draft.setSelectionRange(draft.value.length, draft.value.length);
        renderSlash();
      },
    });
  }
  else if (state.pendingText !== null) list.push({ name: 'stop', about: 'Withdraw your waiting message', run: () => send({ type: 'ui.cancel' }) });
  else if (view.turn && Date.now() - view.turn.startedAt >= TIMING.stopByOthersAfterMs) {
    list.push({ name: 'stop', about: `Stop ${nameOf(view.turn.memberId)}'s turn, which has been running a long time`, run: () => send({ type: 'ui.stop' }) });
  }
  list.push({
    name: 'chat',
    about: `Write to the people in the room, without calling ${ai()}`,
    run: () => {
      if (narrow() && !state.chatTab) {
        state.chatTab = true;
        renderTools();
        renderChat();
      }
      $<HTMLTextAreaElement>('#chat-draft')?.focus();
    },
  });
  if (view.events.some((e) => e.type === 'reply') && !mine && state.pendingText === null) {
    const compact = () => {
      showTool('tab');
      state.freshAsk = true;
      renderTools();
      $<HTMLTextAreaElement>('#fresh-keep')?.focus();
    };
    list.push({ name: 'compact', about: 'Compact the conversation into a note, so later messages cost less', run: compact });
    // The name this went by before the button by the message box was called Compact.
    list.push({ name: 'fresh', about: 'The same as /compact', run: compact });
  }
  if (state.bench.length) list.push({ name: 'clear', about: 'Close the open tools', run: () => closeTools([...state.bench]) });
  list.push(
    state.init?.inviteBase
      ? { name: 'invite', about: 'Copy a link that invites someone to this room', run: () => copyInvite() }
      : { name: 'invite', about: 'Copy the room code, to pass to someone', run: () => copyCode() },
  );
  list.push({
    name: 'watch',
    about: state.view?.watch?.key ? 'Copy or cancel the link people watch this room through' : 'Make a link that lets people read along without the app',
    run: () => {
      if (!state.view?.watch?.key && state.init?.inviteBase) state.watchAsk = 'make';
      showTool('settings');
    },
  });
  list.push({ name: 'leave', about: 'Leave the room', run: () => leave() });
  return list;
}

/** The commands the draft could be, or null when it is a message. */
function slashFound(): RoomCommand[] | null {
  const draft = $<HTMLTextAreaElement>('#draft');
  if (!draft || draft.value === state.slash.closedOn) return null;
  return matchCommands(draft.value, commands());
}

function renderSlash(): void {
  const menu = $('#slash');
  const draft = $<HTMLTextAreaElement>('#draft');
  if (!menu || !draft) return;
  const found = document.activeElement === draft ? slashFound() : null;
  menu.hidden = !found;
  draft.setAttribute('aria-expanded', String(Boolean(found)));
  if (!found) return draft.removeAttribute('aria-activedescendant');
  state.slash.pick = Math.min(state.slash.pick, found.length - 1);
  paint(
    menu,
    found
      .map((c, i) => `<li role="option" id="slash-${c.name}" aria-selected="${i === state.slash.pick}" data-action="slash" data-command="${c.name}"><span class="slash-name">/${c.name}</span><span class="slash-about">${esc(c.about)}</span></li>`)
      .join(''),
  );
  draft.setAttribute('aria-activedescendant', `slash-${found[state.slash.pick]!.name}`);
}

function runCommand(name: string): void {
  const command = commands().find((c) => c.name === name);
  const draft = $<HTMLTextAreaElement>('#draft');
  if (!command || !draft) return;
  draft.value = '';
  state.slash = { pick: 0, closedOn: null };
  draft.focus();
  renderSlash();
  command.run();
}

function copyCode(): void {
  if (!state.view) return;
  void navigator.clipboard?.writeText(state.view.code || state.view.id).then(() => {
    const button = $('[data-action="copy"]');
    if (!button) return;
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = 'Copy code'), 1500);
  });
}

/**
 * Copies a link to the relay's page for this room, which says how to get the app and join. The code goes after
 * the "#", which a browser keeps to itself, so it is never in an address the relay or its host is asked for.
 */
function copyInvite(): void {
  const base = state.init?.inviteBase;
  if (!state.view || !base) return;
  void navigator.clipboard?.writeText(`${base}/join#${state.view.code || state.view.id}`).then(() => {
    const button = $('[data-action="copy-invite"]');
    if (!button) return;
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = 'Copy invite'), 1500);
  });
}

/** Copies the room's watch link, for passing to someone who will only read. */
function copyWatch(): void {
  const base = state.init?.inviteBase;
  const key = state.view?.watch?.key;
  if (!base || !key) return;
  void navigator.clipboard?.writeText(`${base}/watch#${key}`).then(() => {
    const button = $('[data-action="watch-copy"]');
    if (!button) return;
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = 'Copy watch link'), 1500);
  });
}

function leave(): void {
  // With a reply under way, leaving would throw it away. Ask before doing that. From a browser it would not, and the
  // person is told so before they go, all the same.
  const mine = state.view?.turn?.memberId === state.me || state.pendingText !== null || (inBrowser && !!state.view?.queue.some((q) => q.memberId === state.me));
  if (!mine) return send({ type: 'ui.leave' });
  state.leaving = true;
  renderHeader();
}

const fileUrl = (id: string): string => link.fileUrl(id);
/**
 * The files that came with a message: pictures as thumbnails, everything else as a link that saves it. Each says which
 * file it is, so that a seat in a browser, which fetches a file over its connection when it is wanted, can fill it in.
 */
function attachedHtml(files: Attachment[]): string {
  const items = files.map((f) => {
    const url = fileUrl(f.id);
    return f.kind === 'image'
      ? `<li><a class="thumb"${url ? ` href="${url}"` : ''} data-file="${esc(f.id)}" target="_blank" rel="noopener noreferrer" title="${esc(f.name)}"><img${url ? ` src="${url}"` : ''} data-file="${esc(f.id)}" alt="${esc(f.name)}" loading="lazy" /></a></li>`
      : `<li><a class="file"${url ? ` href="${url}"` : ''} data-file="${esc(f.id)}" download="${esc(f.name)}">${esc(f.name)}<span>${fileSize(f.size)}</span></a></li>`;
  });
  return `<ul class="attached">${items.join('')}</ul>`;
}

function renderFiles(): void {
  const list = $('#files');
  if (!list) return;
  const pointed = state.pointed
    .map((p, i) => {
      const { what, says, page } = pointedLabel(p);
      return `<li class="pointing">
        <span class="name">Pointing at <code>${esc(what)}</code></span><span class="size">${says ? `${esc(p.canvas ? says : `“${says}”`)}, ` : ''}on ${esc(page)}</span>
        <button type="button" data-action="unpoint" data-index="${i}" aria-label="Stop pointing at ${esc(what)}">Remove</button>
      </li>`;
    })
    .join('');
  list.innerHTML =
    pointed +
    state.files
      .map(
        (f) => `<li${f.id ? '' : ' class="busy"'}>
        <span class="name">${esc(f.name)}</span><span class="size">${f.id ? fileSize(f.size) : 'attaching'}</span>
        <button type="button" data-action="detach" data-key="${f.key}" aria-label="Remove ${esc(f.name)}">Remove</button>
      </li>`,
      )
      .join('');
}

/** What a message pointed at in the running project, under the message. It is the project's own text, so it is shown as text. */
function pointedHtml(pointed: Pointed[]): string {
  return `<ul class="pointed-at">${pointed
    .map((p) => {
      const { what, says, page } = pointedLabel(p);
      return `<li>Pointed at <code>${esc(what)}</code>${says ? ` ${esc(p.canvas ? says : `“${says}”`)}` : ''} <span class="where">on ${esc(page)}</span></li>`;
    })
    .join('')}</ul>`;
}

/* ---------- pointing at something in the preview ---------- */

const previewFrame = (): HTMLIFrameElement | null => $<HTMLIFrameElement>('.card-preview iframe.stage');
/** The place the preview is served from. Only a page from there, in the preview's own frame, is listened to. */
const previewOrigin = (): string | null => {
  try {
    const at = previewShownAt(state.preview, location.hostname);
    return at ? new URL(at).origin : null;
  } catch {
    return null;
  }
};
const tellPreview = (what: 'start' | 'stop' | 'hello'): void => {
  const origin = previewOrigin();
  if (origin) previewFrame()?.contentWindow?.postMessage({ coopModePoint: what }, origin);
};
let pointTimer = 0;

function startPointing(): void {
  if (state.preview.state !== 'on' || !previewFrame()) return;
  state.point.on = true;
  state.point.note = null;
  state.point.from = null;
  tellPreview('hello');
  tellPreview('start');
  // A page that came from somewhere else than the project, or was never HTML, has nothing in it to answer.
  clearTimeout(pointTimer);
  pointTimer = window.setTimeout(() => {
    if (!state.point.on || state.point.from) return;
    state.point.on = false;
    state.point.note = 'What the preview is showing cannot be pointed at. It works on the pages the project serves itself.';
    renderTools();
  }, 2000);
  renderTools();
}

function stopPointing(): void {
  clearTimeout(pointTimer);
  if (state.point.on) tellPreview('stop');
  state.point.on = false;
}

// Esc calls pointing off from this page too: the person has usually just pressed the button here, so this is where the keys go.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !state.point.on) return;
  stopPointing();
  renderTools();
});

window.addEventListener('message', (e) => {
  const data = e.data as { coopModePoint?: unknown; pointed?: unknown } | null;
  if (!data || typeof data !== 'object' || typeof data.coopModePoint !== 'string') return;
  // Anything can post a message to this page. Only the preview's own frame, showing the project, is believed,
  // and what it says is still the project's word and not the person's: it is cut to size and shown as text.
  const frame = previewFrame();
  if (!frame || e.source !== frame.contentWindow || e.origin !== previewOrigin()) return;
  if (data.coopModePoint.startsWith('picture')) return pictureAnswer(e);
  if (data.coopModePoint === 'ready') {
    state.point.from = e.source;
    // The project loaded another page while the person was choosing. Carry on there.
    if (state.point.on) tellPreview('start');
    return;
  }
  if (!state.point.on) return;
  if (data.coopModePoint === 'cancelled') {
    stopPointing();
    return renderTools();
  }
  if (data.coopModePoint !== 'picked') return;
  const [found] = parsePointed([data.pointed]);
  state.point.on = false;
  clearTimeout(pointTimer);
  if (found) {
    state.pointed = [...state.pointed, found].slice(-LIMITS.pointed);
    state.note = null;
  }
  renderTools();
  renderFiles();
  renderComposer();
  if (state.talkFolded) setTalkFolded(false);
  $<HTMLTextAreaElement>('#draft')?.focus();
});

/* ---------- the size of the preview's page, and a picture of it ---------- */

/**
 * Lays the preview's frame out at the size picked: filling the panel for Fit, or at a preset's size, scaled down
 * when the panel is smaller and centred on the ground when it is larger. Only the frame's box is changed, from
 * here, so the frame is never made again and the project's page is not loaded again. A small screen always fits.
 */
let stageWatched: Element | null = null;
const stageSized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => placePreview());
function placePreview(): void {
  const stage = $<HTMLElement>('.card-preview .pv-stage');
  const frame = previewFrame();
  if (stage !== stageWatched) {
    if (stageWatched) stageSized?.unobserve(stageWatched);
    if (stage) stageSized?.observe(stage);
    stageWatched = stage;
  }
  if (!stage || !frame) return;
  const place = placeFrame(narrow() ? FIT : state.previewSize, { width: stage.clientWidth, height: stage.clientHeight });
  stage.dataset.size = place ? 'preset' : 'fit';
  frame.style.width = place ? `${place.width}px` : '';
  frame.style.height = place ? `${place.height}px` : '';
  frame.style.left = place ? `${place.left}px` : '';
  frame.style.top = place ? `${place.top}px` : '';
  frame.style.transform = place && place.scale < 1 ? `scale(${place.scale})` : '';
  const scale = place && place.scale < 1 ? place.scale : null;
  if (scale === state.previewScale) return;
  state.previewScale = scale;
  const foot = $('.card-preview .card-foot');
  if (foot) paint(foot, toolById('preview')!.foot!(toolContext()));
}

function setPreviewSize(size: PreviewSize): void {
  state.previewSize = size;
  try {
    localStorage.setItem(SIZE_KEY, storedSize(size));
  } catch {
    // A browser that keeps nothing starts at Fit next time.
  }
  renderTools();
}

/** Asks the app's script in the preview's frame for a picture of the page as it is shown. It answers once. */
function takePicture(): void {
  const frame = previewFrame();
  const origin = previewOrigin();
  if (state.preview.state !== 'on' || !frame?.contentWindow || !origin) {
    state.note =
      state.preview.state !== 'on'
        ? 'The preview is not running, so there is nothing to take a picture of. Open the Preview and start it first.'
        : 'The picture is of what the Preview shows, so open the Preview first.';
    renderComposer();
    return;
  }
  if (state.picture.ask) return;
  stopPointing();
  const ask: PictureAsk = { ask: newAsk((bytes) => crypto.getRandomValues(bytes)), from: frame.contentWindow, origin };
  Object.assign(state.picture, { ask, size: narrow() ? FIT : state.previewSize, note: null, trouble: false });
  frame.contentWindow.postMessage({ coopModePoint: 'picture', ask: ask.ask, scale: Math.min(2, window.devicePixelRatio || 1) }, origin);
  // A page that came from somewhere else than the project, or is not HTML, has nothing in it to answer.
  clearTimeout(state.picture.timer);
  state.picture.timer = window.setTimeout(
    () => pictureDone('What the preview is showing cannot be pictured from here. It works on the pages the project serves itself.', true),
    PICTURE_WAIT.answer,
  );
  renderTools();
}

function pictureDone(note: string | null, trouble: boolean): void {
  clearTimeout(state.picture.timer);
  Object.assign(state.picture, { ask: null, timer: 0, note, trouble });
  renderTools();
}

/** An answer from the preview's frame. Only the answer to the question this page asked is believed, and only as a PNG. */
function pictureAnswer(e: MessageEvent): void {
  const got = readPictureAnswer(state.picture.ask, e.source, e.origin, e.data);
  if (got.kind === 'ignore') return;
  if (got.kind === 'taking') {
    clearTimeout(state.picture.timer);
    state.picture.timer = window.setTimeout(() => pictureDone('The preview took too long to make the picture.', true), PICTURE_WAIT.picture);
    return;
  }
  const size = state.picture.size;
  // The question is answered. Anything more the frame sends about it is dropped.
  clearTimeout(state.picture.timer);
  state.picture.ask = null;
  if (got.kind === 'refused') return pictureDone(`No picture was attached. ${got.why}`, true);
  const blob = new Blob([got.png as BlobPart], { type: 'image/png' });
  void createImageBitmap(blob).then(
    (bitmap) => {
      const sane = bitmap.width === got.width && bitmap.height === got.height;
      bitmap.close();
      if (!sane) return pictureDone('No picture was attached. What came back from the preview did not read as the picture it said it was.', true);
      const said = pictureSaid(got.gaps);
      pictureDone(said, got.gaps.length > 0);
      // A picture that came out whole needs saying only for a moment. What one could not show stays until the next.
      if (!got.gaps.length) setTimeout(() => state.picture.note === said && !state.picture.ask && pictureDone(null, false), 8000);
      void attach([new File([blob], pictureName(new Date(), size, got.view, got.page, got.gaps.length > 0), { type: 'image/png' })]);
      // Folded away, the conversation does not open for it: its strip is marked, and the picture is above the message box when it does.
      if (talkFoldedNow() && !state.talkNews) {
        state.talkNews = true;
        renderTalk(state.bench.length);
      }
    },
    () => pictureDone('No picture was attached. What came back from the preview is not a picture this browser can read.', true),
  );
}

/** A copy of a large picture that is small enough to keep in the conversation. Null when the picture is fine as it is. */
async function smallerCopy(file: File): Promise<Blob | null> {
  const LONG_EDGE = 1568;
  try {
    const bitmap = await createImageBitmap(file);
    const long = Math.max(bitmap.width, bitmap.height);
    if (long <= LONG_EDGE && file.size <= 1_000_000) return null;
    const scale = Math.min(1, LONG_EDGE / long);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d')!;
    const encode = (type: string, quality?: number) => new Promise<Blob | null>((done) => canvas.toBlob(done, type, quality));
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // Screenshots stay sharper as PNG. Photographs, and PNGs that are still large, become JPEG on a white ground.
    let copy = file.type === 'image/png' ? await encode('image/png') : null;
    if (!copy || copy.size > 1_500_000) {
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      copy = await encode('image/jpeg', 0.85);
    }
    return copy && copy.size < file.size ? copy : null;
  } catch {
    return null;
  }
}

async function attach(files: File[]): Promise<void> {
  for (const file of files) {
    if (state.files.length >= LIMITS.filesPerMessage) {
      state.note = `A message can carry at most ${LIMITS.filesPerMessage} files.`;
      break;
    }
    if (file.size > LIMITS.fileBytes) {
      state.note = `${file.name} is larger than ${LIMITS.fileBytes / 1024 / 1024} MB.`;
      continue;
    }
    const chip: Chip = { key: ++chipKeys, name: file.name, size: file.size, id: null };
    state.files.push(chip);
    state.note = null;
    renderFiles();
    renderComposer();
    try {
      // A seat in a browser keeps nothing for its own turns: a host is given the file as it is. A picture too large to
      // put in front of Claude goes as the smaller copy instead, for the room and for Claude alike.
      const big = inBrowser && file.size > DIRECT.imageBytes && /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? await smallerCopy(file) : null;
      const answer = await link.attach(big ?? file, file.name);
      if (answer.kind === 'image' && link.smaller) {
        const copy = await smallerCopy(file);
        if (copy) await link.smaller(answer.id, copy);
      }
      if (big) chip.size = big.size;
      chip.id = answer.id;
      chip.name = answer.name ?? chip.name;
    } catch (err) {
      state.files = state.files.filter((f) => f !== chip);
      state.note = (err as Error).message;
    }
    renderFiles();
    renderComposer();
  }
}

function eventHtml(event: RoomEvent): string {
  switch (event.type) {
    case 'joined':
      return `<p class="aside">${esc(event.name)} joined.</p>`;
    case 'chat':
      // What people say to each other has a pane of its own.
      return '';
    case 'prompt': {
      // Bringing in commits has no message to show. What came of it follows as its own entry.
      if (event.pushed) return '';
      if (event.fresh) {
        const asker = event.memberId === state.me ? 'You' : esc(nameOf(event.memberId));
        return `<p class="aside">${asker} ${event.fresh === 'empty' ? `started the conversation afresh, without asking ${ai()} for a note` : 'compacted the conversation'}.${
          event.fresh === 'summary' && event.text ? ` Asked that the note keep: ${esc(event.text)}` : ''
        }</p>`;
      }
      const given = chatFor(state.view?.events ?? [], event.seq).length;
      return `<article class="said seat-${seat(event.memberId)}" title="${clock(event.ts)}">
        <h2 class="who">${esc(nameOf(event.memberId))}</h2>
        ${event.text ? `<div class="plain">${esc(event.text)}</div>` : ''}
        ${event.pointed?.length ? pointedHtml(event.pointed) : ''}
        ${event.attachments?.length ? attachedHtml(event.attachments) : ''}
        ${given ? `<p class="cost">${ai()} was also given ${given === 1 ? 'the chat message' : `the ${given} chat messages`} from the room since it last answered.</p>` : ''}
      </article>`;
    }
    case 'reply': {
      const u = event.usage;
      if (event.pushed) {
        const repo = repoThen(event.seq);
        return `<article class="reply own seat-${seat(event.memberId)}" title="${clock(event.ts)}">
          <h2 class="who">${
            event.sync
              ? `The room's branch, caught up by ${event.memberId === state.me ? 'you' : esc(nameOf(event.memberId))}`
              : `${event.memberId === state.me ? 'Your' : `${esc(nameOf(event.memberId))}'s`} own changes to the files`
          }</h2>
          <div class="md">${renderMarkdown(event.text)}</div>
          ${event.workspace && repo ? `<p class="cost">The room's files are now at ${commitLink(repo, event.workspace.rev)}. ${ai()} is told with the next message to it.</p>` : ''}
        </article>`;
      }
      if (event.fresh) {
        // Whether Claude wrote this note or the person did is on the request that came before it.
        const asked = state.view?.events.find((e) => e.type === 'prompt' && e.turnId === event.turnId);
        const own = asked?.type === 'prompt' && asked.fresh === 'empty';
        return `<article class="reply afresh seat-${seat(event.memberId)}" title="${clock(event.ts)}">
          <h2 class="who">${
            own
              ? `${event.memberId === state.me ? 'Your' : `${esc(nameOf(event.memberId))}'s`} note, which the conversation continues from`
              : `The note the conversation continues from, written by ${ai()} on ${event.host ? esc(hostSaid(event.host)) : `${esc(whose(event.memberId))} account`}`
          }</h2>
          ${event.text ? `<div class="md">${own ? `<p>${esc(event.text)}</p>` : renderMarkdown(event.text)}</div>` : '<p class="activity">Nothing was carried over.</p>'}
          ${own ? '' : `<p class="cost">${event.mode === 'simulated' ? 'Simulated note. No model was called.' : `${tokens(readTokens(u))} tokens read, ${tokens(u.outputTokens)} written${paidSaid(u, event.host)}`}</p>`}
        </article>
        <p class="afresh-line"><span>${ai()} no longer re-reads what is above this line</span></p>`;
      }
      const cost =
        event.mode === 'simulated'
          ? `${webLine(u)}Simulated reply. No model was called.`
          : `${event.model ? `Answered by ${esc(event.model)}. ` : ''}${webLine(u)}${tokens(readTokens(u))} tokens read, ${tokens(u.outputTokens)} written${paidSaid(u, event.host)}`;
      return `<article class="reply seat-${seat(event.memberId)}" title="${clock(event.ts)}">
        <h2 class="who">${
          event.host ? `${ai()}, on ${esc(hostSaid(event.host))}, for ${event.memberId === state.me ? 'you' : esc(nameOf(event.memberId))}` : `${ai()}, on ${esc(whose(event.memberId))} account`
        }</h2>
        <div class="md">${withSteers(
          event.text,
          steersOf(state.view?.events ?? [], event.turnId),
          // A visual is numbered within the whole reply, which is how the app finds it again.
          (piece, from) => renderMarkdown(piece, { visual: (code, index) => visualHtml(event.seq, code, index + visualBlocks(event.text.slice(0, from)).length), tasks: taskNote }),
          steerShown,
        )}</div>
        ${event.attachments?.length ? attachedHtml(event.attachments) : ''}
        ${helpersDone(event.helpers, `helped-${event.seq}`)}
        ${
          event.workspace && repoThen(event.seq)
            ? `<p class="cost">Changed ${event.workspace.filesChanged} ${event.workspace.filesChanged === 1 ? 'file' : 'files'}, ${commitLink(repoThen(event.seq)!, event.workspace.rev)}.</p>`
            : ''
        }
        <p class="cost">${cost}</p>
        ${event.notice ? `<p class="cost">${esc(event.notice)}</p>` : ''}
      </article>`;
    }
    case 'turn_failed': {
      const whose = event.memberId === state.me ? 'Your' : `${esc(nameOf(event.memberId))}'s`;
      const kind = turnKind(event.turnId);
      const what =
        kind === 'sync' ? "The room's branch was not caught up." : kind === 'commits' ? `${whose} commits were not brought in.` : kind === 'message' ? `${whose} message got no reply.` : 'The conversation was not started afresh.';
      // Words added to a turn that failed have no reply to stand in, so they stand before the failure.
      return `${steersOf(state.view?.events ?? [], event.turnId).map(steerShown).join('')}<p class="aside failed">${what} ${esc(event.reason)}</p>`;
    }
    case 'steer':
      // Shown inside the reply, where it came in. A turn that fails shows its steers with the failure.
      return '';
    case 'settings': {
      const said = settingsSaid(event);
      if (!said.did.length) return '';
      return `<p class="aside">${event.memberId === state.me ? 'You' : esc(nameOf(event.memberId))} ${esc(listed(said.did))}.${said.after ? ` ${esc(said.after)}` : ''}</p>`;
    }
    case 'host': {
      const here = event.memberId === state.me;
      const name = esc(nameOf(event.memberId));
      const limit = event.limitUsd ? `, up to ${dollars(event.limitUsd)} in any 24 hours` : ', with no limit set';
      // The watch page says it in the same words.
      if (event.cloud) return `<p class="aside">${esc(cloudHostEventSaid(event, nameOf, state.me, ai()))}</p>`;
      if (!event.on) {
        const by = event.by ? (event.by === state.me ? 'You' : esc(nameOf(event.by))) : null;
        return `<p class="aside">${
          by ? `${by} put the room back to each on their own account. ${here ? 'This computer' : name} is no longer the host.` : `${here ? 'This computer' : name} stopped hosting. Each message to ${ai()} runs on its sender's own computer and account again.`
        }</p>`;
      }
      // The same host saying so again is a change of its limit.
      const before = state.view?.events.filter((e) => e.type === 'host' && e.seq < event.seq).at(-1);
      if (before?.type === 'host' && before.on && before.memberId === event.memberId) {
        return `<p class="aside">${here ? 'This computer' : name}, the host, now spends ${event.limitUsd ? `at most ${dollars(event.limitUsd)} in any 24 hours` : 'without a limit'}.</p>`;
      }
      return `<p class="aside">${
        here
          ? `This computer is now the room's host. Every message to ${ai()}, from anyone here, runs on it and is paid by the API key it uses for hosting${limit}.`
          : `${name} is now the room's host. Every message to ${ai()} runs there, whoever sends it, and is paid by its API key${limit}.`
      }</p>`;
    }
    case 'watch': {
      const who = event.memberId === state.me ? 'You' : esc(nameOf(event.memberId));
      return `<p class="aside">${who} ${event.on ? 'made a watch link. Anyone who has it can read this room, and cannot write in it.' : 'cancelled the watch link. It no longer opens the room.'}</p>`;
    }
    case 'removed': {
      const by = event.by === state.me ? 'You' : esc(nameOf(event.by));
      return `<p class="aside">${by} removed ${esc(nameOf(event.memberId))} from the room.</p>`;
    }
    case 'code': {
      const by = event.memberId === state.me ? 'You' : esc(nameOf(event.memberId));
      return `<p class="aside">${by} changed the room's code. The old one no longer lets anyone in.</p>`;
    }
    case 'moved':
      return `<p class="aside">${esc(movedSaid(event, nameOf, state.me))}</p>`;
    case 'taken':
      return `<p class="aside">${esc(takenSaid(event, nameOf, state.me, PROVIDER_NAMES[roomProvider()].program))}</p>`;
    case 'owner': {
      const who = event.memberId === state.me ? 'You' : esc(nameOf(event.memberId));
      if (event.taken) {
        return `<p class="aside">${who} became the room's owner${event.from ? `, as ${event.from === state.me ? 'you' : esc(nameOf(event.from))} had not been here for seven days` : ''}.</p>`;
      }
      const from = event.from === state.me ? 'You' : esc(nameOf(event.from ?? ''));
      return `<p class="aside">${from} handed the room over. ${event.memberId === state.me ? 'You are' : `${who} is`} now its owner.</p>`;
    }
    default:
      // Something a newer relay records that this build has no words for.
      return '';
  }
}

/** The repository the room was working in when something in its log happened. A commit belongs to that one. */
function repoThen(seq: number): string | null {
  return state.view ? repositoryAt(state.view)(seq) : null;
}

/** What a turn is for: an ordinary message to Claude, a fresh start, or a person's own commits being brought in. */
function turnKind(turnId: string): 'message' | 'note' | 'empty' | 'commits' | 'sync' {
  const asked = state.view?.events.find((e) => e.type === 'prompt' && e.turnId === turnId);
  if (asked?.type !== 'prompt') return 'message';
  return asked.sync ? 'sync' : asked.pushed ? 'commits' : asked.fresh === 'summary' ? 'note' : asked.fresh === 'empty' ? 'empty' : 'message';
}

/** Shown in a reply in place of a "tasks" block: what Claude asked to change on the room's list. */
function taskNote(block: string): string {
  const said = describeTaskChanges(parseTaskChanges(block));
  return said ? `<p class="task-note">${ai()} changed the task list: ${said}.</p>` : '';
}

/** How many chat messages have come in that the person has not had in front of them. Only a small screen can hide the chat. */
/** Whether the room chat is out of sight: behind its tab on a small screen, or folded away with the side on a large one. */
const chatHidden = (): boolean => (narrow() ? !state.chatTab : state.folded);
// Folding is for wide screens. Crossing over to a small one, or back, redraws the side as that size has it.
window.matchMedia('(max-width: 900px)').addEventListener('change', () => {
  if (state.view && state.mounted === 'room') renderTools();
});

function setFolded(folded: boolean): void {
  state.folded = folded;
  try {
    localStorage.setItem(KEYS.folded, folded ? '1' : '0');
  } catch {
    // A browser that keeps nothing shows the side again next time.
  }
  renderTools();
  renderChat();
}

/* ---------- folding the conversation away, and the preview's frame ---------- */

function setTalkFolded(folded: boolean): void {
  state.talkFolded = folded;
  state.talkNews = false;
  try {
    localStorage.setItem(KEYS.talkFolded, folded ? '1' : '0');
  } catch {
    // A browser that keeps nothing shows the conversation again next time.
  }
  renderTools();
}

/** Whether the conversation is folded down to its strip right now. */
const talkFoldedNow = (): boolean => talkShownFolded(state.talkFolded, state.bench.length, narrow());

/** What arrives while the conversation is folded either marks its strip or, when the person has to act on it, brings it back. */
function foldNews(msg: UiMessage): void {
  if (!state.view || state.mounted !== 'room' || !talkFoldedNow()) return;
  const news = talkNews(msg, state.me, state.view.turn?.turnId ?? null, state.view.queue.map((q) => q.requestId));
  if (news === 'open') setTalkFolded(false);
  else if (news === 'mark' && !state.talkNews) {
    state.talkNews = true;
    renderTalk(state.bench.length);
  }
}

/**
 * The strip the conversation folds down to, and the button that folds it. With no tool open there is nothing
 * to give the width to, so the conversation comes back by itself, and the button is not offered.
 */
function renderTalk(tools: number): void {
  const strip = $('#talk-fold');
  const view = state.view;
  if (!strip || !view) return;
  if (state.talkFolded && !tools && !narrow()) {
    state.talkFolded = false;
    state.talkNews = false;
    try {
      localStorage.setItem(KEYS.talkFolded, '0');
    } catch {
      // Nothing to do: the conversation is showing either way.
    }
    // The tool's Close button that was pressed is gone. The message box is the natural place to carry on.
    if (!app.contains(document.activeElement) || document.activeElement === document.body) requestAnimationFrame(() => $<HTMLTextAreaElement>('#draft')?.focus());
  }
  const may = canFoldTalk(tools, narrow());
  const folded = talkShownFolded(state.talkFolded, tools, narrow());
  const log = $('#log')!;
  // A log that is folded away keeps its place, so the person comes back to where they were reading.
  if (folded && $('#room')!.dataset.talk !== 'folded') talkScroll = log.scrollTop;
  const unfolding = !folded && $('#room')!.dataset.talk === 'folded';
  $('#room')!.dataset.talk = folded ? 'folded' : 'open';
  if (unfolding && !following) log.scrollTop = talkScroll;
  const turn = view.turn;
  paint(
    strip,
    !may
      ? ''
      : `<button type="button" class="fold" data-action="fold-talk" aria-expanded="${!folded}" title="${folded ? `Show the conversation with ${ai()} again` : 'Fold the conversation away, to give the open tools the whole width'}">${
          icon(folded ? '<path d="M9 6l6 6-6 6"/>' : '<path d="M15 6l-6 6 6 6"/>')
        }<span class="sr">${folded ? 'Show the conversation' : 'Fold the conversation away'}</span></button>${
          folded
            ? `<button type="button" class="tool" data-action="unfold-talk" title="${state.talkNews ? `Something new in the conversation. Show it and write to ${ai()}` : `Show the conversation and write to ${ai()}`}">${icon(TALK_ICON)}${
                state.talkNews ? '<span class="tool-badge fresh"><span class="sr">Something new in the conversation</span></span>' : ''
              }<span class="sr">Conversation</span></button>
              <span class="talk-name" aria-hidden="true">Conversation</span>
              ${turn ? `<span class="talk-busy" role="status" title="${ai()} is replying to ${turn.memberId === state.me ? 'you' : esc(nameOf(turn.memberId))}"><span class="sr">${ai()} is replying</span></span>` : ''}`
            : ''
        }`,
  );
}
let talkScroll = 0;

/** The preview's frame, as last seen. A new one has loaded the project afresh, at the commit the preview is at now. */
let shownFrame: HTMLIFrameElement | null = null;
function framed(): boolean {
  const frame = previewFrame();
  if (frame === shownFrame) return false;
  shownFrame = frame;
  state.previewShown = frame ? (state.preview.rev ?? null) : undefined;
  return true;
}

function unreadChat(): number {
  const view = state.view;
  if (!view || !chatHidden()) return 0;
  return view.events.filter((e) => e.type === 'chat' && e.seq > state.chatSeen && e.memberId !== state.me).length;
}

/**
 * Draws the room chat: what the people said to each other, with a line across it at the point up to
 * which Claude has been given it.
 */
function renderChat(): void {
  const view = state.view;
  const log = $('#chat-log');
  if (!view || !log) return;
  const said = view.events.filter((e): e is ChatEvent => e.type === 'chat');
  const given = chatGiven(view);
  const lastGiven = said.filter((c) => c.seq < given).at(-1);
  let html = said.length ? '' : `<p class="chat-none">Talk to each other here without calling ${ai()}. It costs nothing, and what you say is passed to ${ai()} along with the next message someone sends it.</p>`;
  said.forEach((c, i) => {
    const before = said[i - 1];
    // Several messages in a row from one person read as one, under a single name.
    const sameVoice = before && before.memberId === c.memberId && c.ts - before.ts < 3 * 60_000 && before !== lastGiven;
    html += `<div class="chat-said seat-${seat(c.memberId)}${sameVoice ? ' more' : ''}">
      ${sameVoice ? '' : `<p class="chat-who"><span class="chip" aria-hidden="true"></span><strong>${esc(nameOf(c.memberId))}</strong><span class="when">${clock(c.ts)}</span></p>`}
      <p class="chat-text">${esc(c.text)}</p>
    </div>`;
    if (c === lastGiven) html += `<p class="chat-line" title="What was said above this line has been passed to ${ai()} with a message. What is below goes with the next one."><span>${ai()} has read this far</span></p>`;
  });
  paint(log, html);
  if (chatFollowing) log.scrollTop = log.scrollHeight;
  // A chat that is on screen has been seen.
  if (!chatHidden() && said.length) state.chatSeen = said.at(-1)!.seq;
}

/** What stands under a reply in progress: the steps taken, the helpers at work, and how long nothing has arrived. */
function liveWork(turn: ActiveTurn): string {
  return liveProgress(turn, roomNow(state.view!), turn.memberId === state.me ? 'your' : `${nameOf(turn.memberId)}'s`, ai());
}

function liveHtml(): string {
  const turn = state.view!.turn;
  if (!turn) return '';
  const kind = turnKind(turn.turnId);
  // No reply is on its way when a person's commits are being brought in, or the conversation is started afresh from their own note.
  if (kind === 'commits' || kind === 'empty' || kind === 'sync') {
    const who = turn.memberId === state.me ? 'your' : `${esc(nameOf(turn.memberId))}'s`;
    const doing = kind === 'sync' ? esc(turn.activity ?? "Catching the room's branch up") : kind === 'commits' ? `Bringing in ${who} commits from the room's branch` : 'Starting the conversation afresh';
    return `<p class="aside" id="live">${doing}<span class="pulse inline" aria-hidden="true"></span><span class="took" data-since="${turn.startedAt}"></span></p>`;
  }
  return `<article class="reply live seat-${seat(turn.memberId)}" id="live">
    <h2 class="who">${
      turn.runnerId
        ? `${kind === 'note' ? `${ai()} is writing the note to continue from` : `${ai()} is replying to ${turn.memberId === state.me ? 'you' : esc(nameOf(turn.memberId))}`}, on ${esc(hostSaid(turn.runnerId))}`
        : `${kind === 'note' ? `${ai()} is writing the note to continue from, on` : `${ai()} is replying on`} ${esc(whose(turn.memberId))} account`
    }<span class="pulse" aria-hidden="true"></span><span class="took" data-since="${turn.startedAt}" title="How long this turn has been running"></span></h2>
    <div class="md" id="live-body">${(liveText = liveBody(turn))}</div>
    <div class="progress" id="live-progress">${liveWork(turn)}</div>
  </article>`;
}

/** The reply being written, with the words its asker added shown where they came in. */
function liveBody(turn: ActiveTurn): string {
  return withSteers(turn.partial, steersOf(state.view!.events, turn.turnId), (piece) => renderMarkdown(piece, { visual: visualPending, tasks: taskNote }), steerShown);
}

/** Words added to a turn while Claude worked, in the voice of the person reading. */
const steerShown = (steer: Parameters<typeof steerHtml>[0]): string => steerHtml(steer, nameOf, state.me, seat);

/**
 * Sends what is in the message box into the person's own running turn. Only words: files and things pointed at
 * stay where they are, for the next message, and the person is told so rather than have them dropped.
 */
function steerNow(text: string): void {
  const view = state.view;
  if (!view || !canSteer(view, state.me)) {
    state.note = 'You can add to a turn only while your own is running. Send it as a message instead.';
    return renderComposer();
  }
  if (state.files.length || state.pointed.length) {
    state.note = `A steer is words only. Send ${state.files.length ? 'the attached files' : 'what you pointed at'} with your next message, or take ${state.files.length ? 'them' : 'it'} off to send this as a steer.`;
    return renderComposer();
  }
  if (!text.trim()) {
    state.note = 'Write what to add to your turn, then press Send as steer.';
    return renderComposer();
  }
  state.note = null;
  send({ type: 'ui.steer', text });
  const draft = $<HTMLTextAreaElement>('#draft');
  if (draft) draft.value = '';
  renderComposer();
}

function nearBottom(log: HTMLElement): boolean {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 120;
}

/**
 * True while the log is following its newest message. Scrolling up to read turns it off, and scrolling back down
 * turns it on again. While it is on, anything that makes the log taller or narrower keeps the end in view:
 * a picture that finishes loading, a visual that reports its height, a tool opening beside the conversation.
 */
let following = true;
const logSizes = new ResizeObserver(() => {
  const log = $('#log');
  if (log && following) log.scrollTop = log.scrollHeight;
});

/** The room's events were replaced as a whole, so the log is drawn from the start next time. */
function forgetLog(): void {
  const log = $('#log');
  if (log) log.innerHTML = '';
}

function renderLog(): void {
  const view = state.view!;
  const log = $('#log')!;
  const empty = view.events.every((e) => e.type === 'joined' || e.type === 'chat') && !view.turn;
  // What is already on the page stays as it is. A visual someone is using would otherwise start over
  // every time anything happened in the room.
  let past = $('#log-past');
  if (!past) {
    log.innerHTML = '<div id="log-past"></div><div id="log-now"></div>';
    past = $('#log-past')!;
    state.drawnSeq = -1;
    following = true;
    logSizes.disconnect();
    for (const part of [log, past, $('#log-now')!]) logSizes.observe(part);
  }
  const fresh = view.events.filter((e) => e.seq > state.drawnSeq);
  if (fresh.length) {
    past.insertAdjacentHTML('beforeend', fresh.map(eventHtml).join(''));
    state.drawnSeq = fresh.at(-1)!.seq;
  }
  // A helper someone opened to read stays open when the reply in progress is drawn again.
  const now = $('#log-now')!;
  const opened = [...now.querySelectorAll<HTMLDetailsElement>('details[id][open]')].map((d) => d.id);
  now.innerHTML = liveHtml() + (empty ? '<p class="empty">Nothing has been said yet. Pass the room code to the others, or send the first message.</p>' : '');
  for (const id of opened) now.querySelector(`#${CSS.escape(id)}`)?.setAttribute('open', '');
  tickClocks(log, roomNow(view));
  if (following) log.scrollTop = log.scrollHeight;
}

/** A visual in a finished reply: a sealed frame, served apart from this page, with the code a click away. */
function visualHtml(seq: number, code: string, index: number): string {
  const src = link.visualUrl(seq, index);
  return `<figure class="visual">
    <iframe src="${src}" sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy" title="Visual from ${ai()}"></iframe>
    <figcaption><a href="${src}" target="_blank" rel="noopener noreferrer">Open on its own</a><details><summary>Show the code</summary><pre><code>${esc(code)}</code></pre></details></figcaption>
  </figure>`;
}

/** While a reply is still arriving its visuals are not run: the code may be half written. */
const visualPending = () => '<p class="visual-pending">A visual will appear here when the reply is finished.</p>';

// A visual reports how tall its content is. The frame is sized to fit, within limits.
window.addEventListener('message', (e) => {
  const data = e.data as { coopModeVisual?: boolean; height?: unknown } | null;
  if (!data?.coopModeVisual || typeof data.height !== 'number') return;
  for (const frame of document.querySelectorAll<HTMLIFrameElement>('.visual iframe')) {
    if (frame.contentWindow === e.source) frame.style.height = `${Math.min(900, Math.max(40, Math.ceil(data.height)))}px`;
  }
});

function updateLive(): void {
  liveFrame = 0;
  const turn = state.view?.turn;
  const body = $('#live-body');
  const log = $('#log');
  // A turn with no reply on its way, such as a merge, shows what it is doing in a single line, which is drawn afresh.
  if (turn && !body && $('#live')) return renderLog();
  if (!turn || !body || !log) return;
  const text = liveBody(turn);
  if (liveText !== text) body.innerHTML = liveText = text;
  paint($('#live-progress'), liveWork(turn));
  tickClocks(log, roomNow(state.view!));
  if (following) log.scrollTop = log.scrollHeight;
}


// The times on a running turn count up, and the line that says nothing is arriving comes and goes with the clock.
setInterval(() => {
  if (!state.view?.turn || !$('#live')) return;
  if ($('#live-body')) updateLive();
  else tickClocks($('#log')!, roomNow(state.view));
}, 1000);

function renderComposer(): void {
  const view = state.view;
  const init = state.init;
  const status = $('#status');
  const sendButton = $<HTMLButtonElement>('#send');
  if (!view || !init || !status || !sendButton) return;
  settleEdit();

  const turn = view.turn;
  const mine = turn?.memberId === state.me;
  const waiting = state.pendingText !== null && !mine;
  // In a room with a host the line can hold a message of this person's that this app sent before it last started.
  const inLine = view.queue.some((q) => q.memberId === state.me);
  // With a host that is some other computer, nothing has to be ready on this one: it only sends. A seat in a browser
  // only ever sends, whatever the room has.
  const host = view.host;
  const elsewhere = inBrowser || hostedElsewhere();
  let text = '';
  let action = '';
  let warn = false;

  if (state.linkLost || state.updating) {
    text = lostText();
    warn = !state.updating;
  } else if (state.status !== 'online') {
    text = 'Reconnecting to the relay.';
    warn = true;
  } else if (!elsewhere && !roomRunner().ready) {
    text = roomRunner().problems[0] ?? 'This computer cannot run turns yet.';
    warn = true;
  } else if (mine) {
    const kind = turnKind(turn!.turnId);
    const where = turn!.runnerId ? `on ${hostSaid(turn!.runnerId)}` : 'on your account';
    text = kind === 'sync' ? "Catching the room's branch up." : kind === 'commits' ? "Bringing in your commits from the room's branch." : kind === 'note' ? `${ai()} is writing the note, ${where}.` : kind === 'empty' ? 'Starting the conversation afresh.' : turn!.runnerId ? `${ai()} is replying to you, ${where}.` : `${ai()} is replying on your account.`;
    // In a room on OpenAI there is no adding to a turn that runs, and the one sentence that says so stands where the button would.
    if (roomProvider() === 'openai' && kind === 'message') text += ` ${OPENAI_NO_STEER}`;
    // Something about words added to the turn, such as why they did not go in, is said here while the turn runs.
    if (state.note) [text, warn] = [state.note, true];
    action = '<button type="button" class="quiet" data-action="cancel">Stop</button>';
  } else if (waiting && !inLine) {
    // On its way to the relay, with its files, and not yet in the line above.
    text = 'Sending your message.';
    action = '<button type="button" class="quiet" data-action="cancel">Withdraw</button>';
  } else if (state.note) {
    text = state.note;
    warn = true;
  } else if (inLine) {
    // The line above shows the message, its place and how to withdraw it. Here is only what it means for this box.
    text =
      inBrowser && !host
        ? 'Your message is in the line above, waiting for a host. You can change it or withdraw it there.'
        : host?.away && !turn
          ? host.cloud
            ? CLOUD_WAKING_YOURS
            : `Your message is waiting for the host, ${nameOf(host.memberId)}, which is away.`
          : 'Your message is in the line above. You can send another once it has run.';
  } else if (!elsewhere && view.settings.workspace && !init.runner.workspace.ready) {
    text = `This room works in a shared repository. ${init.runner.workspace.problems[0] ?? 'This computer cannot run it yet.'}`;
    warn = true;
  } else if (turn && turn.runnerId === state.me) {
    // It runs here, on this person's key, so they can stop it whenever they like.
    text = `${nameOf(turn.memberId)}'s message is running here, on your key.`;
    action = '<button type="button" class="quiet" data-action="stop-other">Stop it</button>';
  } else if (host?.away && !turn && host.cloud) {
    // Asleep is the usual state of a machine in the cloud, and a message wakes it, so it is no warning.
    text = cloudComposerSaid(view, `To ${ai()}, on ${modelLabel(view.settings.model)} at ${view.settings.effort} effort.`);
  } else if (host?.away && !turn) {
    text = `The host, ${nameOf(host.memberId)}, is away. Messages to ${ai()} wait until it is back.`;
    // From a browser there is no account of one's own to run on, so that way out is not offered here.
    if (!inBrowser) action = '<button type="button" class="quiet" data-action="host-off" title="Each message then runs on its sender\'s own computer and account, for everyone in the room">Run on our own accounts instead</button>';
    warn = true;
  } else if (turn) {
    const minutes = Math.floor((Date.now() - turn.startedAt) / 60_000);
    if (Date.now() - turn.startedAt >= TIMING.stopByOthersAfterMs) {
      text = `${nameOf(turn.memberId)}'s turn has been running for ${minutes} minutes.`;
      action = '<button type="button" class="quiet" data-action="stop-other">Stop it</button>';
    } else {
      text = `${nameOf(turn.memberId)} has the turn. Send now and your message goes next.`;
    }
  }

  // With nothing else to say, the line says where this box goes, because the room chat has a box too.
  if (!text) {
    const helpers = agentLevel(view.settings);
    const may = helpers === 'off' ? '' : `${ai()} may use ${helpers === 'workflows' ? 'subagents and workflows' : 'subagents'}, which `;
    const to = `To ${ai()}, on ${roomProvider() === 'openai' ? 'OpenAI ' : ''}${modelLabel(view.settings.model)} at ${view.settings.effort} effort.`;
    text = !host && inBrowser
      ? `This room has no host, so messages to ${ai()} wait in line until one joins, or until someone with the app sends them from their own computer.`
      : !host
      ? `${to} Sending runs a turn on your account${may ? `, and ${may}use more of your plan.` : '.'}`
      : elsewhere && host.cloud
        ? `${to} It runs on the room's machine in the cloud, and whoever runs the relay pays, up to ${host.limitUsd ? `${dollars(host.limitUsd)} in any 24 hours` : 'its limit'}.${may ? ` ${may}use more of that.` : ''}`
        : elsewhere
        ? `${to} It runs on ${hostSaid(host.memberId)}, and the host's API key pays.${may ? ` ${may}cost the host more.` : ''}`
        : `${to} It runs here: this computer is the room's host, and your API key pays for everyone's messages.${may ? ` ${may}cost more.` : ''}`;
  }
  status.className = `status${warn ? ' warn' : ''}`;
  status.innerHTML = `<span>${esc(text)}</span>${action}`;
  sendButton.disabled = state.linkLost || state.updating || state.status !== 'online' || (!elsewhere && !roomRunner().ready) || mine || waiting || inLine;
  // A second way to send, for as long as the person's own turn runs: into that turn.
  const steerButton = $<HTMLButtonElement>('#steer');
  if (steerButton) {
    steerButton.hidden = !canSteer(view, state.me);
    steerButton.disabled = state.linkLost || state.updating || state.status !== 'online';
  }
  // Compacting is starting afresh from a note Claude writes. It is offered once there is something to compact,
  // with the size of the conversation on it, since that is what every next message pays to re-read.
  const compact = $<HTMLButtonElement>('#compact');
  if (compact) {
    const { context: size, afresh } = tabSummary(view);
    // Nothing to compact before Claude has answered, nor straight after a compaction, when the note is all there is.
    compact.hidden = afresh || !view.events.some((e) => e.type === 'reply');
    compact.disabled = sendButton.disabled || turn !== null;
    // The size is left off where the window is too narrow to spare the room for it.
    compact.innerHTML = `Compact${size ? `<span class="compact-size"> · ${esc(tokens(size))}</span>` : ''}`;
    compact.title = `${size ? `The conversation is ${tokens(size)} tokens, and whoever sends next re-reads all of it. ` : ''}Compacting has ${ai()} write a short note of where things stand and carries on from that, so later messages cost less.`;
  }
  renderLineUp();
}

/**
 * The messages waiting their turn, just above the message box. A button someone was on keeps the focus after the
 * line is drawn again, on the same message, wherever that message has moved to.
 */
function renderLineUp(): void {
  const view = state.view;
  const box = $('#line-up');
  if (!view || !box) return;
  for (const id of state.lineUpOpen) if (!view.queue.some((q) => q.requestId === id)) state.lineUpOpen.delete(id);
  const active = document.activeElement instanceof HTMLElement && box.contains(document.activeElement) ? document.activeElement : null;
  const held = active?.dataset.request ? { request: active.dataset.request, action: active.dataset.action, dir: active.dataset.dir } : null;
  // Where the person had scrolled the entries to. Drawn afresh, the list starts at the top, which is right only the first time.
  const scrolled = box.querySelector('.line-up-scroll')?.scrollTop ?? 0;
  const draftScrolled = box.querySelector(`#${LINE_UP_DRAFT}`)?.scrollTop ?? 0;
  const busy = view.turn?.memberId === state.me || view.queue.some((q) => q.memberId === state.me) || state.pendingText !== null;
  paint(
    box,
    lineUpHtml(view.queue, {
      me: state.me,
      name: nameOf,
      seat,
      opened: state.lineUpOpen,
      editing: state.lineUpEdit,
      ai: ai(),
      // Without a host, a message sent from a browser has nothing to run on. Someone with the app can send it as their own.
      waits: (entry) => waitsForHost(view, entry.memberId),
      take: (entry) => !inBrowser && waitsForHost(view, entry.memberId) && !busy,
      program: PROVIDER_NAMES[roomProvider()].program,
      // In a room hosted in the cloud the line waits for its machine, which the first message in it wakes.
      cloud: cloudNow(view),
    }),
  );
  const scroller = box.querySelector<HTMLElement>('.line-up-scroll');
  if (scroller && scroller.scrollTop !== scrolled) scroller.scrollTop = scrolled;
  const editBox = box.querySelector<HTMLTextAreaElement>(`#${LINE_UP_DRAFT}`);
  if (editBox && editBox.scrollTop !== draftScrolled) editBox.scrollTop = draftScrolled;
  markFolds(box);
  tickClocks(box, roomNow(view));
  if (held && active && !box.contains(active) && !editFocus) {
    const buttons = [...box.querySelectorAll<HTMLButtonElement>('button[data-request]')].filter((b) => b.dataset.request === held.request && !b.disabled && !b.hidden);
    // Moved to an end, its button in that direction is disabled; the other one is the nearest thing left to be on.
    const same = buttons.find((b) => b.dataset.action === held.action && b.dataset.dir === held.dir) ?? buttons.find((b) => b.dataset.action === held.action) ?? buttons[0];
    if (same) {
      same.focus({ preventScroll: true });
      same.scrollIntoView({ block: 'nearest' });
    }
  }
  if (editFocus) {
    const focus = editFocus;
    editFocus = null;
    const there = $<HTMLElement>(focus) ?? $<HTMLElement>('#draft');
    there?.focus({ preventScroll: true });
    if (there instanceof HTMLTextAreaElement && there.id === LINE_UP_DRAFT && document.activeElement === there) {
      there.setSelectionRange(there.value.length, there.value.length);
      there.scrollIntoView({ block: 'nearest' });
    }
  }
  markScroll(box);
}

function render(): void {
  if (!state.init) {
    app.innerHTML = `<p class="boot">${state.linkLost ? lostText() : 'Starting up.'}</p>`;
    state.mounted = 'none';
    return;
  }
  if (!state.view) {
    state.benchRoom = null;
    if (state.mounted !== 'home') mountHome();
    renderHome();
    return;
  }
  if (state.mounted !== 'room') mountRoom();
  if (state.benchRoom !== state.view.id) {
    state.benchRoom = state.view.id;
    state.bench = benchFor(state.view);
    state.seen = {};
    state.visualPick = null;
    state.changes = newChangesState();
    state.shell = newShellState();
    state.chatTab = false;
    state.freshAsk = false;
    settled();
    state.setup = { repoAsk: false, note: null, waiting: 0 };
    // Chat from before the person came in is not counted as new.
    state.chatSeen = state.view.events.filter((e) => e.type === 'chat').at(-1)?.seq ?? 0;
    state.leaving = false;
    state.removeAsk = null;
    state.accessAsk = null;
  }
  renderHeader();
  renderGitHub();
  renderLog();
  renderTools();
  renderChat();
  renderComposer();
}

// One listener for every button that carries a data-action, so remounting a view never doubles it up.
app.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
  const action = target?.dataset.action;
  if (!target || !action) return;
  const tool = target.dataset.tool as ToolId | undefined;
  switch (action) {
    case 'tool':
      state.chatTab = false;
      return state.bench.includes(tool!) ? closeTools([tool!]) : showTool(tool!);
    case 'tool-close':
      return closeTools([tool!]);
    case 'talk':
      state.chatTab = false;
      return closeTools([...state.bench]);
    case 'chat-tab':
      state.chatTab = !state.chatTab;
      renderTools();
      return renderChat();
    case 'task-toggle':
      return send({ type: 'ui.task', change: { op: target.getAttribute('aria-pressed') === 'true' ? 'reopen' : 'done', id: target.dataset.id ?? '' } });
    case 'task-remove':
      return send({ type: 'ui.task', change: { op: 'remove', id: target.dataset.id ?? '' } });
    case 'fold':
      setFolded(!state.folded);
      return $<HTMLButtonElement>('.rail .fold')?.focus();
    case 'theme':
      chooseTheme(otherTheme(themeShown()));
      return $<HTMLButtonElement>('#top [data-action="theme"]')?.focus();
    case 'unfold-chat':
      setFolded(false);
      return $<HTMLTextAreaElement>('#chat-draft')?.focus();
    case 'fold-talk':
      setTalkFolded(!state.talkFolded);
      return $<HTMLButtonElement>('#talk-fold .fold')?.focus();
    case 'unfold-talk':
      setTalkFolded(false);
      return $<HTMLTextAreaElement>('#draft')?.focus();
    case 'compact':
      showTool('tab');
      state.freshAsk = true;
      renderTools();
      return $<HTMLTextAreaElement>('#fresh-keep')?.focus();
    case 'fresh-ask':
      state.freshAsk = true;
      renderTools();
      return $<HTMLTextAreaElement>('#fresh-keep')?.focus();
    case 'fresh-cancel':
      state.freshAsk = false;
      return renderTools();
    case 'fresh-go':
    case 'fresh-empty': {
      const keep = $<HTMLTextAreaElement>('#fresh-keep')?.value.trim() ?? '';
      state.freshAsk = false;
      state.note = null;
      send({ type: 'ui.fresh', kind: action === 'fresh-go' ? 'summary' : 'empty', keep });
      return renderTools();
    }
    case 'settings':
      state.chatTab = false;
      return showTool('settings');
    case 'repo-ask':
      state.setup.repoAsk = true;
      state.setup.note = null;
      renderTools();
      return $<HTMLInputElement>('#set-repo')?.focus();
    case 'repo-cancel':
      state.setup.repoAsk = false;
      state.setup.note = null;
      // The boxes go back to what the room has, whatever was typed into them.
      return redrawTool('settings');
    case 'repo-none':
      return changeSetup({ type: 'ui.repository', repo: '' });
    case 'github-done':
      state.github = null;
      return renderGitHub();
    case 'github-again': {
      // A new page for it, in a new window: the one before works once.
      const asked = state.github?.asked;
      if (!asked) return;
      openGitHub(asked);
      return send({ type: 'ui.github', ...asked });
    }
    case 'slash':
      return runCommand(target.dataset.command ?? '');
    case 'preview-on':
      return send({ type: 'ui.preview', on: true });
    case 'preview-off':
      return send({ type: 'ui.preview', on: false });
    case 'preview-reload':
      stopPointing();
      state.previewLoads += 1;
      return renderTools();
    case 'point':
      if (state.point.on) stopPointing();
      else startPointing();
      return renderTools();
    case 'unpoint':
      state.pointed = state.pointed.filter((_, i) => i !== Number(target.dataset.index));
      return renderFiles();
    case 'preview-turn':
      return setPreviewSize({ ...state.previewSize, turned: !state.previewSize.turned });
    case 'preview-picture':
      return takePicture();
    case 'preview-picture-ok':
      return pictureDone(null, false);
    case 'visual-pick':
      state.visualPick = target.dataset.pick || null;
      return renderTools();
    case 'shell-stop':
      return send({ type: 'ui.shell.stop' });
    case 'shell-log':
      return runShell('tail -n 200 /tmp/mp-preview.log 2>/dev/null || echo "The preview has not been started in this container."');
    case 'shell-clear':
      state.shell.runs = state.shell.runs.filter((r) => r.running);
      return renderTools();
    case 'commit-toggle': {
      const rev = target.dataset.rev ?? '';
      if (!state.view) return;
      state.changes.open.set(rev, !openCommits(state.view, state.changes).includes(rev));
      return renderTools();
    }
    case 'pickup':
      state.note = null;
      return send({ type: 'ui.pickup' });
    case 'catchup-ask':
      state.changes.catchUp = !state.changes.catchUp;
      return renderTools();
    case 'catchup-cancel':
      state.changes.catchUp = false;
      return renderTools();
    case 'catchup-go':
    case 'catchup-claude':
      state.changes.catchUp = false;
      state.note = null;
      send({ type: 'ui.catchup', withClaude: action === 'catchup-claude' });
      return renderTools();
    case 'changes-howto':
      state.changes.howTo = !state.changes.howTo;
      return renderTools();
    case 'commit-retry':
      state.changes.read.delete(target.dataset.rev ?? '');
      return renderTools();
    case 'file-toggle': {
      const key = target.dataset.key ?? '';
      if (!state.changes.files.delete(key)) state.changes.files.add(key);
      return renderTools();
    }
    case 'attach':
      return $<HTMLInputElement>('#picker')?.click();
    case 'detach':
      state.files = state.files.filter((f) => f.key !== Number(target.dataset.key));
      return renderFiles();
    case 'cancel':
      return send({ type: 'ui.cancel' });
    case 'steer':
      return steerNow($<HTMLTextAreaElement>('#draft')?.value ?? '');
    case 'line-up-move': {
      const to = state.view ? moveTarget(state.view.queue, target.dataset.request ?? '', target.dataset.dir === 'up' ? 'up' : 'down') : null;
      if (!to) return;
      state.note = null;
      return send({ type: 'ui.queue.move', requestId: target.dataset.request ?? '', before: to.before });
    }
    case 'line-up-plus':
      state.note = null;
      return send({ type: 'ui.queue.plus', requestId: target.dataset.request ?? '', on: target.getAttribute('aria-pressed') !== 'true' });
    case 'line-up-withdraw':
      return send({ type: 'ui.withdraw', requestId: target.dataset.request ?? '' });
    case 'line-up-take':
      state.note = null;
      return send({ type: 'ui.queue.take', requestId: target.dataset.request ?? '' });
    case 'line-up-edit': {
      const entry = state.view?.queue.find((q) => q.requestId === target.dataset.request);
      if (!state.view || !entry || entry.memberId !== state.me || !editable(entry)) return;
      state.note = null;
      state.lineUpEdit = { requestId: entry.requestId, draft: entry.text, saving: false, at: state.view.queue.indexOf(entry), note: null, mac: MAC, queuedAt: entry.queuedAt, original: entry.text };
      editFocus = `#${LINE_UP_DRAFT}`;
      return renderComposer();
    }
    case 'line-up-save':
      return saveEdit();
    case 'line-up-cancel':
      return cancelEdit();
    case 'line-up-fold': {
      const id = target.dataset.request ?? '';
      if (!state.lineUpOpen.delete(id)) state.lineUpOpen.add(id);
      return renderLineUp();
    }
    case 'stop-other':
      return send({ type: 'ui.stop' });
    case 'leave':
      return leave();
    case 'leave-now':
      state.leaving = false;
      return send({ type: 'ui.leave' });
    case 'stay':
      state.leaving = false;
      return renderHeader();
    case 'copy':
      return copyCode();
    case 'copy-invite':
      return copyInvite();
    case 'watching':
      return showTool('settings');
    case 'watch-ask':
    case 'watch-ask-end':
    case 'watch-back':
      state.watchAsk = action === 'watch-ask' ? 'make' : action === 'watch-ask-end' ? 'cancel' : null;
      return renderTools();
    case 'host-off':
      // Ending a room's cloud hosting deletes its machine, and cannot be undone from here, so it is asked once.
      if (state.view?.host?.cloud && !window.confirm("Stop hosting this room in the cloud? Each message will then run on its sender's own computer and account, and the room's machine is deleted, with anything on it that was not committed. This cannot be undone.")) return;
      return send({ type: 'ui.host', on: false });
    case 'host-signin':
      state.note = null;
      return send({ type: 'ui.hostAuth.start', ...(roomProvider() === 'openai' ? { provider: 'openai' as const } : {}) });
    case 'host-signin-cancel':
      return send({ type: 'ui.hostAuth.cancel', ...(roomProvider() === 'openai' ? { provider: 'openai' as const } : {}) });
    case 'host-signout':
      state.note = null;
      return send({ type: 'ui.hostAuth.signOut', ...(roomProvider() === 'openai' ? { provider: 'openai' as const } : {}) });
    case 'host-check':
      // Signing in for hosting with Codex happens in a terminal. Back on the page, Codex is asked again.
      return send({ type: 'ui.hostAuth.status', provider: 'openai' });
    case 'watch-make':
    case 'watch-end':
      state.watchAsk = null;
      send({ type: 'ui.watch', on: action === 'watch-make' });
      return renderTools();
    case 'watch-copy':
      return copyWatch();
    case 'remove-ask': {
      const id = target.dataset.member ?? '';
      const from = target.dataset.from === 'settings' ? 'settings' : 'top';
      // Picking the same person again puts the question away.
      state.removeAsk = state.removeAsk?.id === id && state.removeAsk.from === from ? null : { id, from };
      renderHeader();
      return renderTools();
    }
    case 'remove-not':
      state.removeAsk = null;
      renderHeader();
      return renderTools();
    case 'remove-go': {
      const box = target.closest('.remove-ask')?.querySelector<HTMLInputElement>('#remove-code');
      state.removeAsk = null;
      send({ type: 'ui.remove', memberId: target.dataset.member ?? '', newCode: box?.checked !== false });
      renderHeader();
      return renderTools();
    }
    case 'code-ask':
      state.accessAsk = { what: 'code' };
      return renderTools();
    case 'owner-ask':
      state.accessAsk = { what: 'owner', id: target.dataset.member ?? '' };
      return renderTools();
    case 'access-back':
      state.accessAsk = null;
      return renderTools();
    case 'code-go':
      state.accessAsk = null;
      send({ type: 'ui.code' });
      return renderTools();
    case 'owner-go':
      state.accessAsk = null;
      send({ type: 'ui.owner', memberId: target.dataset.member ?? '' });
      return renderTools();
    case 'owner-take':
      return send({ type: 'ui.owner', memberId: state.me ?? '' });
    case 'update':
      state.note = null;
      return send({ type: 'ui.update' });
    case 'forget-password':
      state.formNote = null;
      return send({ type: 'ui.forgetPassword' });
    case 'rejoin': {
      const name = yourName();
      if (!name) return;
      state.note = null;
      // Coming back from the list is answered at the top of the page, not in the form below.
      state.lastForm = null;
      state.formNote = null;
      state.forgetting = null;
      renderHome();
      return send({ type: 'ui.join', code: target.dataset.code ?? '', name });
    }
    case 'forget':
      state.forgetting = target.dataset.codes ?? null;
      return renderHome();
    case 'forget-not':
      state.forgetting = null;
      return renderHome();
    case 'forget-now':
      state.forgetting = null;
      return send({ type: 'ui.forget', codes: (target.dataset.codes ?? '').split(' ').filter(Boolean) });
  }
});

// The Terminal's command box is made when its card is laid out, so its keys are listened for from here.
app.addEventListener('submit', (e) => {
  if ((e.target as HTMLElement).id === 'task-form') {
    e.preventDefault();
    const box = $<HTMLInputElement>('#task-new')!;
    const text = box.value.trim();
    if (text) send({ type: 'ui.task', change: { op: 'add', text } });
    box.value = '';
    return;
  }
  if ((e.target as HTMLElement).id === 'host-form') {
    e.preventDefault();
    // Nothing, or anything that is not a number above nought, means no limit.
    const limit = Number($<HTMLInputElement>('#host-limit')?.value.trim().replace(/^\$/, ''));
    return send({ type: 'ui.host', on: true, limitUsd: Number.isFinite(limit) && limit > 0 ? limit : null });
  }
  if ((e.target as HTMLElement).id === 'repo-form') {
    e.preventDefault();
    const value = (id: string) => $<HTMLInputElement>(id)?.value.trim() ?? '';
    const repo = value('#set-repo');
    const browser = $<HTMLInputElement>('#set-browser')?.checked ?? false;
    const has = state.view?.settings.workspace;
    if (!repo) {
      state.setup.note = has ? 'Enter the address of the repository, or carry on without one below.' : 'Enter the address of the repository.';
      return renderTools();
    }
    // The same repository, set up the same way, is nothing to ask the room for.
    const image = value('#set-image') || (browser ? BROWSER_IMAGE : DEFAULT_IMAGE);
    const viaApp = $<HTMLInputElement>('#set-access-app')?.checked === true;
    const sameAccess = viaApp === (has?.access === 'app');
    if (has && has.repo === repo && has.image === image && (value('#set-base') || null) === has.base && sameAccess) {
      state.setup.repoAsk = false;
      state.setup.note = null;
      return renderTools();
    }
    if (viaApp) {
      if (!githubRepoFrom(repo)) {
        state.setup.note = APP_NEEDS_GITHUB;
        return renderTools();
      }
      // The repository the room already reaches through the app keeps its grant: only where it starts or runs changes.
      if (has?.access === 'app' && sameGitHubRepo(githubRepoFrom(has.repo), githubRepoFrom(repo))) {
        return changeSetup({ type: 'ui.repository', repo: has.repo, base: value('#set-base'), image: value('#set-image'), browser, access: 'app' });
      }
      // Any other is connected through GitHub's sign-in, in a window of its own. Nothing changes until it is.
      const asked = { repo, base: value('#set-base'), image: value('#set-image'), browser };
      state.setup.repoAsk = false;
      state.setup.note = null;
      openGitHub(asked);
      renderTools();
      return send({ type: 'ui.github', ...asked });
    }
    return changeSetup({ type: 'ui.repository', repo, base: value('#set-base'), image: value('#set-image'), browser });
  }
  if ((e.target as HTMLElement).id !== 'term-form') return;
  e.preventDefault();
  const box = $<HTMLInputElement>('#term-cmd')!;
  // A command sent while another is running is refused, and stays in the box to be sent again.
  const busy = state.shell.runs.some((r) => r.running);
  runShell(box.value);
  if (!busy) box.value = '';
});
// What the relay said about an address stops applying once the address is being put right.
app.addEventListener('input', (e) => {
  if (!state.setup.note || !(e.target as HTMLElement).closest?.('#repo-form')) return;
  state.setup.note = null;
  renderTools();
});
// The model, the effort and web access change the moment another one is picked.
app.addEventListener('change', (e) => {
  const field = e.target as HTMLSelectElement | HTMLInputElement;
  const setting = field.dataset?.setting;
  const own = field.dataset?.own as keyof NotifyPrefs | undefined;
  if (own) return setOwn(own, (field as HTMLInputElement).checked);
  if (field.name === 'own-theme') return chooseTheme(readChoice(field.value));
  if (field.name === 'set-access') {
    // The button says what it will do: open GitHub's sign-in, or change the repository as it is.
    const go = $<HTMLButtonElement>('#repo-form button.primary');
    const has = state.view?.settings.workspace ?? null;
    if (go) go.textContent = repoGoSaid(field.value === 'app' && Boolean(state.init?.relayGitHub) && has?.access !== 'app', has !== null);
    return;
  }
  if (field.id === 'preview-size') {
    setPreviewSize(parseSize(JSON.stringify({ preset: field.value, turned: state.previewSize.turned })));
    return $<HTMLSelectElement>('#preview-size')?.focus();
  }
  if (setting === 'web') changeSetup({ type: 'ui.settings', web: (field as HTMLInputElement).checked });
  else if (setting === 'model') changeSetup({ type: 'ui.settings', model: field.value });
  else if (setting === 'effort') changeSetup({ type: 'ui.settings', effort: field.value });
  else if (setting === 'agents') changeSetup({ type: 'ui.settings', agents: field.value });
});
app.addEventListener('keydown', (e) => {
  const box = e.target as HTMLInputElement;
  if (box.id !== 'term-cmd' || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  const earlier = recall(state.shell, e.key === 'ArrowUp' ? 'older' : 'newer');
  if (earlier === null) return;
  e.preventDefault();
  box.value = earlier;
});

// How long each waiting message has waited counts up, whether or not a turn is running.
setInterval(() => {
  const box = $('#line-up');
  if (state.view?.queue.length && box) tickClocks(box, roomNow(state.view));
}, 1000);
// Whether a waiting message's text is cut short depends on how wide the line is.
window.addEventListener('resize', () => {
  const box = $('#line-up');
  if (!box) return;
  markFolds(box);
  markScroll(box);
});
// The soft edges of the line follow its scrolling. Scrolling does not bubble, so it is caught on the way down.
app.addEventListener('scroll', (e) => {
  const box = $('#line-up');
  if (box && e.target instanceof HTMLElement && e.target.classList.contains('line-up-scroll')) markScroll(box);
}, true);

// The "running for N minutes" line and its Stop button depend on the clock, not on a message arriving.
setInterval(() => {
  if (state.view?.turn) renderComposer();
}, 15_000);

// Light or dark changed, here or in another tab, or the computer's own setting did: the quick button and Settings show it.
onThemeChange(() => {
  if (!state.view || !$('#top')) return;
  renderHeader();
  if (state.bench.includes('settings')) {
    // The control the person is using keeps their focus when Settings is drawn again.
    const focused = document.activeElement?.getAttribute('name') === 'own-theme';
    redrawTool('settings');
    if (focused) $<HTMLInputElement>('input[name="own-theme"]:checked')?.focus();
  }
});

/* ---------- changing the words of one's own waiting message ---------- */

const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** What to put the cursor on once the line has been drawn again: the box, or the Edit button it was opened from. */
let editFocus: string | null = null;

/** Puts words back in the message box without losing what is there already. */
function putInDraft(text: string): void {
  const draft = $<HTMLTextAreaElement>('#draft');
  if (!draft || !text.trim() || draft.value.includes(text.trim())) return;
  draft.value = draft.value.trim() ? `${draft.value.trimEnd()}\n\n${text}` : text;
}

/**
 * The box closes by itself once the relay has the new words, and once the message has left the line: then it says
 * what happened, and words that were not saved go to the message box, so nothing typed is lost.
 */
function settleEdit(): void {
  const edit = state.lineUpEdit;
  const view = state.view;
  if (!edit || !view) return;
  const inBox = document.activeElement?.id === LINE_UP_DRAFT;
  const entry = view.queue.find((q) => q.requestId === edit.requestId);
  if (entry) {
    if (!edit.saving || entry.text !== edit.draft.trim()) return;
    state.lineUpEdit = null;
    if (inBox) editFocus = `[data-action="line-up-edit"][data-request="${CSS.escape(edit.requestId)}"]`;
    return;
  }
  state.lineUpEdit = null;
  const started = view.turn?.memberId === state.me || view.events.some((e) => e.type === 'prompt' && e.memberId === state.me && e.ts >= edit.queuedAt);
  const what = edit.saving
    ? started
      ? 'Your message had already started, so the change was not made.'
      : 'Your message had left the line, so the change was not made.'
    : started
      ? 'Your message started before you saved the change, so it ran as it was.'
      : 'Your message left the line before you saved the change.';
  const unsaved = edit.draft.trim() !== edit.original.trim();
  if (unsaved) putInDraft(edit.draft);
  state.note = unsaved ? `${what} ${edit.saving ? 'Your new words are' : 'What you were writing is'} in the message box.` : what;
  if (inBox) editFocus = '#draft';
}

function saveEdit(): void {
  const edit = state.lineUpEdit;
  const entry = state.view?.queue.find((q) => q.requestId === edit?.requestId);
  if (!edit || edit.saving || !entry) return;
  const text = edit.draft.trim();
  if (text === entry.text) return cancelEdit();
  edit.note = !text && !entry.attachments?.length && !entry.pointed?.length
    ? 'There would be nothing left to send. Write something, or withdraw the message instead.'
    : text.length > LIMITS.promptChars
      ? `A message can be at most ${LIMITS.promptChars.toLocaleString('en')} characters. Make it shorter and save it again.`
      : null;
  if (!edit.note) {
    edit.saving = true;
    send({ type: 'ui.queue.edit', requestId: edit.requestId, text: edit.draft });
  }
  renderLineUp();
}

function cancelEdit(): void {
  const edit = state.lineUpEdit;
  if (!edit || edit.saving) return;
  state.lineUpEdit = null;
  editFocus = `[data-action="line-up-edit"][data-request="${CSS.escape(edit.requestId)}"]`;
  renderLineUp();
}

// The box's words are kept as they are typed, so the line can be drawn again around them. Ctrl+Enter (Command+Enter
// on a Mac) saves, Escape cancels, and Enter alone starts a new line.
app.addEventListener('input', (e) => {
  const box = e.target as HTMLTextAreaElement;
  if (box.id === LINE_UP_DRAFT && state.lineUpEdit) state.lineUpEdit.draft = box.value;
  else if (box.id === 'draft') typing.claude.input(box.value.trim() !== '', state.notify.typing);
  else if (box.id === 'chat-draft') typing.chat.input(box.value.trim() !== '', state.notify.typing);
});
app.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).id !== LINE_UP_DRAFT || e.isComposing) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    cancelEdit();
  } else if (e.key === 'Enter' && (MAC ? e.metaKey : e.ctrlKey)) {
    e.preventDefault();
    saveEdit();
  }
});

/* ---------- the sign that someone is writing ---------- */

/** What this page says about this person writing, one for each box. Only ever that they are, never what. */
const typing = {
  claude: new TypingSignal((on) => send({ type: 'ui.typing', to: 'claude', on })),
  chat: new TypingSignal((on) => send({ type: 'ui.typing', to: 'chat', on })),
};
function stopTyping(): void {
  typing.claude.stop();
  typing.chat.stop();
}
window.addEventListener('pagehide', stopTyping);

/** The quiet lines that say who else is writing, over the message box and in the room chat. */
function renderWriting(): void {
  const view = state.view;
  if (!view || state.mounted !== 'room') return;
  paint($('#writing'), writingHtml(writersNow(view, 'claude', state.me).map(nameOf), 'claude'));
  paint($('#chat-writing'), writingHtml(writersNow(view, 'chat', state.me).map(nameOf), 'chat'));
}
// A sign that is not heard again goes by itself, and someone who leaves takes theirs with them.
setInterval(renderWriting, 1000);

render();
connect();
