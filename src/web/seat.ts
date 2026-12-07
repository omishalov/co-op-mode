import type { KnownRoom, UiCommand, UiMessage } from '../client/app.ts';
import type { RunnerInfo } from '../client/runners/types.ts';
import { classify, notAttachedSaid, notSentSaid, whyNotShown } from '../fileKind.ts';
import {
  BROWSER_IMAGE,
  LIMITS,
  OPENAI_NO_STEER,
  PROTOCOL_VERSION,
  normalizeRoomCode,
  providerOf,
  safeFileName,
  settingsAsked,
  type AgentLevel,
  type AttachmentKind,
  type ClientMessage,
  type Effort,
  type FreshKind,
  type Provider,
  type RelayMessage,
  type RoomSettings,
} from '../protocol.ts';
import { applyMessage, roomNow, viewFromSnapshot, type RoomView } from '../roomState.ts';
import { KEYS, readKept, type KeptStore } from '../ui/kept.ts';
import type { PageLink } from '../ui/link.ts';

/*
  A seat in a room, run in the browser itself: the relay-facing half of the app, behind the same ui.* commands and
  local.* messages the room's page already speaks. The relay serves the page and this with it, so someone with nothing
  installed can be a member of a room: read it, send to Claude or Codex, line up, edit, withdraw, +1, steer their own
  turn (not in a room on OpenAI, where Codex takes a turn's words once), talk in the room chat, attach files by the
  rules of the room's provider, and change the room's settings and their own.

  What it never does is run a turn or host. It tells the relay so when it says hello, and the relay never grants it a
  turn: its messages run on the room's host, and in a room with no host they wait in line for one, or until someone
  with the app takes them to send from their own computer.

  Its key to each seat is kept in the browser's own storage, under the relay's address, and nowhere else: never in an
  address, never sent anywhere but in the first thing said to the relay on each connection, as the app sends its own.
  Nothing here touches the page, so it can be tried out with a socket and a store of a test's own.
*/

/** What the seat needs of the socket to the relay. A browser's WebSocket has it, and so does the one tests use. */
export interface SeatSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export interface SeatOptions {
  /** The relay's WebSocket address, as the page reached the relay. */
  relayUrl: string;
  /** The relay's address for web pages: what invitations and watch links start with. */
  base: string;
  /** Where the seats are kept: the browser's own storage. Null when the browser keeps nothing for this page. */
  store: KeptStore | null;
  socket(url: string): SeatSocket;
  /** Whether making a room on this relay needs its password, as the relay says. Null when it could not be asked. */
  asksPassword(): Promise<boolean | null>;
  /**
   * Whether a room can be hosted in the cloud on this relay now, as it says in the same answer: it has a password for
   * making rooms and its cloud service is connected. Null when it could not be asked. Left out, the cloud is not offered.
   */
  cloudRooms?(): Promise<boolean | null>;
  /**
   * Whether a room's repository can go through the Co-op Mode GitHub App on this relay now, with the app's install link,
   * as the relay says in the same answer. Null when it cannot, or could not be asked. From protocol 18.
   */
  github?(): Promise<{ install: string } | null>;
  /** A room's code the page was opened with, after its "#", tidied and checked. */
  invited?: string | null;
  /** Fills these bytes with randomness fit for secrets. */
  random(bytes: Uint8Array): Uint8Array;
  /** Makes an address the page can show or save a file from, and lets it go again. */
  objectUrl(bytes: Uint8Array, type: string): string;
  revoke?(url: string): void;
  /** Puts the room's code in the page's address, after its "#", so that loading the page again comes back; or takes it out. */
  showCode?(code: string | null): void;
  /** Loads the page again, once, because the relay has moved on to a newer build. False when it already did, lately. */
  reload?(): boolean;
  /** How long to wait before the next try, after the connection dropped. Tests make it short. */
  retryMs?(tries: number): number;
}

/** What a seat in a browser keeps, under one name in the browser's storage. */
interface Kept {
  name: string;
  /** `provider` is there only for a room on OpenAI, as the app keeps it. */
  rooms: Record<string, { key: string; code: string; people: string[]; model: string | null; provider?: Provider; repo: string | null; lastUsed: number }>;
}

/** A file attached to the message being written, held in the page until the message is sent. */
interface Held {
  id: string;
  name: string;
  kind: AttachmentKind;
  size: number;
  bytes: Uint8Array;
}

type Target = { create: true; settings?: Partial<RoomSettings>; password?: string; cloud?: true } | { join: string };

/** Said wherever a seat in a browser is asked for what only the app can do. */
export const NEEDS_APP = 'That needs the app, on a computer of your own.';

/** What the page is told about running turns here: nothing can, and nothing has to. */
const NO_RUNNER: RunnerInfo = {
  kind: 'simulated',
  ready: false,
  summary: 'Nothing is installed: this page is your seat, and your messages run on the room\'s host.',
  problems: [NEEDS_APP],
  workspace: { ready: false, problems: [NEEDS_APP] },
  details: {},
};

const OPEN = 1;
const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Bytes as base64, in pieces, so that a large file does not overflow the call. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The shape a room's code has, once tidied: groups of four, as the relay makes them. */
const ROOM_SHAPE = /^[a-z0-9]{4}-[a-z0-9]{4}(-[a-z0-9]{4})?$/;

/** The room's code in the part of an address after "#", tidied as the app tidies one, or null when it is not one. */
export function codeFromHash(hash: string): string | null {
  let raw = '';
  try {
    raw = decodeURIComponent(hash.replace(/^#/, ''));
  } catch {
    return null;
  }
  const code = normalizeRoomCode(raw);
  return ROOM_SHAPE.test(code) ? code : null;
}

export class BrowserSeat implements PageLink {
  readonly kind = 'browser' as const;
  /** Always open: the seat is in the page itself. Whether it reaches the relay is said as local.status. */
  readonly open = true;

  private on: { open(): void; message(msg: UiMessage): void; close(): void } | null = null;
  private ws: SeatSocket | null = null;
  private view: RoomView | null = null;
  private memberId: string | null = null;
  private status: 'connecting' | 'online' | 'offline' = 'offline';
  private target: Target | null = null;
  private memberKey = '';
  private name = '';
  /** Set while the first hello for a room is unanswered, with the form on the start page that asked for it. */
  private entering: 'create' | 'join' | null = null;
  private closed = true;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private waitBeforeRetry: number | null = null;
  /** This person's message, from the moment it is sent until it is running or gone. One at a time, as the relay allows. */
  private pending: { requestId: string; text: string; fresh?: FreshKind; afterSeq: number } | null = null;
  /** A change of words to this person's waiting message, on its way to the relay. */
  private editing: { requestId: string; text: string; queuedAt: number } | null = null;
  /** Files attached to the message being written, or sent with one, by their id. */
  private held = new Map<string, Held>();
  /** Files on their way to or from the relay, by id. `resolve` gets the bytes, as base64, when one was asked for. */
  private fileWaiters = new Map<string, { resolve: (data?: string) => void; reject: (err: Error) => void }>();
  /** Files this page has an address for, by id, and those it is fetching. */
  private shown = new Map<string, string>();
  private fetching = new Map<string, Promise<string>>();
  /** What the relay gave this seat to ask for the room's visuals with. */
  private visualsKey = '';
  /** Whether the relay says making a room needs its password. Null until it has said. */
  private relayAsks: boolean | null = null;
  /** Whether the relay says a room can be hosted in the cloud now. */
  private relayCloud = false;
  /** Whether the relay says a room's repository can go through the GitHub App now, with the app's install link. */
  private relayGitHub: { install: string } | null = null;
  /** A repository to connect through the GitHub App as soon as the room this page is making is made. */
  private connectAfter: { repo: string; base?: string; image?: string; browser?: boolean } | null = null;
  /** The question about the GitHub App this page is waiting for the relay to answer, by its id. */
  private githubAsked: string | null = null;
  /** Whether the room's code the page was opened with has been acted on: filled in, or come back to. */
  private invitedUsed = false;
  private storage: boolean;
  private kept: Kept;

  constructor(private opts: SeatOptions) {
    this.storage = this.probe();
    this.kept = this.load();
  }

  /* ---------- what the page talks to ---------- */

  connect(on: { open(): void; message(msg: UiMessage): void; close(): void }): void {
    this.on = on;
    // The page sends its hello as soon as it is told the link is open, so it is told once it is ready to listen.
    queueMicrotask(() => on.open());
  }

  send(cmd: UiCommand): boolean {
    try {
      this.command(cmd);
    } catch (err) {
      this.fail((err as Error).message);
    }
    return true;
  }

  fileUrl(id: string): string {
    const shown = this.shown.get(id);
    if (shown) return shown;
    // A file this page attached itself is here already, so it can be shown without asking the relay for it.
    const held = this.held.get(id);
    if (!held) return '';
    const url = this.opts.objectUrl(held.bytes, held.kind === 'image' ? (classify(held.bytes).mediaType ?? 'application/octet-stream') : 'application/octet-stream');
    this.shown.set(id, url);
    return url;
  }

  visualUrl(seq: number, index: number): string {
    return `/room-visual/${encodeURIComponent(this.visualsKey)}/${seq}/${index}`;
  }

  /**
   * Takes in a file the person attached. What it is, is read from its bytes, as the app reads it, and a room that only
   * talks refuses one its assistant could not be shown, with the same reason: in a room on OpenAI that includes a PDF,
   * which Codex cannot be given. It stays in the page until the message is sent.
   */
  async attach(file: Blob, name: string): Promise<{ id: string; name: string; kind: string }> {
    if (!this.view) throw new Error('Join a room first.');
    if (file.size > LIMITS.fileBytes) throw new Error(`That file is larger than ${LIMITS.fileBytes / 1024 / 1024} MB.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.length) throw new Error('That file is empty.');
    const kind = classify(bytes).kind;
    const held: Held = { id: this.uuid(), name: safeFileName(name), kind, size: bytes.length, bytes };
    const provider = providerOf(this.view.settings);
    const hidden = whyNotShown(held, provider);
    if (hidden && !this.view.settings.workspace) throw new Error(notAttachedSaid(held.name, hidden, provider));
    this.held.set(held.id, held);
    return { id: held.id, name: held.name, kind };
  }

  /**
   * An address for an attached file in the room, fetched over the seat's connection the first time it is wanted. Only
   * a real picture is given a picture's type: anything else can only be saved, never opened as part of this page.
   */
  show(id: string): Promise<string> {
    const known = this.fileUrl(id);
    if (known) return Promise.resolve(known);
    let fetching = this.fetching.get(id);
    if (!fetching) {
      fetching = this.waitForFile(id, 'the file', { type: 'file.get', fileId: id }, 'Fetching').then((data) => {
        const bytes = fromBase64(data ?? '');
        const what = classify(bytes);
        const url = this.opts.objectUrl(bytes, what.kind === 'image' && what.mediaType ? what.mediaType : 'application/octet-stream');
        this.shown.set(id, url);
        return url;
      });
      this.fetching.set(id, fetching);
      void fetching.catch(() => {}).then(() => this.fetching.delete(id));
    }
    return fetching;
  }

  /* ---------- the page's commands ---------- */

  private command(cmd: UiCommand): void {
    switch (cmd.type) {
      case 'ui.hello':
        this.emit(this.init());
        void this.lookForPassword();
        // Opened from an invitation to a room this browser already has a seat in: back into it, as the same person.
        if (!this.invitedUsed && !this.view && !this.ws && this.opts.invited && this.kept.name) {
          const known = this.seatFor(this.opts.invited);
          if (known) {
            this.invitedUsed = true;
            this.enter({ join: this.opts.invited }, this.kept.name, 'join');
          }
        }
        return;
      case 'ui.create': {
        // The relay checks these; anything left out gets the default. As the app does it, with the same function: Claude
        // or OpenAI, and the models, efforts and repository the start page offers for each.
        const settings = settingsAsked(cmd);
        // The password is sent with this one hello and kept nowhere: not in this browser, not in memory once it is in.
        const password = typeof cmd.password === 'string' && cmd.password ? cmd.password : undefined;
        // A repository through the GitHub App is connected once the room is made: the room starts without it.
        this.connectAfter = cmd.connect && typeof cmd.connect.repo === 'string' && cmd.connect.repo.trim() ? cmd.connect : null;
        if (this.connectAfter) settings.workspace = null;
        // Hosted in the cloud, the room has a host from the start, its own machine, so nothing is installed anywhere. The
        // relay checks the password, that its cloud service is there, and that the room is one the cloud can run.
        return this.enter({ create: true, settings, ...(password ? { password } : {}), ...(cmd.cloud === true ? { cloud: true as const } : {}) }, String(cmd.name ?? ''), 'create');
      }
      case 'ui.github': {
        if (!this.view) return this.fail('Join a room first.');
        return this.connectRepository(cmd);
      }
      case 'ui.join':
        return this.enter({ join: normalizeRoomCode(String(cmd.code ?? '')) }, String(cmd.name ?? ''), 'join');
      case 'ui.forget':
        this.forget((Array.isArray(cmd.codes) ? cmd.codes : []).map((code) => normalizeRoomCode(String(code))));
        return this.emit(this.init());
      case 'ui.forgetPassword':
        // Nothing is kept, so there is nothing to forget.
        return this.emit(this.init());
      case 'ui.leave':
        return this.leave();
      case 'ui.send': {
        const ids = (Array.isArray(cmd.attachments) ? cmd.attachments : []).map(String);
        return this.sendPrompt(String(cmd.text ?? ''), ids);
      }
      case 'ui.fresh': {
        const kind = cmd.kind === 'empty' ? 'empty' : 'summary';
        return this.sendPrompt(String(cmd.keep ?? '').slice(0, 4000), [], kind);
      }
      case 'ui.cancel':
        return this.cancel();
      case 'ui.withdraw':
        return this.withdraw(String(cmd.requestId ?? ''));
      case 'ui.steer':
        return this.steer(String(cmd.text ?? ''));
      case 'ui.stop': {
        const turn = this.view?.turn;
        if (turn && turn.memberId !== this.memberId) this.relay({ type: 'turn.stop', turnId: turn.turnId }, 'so the turn was not stopped');
        return;
      }
      case 'ui.queue.move':
        return void this.relay({ type: 'queue.move', requestId: String(cmd.requestId ?? ''), before: typeof cmd.before === 'string' ? cmd.before : null }, 'so the order was not changed');
      case 'ui.queue.plus':
        return void this.relay({ type: 'queue.plus', requestId: String(cmd.requestId ?? ''), on: cmd.on === true }, 'so your +1 was not changed');
      case 'ui.queue.edit':
        return this.edit(String(cmd.requestId ?? ''), String(cmd.text ?? ''));
      case 'ui.typing':
        if (cmd.to === 'claude' || cmd.to === 'chat') this.relay({ type: 'typing', to: cmd.to, on: cmd.on === true });
        return;
      case 'ui.chat':
        return void this.relay({ type: 'chat.send', text: String(cmd.text ?? '') }, 'so that was not sent to the room');
      case 'ui.task':
        return void this.relay({ type: 'task', change: cmd.change }, 'so the task list was not changed');
      case 'ui.settings': {
        // The relay checks the values. Only what the page named is sent on.
        const change: Partial<RoomSettings> = {};
        if (typeof cmd.model === 'string') change.model = cmd.model;
        if (typeof cmd.effort === 'string') change.effort = cmd.effort as Effort;
        if (typeof cmd.web === 'boolean') change.web = cmd.web;
        if (typeof cmd.agents === 'string') change.agents = cmd.agents as AgentLevel;
        return void this.relay({ type: 'settings.change', change }, 'so the settings were not changed');
      }
      case 'ui.repository': {
        const repo = typeof cmd.repo === 'string' ? cmd.repo.trim() : '';
        const workspace = repo ? { repo, base: cmd.base || null, image: cmd.image || (cmd.browser ? BROWSER_IMAGE : undefined), ...(cmd.access === 'app' ? { access: 'app' } : {}) } : null;
        return void this.relay({ type: 'settings.change', change: { workspace } as Partial<RoomSettings> }, 'so the settings were not changed');
      }
      case 'ui.watch':
        return void this.relay({ type: 'watch.set', on: cmd.on === true }, `so the watch link was not ${cmd.on ? 'made' : 'cancelled'}`);
      case 'ui.remove':
        return void this.relay({ type: 'member.remove', memberId: String(cmd.memberId ?? ''), newCode: cmd.newCode === true }, 'so nobody was removed');
      case 'ui.code':
        return void this.relay({ type: 'code.change' }, "so the room's code was not changed");
      case 'ui.owner':
        return void this.relay({ type: 'owner.set', memberId: String(cmd.memberId ?? '') }, 'so the room has the same owner');
      case 'ui.host':
        // Anyone in the room may put it back to each on their own; nobody may host from a browser.
        if (cmd.on === true) return this.fail('A page in a browser cannot host. Hosting needs the app, on a computer signed in with an API key.');
        return void this.relay({ type: 'host.set', on: false }, 'so the room still has its host');
      default:
        // Hosting, the preview, the terminal, bringing in commits, catching up, taking someone's message, updating.
        return this.fail(NEEDS_APP);
    }
  }

  /**
   * Asks the relay for the page that connects a repository to the room through the GitHub App. Its answer comes back as
   * local.github, for the window the page opened to go to.
   */
  private connectRepository(asked: { repo: string; base?: string; image?: string; browser?: boolean }): void {
    const id = this.newKey().slice(0, 24);
    this.githubAsked = id;
    const image = asked.image || (asked.browser ? BROWSER_IMAGE : undefined);
    const sent = this.relay({ type: 'github.start', id, repo: String(asked.repo ?? '').trim(), ...(asked.base ? { base: asked.base } : {}), ...(image ? { image } : {}) });
    if (!sent) {
      this.githubAsked = null;
      this.emit({ type: 'local.github', error: 'Not connected to the relay right now, so nothing was connected. Try again in a moment.' });
    }
  }

  /** Sends to the relay. When it cannot, and the person asked for something, says so, with what did not happen. */
  private relay(msg: ClientMessage, otherwise?: string): boolean {
    if (this.ws?.readyState !== OPEN) {
      if (otherwise) this.fail(`Not connected to the relay right now, ${otherwise}.`);
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /* ---------- coming in, and leaving ---------- */

  private enter(target: Target, name: string, form: 'create' | 'join'): void {
    if (this.view || this.ws || this.entering) return this.fail('Already in a room. Leave it first.', form);
    const clean = name.trim().slice(0, LIMITS.nameChars);
    if (!clean) return this.fail('Enter a name first.', form);
    const code = 'join' in target ? target.join : null;
    // The seat is kept by the room's id. A code typed for a room this browser is already in finds the same seat, and
    // asks for it by the id, which never changes: the code may be one the owner has changed since.
    const known = code ? this.seatFor(code) : null;
    this.memberKey = (known && this.kept.rooms[known]?.key) || this.newKey();
    this.target = code ? { join: known ?? code } : target;
    this.name = clean;
    this.kept.name = clean;
    this.save();
    this.entering = form;
    this.closed = false;
    this.retries = 0;
    this.dial();
  }

  private leave(): void {
    this.shut();
    this.opts.showCode?.(null);
    this.emit({ type: 'local.left' });
    this.emit(this.init());
  }

  /** Lets go of the room: the connection, and everything this page held for it. A message waiting in line stays there. */
  private shut(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    if (this.view) this.note();
    this.view = null;
    this.memberId = null;
    this.pending = null;
    this.editing = null;
    this.entering = null;
    this.target = null;
    this.held.clear();
    for (const url of this.shown.values()) this.opts.revoke?.(url);
    this.shown.clear();
    this.status = 'offline';
  }

  /**
   * This seat is no more: the owner removed this person, or the relay no longer lets it in. The room comes off the list,
   * since there is no way back into it with this seat, and the page says why, as the app's does.
   */
  private gone(removed: boolean, message: string): void {
    const id = this.view?.id ?? null;
    this.shut();
    if (id) this.forget([id]);
    this.opts.showCode?.(null);
    this.emit({ type: 'local.left' });
    this.emit(this.init());
    this.emit({
      type: 'local.error',
      message: removed
        ? `${message} It was taken off your list of rooms.`
        : 'You can no longer get into the room you were in: the owner may have removed you, or the relay no longer has it. It was taken off your list of rooms.',
    });
  }

  /** Opens the connection to the relay, and says hello on it: as a new seat, or coming back to this one. */
  private dial(): void {
    this.setStatus('connecting');
    const ws = this.opts.socket(this.opts.relayUrl);
    this.ws = ws;
    ws.onopen = () => {
      this.relay({
        type: 'hello',
        v: PROTOCOL_VERSION,
        room: this.view ? { join: this.view.id } : this.target!,
        name: this.name,
        memberKey: this.memberKey,
        client: 'co-op-mode-browser',
        browser: true,
      });
    };
    ws.onmessage = (event) => {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(String(event.data)) as RelayMessage;
      } catch {
        return;
      }
      this.handle(msg);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const waiter of [...this.fileWaiters.values()]) waiter.reject(new Error('The connection dropped while a file was on its way.'));
      if (this.closed) return;
      this.setStatus('offline');
      if (this.entering) {
        const form = this.entering;
        this.entering = null;
        this.closed = true;
        this.target = null;
        this.fail('Could not reach the relay. Check the connection, and try again.', form);
        return;
      }
      const delay = this.waitBeforeRetry ?? this.opts.retryMs?.(this.retries) ?? Math.min(1000 * 2 ** this.retries, 10_000);
      this.retries += 1;
      this.waitBeforeRetry = null;
      this.retryTimer = setTimeout(() => this.dial(), delay);
    };
  }

  /* ---------- what the relay says ---------- */

  private handle(msg: RelayMessage): void {
    switch (msg.type) {
      case 'welcome': {
        const first = this.view === null;
        this.memberId = msg.memberId;
        this.view = viewFromSnapshot(msg.room);
        this.visualsKey = msg.room.visuals ?? '';
        // From here on the seat comes back by the room's id, and the relay's password is not kept even in memory.
        this.target = { join: msg.room.id };
        this.entering = null;
        this.retries = 0;
        this.setStatus('online');
        this.note();
        this.opts.showCode?.(this.view.code || this.view.id);
        this.settleOnReturn(msg.room.queue, msg.room.events, msg.memberId);
        this.emit(first ? this.init() : msg);
        // The room this page made is there: the repository it asked for through the GitHub App is connected now.
        const connect = this.connectAfter;
        this.connectAfter = null;
        if (first && connect) this.connectRepository(connect);
        return;
      }
      case 'github.start':
        if (msg.id !== this.githubAsked) return;
        this.githubAsked = null;
        return this.emit(msg.url ? { type: 'local.github', url: msg.url, ...(msg.repo ? { repo: msg.repo } : {}) } : { type: 'local.github', error: msg.refused ?? 'The relay gave no page to open.' });
      case 'error':
        return this.refused(msg);
      case 'file.stored':
        this.fileWaiters.get(msg.fileId)?.resolve();
        return;
      case 'file':
        this.fileWaiters.get(msg.fileId)?.resolve(msg.data);
        return;
      case 'file.error':
        this.fileWaiters.get(msg.fileId)?.reject(new Error(msg.message));
        return;
      case 'turn.granted':
        // The relay never grants a seat in a browser a turn. Should one come all the same, it is let go of at once.
        this.relay({ type: 'turn.fail', turnId: msg.turnId, reason: 'A page in a browser cannot run a turn.' });
        return;
      case 'turn.steer':
      case 'turn.stop':
      case 'transcript':
      case 'peeked':
        // For the computer running a turn, which this never is.
        return;
      case 'turn.taken':
        // The room's host is running this person's message.
        if (this.pending?.requestId === msg.requestId) {
          this.pending = null;
          this.emit({ type: 'local.taken', requestId: msg.requestId });
        }
        return;
      case 'steer.refused':
        this.emit({ type: 'local.dropped', text: msg.text, reason: msg.reason, steer: true });
        return;
      case 'turn.state': {
        if (this.view) applyMessage(this.view, msg);
        // The relay took a change of words: the copy that is put back on a withdraw has them too.
        const own = this.pending ? msg.queue.find((q) => q.requestId === this.pending!.requestId) : undefined;
        if (this.pending && own?.edited) this.pending.text = own.text;
        this.emit(msg);
        const edit = this.editing;
        const entry = edit ? msg.queue.find((q) => q.requestId === edit.requestId) : undefined;
        if (edit && entry && entry.text === edit.text.trim()) {
          this.editing = null;
          this.emit({ type: 'local.edit', requestId: edit.requestId, ok: true, text: edit.text });
        }
        return;
      }
      case 'event': {
        if (this.view) applyMessage(this.view, msg);
        this.emit(msg);
        const event = msg.event;
        if (event.type === 'settings' || event.type === 'owner') this.note();
        // Someone with the app took this person's message, to send it from their own computer as their own.
        if (event.type === 'taken' && event.from === this.memberId && this.pending) {
          const requestId = this.pending.requestId;
          this.pending = null;
          this.emit({ type: 'local.taken', requestId });
        }
        return;
      }
      case 'members':
      case 'code':
        if (this.view) applyMessage(this.view, msg);
        this.note();
        if (msg.type === 'code' && this.view) this.opts.showCode?.(msg.code);
        this.emit(msg);
        return;
      default:
        if (this.view) applyMessage(this.view, msg);
        this.emit(msg);
    }
  }

  /** What the relay turned down, said where the person will look for it, as the app says it. */
  private refused(msg: Extract<RelayMessage, { type: 'error' }>): void {
    if (this.entering) {
      const form = this.entering;
      const asked = this.target;
      this.entering = null;
      this.closed = true;
      this.target = null;
      // Let go of the connection now, so that the next try can begin at once. The relay closes it from its end too.
      const ws = this.ws;
      this.ws = null;
      ws?.close();
      if (msg.code === 'version' && this.opts.reload?.()) return;
      // The relay's cloud service may have gone since the page was drawn: the page is told how things stand now.
      if (msg.code === 'no_cloud') void this.lookForPassword();
      if (msg.code === 'password') {
        // The relay wants its password, whether or not it said so before.
        this.relayAsks = true;
        this.emit(this.init());
        return this.fail(msg.message, 'create', 'password');
      }
      // The relay removes rooms nobody has used for a long time, and the owner may have removed this person.
      const known = asked && 'join' in asked ? this.seatFor(asked.join) : null;
      if (msg.code === 'no_room' && known) {
        const shown = this.kept.rooms[known]?.code ?? known;
        this.forget([known]);
        this.emit(this.init());
        return this.fail(`Room ${shown} is no longer on the relay, or you were removed from it, so it was taken off your list.`, 'join');
      }
      return this.fail(msg.message, form);
    }
    if (msg.code === 'replaced') {
      this.closed = true;
      const ws = this.ws;
      this.ws = null;
      ws?.close();
      this.setStatus('offline');
      return this.fail(`${msg.message} Load this page again to use your seat here instead.`);
    }
    // Others on this network guessed too many codes. That says nothing about this room, so it is tried again later.
    if (msg.code === 'slow_down') this.waitBeforeRetry = 60_000;
    if (msg.code === 'removed' || msg.code === 'no_room') return this.gone(msg.code === 'removed', msg.message);
    if (msg.code === 'version') {
      if (this.opts.reload?.()) return;
      this.closed = true;
      return this.fail('The relay has moved on to a newer build. Load this page again.');
    }
    if (msg.code.startsWith('edit_') && this.editing) {
      const { requestId, text, queuedAt } = this.editing;
      this.editing = null;
      const reason = msg.code === 'edit_not_waiting' ? this.tooLate(queuedAt) : msg.message;
      return this.emit({ type: 'local.edit', requestId, ok: false, text, reason });
    }
    if (this.pending && ['empty', 'too_long', 'already_waiting', 'queue_full', 'bad_request'].includes(msg.code)) {
      const { text, fresh } = this.pending;
      this.pending = null;
      return this.emit({ type: 'local.dropped', text, reason: msg.message, ...(fresh ? { fresh: true as const } : {}) });
    }
    this.fail(msg.message);
  }

  /**
   * Back after the connection dropped: what became of this person's message and of a change to its words. A message
   * sent from a browser stays in line while the page is away, so it is only gone if it ran, was taken, or was dropped.
   */
  private settleOnReturn(queue: { requestId: string; text: string }[], events: RoomView['events'], me: string): void {
    if (this.editing) {
      const { requestId, text, queuedAt } = this.editing;
      this.editing = null;
      const entry = queue.find((q) => q.requestId === requestId);
      if (entry?.text === text.trim()) this.emit({ type: 'local.edit', requestId, ok: true, text });
      else this.emit({ type: 'local.edit', requestId, ok: false, text, reason: entry ? 'The connection dropped before your change reached the relay, so your message was not changed.' : this.tooLate(queuedAt) });
    }
    if (!this.pending || queue.some((q) => q.requestId === this.pending!.requestId)) return;
    const { text, fresh, afterSeq } = this.pending;
    this.pending = null;
    const ran = events.some((e) => (e.type === 'prompt' && e.memberId === me && e.seq > afterSeq) || (e.type === 'taken' && e.from === me && e.seq > afterSeq));
    if (ran) this.emit({ type: 'local.taken', requestId: '' });
    else this.emit({ type: 'local.dropped', text, reason: 'The connection dropped before your message reached the relay.', ...(fresh ? { fresh: true as const } : {}) });
  }

  /* ---------- this person's message ---------- */

  private sendPrompt(text: string, ids: string[], fresh?: FreshKind): void {
    const view = this.view;
    if (!view) return this.fail('Join a room first.');
    if (this.pending || view.turn?.memberId === this.memberId) return this.fail('You already have a message running or waiting.');
    if (this.status !== 'online') return this.emit({ type: 'local.dropped', text, reason: 'Not connected to the relay right now.', ...(fresh ? { fresh: true as const } : {}) });
    const files: Held[] = [];
    for (const id of fresh ? [] : ids) {
      const file = this.held.get(id);
      if (!file) return this.fail('An attached file was not found. Attach it again.');
      const hidden = whyNotShown(file, providerOf(view.settings));
      if (hidden && !view.settings.workspace) return this.fail(notSentSaid(file.name, hidden));
      files.push(file);
    }
    const requestId = this.uuid();
    this.pending = { requestId, text, ...(fresh ? { fresh } : {}), afterSeq: view.events.at(-1)?.seq ?? 0 };
    this.emit({ type: 'local.pending', requestId, text, ...(fresh ? { fresh: true as const } : {}) });
    const request = () => this.relay({ type: 'turn.request', requestId, text, ...(files.length ? { attachments: files.map((f) => f.id) } : {}), ...(fresh ? { fresh } : {}) });
    if (!files.length) return void request();
    // The files go to the relay first, one at a time. The message that names them follows.
    void (async () => {
      try {
        for (const file of files) {
          if (this.pending?.requestId !== requestId) return;
          await this.waitForFile(file.id, file.name, { type: 'file.put', fileId: file.id, name: file.name, kind: file.kind, data: toBase64(file.bytes) }, 'Sending');
        }
      } catch (err) {
        if (this.pending?.requestId !== requestId) return;
        this.pending = null;
        this.emit({ type: 'local.dropped', text, reason: (err as Error).message });
        return;
      }
      if (this.pending?.requestId === requestId) request();
    })();
  }

  /** Stops this person's turn, which runs on the host, or withdraws their waiting message. */
  private cancel(): void {
    const turn = this.view?.turn;
    if (turn && turn.memberId === this.memberId) {
      // It runs on the room's host. The relay passes the word on.
      this.relay({ type: 'turn.stop', turnId: turn.turnId }, 'so the reply was not stopped');
      return;
    }
    if (this.pending) this.withdraw(this.pending.requestId);
  }

  /**
   * Withdraws a waiting message of this person's by its id, and puts its words back in the message box. It may be one
   * this page sent before it was last loaded, which the relay still has in line: a message from a browser waits there.
   */
  private withdraw(requestId: string): void {
    const entry = this.view?.queue.find((q) => q.requestId === requestId && q.memberId === this.memberId);
    const pending = this.pending?.requestId === requestId ? this.pending : null;
    if (!this.relay({ type: 'turn.cancel', requestId }, 'so your message is still waiting')) return;
    if (pending) this.pending = null;
    const text = pending?.text ?? entry?.text;
    const fresh = pending?.fresh ?? entry?.fresh;
    if (text !== undefined) this.emit({ type: 'local.dropped', text, reason: 'Withdrawn.', ...(fresh ? { fresh: true as const } : {}) });
  }

  /** Changes the words of this person's own waiting message. The relay is the judge, as it is for the app. */
  private edit(requestId: string, text: string): void {
    const refuse = (reason: string) => this.emit({ type: 'local.edit', requestId, ok: false, text, reason });
    const entry = this.view?.queue.find((q) => q.requestId === requestId);
    if (!entry) return refuse(this.tooLate(null));
    if (text.trim() === entry.text) return this.emit({ type: 'local.edit', requestId, ok: true, text });
    if (this.editing) return refuse('Your last change is still on its way. Try again in a moment.');
    if (!this.relay({ type: 'queue.edit', requestId, text })) return refuse('Not connected to the relay right now, so your message was not changed.');
    this.editing = { requestId, text, queuedAt: entry.queuedAt };
  }

  private tooLate(queuedAt: number | null): string {
    const started = this.view?.turn?.memberId === this.memberId || (queuedAt !== null && this.view?.events.some((e) => e.type === 'prompt' && e.memberId === this.memberId && e.ts >= queuedAt));
    return started ? 'Your message had already started, so the change was not made.' : 'Your message was no longer waiting, so the change was not made.';
  }

  /** Adds words to this person's own turn while it runs on the host. Words that cannot be added come back, with why. */
  private steer(text: string): void {
    const words = text.trim();
    const turn = this.view?.turn;
    const back = (reason: string) => this.emit({ type: 'local.dropped', text, reason, steer: true });
    if (!words) return;
    // Codex takes a turn's words once, when it starts. The page offers no steer there; this says why if one comes all the same.
    if (this.view && providerOf(this.view.settings) === 'openai') return back(OPENAI_NO_STEER);
    if (!turn || turn.memberId !== this.memberId) return back('You can add to a turn only while your own is running.');
    if (!this.relay({ type: 'turn.steer', turnId: turn.turnId, steerId: this.uuid(), text: words })) back('Not connected to the relay right now.');
  }

  /* ---------- files ---------- */

  private waitForFile(id: string, name: string, msg: ClientMessage, doing: string): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.fileWaiters.delete(id);
      };
      const timer = setTimeout(() => (done(), reject(new Error(`${doing} ${name} took too long.`))), 180_000);
      this.fileWaiters.set(id, { resolve: (data) => (done(), resolve(data)), reject: (err) => (done(), reject(err)) });
      if (!this.relay(msg)) this.fileWaiters.get(id)!.reject(new Error('Not connected to the relay right now.'));
    });
  }

  /* ---------- what the page is told ---------- */

  private init(): UiMessage {
    const view = this.view;
    return {
      type: 'local.init',
      version: 'browser',
      relayUrl: this.opts.base,
      name: this.name || this.kept.name,
      runner: NO_RUNNER,
      visualKey: '',
      preview: { state: 'off' },
      rooms: this.knownRooms(),
      shell: null,
      build: 'browser',
      update: null,
      inviteBase: this.opts.base,
      invited: view || this.invitedUsed ? null : (this.opts.invited ?? null),
      relayPassword: this.relayAsks ? 'needed' : 'none',
      relayCloud: this.relayCloud,
      relayGitHub: this.relayGitHub,
      hostAuth: null,
      codexHostAuth: null,
      browser: { storage: this.storage },
      room:
        view && this.memberId
          ? {
              memberId: this.memberId,
              status: this.status,
              pendingText: this.pending?.text ?? null,
              snapshot: { ...view, protocol: 0, createdAt: 0, sessionId: null, workspaceRev: view.workspaceRev, now: roomNow(view) },
            }
          : null,
    };
  }

  /** The page is a copy, as it would be over a socket: what it does to a message never reaches the seat's own. */
  private emit(msg: UiMessage): void {
    this.on?.message(structuredClone(msg));
  }

  private fail(message: string, form?: 'create' | 'join', field?: 'password'): void {
    this.emit({ type: 'local.error', message, ...(form ? { form } : {}), ...(field ? { field } : {}) });
  }

  private setStatus(status: 'connecting' | 'online' | 'offline'): void {
    if (this.status === status) return;
    this.status = status;
    if (this.view) this.emit({ type: 'local.status', status });
  }

  /** Asks the relay whether making a room needs its password, and tells the page if the answer changed. */
  private async lookForPassword(): Promise<void> {
    const [said, cloud, github] = await Promise.all([
      this.opts.asksPassword().catch(() => null),
      this.opts.cloudRooms?.().catch(() => null) ?? Promise.resolve(null),
      this.opts.github?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    const asks = said ?? this.relayAsks;
    const inCloud = cloud ?? this.relayCloud;
    const app = github === undefined ? this.relayGitHub : github;
    if (asks === this.relayAsks && inCloud === this.relayCloud && app?.install === this.relayGitHub?.install) return;
    this.relayAsks = asks;
    this.relayCloud = inCloud;
    this.relayGitHub = app;
    if (!this.view) this.emit(this.init());
  }

  /* ---------- what this browser keeps ---------- */

  /** Whether the browser keeps anything for this page. It may not: some private windows and settings keep nothing. */
  private probe(): boolean {
    const store = this.opts.store;
    if (!store) return false;
    try {
      const name = `${KEYS.seats}.probe`;
      store.setItem(name, '1');
      store.removeItem(name);
      return true;
    } catch {
      return false;
    }
  }

  private load(): Kept {
    const empty: Kept = { name: '', rooms: {} };
    if (!this.storage) return empty;
    try {
      const raw = JSON.parse(readKept(this.opts.store!, KEYS.seats) ?? 'null') as Partial<Kept> | null;
      if (!raw || typeof raw !== 'object') return empty;
      const rooms: Kept['rooms'] = {};
      for (const [id, room] of Object.entries(raw.rooms ?? {})) {
        if (!room || typeof room.key !== 'string' || room.key.length < 16 || !/^[a-z0-9-]{1,20}$/.test(id)) continue;
        rooms[id] = {
          key: room.key,
          code: typeof room.code === 'string' ? room.code : id,
          people: Array.isArray(room.people) ? room.people.filter((p): p is string => typeof p === 'string') : [],
          model: typeof room.model === 'string' ? room.model : null,
          ...(room.provider === 'openai' ? { provider: 'openai' as const } : {}),
          repo: typeof room.repo === 'string' ? room.repo : null,
          lastUsed: typeof room.lastUsed === 'number' ? room.lastUsed : 0,
        };
      }
      return { name: typeof raw.name === 'string' ? raw.name.slice(0, LIMITS.nameChars) : '', rooms };
    } catch {
      return empty;
    }
  }

  private save(): void {
    if (!this.storage) return;
    try {
      this.opts.store!.setItem(KEYS.seats, JSON.stringify(this.kept));
    } catch {
      // Full, or taken away since: the seat still works while the page is open, and is a new one next time.
    }
  }

  /** Writes down the seat in the room this page is in, and what the room looks like now, for the start page. */
  private note(): void {
    const view = this.view;
    if (!view || !this.memberKey) return;
    this.kept.rooms[view.id] = {
      key: this.memberKey,
      code: view.code || view.id,
      people: view.members.filter((m) => m.id !== this.memberId && !m.gone).map((m) => m.name),
      model: view.settings.model,
      ...(providerOf(view.settings) === 'openai' ? { provider: 'openai' as const } : {}),
      repo: view.settings.workspace?.repo ?? null,
      lastUsed: Date.now(),
    };
    this.save();
  }

  private forget(ids: string[]): void {
    for (const id of ids) {
      if (id === this.view?.id) continue;
      const found = this.seatFor(id);
      if (found) delete this.kept.rooms[found];
    }
    this.save();
  }

  /** The room this browser has a seat in that `typed` names: by its id, or by its code as last heard. */
  private seatFor(typed: string): string | null {
    if (this.kept.rooms[typed]) return typed;
    return Object.keys(this.kept.rooms).find((id) => this.kept.rooms[id]!.code === typed) ?? null;
  }

  private knownRooms(): KnownRoom[] {
    return Object.entries(this.kept.rooms)
      .map(([id, room]) => ({ id, code: room.code, repo: room.repo, people: room.people, model: room.model, ...(room.provider === 'openai' ? { provider: 'openai' as const } : {}), lastUsed: room.lastUsed || null }))
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  }

  /* ---------- secrets ---------- */

  /** A new key to a seat: 24 random bytes, as the app makes one. */
  private newKey(): string {
    return hex(this.opts.random(new Uint8Array(24)));
  }

  /** An id for a message or a file, in the form the relay takes. A page reached over plain HTTP has no randomUUID. */
  private uuid(): string {
    const b = this.opts.random(new Uint8Array(16));
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    const h = hex(b);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}
