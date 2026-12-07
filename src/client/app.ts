import spawn from 'cross-spawn';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { BROWSER_IMAGE, LIMITS, isFileId, normalizeRoomCode, providerOf, safeFileName, sameWorkspace, settingsAsked, type AgentLevel, type Attachment, type Effort, type FreshKind, type Provider, type RoomSettings, type RoomSnapshot, type TaskOp, type WorkspaceSettings } from '../protocol.ts';
import { repositoryAt, repositoryMoved, roomNow } from '../roomState.ts';
import { BUILD } from '../build.ts';
import { FAVICON_SVG, PRODUCT } from '../brand.ts';
import { FAVICON_POLICY, type OfferedBuild } from '../relay/handout.ts';
import { fetchUpdate, relayBuild, relayOffers, worthOffering } from './update.ts';
import type { CommitChanges } from './workspace/changes.ts';
import type { ShellRun, WorkspaceHost } from './workspace/workspace.ts';
import { passRoute } from './workspace/gitAccess.ts';
import { visualBlocks } from '../ui/markdown.ts';
import { VISUAL_HEADERS, visualDocument } from '../visualPage.ts';
import { createPreviewFront } from './previewFront.ts';
import { FileCache, classify, whyNotShown, type LocalFile } from './attachments.ts';
import { notAttachedSaid, notSentSaid } from '../fileKind.ts';
import type { HostSignIn, RunnerInfo, TurnRunner } from './runners/types.ts';
import { RoomSession, type ConnectionStatus, type SessionMessage } from './session.ts';

declare const __UI_ASSETS__: Record<string, string> | undefined;

/** The preview of a room's project on this computer. `address` is set while it is running. */
export interface PreviewState {
  state: 'off' | 'starting' | 'on' | 'failed';
  /** Where the preview is shown on the computer the app runs on. */
  address?: string;
  /**
   * Set when the app was started so that its page can be opened from other devices on the network: what
   * such a page adds to the address, with this computer's network name in place of 127.0.0.1, to be shown the preview.
   */
  networkKey?: string;
  note?: string;
  /** The commit the preview's files are at. The page does not load the frame again when this changes; it marks its Reload button. */
  rev?: string | null;
}

/**
 * A later build of the app that the relay has. Nothing is fetched until the person asks for it:
 * 'available' waits for them, 'fetching' is the download they asked for, 'failed' says why it did not work.
 */
export interface UpdateState {
  state: 'available' | 'fetching' | 'failed';
  note?: string;
}

/** A room this computer has been in, for the list on the start page. */
export interface KnownRoom {
  /** The room's permanent id, which this computer keeps its seat under and comes back by. */
  id: string;
  /** The room's code as this computer last heard it: what is shown, and what others join with. */
  code: string;
  /** The room's shared repository, when it has one. */
  repo: string | null;
  /** The other people in it when this computer was last there. */
  people: string[];
  model: string | null;
  /** Whose models it runs on, when that is not Claude. */
  provider?: Provider;
  /** When this computer was last in it. Null for a room joined before this list was kept. */
  lastUsed: number | null;
}

export interface ClientOptions {
  /** Containers for rooms with a shared repository. Needed for previews. */
  workspaces?: WorkspaceHost;
  relayUrl: string;
  port: number;
  dataDir: string;
  runner: TurnRunner;
  version: string;
  name?: string;
  /** Join this room as soon as the client starts. */
  room?: string;
  /** Run every turn in this room on this computer, within a limit in dollars for any 24 hours. With nobody at the page, updates are taken unasked. */
  host?: { room: string; limitUsd: number | null; /** Called when the room cannot be joined, so there is nothing to host. */ failed?: (why: string) => void };
  /** The page's secret from before a restart, so that the page already open carries on. A new one is made without it. */
  token?: string;
  /** How the app replaces itself with a later build from its relay. Left out where it cannot: from source, or on a relay of its own. */
  update?: { self: string; restart: (room: string | null) => void };
  /** The relay's address for web pages, which invitations to its rooms start with. Null when nobody else can reach the relay. */
  inviteBase?: string | null;
  open: boolean;
  /**
   * This computer's addresses on the local network. When given, the chat page also listens on them,
   * so the same person can use it from another device. Anyone who has the printed link can send turns.
   */
  networkAddresses?: string[];
  log: (line: string) => void;
  /**
   * How long closing waits for the runner to let go of its containers before closing anyway. Docker can stop
   * answering, and the app must still close. 20 seconds unless given.
   */
  releaseWaitMs?: number;
}

export interface RunningClient {
  url: string;
  /** The same page at each network address, when the client was started with some. */
  networkUrls: string[];
  port: number;
  /** The secret the page presents. Handed to the app's next run when it restarts itself. */
  token: string;
  close(): Promise<void>;
}

/** What the browser UI may ask the local client to do. */
export type UiCommand =
  | { type: 'ui.hello' }
  /** `password` is the relay's password, typed on the start page. Left out, the one saved for this relay is used. */
  | {
      type: 'ui.create';
      name: string;
      provider?: string;
      model?: string;
      effort?: string;
      web?: boolean;
      repo?: string;
      base?: string;
      image?: string;
      browser?: boolean;
      password?: string;
      /** Host the room in the cloud, on the relay's cloud service. Claude rooms only, for now. */
      cloud?: boolean;
      /**
       * A repository to connect through the Co-op Mode GitHub App once the room is made: the room is made without one, and
       * the page that connects it is sent back as local.github, for the window the page opened to go to. From protocol 18.
       */
      connect?: { repo: string; base?: string; image?: string; browser?: boolean };
    }
  /**
   * Connect a repository on GitHub to the room through the Co-op Mode GitHub App: the relay's page for it comes back as
   * local.github, for the window the page opened to go to. Nothing changes until the cloud service has the grant.
   */
  | { type: 'ui.github'; repo: string; base?: string; image?: string; browser?: boolean }
  /** Forget the password saved for this relay. */
  | { type: 'ui.forgetPassword' }
  /** Change the model, the effort or web access for everyone in the room, from the next message on. Only what is named changes. */
  | { type: 'ui.settings'; model?: string; effort?: string; web?: boolean; agents?: string }
  /**
   * Point the room at another shared repository, or with an empty address at none. Refused while a turn is running.
   * With `access` 'app', the repository the room already reaches through the GitHub App stays reached that way; any
   * other through the app needs ui.github.
   */
  | { type: 'ui.repository'; repo: string; base?: string; image?: string; browser?: boolean; access?: 'own' | 'app' }
  /** Start or stop the preview of the room's project on this computer. */
  | { type: 'ui.preview'; on: boolean }
  | { type: 'ui.join'; code: string; name: string }
  /** Say something to the people in the room, without calling Claude. */
  | { type: 'ui.chat'; text: string }
  /** Change the room's shared task list. */
  | { type: 'ui.task'; change: TaskOp }
  /** Start the conversation afresh. `keep` is what must carry over: guidance for Claude's note, or the note itself. */
  | { type: 'ui.fresh'; kind: FreshKind; keep: string }
  /** Bring in the commits this person pushed to the room's branch themselves. */
  | { type: 'ui.pickup' }
  /** Merge the newest commits of the branch the room started from into the room's branch: by itself, or by Claude on this person's account. */
  | { type: 'ui.catchup'; withClaude?: boolean }
  /** Makes a link through which people can read the room without being in it, or cancels it. */
  | { type: 'ui.watch'; on: boolean }
  /** Run a command in this person's own container, for the Terminal tool. One at a time. */
  | { type: 'ui.shell'; command: string }
  | { type: 'ui.shell.stop' }
  /** Fetch the later build the relay has, put it in place, and start again. Only ever sent because the person pressed the button. */
  | { type: 'ui.update' }
  /** Take rooms off the list on the start page. The rooms themselves are not touched. */
  | { type: 'ui.forget'; codes: string[] }
  /** The owner removes someone, and with `newCode` changes the room's code in the same step. */
  | { type: 'ui.remove'; memberId: string; newCode?: boolean }
  /** The owner gives the room a new code. */
  | { type: 'ui.code' }
  /** Hand the room to another member, or, naming oneself, take it from an owner who has been away a week. */
  | { type: 'ui.owner'; memberId: string }
  /**
   * Have this computer run every turn in the room, on its API key and within a limit in dollars for any
   * 24 hours, or put the room back to each turn on its sender's computer. Anyone can ask for the second.
   */
  | { type: 'ui.host'; on: boolean; limitUsd?: number | null }
  /**
   * Signing this computer in for hosting, in the folder kept for that: start Claude Code's own sign-in with a key from
   * the Console, cancel it, sign out, or ask Claude Code again how it is signed in there. The page never handles the
   * key or anything of the sign-in; the answer comes back as local.hostAuth.
   */
  | { type: 'ui.hostAuth.start'; provider?: Provider }
  | { type: 'ui.hostAuth.cancel'; provider?: Provider }
  | { type: 'ui.hostAuth.signOut'; provider?: Provider }
  | { type: 'ui.hostAuth.status'; provider?: Provider }
  /** `attachments` are IDs the page got back from POST /upload. */
  | { type: 'ui.send'; text: string; attachments?: string[]; pointed?: unknown }
  | { type: 'ui.cancel' }
  /** Add words to one's own turn while it runs. Text only. */
  | { type: 'ui.steer'; text: string }
  /** Withdraw a waiting message of one's own, picked from the line by its id. */
  | { type: 'ui.withdraw'; requestId: string }
  /** Move a waiting message, anyone's, to just before another, or to the end of the line when `before` is null. */
  | { type: 'ui.queue.move'; requestId: string; before: string | null }
  /** Give, or take back, a +1 on someone else's waiting message. */
  | { type: 'ui.queue.plus'; requestId: string; on: boolean }
  /** Take a message sent from a browser, waiting for a host in a room that has none, to send it from this computer as one's own. */
  | { type: 'ui.queue.take'; requestId: string }
  /** Change the words of one's own waiting message. */
  | { type: 'ui.queue.edit'; requestId: string; text: string }
  /** This person is writing to Claude or in the room chat, or has stopped. The page sends it only when they allow it. */
  | { type: 'ui.typing'; to: 'claude' | 'chat'; on: boolean }
  /** Stop someone else's turn that has been running for a long time. */
  | { type: 'ui.stop' }
  | { type: 'ui.leave' };

/** What the local client tells the browser UI, on top of forwarded session messages. */
export type UiMessage =
  | SessionMessage
  | {
      type: 'local.init';
      version: string;
      relayUrl: string;
      name: string;
      runner: RunnerInfo;
      room: { memberId: string; snapshot: RoomSnapshot; status: ConnectionStatus; pendingText: string | null } | null;
      /** Goes in the address of a visual. It opens nothing else, so it does no harm that a visual can read it. */
      visualKey: string;
      preview: PreviewState;
      /** Rooms this computer has been in on this relay, newest first. */
      rooms: KnownRoom[];
      /** The command running in the Terminal tool, if one is. */
      shell: { id: string; command: string } | null;
      /** Which build of the app this is. A page that finds another build behind it loads itself again. */
      build: string;
      update: UpdateState | null;
      /** What an invitation to one of this relay's rooms starts with, the room's code following. Null when the relay is this computer's own. */
      inviteBase: string | null;
      /** A room code the app was started with, for someone who has not given a name yet. */
      invited: string | null;
      /**
       * Whether making a room on this relay needs its password: 'none' when it does not, as far as the app
       * knows; 'needed' when it does and none is saved here; 'saved' when one is saved here. The password
       * itself never comes to the page.
       */
      relayPassword: 'none' | 'needed' | 'saved';
      /** Whether the relay can host a room in the cloud now: it has a password for making rooms and a cloud service connected. */
      relayCloud: boolean;
      /**
       * Whether a room's repository can go through the Co-op Mode GitHub App on this relay now, and the app's install link:
       * the relay's cloud service is connected and has the app. Null when it cannot. From protocol 18.
       */
      relayGitHub: { install: string } | null;
      /** How this computer is signed in for hosting, and any sign-in under way. Null where it cannot be signed in from the page. */
      hostAuth: HostSignIn | null;
      /** The same for hosting rooms on OpenAI, with Codex. */
      codexHostAuth: HostSignIn | null;
      /**
       * Set only by a seat in a browser, which the relay serves with nothing installed: whether the browser keeps
       * anything for the page, which is where the seat's key is kept. The app never sets it.
       */
      browser?: { storage: boolean };
    }
  /** `provider` 'openai' when it is about Codex's sign-in for hosting. */
  | { type: 'local.hostAuth'; hostAuth: HostSignIn; provider?: Provider }
  | { type: 'local.update'; update: UpdateState | null }
  /** The app is about to start again as a later build. The page waits, and carries on with the new one. */
  | { type: 'local.restarting' }
  /** The Terminal tool: a command started, said something about getting ready, printed, or ended. */
  | { type: 'local.shell'; id: string; phase: 'start'; command: string }
  | { type: 'local.shell'; id: string; phase: 'note' | 'out'; text: string }
  | { type: 'local.shell'; id: string; phase: 'end'; code: number | null; note?: string }
  | ({ type: 'local.preview' } & PreviewState)
  /**
   * The page that connects a repository to the room through the GitHub App, to open in the window the page opened for
   * it; or why there is none, to show in its place. `repo` is "owner/name".
   */
  | { type: 'local.github'; url?: string; repo?: string; error?: string }
  | { type: 'local.left' };

interface Config {
  name: string;
  /** One secret per room, so this computer keeps its seat across restarts. */
  memberKeys: Record<string, string>;
  /**
   * What is remembered about each of those rooms, for the list on the start page, by room id. `code` is the
   * room's code as last heard, so that typing it finds the seat this computer already has.
   */
  rooms: Record<string, Omit<KnownRoom, 'id' | 'code'> & { relay: string; code?: string }>;
  /**
   * The password each relay asks for to make a room, by the relay's address exactly as the app uses it. It is
   * sent to that relay and no other, and only when making a room there.
   */
  relayPasswords?: Record<string, string>;
}

const MIME: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'favicon.svg': 'image/svg+xml',
};

/**
 * The local half of the app: a small web server on this computer (and, if asked, its local network), which serves the chat UI
 * to the browser and connects it to the room session that runs this person's turns.
 */
export async function startClient(opts: ClientOptions): Promise<RunningClient> {
  if (typeof __UI_ASSETS__ === 'undefined') throw new Error('The UI is only available in the built app. Run "npm run build" first.');
  // The tab's icon is served like the page's own files. It comes from the same place as the logo on the pages.
  const assets: Record<string, string> = { ...__UI_ASSETS__, 'favicon.svg': FAVICON_SVG };
  // A folder made here is closed to the computer's other accounts from the start. One that already exists is left
  // as its owner set it, apart from the config file below.
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const configPath = join(opts.dataDir, 'config.json');
  // The config holds this computer's key to each room, and a relay's password if one was saved. Only the person
  // the app runs as may read it. Windows keeps no such mark on a file: there a user's own folder is already closed
  // to other ordinary accounts, and this changes nothing.
  const keepPrivate = () => {
    try {
      chmodSync(configPath, 0o600);
    } catch {
      /* a file system that has no permissions to set */
    }
  };
  if (existsSync(configPath)) keepPrivate();
  const config: Config = { name: '', memberKeys: {}, rooms: {}, ...(existsSync(configPath) ? safeJson(readFileSync(configPath, 'utf8')) : {}) };
  if (opts.name) config.name = opts.name;
  const saveConfig = () => {
    // The mode counts only when the file is made; keepPrivate covers one that was made before this was the rule.
    writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
    keepPrivate();
  };

  // Any page open in the browser can try to reach a local port, so the UI must present this per-launch token.
  const token = opts.token && /^[0-9a-f]{32}$/.test(opts.token) ? opts.token : randomBytes(16).toString('hex');
  /** A room the app was started for, when there is no name yet to join it under. The start page fills the code in. */
  let invited = opts.room && !config.name ? normalizeRoomCode(opts.room) : null;

  /** The later build the relay has, if it has one, and how far along taking it is. */
  let offered: OfferedBuild | null = null;
  let update: UpdateState | null = null;
  const showUpdate = (next: UpdateState | null) => {
    update = next;
    broadcast({ type: 'local.update', update });
  };
  /** Asks the relay what build it hands out. This is the only thing done without being asked. */
  async function lookForUpdate(): Promise<void> {
    if (!opts.update || update?.state === 'fetching') return;
    const found = await relayBuild(opts.relayUrl);
    if (!worthOffering(found)) return;
    if (!(offered?.sha256 === found.sha256 && update)) {
      offered = found;
      opts.log(`Update: your relay has a newer build of ${PRODUCT}. Press Update on the page, or run "co-op-mode update".`);
      showUpdate({ state: 'available' });
    }
    // A host has nobody at its page to press the button, and a host left behind by its relay strands the room.
    // So it takes the newer build itself, between turns.
    if (opts.host) {
      takeUpdate((why) => {
        opts.log(`Update: not taken yet. ${why}`);
        setTimeout(() => void lookForUpdate(), 60_000).unref();
      });
    }
  }
  function takeUpdate(fail: (message: string) => void): void {
    if (!opts.update || !offered) return fail('There is no update to install.');
    if (update?.state === 'fetching') return;
    if (session?.busy || session?.pending) return fail('Wait for your reply to finish, or stop it, and then update.');
    const wanted = offered;
    const room = session?.view?.id ?? null;
    showUpdate({ state: 'fetching' });
    fetchUpdate(opts.relayUrl, wanted, opts.update.self).then(
      () => {
        opts.log('Update: the new build is in place. Starting it.');
        broadcast({ type: 'local.restarting' });
        opts.update!.restart(room);
      },
      (err: Error) => showUpdate({ state: 'failed', note: err.message }),
    );
  }
  /** Whether the relay says making a room needs its password. Null until it has said. */
  let relayAsks: boolean | null = null;
  /** Whether the relay says it can host a room in the cloud now. */
  let relayCloud = false;
  /** Whether the relay says a room's repository can go through the GitHub App now, with the app's install link. */
  let relayGitHub: { install: string } | null = null;
  /** Asks the relay again, and tells the page if the answer changed. */
  async function lookForPassword(): Promise<void> {
    const said = await relayOffers(opts.relayUrl);
    if (!said) return;
    const asks = said.password ?? relayAsks;
    if (asks === relayAsks && said.cloud === relayCloud && said.github?.install === relayGitHub?.install) return;
    relayAsks = asks;
    relayCloud = said.cloud;
    relayGitHub = said.github;
    broadcast(initMessage());
  }
  const savedPassword = (): string => config.relayPasswords?.[opts.relayUrl] ?? '';
  function forgetPassword(): void {
    if (!config.relayPasswords) return;
    delete config.relayPasswords[opts.relayUrl];
    saveConfig();
  }

  const visualKey = randomBytes(16).toString('hex');
  let runnerInfo = await opts.runner.info();
  /** Signing in for hosting, where this copy of the app can. What changes is told to every page that is open. */
  const hostSignIn = opts.runner.hostSignIn ?? null;
  const codexHostSignIn = opts.runner.codexHostSignIn ?? null;
  const signInFor = (provider: Provider | undefined) => (provider === 'openai' ? codexHostSignIn : hostSignIn);
  /** What this computer can do for rooms on one provider: Claude Code's readiness for Claude rooms, Codex's for rooms on OpenAI. */
  const infoFor = (provider: Provider): RunnerInfo => runnerInfo.providers?.[provider] ?? runnerInfo;
  /** The provider of the room this computer is in, Claude when it is in none. */
  const roomProvider = (): Provider => (session?.view ? providerOf(session.view.settings) : 'claude');
  const sockets = new Set<WebSocket>();
  let session: RoomSession | null = null;
  let entering = false;
  const fileCache = new FileCache(opts.dataDir);
  /** Files the page has handed over for messages in the current room. */
  const attached = new Map<string, LocalFile>();

  let preview: PreviewState = { state: 'off' };
  /** What the preview is shown through, so that a person can point at something in it. */
  const front = createPreviewFront({
    allowed: () => ['127.0.0.1', 'localhost', ...(opts.networkAddresses ?? [])].map((name) => `http://${name}:${boundPort}`),
    network: opts.networkAddresses ?? [],
  });
  /** The address to show a running project at: through the door where it can be opened, and directly where it cannot. */
  const fronted = (address: string): Promise<string> => front.show(address).catch(() => address);
  const showPreview = (next: PreviewState) => {
    // A preview that is not running needs no door. One is made again when it is.
    if (next.state === 'off' || next.state === 'failed') front.close();
    preview = next;
    broadcast({ type: 'local.preview', ...next });
    // The Preview tool may not be open in the page, so the reason a preview failed is also shown where other problems are.
    if (next.state === 'failed' && next.note) broadcast({ type: 'local.error', message: next.note });
  };
  const roomWorkspace = () => {
    const view = session?.view;
    return opts.workspaces && view?.settings.workspace ? opts.workspaces.for(view.id, view.settings.workspace, repositoryMoved(view.events), view.branch) : null;
  };
  /** The repository the room was working in when this computer last looked, to notice when it moves. */
  let placed: WorkspaceSettings | null = null;
  // A repository that goes through the GitHub App is reached with a pass from the relay, for the room this app is in. A
  // room's machine in the cloud has its own way, set before this, with the room's token.
  if (opts.workspaces && !opts.workspaces.router) {
    opts.workspaces.router = async (roomId) => {
      const current = session;
      if (!current?.view || current.view.id !== roomId) throw new Error('This computer is not in that room now, so it has no pass to its repository.');
      const given = await current.gitPass();
      return passRoute(given.url, given.pass);
    };
  }

  /** The command the person is running in their container, from the Terminal tool. */
  let shell: { id: string; command: string; run: ShellRun | null; said: boolean } | null = null;

  async function startShell(command: string, fail: (message: string) => void): Promise<void> {
    const current = session;
    const workspace = roomWorkspace();
    if (!current?.view || !workspace) return fail('The terminal is for rooms that work in a shared repository.');
    if (shell) return fail('A command is still running. Stop it, or wait for it to end.');
    const text = command.trim();
    if (!text) return;
    if (text.length > 4000) return fail('That command is too long to run from here.');
    const id = randomBytes(6).toString('hex');
    const mine = { id, command: text, run: null as ShellRun | null, said: false };
    shell = mine;
    broadcast({ type: 'local.shell', id, phase: 'start', command: text });
    let ended: { code: number | null; note?: string };
    try {
      // With a turn of this person's under way the files are mid-change, so they are left as they are.
      await workspace.openShell(current.view.workspaceRev, (note) => broadcast({ type: 'local.shell', id, phase: 'note', text: note }), !current.busy);
      if (shell !== mine) return;
      mine.run = await workspace.shell(text, (out) => broadcast({ type: 'local.shell', id, phase: 'out', text: out }));
      // Asked to stop while the command was being started: stop it now that there is something to stop.
      if (shell !== mine) mine.run.stop();
      ended = await mine.run.done;
    } catch (err) {
      ended = { code: null, note: (err as Error).message };
    }
    if (shell === mine) shell = null;
    if (!mine.said) broadcast({ type: 'local.shell', id, phase: 'end', ...ended });
  }

  function stopShell(): void {
    const current = shell;
    if (!current) return;
    if (current.run) return current.run.stop();
    // Still getting the container ready. Let go of it now; startShell sees that and ends the command when it can.
    shell = null;
    current.said = true;
    broadcast({ type: 'local.shell', id: current.id, phase: 'end', code: null, note: 'Stopped before it started.' });
  }

  /** Starts the preview, or starts it again after the container was stopped under it. */
  async function startPreview(): Promise<void> {
    const current = session;
    const workspace = roomWorkspace();
    if (!current?.view || !workspace) return showPreview({ state: 'failed', note: 'Previews are for rooms that work in a shared repository.' });
    showPreview({ state: 'starting', note: 'Starting the preview' });
    try {
      // With a turn of this person's under way the files are mid-change, so they are served as they are.
      const direct = await workspace.startPreview(current.view.workspaceRev, (note) => session === current && showPreview({ state: 'starting', note }), !current.busy);
      const address = await fronted(direct);
      if (session === current && preview.state === 'starting') showPreview({ state: 'on', address, rev: current.view?.workspaceRev ?? null, ...(front.key ? { networkKey: front.key } : {}) });
    } catch (err) {
      if (session === current) showPreview({ state: 'failed', note: (err as Error).message });
    }
  }

  /** Keeps a running preview in step with the room. */
  function followRoom(msg: SessionMessage): void {
    const current = session;
    const workspace = roomWorkspace();
    if (msg.type !== 'event' || preview.state !== 'on' || !current || !workspace) return;
    const mine = 'memberId' in msg.event && msg.event.memberId === current.memberId;
    if (msg.event.type === 'reply' && msg.event.workspace && mine && !msg.event.pushed) {
      // This person's own turn changed the files the preview serves. Tell the page, so it shows them.
      showPreview({ ...preview, rev: msg.event.workspace.rev });
    } else if (msg.event.type === 'reply' && msg.event.workspace && (!current.busy || (mine && msg.event.pushed))) {
      // Someone else's turn changed the files, or this person brought in commits of their own, which their
      // container has not seen either. Bring this computer's copy to the same commit.
      const rev = msg.event.workspace.rev;
      workspace
        .followPreview(rev, () => {})
        .then(() => session === current && preview.state === 'on' && showPreview({ ...preview, rev }))
        .catch((err: Error) => session === current && showPreview({ state: 'failed', note: err.message }));
    } else if (msg.event.type === 'turn_failed' && mine) {
      // A turn of this person's that fails stops the container, and the preview with it.
      void startPreview();
    }
  }

  /**
   * Keeps this computer in step when the room's settings change: on the change itself, and on coming back
   * to a room that changed while the connection was down.
   */
  function followSetup(msg: SessionMessage): void {
    const current = session;
    const view = current?.view;
    const changed = msg.type === 'event' && msg.event.type === 'settings';
    if (!current || !view || !(changed || msg.type === 'welcome')) return;
    if (changed) noteRoom();
    if (sameWorkspace(placed, view.settings.workspace)) return;
    placed = view.settings.workspace;
    // The preview and the terminal belong to the repository the room has left. Stopping the container ends both;
    // the next thing that needs one makes it again for the repository the room is in now.
    stopShell();
    if (preview.state !== 'off') showPreview({ state: 'off' });
    void opts.runner.release?.(view.id).catch(() => {});
    // Docker and git may never have been looked for, or may have been started since.
    if (view.settings.workspace && !runnerInfo.workspace.ready) {
      void opts.runner.info().then((info) => {
        runnerInfo = info;
        if (session === current) broadcast(initMessage());
      });
    }
  }

  /** The rooms this computer holds a seat in. Rooms known to be on another relay are left out. */
  function knownRooms(): KnownRoom[] {
    const rooms: KnownRoom[] = [];
    for (const id of Object.keys(config.memberKeys)) {
      const note = config.rooms[id];
      if (note && note.relay !== opts.relayUrl) continue;
      // A room joined before codes were apart from ids has its id as its code.
      rooms.push({ id, code: note?.code ?? id, repo: note?.repo ?? null, people: note?.people ?? [], model: note?.model ?? null, ...(note?.provider === 'openai' ? { provider: 'openai' as const } : {}), lastUsed: note?.lastUsed ?? null });
    }
    return rooms.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  }

  /** Writes down what the room looks like now, so the start page can describe it later. */
  function noteRoom(current: RoomSession | null = session): void {
    const view = current?.view;
    if (!current || !view) return;
    config.rooms[view.id] = {
      relay: opts.relayUrl,
      code: view.code || view.id,
      repo: view.settings.workspace?.repo ?? null,
      people: view.members.filter((m) => m.id !== current.memberId && !m.gone).map((m) => m.name),
      model: view.settings.model,
      ...(providerOf(view.settings) === 'openai' ? { provider: 'openai' as const } : {}),
      lastUsed: Date.now(),
    };
    saveConfig();
  }

  function forgetRooms(ids: string[]): void {
    for (const id of ids) {
      if (id === session?.view?.id) continue;
      delete config.memberKeys[id];
      delete config.rooms[id];
    }
    saveConfig();
  }

  /**
   * The room this computer has a seat in that `typed` names: by its id, or by its code as last heard. Null for a
   * room this computer has no seat in, or whose code changed while it was away.
   */
  function seatFor(typed: string): string | null {
    // A seat on another relay is never offered here. Its key would go to this relay, and a room's id is no secret:
    // whoever runs this relay could take the key to the other one and sit in that seat. A room noted with no
    // relay was joined before rooms were noted, and is counted as this relay's, as on the start page.
    const here = (id: string): boolean => !config.rooms[id] || config.rooms[id]!.relay === opts.relayUrl;
    if (config.memberKeys[typed] && here(typed)) return typed;
    return Object.keys(config.memberKeys).find((id) => config.rooms[id]?.code === typed && here(id)) ?? null;
  }

  const broadcast = (msg: UiMessage) => {
    const data = JSON.stringify(msg);
    for (const socket of sockets) if (socket.readyState === socket.OPEN) socket.send(data);
  };
  hostSignIn?.onChange((hostAuth) => broadcast({ type: 'local.hostAuth', hostAuth }));
  void hostSignIn?.check();
  codexHostSignIn?.onChange((hostAuth) => broadcast({ type: 'local.hostAuth', hostAuth, provider: 'openai' }));
  void codexHostSignIn?.check();

  const initMessage = (): UiMessage => ({
    type: 'local.init',
    version: opts.version,
    relayUrl: opts.relayUrl,
    name: config.name,
    runner: runnerInfo,
    visualKey,
    preview,
    rooms: knownRooms(),
    shell: shell ? { id: shell.id, command: shell.command } : null,
    build: BUILD.commit,
    update,
    inviteBase: opts.inviteBase ?? null,
    invited,
    relayPassword: savedPassword() ? 'saved' : relayAsks ? 'needed' : 'none',
    relayCloud,
    relayGitHub,
    hostAuth: hostSignIn?.state ?? null,
    codexHostAuth: codexHostSignIn?.state ?? null,
    room:
      session?.view && session.memberId
        ? {
            memberId: session.memberId,
            status: session.status,
            pendingText: session.pending?.text ?? null,
            snapshot: {
              ...session.view,
              protocol: 0,
              createdAt: 0,
              sessionId: null,
              workspaceRev: null,
              // The relay's time as of now, so that a page opened later counts a running turn's times right.
              now: roomNow(session.view),
            },
          }
        : null,
  });

  /** `keepPassword` is a password the person typed for this relay, saved once the relay has taken it. */
  async function enter(target: { create: true; settings?: Partial<RoomSettings>; password?: string; cloud?: true } | { join: string }, name: string, keepPassword?: string): Promise<void> {
    if (session || entering) throw new Error('Already in a room. Leave it first.');
    const cleanName = name.trim().slice(0, LIMITS.nameChars);
    if (!cleanName) throw new Error('Enter a name first.');
    entering = true;
    try {
      config.name = cleanName;
      const code = 'join' in target ? normalizeRoomCode(target.join) : null;
      // The seat is kept by the room's id. A code typed for a room this computer is already in finds the same seat.
      const known = code ? seatFor(code) : null;
      const memberKey = (known && config.memberKeys[known]) || randomBytes(24).toString('hex');
      const next = new RoomSession({
        relayUrl: opts.relayUrl,
        name: cleanName,
        memberKey,
        // A room this computer has a seat in is asked for by its id, which never changes: the code typed may be
        // one the owner has changed since, and the id still lets the seat's holder back in.
        target: code ? { join: known ?? code } : target,
        runner: opts.runner,
        files: fileCache,
        // An app started to host does so in the room it was started for, and in no other. If it finds it may not host
        // that room, as when the program the room runs on is signed in with a plan, there is nothing for it to do.
        ...(opts.host && code && (code === normalizeRoomCode(opts.host.room) || (known !== null && known === seatFor(normalizeRoomCode(opts.host.room))))
          ? { host: { limitUsd: opts.host.limitUsd }, onHostRefused: (why: string) => opts.host?.failed?.(why) }
          : {}),
        client: `co-op-mode/${opts.version}`,
        onMessage: (msg) => {
          if (session !== next) return;
          broadcast(msg);
          followSetup(msg);
          followRoom(msg);
          if (msg.type === 'members' || msg.type === 'code') noteRoom();
          if (msg.type === 'local.gone') shutOut(msg);
          // The relay has moved on to a newer build than this one: see whether it has that build to hand out.
          if (msg.type === 'error' && msg.code === 'version') void lookForUpdate();
        },
      });
      const room = await next.start();
      config.memberKeys[room.id] = memberKey;
      if (keepPassword) config.relayPasswords = { ...config.relayPasswords, [opts.relayUrl]: keepPassword };
      session = next;
      invited = null;
      placed = room.settings.workspace ?? null;
      noteRoom();
      // Docker may have been started since this app was, so look again before saying a workspace room can't run here.
      if (room.settings.workspace && !runnerInfo.workspace.ready) runnerInfo = await opts.runner.info();
      broadcast(initMessage());
      opts.log(`joined room ${room.id} as ${cleanName}`);
    } finally {
      entering = false;
    }
  }

  /** Leaves the room this computer is in: stops what belongs to it here, and goes back to the start page. */
  function closeRoom(): void {
    front.close();
    preview = { state: 'off' };
    placed = null;
    stopShell();
    const roomId = session?.view?.id;
    noteRoom();
    // A host that leaves takes its hosting with it, so that nobody's message waits for a host that is not coming back.
    if (session?.hosting) void session.setHost(false);
    session?.close();
    session = null;
    attached.clear();
    if (roomId) void opts.runner.release?.(roomId);
    broadcast({ type: 'local.left' });
    broadcast(initMessage());
  }

  /**
   * The seat in this room is no more: the owner removed this person, or the relay no longer lets it in. The
   * room comes off the list, since there is no way back into it with this seat, and the page says why.
   */
  function shutOut(msg: Extract<SessionMessage, { type: 'local.gone' }>): void {
    const roomId = session?.view?.id;
    const note = msg.removed
      ? `${msg.message} It was taken off your list of rooms.`
      : 'You can no longer get into the room you were in: the owner may have removed you, or the relay no longer has it. It was taken off your list of rooms.';
    if (session?.hosting) session.hosting = null;
    closeRoom();
    if (roomId) {
      forgetRooms([roomId]);
      broadcast(initMessage());
    }
    broadcast({ type: 'local.error', message: note });
    opts.log(note);
    // An app started only to host this room has nothing left to do.
    opts.host?.failed?.(note);
  }

  /**
   * Asks the relay for the page that connects a repository to the room through the GitHub App, and sends it to the page,
   * which opened a window for it. Nothing is changed until the cloud service has the grant and the relay has recorded it.
   */
  function connectRepository(asked: { repo: string; base?: string; image?: string; browser?: boolean }): void {
    const current = session;
    if (!current) return broadcast({ type: 'local.github', error: 'Join a room first.' });
    const image = asked.image || (asked.browser ? BROWSER_IMAGE : undefined);
    current.githubStart(String(asked.repo ?? '').trim(), asked.base || null, image).then(
      (page) => broadcast({ type: 'local.github', url: page.url, repo: page.repo }),
      (err: Error) => broadcast({ type: 'local.github', error: err.message }),
    );
  }

  /** Whether this room's turns are run by a host that is some other computer than this one. */
  const hostedElsewhere = (): boolean => !!session?.view?.host && session.view.host.memberId !== session.memberId;
  /**
   * Whether this computer is the room's host, signed in with a key for it and able to run turns. Its person's own
   * messages then run on that sign-in, so their own sign-in does not have to be ready.
   */
  const hostingReady = (): boolean => {
    const auth = signInFor(roomProvider());
    return !!session?.view?.host && session.view.host.memberId === session.memberId && auth?.state.status === 'key' && !auth.state.problem;
  };

  function onCommand(cmd: UiCommand, socket: WebSocket): void {
    const fail = (message: string, form?: 'create' | 'join', field?: 'password') =>
      socket.send(JSON.stringify({ type: 'local.error', message, ...(form ? { form } : {}), ...(field ? { field } : {}) } satisfies UiMessage));
    switch (cmd.type) {
      case 'ui.hello':
        socket.send(JSON.stringify(initMessage()));
        // A page opened later should know whether the relay has started or stopped asking for a password since.
        void lookForPassword();
        return;
      case 'ui.forgetPassword':
        forgetPassword();
        broadcast(initMessage());
        return;
      case 'ui.create': {
        // The relay checks these; anything left out gets the default. A seat in a browser asks by the same rules.
        const settings = settingsAsked(cmd);
        // A password typed now is tried, and saved if the relay takes it. Otherwise the one saved for this relay is sent.
        const typed = typeof cmd.password === 'string' ? cmd.password : '';
        const saved = savedPassword();
        const password = typed || saved;
        // A repository through the GitHub App is connected once the room is made: the room starts without it.
        const connect = cmd.connect && typeof cmd.connect.repo === 'string' && cmd.connect.repo.trim() ? cmd.connect : null;
        if (connect) settings.workspace = null;
        enter({ create: true, settings, ...(password ? { password } : {}), ...(cmd.cloud === true ? { cloud: true as const } : {}) }, String(cmd.name ?? ''), typed || undefined).then(
          () => connect && connectRepository(connect),
          (err: Error & { code?: string }) => {
          // The relay's cloud service may have gone since the page was drawn: the page is told how things stand now.
          if (err.code === 'no_cloud') void lookForPassword();
          if (err.code === 'version') void lookForUpdate();
          if (err.code !== 'password') return fail(err.message, 'create');
          // The relay wants its password, whether or not it said so before. A saved one it turned down is wrong,
          // perhaps changed since, so it is dropped and the page asks for it again.
          relayAsks = true;
          if (password && !typed) forgetPassword();
          broadcast(initMessage());
          fail(err.message, 'create', 'password');
          // The page opened a window for GitHub when the room was asked for. It is told there is nothing to show in it.
          if (connect) broadcast({ type: 'local.github', error: err.message });
        },
        );
        return;
      }
      case 'ui.github':
        if (!session) return fail('Join a room first.');
        return connectRepository(cmd);
      case 'ui.join': {
        const code = normalizeRoomCode(String(cmd.code ?? ''));
        enter({ join: code }, String(cmd.name ?? '')).catch((err: Error & { code?: string }) => {
          // A relay that speaks another version of the protocol may well have the build that speaks it.
          if (err.code === 'version') void lookForUpdate();
          const known = seatFor(code);
          // Only "no room" means the room is gone. Being asked to slow down says nothing about it.
          if (err.code !== 'no_room' || !known) return fail(err.message, 'join');
          // The relay removes rooms nobody has used for a long time, and the owner may have removed this person.
          // Either way there is nothing left to come back to.
          const shown = config.rooms[known]?.code ?? known;
          forgetRooms([known]);
          broadcast(initMessage());
          fail(`Room ${shown} is no longer on the relay, or you were removed from it, so it was taken off your list.`, 'join');
        });
        return;
      }
      case 'ui.shell':
        void startShell(String(cmd.command ?? ''), fail);
        return;
      case 'ui.shell.stop':
        stopShell();
        return;
      case 'ui.update':
        return takeUpdate(fail);
      case 'ui.forget':
        forgetRooms((Array.isArray(cmd.codes) ? cmd.codes : []).map((code) => normalizeRoomCode(String(code))));
        broadcast(initMessage());
        return;
      case 'ui.send': {
        if (!session) return fail('Join a room first.');
        // In a room with a host, the host runs the turn, so nothing has to be ready on this computer.
        const elsewhere = hostedElsewhere();
        const ready = infoFor(roomProvider());
        if (!elsewhere && !ready.ready && !hostingReady()) return fail(ready.problems[0] ?? 'The runner is not ready.');
        const current = session;
        const text = String(cmd.text ?? '');
        const files: LocalFile[] = [];
        for (const id of Array.isArray(cmd.attachments) ? cmd.attachments : []) {
          const file = attached.get(String(id));
          if (!file) return fail('An attached file was not found. Attach it again.');
          const hidden = whyNotShown(file, roomProvider());
          if (hidden && !current.view?.settings.workspace) return fail(notSentSaid(file.name, hidden));
          files.push(file);
        }
        const pointed = current.view?.settings.workspace ? cmd.pointed : undefined;
        if (elsewhere || !current.view?.settings.workspace || runnerInfo.workspace.ready) return current.sendPrompt(text, files, undefined, undefined, undefined, pointed);
        // A room with a workspace needs Docker and git here. Check again in case they were started just now.
        void opts.runner.info().then((info) => {
          runnerInfo = info;
          broadcast(initMessage());
          if (info.workspace.ready) current.sendPrompt(text, files, undefined, undefined, undefined, pointed);
          else fail(info.workspace.problems[0] ?? 'This computer cannot run a room with a shared repository.');
        });
        return;
      }
      case 'ui.chat':
        if (!session) return fail('Join a room first.');
        return session.sendChat(String(cmd.text ?? ''));
      case 'ui.settings': {
        if (!session) return fail('Join a room first.');
        // The relay checks the values. Only what the page named is sent on.
        const change: Partial<RoomSettings> = {};
        if (typeof cmd.model === 'string') change.model = cmd.model;
        if (typeof cmd.effort === 'string') change.effort = cmd.effort as Effort;
        if (typeof cmd.web === 'boolean') change.web = cmd.web;
        if (typeof cmd.agents === 'string') change.agents = cmd.agents as AgentLevel;
        return session.changeSettings(change);
      }
      case 'ui.repository': {
        if (!session) return fail('Join a room first.');
        const repo = typeof cmd.repo === 'string' ? cmd.repo.trim() : '';
        // As when a room is made: a room where Claude gets a browser uses the image that has one, unless an image was named.
        const workspace = repo ? { repo, base: cmd.base || null, image: cmd.image || (cmd.browser ? BROWSER_IMAGE : undefined), ...(cmd.access === 'app' ? { access: 'app' } : {}) } : null;
        return session.changeSettings({ workspace } as Partial<RoomSettings>);
      }
      case 'ui.task':
        if (!session) return fail('Join a room first.');
        return session.changeTask(cmd.change);
      case 'ui.watch':
        if (!session) return fail('Join a room first.');
        return session.setWatch(cmd.on === true);
      case 'ui.fresh': {
        if (!session) return fail('Join a room first.');
        const kind = cmd.kind === 'empty' ? 'empty' : 'summary';
        // Claude writes the note for a summary, so this computer has to be able to run a turn. Starting from nothing needs no Claude.
        const ready = infoFor(roomProvider());
        if (kind === 'summary' && !ready.ready && !hostedElsewhere() && !hostingReady()) return fail(ready.problems[0] ?? 'The runner is not ready.');
        return session.startFresh(kind, String(cmd.keep ?? '').slice(0, 4000));
      }
      case 'ui.pickup':
        if (!session) return fail('Join a room first.');
        if (!session.view?.settings.workspace) return fail('This room has no shared repository to bring commits into.');
        return session.pickUp();
      case 'ui.catchup': {
        if (!session) return fail('Join a room first.');
        const repository = session.view?.settings.workspace;
        if (!repository) return fail('This room has no shared repository, so there is no branch to catch up.');
        if (!cmd.withClaude) return session.catchUp();
        if (!runnerInfo.ready) return fail(runnerInfo.problems[0] ?? 'The runner is not ready.');
        return session.mergeWithClaude(repository.base);
      }
      case 'ui.host': {
        if (!session) return fail('Join a room first.');
        const limitUsd = typeof cmd.limitUsd === 'number' && cmd.limitUsd > 0 ? cmd.limitUsd : null;
        return void session.setHost(cmd.on === true, limitUsd);
      }
      case 'ui.hostAuth.start': {
        const auth = signInFor(cmd.provider);
        if (!auth) return fail('This copy of the app cannot sign in for hosting.');
        return void auth.start();
      }
      case 'ui.hostAuth.cancel':
        return signInFor(cmd.provider)?.cancel();
      case 'ui.hostAuth.signOut': {
        const auth = signInFor(cmd.provider);
        if (!auth) return fail('This copy of the app cannot sign in for hosting.');
        // The room would be left with a host that can no longer run anything.
        if (session?.hosting && roomProvider() === (cmd.provider ?? 'claude')) return fail('This computer is hosting the room. Stop hosting first, then sign out.');
        return void auth.signOut();
      }
      case 'ui.hostAuth.status':
        return void signInFor(cmd.provider)?.check();
      case 'ui.cancel':
        session?.cancel();
        return;
      case 'ui.steer':
        if (!session) return fail('Join a room first.');
        return session.steer(String(cmd.text ?? ''));
      case 'ui.withdraw':
        return session?.withdraw(String(cmd.requestId ?? ''));
      case 'ui.queue.move':
        if (!session) return fail('Join a room first.');
        return session.moveQueued(String(cmd.requestId ?? ''), typeof cmd.before === 'string' ? cmd.before : null);
      case 'ui.queue.plus':
        if (!session) return fail('Join a room first.');
        return session.plusQueued(String(cmd.requestId ?? ''), cmd.on === true);
      case 'ui.queue.take': {
        if (!session) return fail('Join a room first.');
        // It runs here, on this person's own account, so this computer has to be able to run a turn, as for any message of
        // theirs: with Claude Code in a Claude room, and with Codex, on their own sign-in, in a room on OpenAI.
        const ready = infoFor(roomProvider());
        if (!ready.ready) return fail(ready.problems[0] ?? 'The runner is not ready.');
        if (session.view?.settings.workspace && !runnerInfo.workspace.ready) return fail(runnerInfo.workspace.problems[0] ?? 'This computer cannot run a room with a shared repository.');
        return session.takeQueued(String(cmd.requestId ?? ''));
      }
      case 'ui.queue.edit':
        if (!session) return fail('Join a room first.');
        return session.editQueued(String(cmd.requestId ?? ''), String(cmd.text ?? ''));
      case 'ui.typing':
        if (cmd.to !== 'claude' && cmd.to !== 'chat') return;
        return session?.typing(cmd.to, cmd.on === true);
      case 'ui.stop':
        session?.stopOther();
        return;
      case 'ui.preview': {
        if (cmd.on) return void startPreview();
        const workspace = roomWorkspace();
        showPreview({ state: 'off' });
        void workspace?.stopPreview().catch(() => {});
        return;
      }
      case 'ui.leave':
        return closeRoom();
      case 'ui.remove':
        if (!session) return fail('Join a room first.');
        return session.removeMember(String(cmd.memberId ?? ''), cmd.newCode === true);
      case 'ui.code':
        if (!session) return fail('Join a room first.');
        return session.changeCode();
      case 'ui.owner':
        if (!session) return fail('Join a room first.');
        return session.setOwner(String(cmd.memberId ?? ''));
    }
  }

  const networkAddresses = opts.networkAddresses ?? [];
  // Only names this server answers to are accepted, so a page on another site cannot reach it through DNS rebinding.
  const hostNames = ['127.0.0.1', 'localhost', ...networkAddresses];
  const knownHost = (req: IncomingMessage, port: number) => hostNames.some((name) => req.headers.host === `${name}:${port}`);

  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(JSON.stringify(body));

  /** Takes in a file the page wants to attach, or a smaller copy of an image for Claude to look at. */
  async function upload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const current = session;
    const roomId = current?.view?.id;
    if (!current || !roomId) return void json(res, 409, { error: 'Join a room first.' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > LIMITS.fileBytes) return void json(res, 413, { error: `That file is larger than ${LIMITS.fileBytes / 1024 / 1024} MB.` });
      chunks.push(chunk as Buffer);
    }
    const bytes = Buffer.concat(chunks);
    if (!bytes.length) return void json(res, 400, { error: 'That file is empty.' });
    const what = classify(bytes);

    const original = url.searchParams.get('smaller');
    if (original) {
      const file = attached.get(original);
      if (!file || file.kind !== 'image' || what.kind !== 'image') return void json(res, 400, { error: 'That is not a copy of an attached image.' });
      file.smaller = { file: fileCache.write(roomId, file.id, bytes, '.smaller'), mediaType: what.mediaType! };
      return void json(res, 200, { ok: true });
    }

    const id = randomUUID();
    const file: LocalFile = { id, name: safeFileName(url.searchParams.get('name')), kind: what.kind, size: bytes.length, mediaType: what.mediaType, file: '' };
    // Without a container to put it in, a file Claude cannot be shown would be of no use. A large image is let through: its smaller copy follows.
    const provider = current.view ? providerOf(current.view.settings) : 'claude';
    const hidden = whyNotShown(file, provider);
    if (hidden && file.kind !== 'image' && !current.view?.settings.workspace) {
      return void json(res, 415, { error: notAttachedSaid(file.name, hidden, provider) });
    }
    file.file = fileCache.write(roomId, id, bytes);
    attached.set(id, file);
    json(res, 200, { id, name: file.name, kind: file.kind, size: file.size });
  }

  /** Serves an attached file to the page: this person's own, or one from the room's log, fetched from the relay. */
  async function download(res: ServerResponse, id: string): Promise<void> {
    const known: Pick<Attachment, 'id' | 'name'> | undefined =
      attached.get(id) ?? session?.view?.events.flatMap((e) => (e.type === 'prompt' || e.type === 'reply' ? (e.attachments ?? []) : [])).find((f) => f.id === id);
    if (!session || !known) return void res.writeHead(404).end();
    const bytes = readFileSync(await session.fetchFile(known));
    const what = classify(bytes);
    // Only real pictures are shown in the page. Anything else is saved to disk, never opened, because it would
    // otherwise run as part of this page and could act as the person using it.
    const headers: Record<string, string> = {
      'content-type': what.kind === 'image' ? what.mediaType! : 'application/octet-stream',
      'content-disposition': `${what.kind === 'image' ? 'inline' : 'attachment'}; filename="${safeFileName(known.name).replace(/[^\x20-\x7e]/g, '_')}"`,
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
    };
    res.writeHead(200, headers).end(bytes);
  }

  /** What commits changed, kept once read, because a commit never changes. */
  const changesRead = new Map<string, CommitChanges>();

  /** Tells the page what one of the room's commits changed, file by file. */
  async function changes(res: ServerResponse, rev: string): Promise<void> {
    const view = session?.view;
    const workspace = roomWorkspace();
    // Only commits the room itself made can be asked about, so the page cannot be used to read anything else in the repository.
    // A room that has moved has commits in more than one repository. Only the ones in the repository it is in now can be read.
    const here = view?.settings.workspace?.repo;
    const where = view ? repositoryAt(view) : () => null;
    const revs = !view || !here ? [] : view.events.flatMap((e) => (e.type === 'reply' && e.workspace && where(e.seq) === here ? [e.workspace.rev] : []));
    if (!revs.includes(rev)) return void json(res, 404, { error: "That is not one of this room's commits in the repository it works in now." });
    if (!view || !workspace) return void json(res, 503, { error: 'This copy of the app was started without access to repositories.' });
    // What a turn changed is the difference from the commit the room was at before it, which covers several commits brought in at once.
    const before = revs[revs.indexOf(rev) - 1] ?? null;
    const key = `${view.id} ${rev}`;
    let found = changesRead.get(key);
    if (!found) {
      try {
        found = await workspace.changes(rev, before);
      } catch (err) {
        return void json(res, 502, { error: (err as Error).message });
      }
      changesRead.set(key, found);
      if (changesRead.size > 40) changesRead.delete(changesRead.keys().next().value!);
    }
    json(res, 200, found);
  }

  /**
   * Serves one visual from a reply as a page of its own, for the frame the chat shows it in.
   * The HTML was written by Claude, and anything Claude read may have shaped it, so it is treated as
   * hostile: the headers seal the page off from this app, from the network and from the person's browser.
   */
  function visual(res: ServerResponse, seq: number, index: number): void {
    const reply = session?.view?.events.find((e) => e.seq === seq);
    const code = reply?.type === 'reply' ? visualBlocks(reply.text)[index] : undefined;
    if (code === undefined) return void res.writeHead(404).end();
    res.writeHead(200, VISUAL_HEADERS).end(visualDocument(code));
  }

  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const shown = /^\/visual\/(\d+)\/(\d+)$/.exec(url.pathname);
    if (shown) {
      if (!knownHost(req, boundPort) || url.searchParams.get('k') !== visualKey || req.method !== 'GET') return void res.writeHead(404).end();
      return visual(res, Number(shown[1]), Number(shown[2]));
    }
    if (url.pathname === '/upload' || url.pathname.startsWith('/file/') || url.pathname.startsWith('/changes/')) {
      const origin = req.headers.origin;
      const sameSite = origin === undefined || hostNames.some((name) => origin === `http://${name}:${boundPort}`);
      if (!knownHost(req, boundPort) || url.searchParams.get('t') !== token || !sameSite) return void res.writeHead(404).end();
      const fileId = url.pathname.slice('/file/'.length);
      const work =
        url.pathname === '/upload' && req.method === 'POST' && origin !== undefined
          ? upload(req, res, url)
          : req.method === 'GET' && url.pathname.startsWith('/changes/')
            ? changes(res, url.pathname.slice('/changes/'.length))
            : req.method === 'GET' && url.pathname.startsWith('/file/') && isFileId(fileId)
              ? download(res, fileId)
              : Promise.resolve(void res.writeHead(404).end());
      work.catch((err: Error) => {
        opts.log(`file request failed: ${err.message}`);
        if (!res.headersSent) json(res, 500, { error: err.message });
        else res.end();
      });
      return;
    }
    const path = (req.url ?? '/').split('?')[0]!;
    const name = path === '/' ? 'index.html' : path.slice(1);
    const body = assets[name];
    // Browsers that do not read the page's icon link still ask for this one. There is none, and saying so costs nothing.
    if (name === 'favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (!knownHost(req, boundPort) || req.method !== 'GET' || body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        'content-type': MIME[name] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'content-security-policy':
          name === 'favicon.svg'
            ? FAVICON_POLICY
            : // The preview of a room's project is shown in a frame. It runs on this computer, on a port Docker picks.
              `default-src 'self'; connect-src 'self' ${hostNames.map((name) => `ws://${name}:*`).join(' ')}; frame-src 'self' ${hostNames.filter((name) => name !== 'localhost').map((name) => `http://${name}:*`).join(' ')}; base-uri 'none'; form-action 'none'`,
        'x-content-type-options': 'nosniff',
      })
      .end(body);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const origin = req.headers.origin ?? '';
    const originOk = hostNames.some((name) => origin === `http://${name}:${boundPort}`);
    if (url.pathname !== '/ui' || url.searchParams.get('t') !== token || !originOk || !knownHost(req, boundPort)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      ws.on('error', () => ws.close());
      ws.on('message', (raw) => {
        try {
          onCommand(JSON.parse(raw.toString()) as UiCommand, ws);
        } catch (err) {
          opts.log(`bad UI command: ${(err as Error).message}`);
        }
      });
    });
  });

  let boundPort = opts.port;
  await listenOnFreePort(http, opts.port, networkAddresses.length ? '0.0.0.0' : '127.0.0.1', (port) => (boundPort = port));
  const url = `http://127.0.0.1:${boundPort}/?t=${token}`;
  const networkUrls = networkAddresses.map((address) => `http://${address}:${boundPort}/?t=${token}`);

  if (opts.room) {
    if (config.name) {
      const joinAtStart = (): void => {
        enter({ join: opts.room! }, config.name).catch((err: Error & { code?: string }) => {
          opts.log(`could not join ${opts.room}: ${err.message}`);
          // A host with no room has nothing to do. When the trouble is an older build, the newer one is on its way instead.
          if (err.code === 'version') void lookForUpdate();
          // Asked to wait because of guesses from this network: the room may well be there, so a host tries again.
          else if (err.code === 'slow_down' && opts.host) setTimeout(() => !session && joinAtStart(), 60_000).unref();
          else opts.host?.failed?.(err.message);
        });
      };
      joinAtStart();
    }
    else opts.log(`Room ${normalizeRoomCode(opts.room)} is filled in on the page. Enter your name there to join it.`);
  }
  if (opts.open) openBrowser(url);
  void lookForUpdate();
  void lookForPassword();
  const updateTimer = setInterval(() => void lookForUpdate(), 60 * 60_000);
  updateTimer.unref();

  return {
    url,
    networkUrls,
    port: boundPort,
    token,
    close: () =>
      new Promise<void>((done) => {
        clearInterval(updateTimer);
        // A sign-in for hosting that was under way is ended with the app.
        hostSignIn?.close();
        codexHostSignIn?.close();
        front.close();
        noteRoom();
        session?.close();
        for (const socket of sockets) socket.terminate();
        const released = opts.runner.release?.().catch(() => {}) ?? Promise.resolve();
        // Containers are stopped on the way out, but a Docker that never answers does not keep the app from closing.
        let waited: ReturnType<typeof setTimeout> | undefined;
        const enough = new Promise<void>((r) => {
          waited = setTimeout(r, opts.releaseWaitMs ?? 20_000);
        });
        void Promise.race([released, enough]).then(() => {
          clearTimeout(waited);
          wss.close(() => http.close(() => done()));
        });
      }),
  };
}

function safeJson(text: string): Partial<Config> {
  try {
    const parsed = JSON.parse(text) as Partial<Config>;
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

function listenOnFreePort(server: ReturnType<typeof createServer>, first: number, host: string, onBound: (port: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let port = first;
    const attempt = () => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && first !== 0 && port < first + 20) {
          port += 1;
          attempt();
        } else {
          reject(err);
        }
      });
      server.listen(port, host, () => {
        server.removeAllListeners('error');
        const address = server.address();
        onBound(typeof address === 'object' && address ? address.port : port);
        resolve();
      });
    };
    attempt();
  });
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    /* the URL is printed in the terminal as well */
  }
}
