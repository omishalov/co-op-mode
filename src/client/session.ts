import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import {
  appRepository,
  githubFullName,
  hostSpent,
  agentLevel,
  providerOf,
  LIMITS,
  PROTOCOL_VERSION,
  TIMING,
  uploadPath,
  type Attachment,
  type ClientMessage,
  type FreshKind,
  type RelayMessage,
  type RoomSettings,
  type RoomSnapshot,
  type TaskOp,
  type Pointed,
  type Provider,
  type HelperReport,
  type StepReport,
  type TypingBox,
} from '../protocol.ts';
import { applyMessage, chatFor, freshStart, memberName, ownChangesFor, repositoryMoved, roomNow, settingsFor, viewFromSnapshot, type RoomView } from '../roomState.ts';
import { parsePointed, pointedNote } from '../pointed.ts';
import { reportProgress } from '../progress.ts';
import { parseTaskChanges } from '../tasks.ts';
import type { CaughtUp, PickedUp } from './workspace/workspace.ts';
import { taskBlocks } from '../ui/markdown.ts';
import { classify, FileCache, setupNote, steerText, type LocalFile } from './attachments.ts';
import { TurnError, type HistoryTurn, type Steering, type TurnEmitter, type TurnRunner } from './runners/types.ts';

export type ConnectionStatus = 'connecting' | 'online' | 'offline';

/** Messages the session adds on top of what the relay sends. */
export type LocalMessage =
  | { type: 'local.status'; status: ConnectionStatus }
  /** `fresh` marks a request to start the conversation afresh, which is not something typed into the message box. */
  /** `merge` marks a request to have Claude merge the base branch, which was asked for with a button and not typed. */
  | { type: 'local.pending'; requestId: string; text: string; fresh?: true; pushed?: true; sync?: true; merge?: true }
  /** In a room with a host: the host has taken this person's message and is running it. */
  | { type: 'local.taken'; requestId: string }
  /**
   * The answer to changing the words of this person's waiting message: the relay took them, or why not. A change
   * that was not made comes back with its words, so that they are not lost.
   */
  | { type: 'local.edit'; requestId: string; ok: boolean; text: string; reason?: string }
  /** A message that was waiting did not run; the UI puts the text back in the composer. */
  | { type: 'local.dropped'; text: string; reason: string; fresh?: true; pushed?: true; sync?: true; merge?: true; /** Words meant for the running turn, which did not reach Claude. */ steer?: true }
  /**
   * Something did not work. `form` says which form on the start page it answers, so it is shown there; with
   * `field: 'password'` it is about the relay's password and is shown beside that box.
   */
  | { type: 'local.error'; message: string; form?: 'create' | 'join'; field?: 'password' }
  /**
   * This seat is no more: the owner removed this person, or, coming back after the connection dropped, the
   * relay no longer lets this seat in. The session has stopped and will not try again.
   */
  | { type: 'local.gone'; removed: boolean; message: string };

export type SessionMessage = RelayMessage | LocalMessage;

export interface SessionOptions {
  relayUrl: string;
  name: string;
  memberKey: string;
  /**
   * With `password`, the relay's own password for making a room there. It goes in the first hello and nowhere else.
   * With `cloud`, the room is hosted in the cloud, on the relay's cloud service.
   */
  target: { create: true; settings?: Partial<RoomSettings>; password?: string; cloud?: true } | { join: string };
  runner: TurnRunner;
  client: string;
  onMessage: (msg: SessionMessage) => void;
  /** The longest one of this person's turns may run. Defaults to the protocol's limit. */
  turnLimitMs?: number;
  /** Where attached files are kept on this computer. */
  files?: FileCache;
  /** Offer to run every turn in the room on this computer, spending at most this much in any 24 hours. */
  host?: { limitUsd: number | null };
  /** Called when this computer, started to host, finds it may not host the room it is in, with why. */
  onHostRefused?: (why: string) => void;
}

/** Everything a turn needs to know about the message it answers: who asked, and what they sent. */
interface Ask {
  memberId: string;
  name: string;
  text: string;
  files: LocalFile[];
  pointed: Pointed[];
  fresh?: FreshKind;
  pushed?: true;
  how?: TurnKind;
}

/** Whether the relay kept a finished turn. "unknown" when the connection was lost before it could say. */
type CommitOutcome = 'saved' | 'refused' | 'unknown';

/** Reasons the relay gives for not saving a finished turn. */
const COMMIT_REFUSALS = ['not_holder', 'stale_transcript', 'transcript_too_large', 'bad_commit'];

type Grant = Extract<RelayMessage, { type: 'turn.granted' }>;
type TranscriptMessage = Extract<RelayMessage, { type: 'transcript' }>;

/**
 * One person's seat in one room: the relay connection, a live copy of the room,
 * and the code that runs this person's turns on this machine when the relay grants the lock.
 */
export class RoomSession {
  view: RoomView | null = null;
  memberId: string | null = null;
  status: ConnectionStatus = 'connecting';
  pending: { requestId: string; text: string; files: LocalFile[]; pointed: Pointed[]; fresh?: FreshKind; pushed?: true; how?: TurnKind; afterSeq: number } | null = null;
  /** Set while this app runs every turn in the room, with the most it may spend in any 24 hours. */
  hosting: { limitUsd: number | null } | null = null;

  private ws: WebSocket | null = null;
  private closed = false;
  private retries = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  /** Set when the relay asked this app to wait before trying again: how long, for the next try only. */
  private waitBeforeRetry: number | null = null;
  private running: { turnId: string; abort: AbortController; stopReason?: string; steering?: Steering } | null = null;
  /** The last turn the relay granted this app, whether or not it has started running it yet. */
  private granted: string | null = null;
  /** Set while a finished turn waits to hear whether the relay saved it. */
  private commitWaiter: { settle: (outcome: CommitOutcome) => void; reconnected: (room: RoomSnapshot) => void } | null = null;
  private cancelled = new Set<string>();
  /** Messages sent from a browser that this person took, to send from this computer as their own, until they start. */
  private taking = new Set<string>();
  /** A change of words to this person's waiting message, on its way to the relay. A person has one message waiting at most. */
  private editing: { requestId: string; text: string; queuedAt: number } | null = null;
  private cache: { rev: number; sessionId: string | null; content: string | null } | null = null;
  private transcriptWaiters: ((content: { sessionId: string | null; content: string | null }) => void)[] = [];
  private entered: { resolve: (room: RoomSnapshot) => void; reject: (err: Error) => void } | null = null;

  private files: FileCache;
  /** Files on their way to or from the relay. `resolve` gets the bytes, as base64, when one was asked for. */
  private fileWaiters = new Map<string, { resolve: (data?: string) => void; reject: (err: Error) => void }>();
  private downloads = new Map<string, Promise<string>>();
  /** Questions to the relay about the GitHub App, waiting for its answer, by their id. */
  private githubWaiters = new Map<string, (answer: Extract<RelayMessage, { type: 'github.start' | 'git.pass' }> | null) => void>();
  /** The pass to the git proxy this member was last given, kept in memory only, until it is nearly used up. */
  private pass: { url: string; pass: string; expiresAt: number; roomId: string } | null = null;

  constructor(private opts: SessionOptions) {
    this.files = opts.files ?? new FileCache(join(tmpdir(), 'co-op-mode-files'));
    this.hosting = opts.host ?? null;
  }

  /**
   * Starts or stops running every turn in the room on this computer. Starting is refused, with the reason,
   * unless Claude Code here is signed in with an API key: a person's plan is for that person's own turns.
   * Stopping can be asked by anyone in the room, for whoever the host is.
   */
  async setHost(on: boolean, limitUsd: number | null = null): Promise<void> {
    if (!on) {
      if (this.view?.host?.memberId === this.memberId) this.hosting = null;
      if (!this.send({ type: 'host.set', on: false })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so the room still has its host.' });
      return;
    }
    const problem = await this.hostProblem();
    if (problem) return void this.emit({ type: 'local.error', message: problem });
    this.hosting = { limitUsd };
    if (!this.send({ type: 'host.set', on: true, limitUsd })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now. This computer will offer to host when it is.' });
  }

  /**
   * Why this computer may not run other people's turns in this room, or null when it may. Asked each time of the
   * program the room's turns run on: Claude Code in a Claude room, Codex in a room on OpenAI.
   */
  private async hostProblem(): Promise<string | null> {
    const provider: Provider = this.view ? providerOf(this.view.settings) : 'claude';
    const paidBy = (await this.opts.runner.paidBy?.(provider).catch(() => 'unknown' as const)) ?? 'unknown';
    if (paidBy === 'key' || paidBy === 'nothing') return null;
    if (provider === 'openai') {
      if (paidBy === 'plan') {
        return (
          'Codex on this computer is signed in for hosting with a ChatGPT plan, and a plan is for its own subscriber. A host runs turns that other people asked for, so it has to be signed in with an API key: ' +
          'sign out of hosting in Settings, under "Where turns run", and sign in again with a key from OpenAI\'s API platform, with the command shown there.'
        );
      }
      if (this.opts.runner.codexHostSignIn?.state.status === 'out') {
        return 'This computer is not signed in for hosting with Codex. Sign in with an API key from OpenAI\'s API platform, with the command in Settings under "Where turns run", then host the room.';
      }
      return 'This computer cannot host: Codex did not say how it is signed in for hosting. A host has to be signed in with an API key. Run "codex login status" to see.';
    }
    if (paidBy === 'plan') {
      return (
        'Claude Code on this computer is signed in with a Claude plan, and a plan is for its own subscriber. A host runs turns that other people asked for, so it has to be signed in with an API key: ' +
        'sign out of hosting in Settings, under "Where turns run", and sign in again there, or run "claude auth login --console" for the folder kept for hosting.'
      );
    }
    if (this.opts.runner.hostSignIn?.state.status === 'out') {
      return 'This computer is not signed in for hosting. Sign in with an API key in Settings, under "Where turns run", then host the room.';
    }
    return 'This computer cannot host: Claude Code did not say how it is signed in. A host has to be signed in with an API key. Run "claude auth status" to see.';
  }

  /** Connects and resolves once the relay has seated us. Rejects if the room can't be created or joined. */
  start(): Promise<RoomSnapshot> {
    return new Promise((resolve, reject) => {
      this.entered = { resolve, reject };
      this.connect();
    });
  }

  /** Says something to the people in the room. Claude is not called; it is given this with the next message to it. */
  sendChat(text: string): void {
    if (!this.send({ type: 'chat.send', text })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so that was not sent to the room.' });
  }

  /** Changes the room's shared task list. */
  changeTask(change: TaskOp): void {
    if (!this.send({ type: 'task', change })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so the task list was not changed.' });
  }

  /** Removes someone from the room. Only the owner may; the relay says no to anyone else. */
  removeMember(memberId: string, newCode: boolean): void {
    if (!this.send({ type: 'member.remove', memberId, newCode })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so nobody was removed.' });
  }

  /** Gives the room a new code. Only the owner may. */
  changeCode(): void {
    if (!this.send({ type: 'code.change' })) this.emit({ type: 'local.error', message: "Not connected to the relay right now, so the room's code was not changed." });
  }

  /** Hands the room to another member, or takes it, once its owner has been away for a week. */
  setOwner(memberId: string): void {
    if (!this.send({ type: 'owner.set', memberId })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so the room has the same owner.' });
  }

  /** Makes the link people can watch this room through, or cancels it, which turns away whoever is watching. */
  setWatch(on: boolean): void {
    if (!this.send({ type: 'watch.set', on })) this.emit({ type: 'local.error', message: `Not connected to the relay right now, so the watch link was not ${on ? 'made' : 'cancelled'}.` });
  }

  /**
   * Changes the room's settings for everyone in it. Only the settings named change. The relay says no to a
   * change of repository while a turn is running, and that answer comes back as an error like any other.
   */
  changeSettings(change: Partial<RoomSettings>): void {
    if (!this.send({ type: 'settings.change', change })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so the settings were not changed.' });
  }

  /**
   * Starts the conversation afresh, which takes a turn like any message. With 'summary', Claude writes the note
   * the conversation continues from, on this person's account; `keep` says what it must be sure to hold.
   * With 'empty', Claude is not asked: `keep` itself is carried over, or nothing.
   */
  startFresh(kind: FreshKind, keep: string): void {
    this.sendPrompt(keep, [], kind);
  }

  /**
   * Brings in the commits this person pushed to the room's branch themselves. It takes a turn, so that it
   * cannot cross with Claude changing the files, but Claude is not called.
   */
  pickUp(): void {
    this.sendPrompt('', [], undefined, true);
  }

  /**
   * Brings the newest commits of the branch the room started from into the room's branch. Like bringing in
   * one's own commits it takes a turn and calls nobody. When the two sides clash nothing is changed.
   */
  catchUp(): void {
    this.sendPrompt('', [], undefined, true, 'sync');
  }

  /**
   * The same, done by Claude on this person's account, for when the two sides clash. It is an ordinary
   * message, except that the base branch's newest commit is put in the container for Claude to merge.
   */
  mergeWithClaude(base: string | null): void {
    this.sendPrompt(mergeRequest(base), [], undefined, undefined, 'merge');
  }

  sendPrompt(text: string, files: LocalFile[] = [], fresh?: FreshKind, pushed?: true, how?: TurnKind, pointedAt: unknown = []): void {
    // What was pointed at came out of the project's page, so it is cut to size before it goes anywhere.
    const pointed = fresh || pushed || how ? [] : parsePointed(pointedAt);
    if (this.pending || this.running) {
      this.emit({ type: 'local.error', message: 'You already have a message running or waiting.' });
      return;
    }
    const sync = how === 'sync' ? { sync: true as const } : {};
    if (this.status !== 'online') {
      this.emit({ type: 'local.dropped', text, reason: 'Not connected to the relay right now.', ...(fresh ? { fresh: true as const } : {}), ...(pushed ? { pushed } : {}), ...sync, ...(how === 'merge' ? { merge: true as const } : {}) });
      return;
    }
    const requestId = randomUUID();
    this.pending = { requestId, text, files, pointed, ...(fresh ? { fresh } : {}), ...(pushed ? { pushed } : {}), ...(how ? { how } : {}), afterSeq: this.view?.events.at(-1)?.seq ?? 0 };
    const merge = how === 'merge' ? { merge: true as const } : {};
    this.emit({ type: 'local.pending', requestId, text, ...(fresh ? { fresh: true as const } : {}), ...(pushed ? { pushed } : {}), ...sync, ...merge });
    const request = () =>
      this.send({ type: 'turn.request', requestId, text, ...(files.length ? { attachments: files.map((f) => f.id) } : {}), ...(pointed.length ? { pointed } : {}), ...(fresh ? { fresh } : {}), ...(pushed ? { pushed } : {}), ...sync, ...merge });
    if (!files.length) return void request();

    // The files go to the relay first, one at a time. The message that names them follows.
    void (async () => {
      try {
        for (const file of files) {
          if (this.pending?.requestId !== requestId) return;
          await this.putFile(file);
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

  /** The path of an attached file on this computer, downloading it from the relay the first time. */
  fetchFile(file: Pick<Attachment, 'id' | 'name'>): Promise<string> {
    const roomId = this.view?.id;
    if (!roomId) return Promise.reject(new Error('Not in a room.'));
    if (this.files.has(roomId, file.id)) return Promise.resolve(this.files.path(roomId, file.id));
    let download = this.downloads.get(file.id);
    if (!download) {
      download = this.waitForFile(file, { type: 'file.get', fileId: file.id }, 'Fetching').then((data) =>
        this.files.write(roomId, file.id, Buffer.from(data ?? '', 'base64')),
      );
      this.downloads.set(file.id, download);
      void download.catch(() => {}).then(() => this.downloads.delete(file.id));
    }
    return download;
  }

  private async putFile(file: LocalFile): Promise<void> {
    await this.waitForFile(file, { type: 'file.put', fileId: file.id, name: file.name, kind: file.kind, data: readFileSync(file.file).toString('base64') }, 'Sending');
  }

  private waitForFile(file: Pick<Attachment, 'id' | 'name'>, msg: ClientMessage, doing: string): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.fileWaiters.delete(file.id);
      };
      const timer = setTimeout(() => (done(), reject(new Error(`${doing} ${file.name} took too long.`))), 180_000);
      this.fileWaiters.set(file.id, { resolve: (data) => (done(), resolve(data)), reject: (err) => (done(), reject(err)) });
      if (!this.send(msg)) this.fileWaiters.get(file.id)!.reject(new Error('Not connected to the relay right now.'));
    });
  }

  /** Asks the relay something about the GitHub App and waits for its answer, or says why there is none. */
  private askGitHub(msg: Extract<ClientMessage, { type: 'github.start' | 'git.pass' }>): Promise<Extract<RelayMessage, { type: 'github.start' | 'git.pass' }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => answer(null), 20_000);
      const answer = (said: Extract<RelayMessage, { type: 'github.start' | 'git.pass' }> | null) => {
        clearTimeout(timer);
        this.githubWaiters.delete(msg.id);
        if (!said) return reject(new Error('The relay did not answer in time. Try again in a moment.'));
        if (said.refused) return reject(new Error(said.refused));
        resolve(said);
      };
      this.githubWaiters.set(msg.id, answer);
      if (this.status !== 'online' || !this.send(msg)) {
        clearTimeout(timer);
        this.githubWaiters.delete(msg.id);
        reject(new Error('Not connected to the relay right now.'));
      }
    });
  }

  /**
   * The page that connects a repository on GitHub to this room through the Co-op Mode GitHub App, to open in a window
   * of its own. It is good once, for a few minutes.
   */
  async githubStart(repo: string, base?: string | null, image?: string): Promise<{ url: string; repo: string }> {
    const said = (await this.askGitHub({ type: 'github.start', id: randomUUID(), repo, ...(base ? { base } : {}), ...(image ? { image } : {}) })) as Extract<RelayMessage, { type: 'github.start' }>;
    if (!said.url) throw new Error('The relay gave no page to open.');
    return { url: said.url, repo: said.repo ?? repo };
  }

  /**
   * A pass to the git proxy for this room's repository, which goes through the GitHub App: the one held, while it has
   * three minutes or more left, or a new one from the relay. Kept in memory only.
   */
  async gitPass(): Promise<{ url: string; pass: string }> {
    const roomId = this.view?.id;
    if (!roomId) throw new Error('Not in a room.');
    // Kept only while the room's repository still goes through the app, the same one.
    const repo = appRepository(this.view?.settings.workspace);
    const fits = this.pass && repo && this.pass.url.toLowerCase().endsWith(`/${roomId}/${githubFullName(repo)}.git`.toLowerCase());
    if (this.pass && fits && this.pass.roomId === roomId && this.pass.expiresAt - Date.now() > 3 * 60_000) return this.pass;
    this.pass = null;
    const said = (await this.askGitHub({ type: 'git.pass', id: randomUUID() })) as Extract<RelayMessage, { type: 'git.pass' }>;
    if (!said.url || !said.pass) throw new Error('The relay gave no pass.');
    this.pass = { url: said.url, pass: said.pass, expiresAt: Number(said.expiresAt) || Date.now() + 60_000, roomId };
    return this.pass;
  }

  /** Stops this person's running turn, or withdraws their waiting message. */
  cancel(): void {
    const turn = this.view?.turn;
    if (this.running && (!turn || turn.memberId === this.memberId)) {
      this.running.abort.abort();
    } else if (turn && turn.memberId === this.memberId && turn.runnerId && turn.runnerId !== this.memberId) {
      // This person's turn is running on the room's host. The relay passes the word on.
      this.send({ type: 'turn.stop', turnId: turn.turnId });
    } else if (this.pending) {
      const { requestId, text, fresh, pushed, how } = this.pending;
      this.pending = null;
      this.cancelled.add(requestId);
      this.send({ type: 'turn.cancel', requestId });
      this.emit({ type: 'local.dropped', text, reason: 'Withdrawn.', ...(fresh ? { fresh: true as const } : {}), ...(pushed ? { pushed } : {}), ...(how === 'sync' ? { sync: true as const } : {}), ...(how === 'merge' ? { merge: true as const } : {}) });
    }
  }

  /**
   * Withdraws a waiting message of this person's by its id. It is usually the one this app is holding; in a room
   * with a host it may be one sent before this app last started, which the relay still has in line.
   */
  withdraw(requestId: string): void {
    if (this.pending?.requestId === requestId) return this.cancel();
    if (!this.send({ type: 'turn.cancel', requestId })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so your message is still waiting.' });
  }

  /** Moves a waiting message, anyone's, to just before another, or to the end of the line when `before` is null. */
  moveQueued(requestId: string, before: string | null): void {
    if (!this.send({ type: 'queue.move', requestId, before })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so the order was not changed.' });
  }

  /** Gives, or takes back, this person's +1 on someone else's waiting message. */
  plusQueued(requestId: string, on: boolean): void {
    if (!this.send({ type: 'queue.plus', requestId, on })) this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so your +1 was not changed.' });
  }

  /**
   * Takes a message that someone sent from a browser, which waits for a host in a room that has none, to send it from
   * this computer as this person's own. It keeps its place in the line, and runs here, on this person's account.
   */
  takeQueued(requestId: string): void {
    if (this.pending || this.running) return this.emit({ type: 'local.error', message: 'You already have a message running or waiting. You can send this one once yours has run.' });
    if (!this.send({ type: 'queue.take', requestId })) return this.emit({ type: 'local.error', message: 'Not connected to the relay right now, so the message is still waiting.' });
    this.taking.add(requestId);
  }

  /**
   * Changes the words of this person's own waiting message. The relay is the judge: until it has the change, the
   * message runs with its old words, and a change that reaches it after the message has started is refused and
   * comes back. When it is made, the copy this app runs the message from takes the new words too.
   */
  editQueued(requestId: string, text: string): void {
    const refuse = (reason: string) => this.emit({ type: 'local.edit', requestId, ok: false, text, reason });
    const entry = this.view?.queue.find((q) => q.requestId === requestId);
    if (!entry) return refuse(this.tooLate(null));
    // The same words again change nothing, and the relay says nothing back about them.
    if (text.trim() === entry.text) return this.emit({ type: 'local.edit', requestId, ok: true, text });
    if (this.editing) return refuse('Your last change is still on its way. Try again in a moment.');
    if (!this.send({ type: 'queue.edit', requestId, text })) return refuse('Not connected to the relay right now, so your message was not changed.');
    this.editing = { requestId, text, queuedAt: entry.queuedAt };
  }

  /** Why a change came too late: the message has started, by what the room's log says, or it left the line some other way. */
  private tooLate(queuedAt: number | null): string {
    const started = this.view?.turn?.memberId === this.memberId || (queuedAt !== null && this.view?.events.some((e) => e.type === 'prompt' && e.memberId === this.memberId && e.ts >= queuedAt));
    return started ? 'Your message had already started, so the change was not made.' : 'Your message was no longer waiting, so the change was not made.';
  }

  /** Says this person is writing in a box, or has stopped. The page decides when, and how often. */
  typing(to: TypingBox, on: boolean): void {
    this.send({ type: 'typing', to, on });
  }

  /**
   * Adds words to this person's own turn while it runs, wherever it runs: they go through the relay to the app
   * running it, which hands them to Claude. Words that cannot be added come back, with why.
   */
  steer(text: string): void {
    const words = text.trim();
    const turn = this.view?.turn;
    const back = (reason: string) => this.emit({ type: 'local.dropped', text, reason, steer: true });
    if (!words) return;
    if (!turn || turn.memberId !== this.memberId) return back('You can add to a turn only while your own is running.');
    if (!this.send({ type: 'turn.steer', turnId: turn.turnId, steerId: randomUUID(), text: words })) back('Not connected to the relay right now.');
  }

  /** True while one of this person's turns is running on this computer. */
  get busy(): boolean {
    return this.running !== null;
  }

  /** Asks the relay to have someone else's long-running turn stopped. */
  stopOther(): void {
    const turn = this.view?.turn;
    if (!turn || turn.memberId === this.memberId) return;
    if (this.running?.turnId === turn.turnId) {
      // It is running here, on this person's key, so they need nobody's leave to stop it.
      this.running.stopReason = `Stopped by ${this.opts.name}, whose computer is the host.`;
      this.running.abort.abort();
    } else this.send({ type: 'turn.stop', turnId: turn.turnId });
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.running) {
      // Leaving ends this person's turn. The room is told now, by name; left to itself the relay would
      // wait half a minute and then report that the sender had stopped responding.
      const forSomeoneElse = this.view?.turn?.turnId === this.running.turnId && this.view.turn.memberId !== this.memberId;
      this.running.stopReason = forSomeoneElse
        ? `Stopped: the host, ${this.opts.name}, went away before the reply was finished.`
        : `Stopped: ${this.opts.name} left the room before the reply was finished.`;
      this.send({ type: 'turn.fail', turnId: this.running.turnId, reason: this.running.stopReason });
      this.running.abort.abort();
    } else if (this.pending && !this.view?.host) {
      // In a room with a host a waiting message needs nothing more from its sender, so it is left to run.
      this.send({ type: 'turn.cancel', requestId: this.pending.requestId });
    }
    this.ws?.close();
  }

  private connect(): void {
    this.setStatus('connecting');
    const ws = new WebSocket(this.opts.relayUrl, { maxPayload: LIMITS.wsPayloadBytes });
    this.ws = ws;
    ws.on('open', () => {
      this.send({
        type: 'hello',
        v: PROTOCOL_VERSION,
        room: this.view ? { join: this.view.id } : this.opts.target,
        name: this.opts.name,
        memberKey: this.opts.memberKey,
        client: this.opts.client,
      });
    });
    ws.on('message', (raw) => {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(raw.toString()) as RelayMessage;
      } catch {
        return;
      }
      this.handle(msg);
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const waiter of [...this.fileWaiters.values()]) waiter.reject(new Error('The connection dropped while a file was on its way.'));
      if (this.closed) return;
      this.setStatus('offline');
      if (this.entered) {
        const { reject } = this.entered;
        this.entered = null;
        this.closed = true;
        reject(new Error(`Could not reach the relay at ${this.opts.relayUrl}.`));
        return;
      }
      const delay = this.waitBeforeRetry ?? Math.min(1000 * 2 ** this.retries++, 10_000);
      this.waitBeforeRetry = null;
      this.retryTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private handle(msg: RelayMessage): void {
    switch (msg.type) {
      case 'welcome': {
        this.memberId = msg.memberId;
        this.view = viewFromSnapshot(msg.room);
        // From here on the app comes back by the room's id, so the relay's password is not kept even in memory.
        if ('create' in this.opts.target) this.opts = { ...this.opts, target: { create: true, settings: this.opts.target.settings, ...(this.opts.target.cloud ? { cloud: true as const } : {}) } };
        this.retries = 0;
        this.setStatus('online');
        this.emit(msg);
        this.entered?.resolve(msg.room);
        this.entered = null;
        this.commitWaiter?.reconnected(msg.room);
        // A change of words that the relay never answered: it either has the new words or it does not.
        if (this.editing) {
          const { requestId, text, queuedAt } = this.editing;
          this.editing = null;
          const entry = msg.room.queue.find((q) => q.requestId === requestId);
          if (entry?.text === text.trim()) this.emit({ type: 'local.edit', requestId, ok: true, text });
          else this.emit({ type: 'local.edit', requestId, ok: false, text, reason: entry ? 'The connection dropped before your change reached the relay, so your message was not changed.' : this.tooLate(queuedAt) });
        }
        // The relay forgets waiting messages when their sender disconnects, except in a room with a host,
        // where the host may have run the message while this app was away.
        if (this.pending && !this.running && !msg.room.queue.some((q) => q.requestId === this.pending!.requestId)) {
          const { text, fresh, pushed, how, afterSeq } = this.pending;
          this.pending = null;
          const taken = msg.room.events.some((e) => e.type === 'prompt' && e.memberId === msg.memberId && e.seq > afterSeq);
          if (!taken) this.emit({ type: 'local.dropped', text, reason: 'The connection dropped before your turn came up.', ...(fresh ? { fresh: true as const } : {}), ...(pushed ? { pushed } : {}), ...(how === 'sync' ? { sync: true as const } : {}), ...(how === 'merge' ? { merge: true as const } : {}) });
          else this.emit({ type: 'local.taken', requestId: '' });
        }
        // A turn the relay has this app down as running, that this app knows nothing of: it was running in this app
        // before it last started, as when a host's machine restarted. Nothing of it was saved, and it cannot be
        // picked up, so the room is told at once instead of waiting for the relay to give up on it.
        const orphan = msg.room.turn;
        if (orphan && (orphan.runnerId ?? orphan.memberId) === msg.memberId && !this.running && this.granted !== orphan.turnId) {
          this.send({ type: 'turn.fail', turnId: orphan.turnId, reason: 'The computer running this turn restarted before the reply was finished, so nothing from it was saved. Send the message again.' });
        }
        // A host says so again each time it connects. Until it does, the relay sends it nothing to run.
        if (this.hosting) void this.offerHost();
        return;
      }
      case 'error': {
        if (this.entered) {
          const { reject } = this.entered;
          this.entered = null;
          this.closed = true;
          reject(Object.assign(new Error(msg.message), { code: msg.code }));
          this.ws?.close();
          return;
        }
        if (msg.code === 'replaced') this.closed = true;
        // Taking a message from a browser was refused: it stays where it was, and nothing here is waiting to run it.
        if (msg.code.startsWith('take_')) this.taking.clear();
        // Others on this network guessed too many codes, and the relay asks everyone there to wait. That says
        // nothing about this room, so the app keeps it and tries again later, at a slower pace.
        if (msg.code === 'slow_down') this.waitBeforeRetry = 60_000;
        if (msg.code === 'removed' || msg.code === 'no_room') {
          // Removed by the owner, or turned away on coming back: either way there is nothing to come back to.
          this.closed = true;
          if (this.retryTimer) clearTimeout(this.retryTimer);
          if (this.running) {
            this.running.stopReason = msg.message;
            this.running.abort.abort();
          }
          this.pending = null;
          this.setStatus('offline');
          this.emit({ type: 'local.gone', removed: msg.code === 'removed', message: msg.message });
          this.ws?.close();
          return;
        }
        if (this.commitWaiter && COMMIT_REFUSALS.includes(msg.code)) this.commitWaiter.settle('refused');
        if (msg.code.startsWith('edit_') && this.editing) {
          const { requestId, text, queuedAt } = this.editing;
          this.editing = null;
          // Too late: the message ran, or is running, with the words the room read in its prompt.
          const reason = msg.code === 'edit_not_waiting' ? this.tooLate(queuedAt) : msg.message;
          this.emit({ type: 'local.edit', requestId, ok: false, text, reason });
          return;
        }
        if (this.pending && ['empty', 'too_long', 'already_waiting', 'queue_full', 'bad_request'].includes(msg.code)) {
          const { text, fresh, pushed, how } = this.pending;
          this.pending = null;
          this.emit({ type: 'local.dropped', text, reason: msg.message, ...(fresh ? { fresh: true as const } : {}), ...(pushed ? { pushed } : {}), ...(how === 'sync' ? { sync: true as const } : {}), ...(how === 'merge' ? { merge: true as const } : {}) });
          return;
        }
        this.emit({ type: 'local.error', message: msg.message });
        return;
      }
      case 'file.stored':
        this.fileWaiters.get(msg.fileId)?.resolve();
        return;
      case 'github.start':
      case 'git.pass':
        this.githubWaiters.get(String(msg.id))?.(msg);
        return;
      case 'file':
        this.fileWaiters.get(msg.fileId)?.resolve(msg.data);
        return;
      case 'file.error':
        this.fileWaiters.get(msg.fileId)?.reject(new Error(msg.message));
        return;
      case 'turn.steer': {
        // Words the asker added to the turn this app is running. Whether Claude got them goes back to the relay,
        // which writes them in the log only if it did.
        const running = this.running?.turnId === msg.turnId ? this.running : null;
        // The relay can ask before this app has begun on the turn, as when a host is still fetching its files.
        const reason = !running
          ? this.view?.turn?.turnId === msg.turnId
            ? 'Claude had not started on your turn yet. Try again in a moment.'
            : 'Your turn had already finished on the computer running it. Send it as a message instead.'
          : running.steering?.take
            ? running.steering.take(String(msg.text ?? ''))
            : 'Claude had not started on your turn yet. Try again in a moment.';
        this.send({ type: 'turn.steered', turnId: msg.turnId, steerId: msg.steerId, ok: reason === null, ...(reason ? { reason } : {}) });
        return;
      }
      case 'steer.refused':
        this.emit({ type: 'local.dropped', text: msg.text, reason: msg.reason, steer: true });
        return;
      case 'turn.taken': {
        // The room's host is running this person's message. Nothing more is needed from this app.
        if (this.pending?.requestId === msg.requestId) {
          this.pending = null;
          this.emit({ type: 'local.taken', requestId: msg.requestId });
        }
        return;
      }
      case 'host': {
        if (this.view) applyMessage(this.view, msg);
        // Someone ended it, or the room has another host now: this app stops offering.
        if (this.hosting && msg.host?.memberId !== this.memberId) this.hosting = null;
        this.emit(msg);
        return;
      }
      case 'turn.granted': {
        this.granted = msg.turnId;
        if (msg.for && msg.for !== this.memberId) {
          void this.runFor(msg);
        } else if (this.taking.delete(msg.requestId)) {
          void this.runTaken(msg);
        } else if (this.pending?.requestId === msg.requestId) {
          const { files, pointed, fresh, pushed, how } = this.pending;
          // The words are the ones the relay wrote in the prompt the room reads, which is where a change of them
          // is made. They are the same as this app's copy, apart from spaces at either end, unless a change
          // reached the relay that this app has not heard of.
          const asked = this.view?.events.find((e) => e.type === 'prompt' && e.turnId === msg.turnId);
          const text = asked?.type === 'prompt' ? asked.text : this.pending.text;
          this.pending = null;
          void this.executeTurn(msg, { memberId: this.memberId!, name: this.opts.name, text, files, pointed, ...(fresh ? { fresh } : {}), ...(pushed ? { pushed } : {}), ...(how ? { how } : {}) });
        } else {
          // A grant for a message we withdrew, or one this process no longer knows about. Free the lock at once.
          const reason = this.cancelled.delete(msg.requestId) ? 'Cancelled by the sender.' : "The sender's client lost track of this message.";
          this.send({ type: 'turn.fail', turnId: msg.turnId, reason });
        }
        return;
      }
      case 'transcript': {
        // The relay sends either the whole session or only the end we are missing.
        const content = msg.append && this.cache?.rev === msg.append.baseRev && this.cache.content !== null ? this.cache.content + msg.append.text : msg.content;
        this.cache = { rev: msg.rev, sessionId: msg.sessionId, content };
        for (const waiter of this.transcriptWaiters.splice(0)) waiter(this.cache);
        return;
      }
      case 'turn.stop': {
        if (this.running?.turnId === msg.turnId) {
          this.running.stopReason = `Stopped by ${msg.by}.`;
          this.running.abort.abort();
        }
        return;
      }
      case 'turn.state': {
        if (this.view) applyMessage(this.view, msg);
        // The relay took a change of words: the copy this app runs the message from, and puts back on a withdraw, has them too.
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
      case 'turn.committed': {
        this.commitWaiter?.settle('saved');
        if (this.view) applyMessage(this.view, msg);
        this.emit(msg);
        return;
      }
      default:
        if (this.view) applyMessage(this.view, msg);
        this.emit(msg);
    }
  }

  /** Says to the relay that this app runs the room's turns, once Claude Code's sign-in has been checked. */
  private async offerHost(): Promise<void> {
    const hosting = this.hosting;
    if (!hosting) return;
    const problem = await this.hostProblem();
    if (this.hosting !== hosting) return;
    if (problem) {
      this.hosting = null;
      // If the room still has this app down as its host, it is told otherwise, so nobody waits for it.
      if (this.view?.host?.memberId === this.memberId) this.send({ type: 'host.set', on: false });
      this.emit({ type: 'local.error', message: problem });
      return void this.opts.onHostRefused?.(problem);
    }
    this.send({ type: 'host.set', on: true, limitUsd: hosting.limitUsd });
  }

  /**
   * Runs a turn someone else asked for, as the room's host. What they sent is in the room's log, and their
   * files are on the relay. Before anything is run, the sign-in and the spending limit are checked again.
   */
  private async runFor(grant: Grant): Promise<void> {
    const view = this.view!;
    const refuse = (reason: string) => void this.send({ type: 'turn.fail', turnId: grant.turnId, reason });
    const asked = view.events.find((e) => e.type === 'prompt' && e.turnId === grant.turnId);
    if (!this.hosting || asked?.type !== 'prompt') return refuse('This computer is not hosting the room right now, so the message was not run.');
    // The turn before can still be finishing here, its reply saved, when the relay grants the next one.
    for (let wait = 0; this.running && this.running.turnId !== view.turn?.turnId && wait < 100; wait++) await new Promise((r) => setTimeout(r, 20));
    if (this.running) return refuse('The host is still busy with another turn.');
    const problem = await this.hostProblem();
    if (problem) {
      // Not a host any more: the room goes back to each on their own, and is told why.
      this.hosting = null;
      this.send({ type: 'host.set', on: false });
      this.emit({ type: 'local.error', message: problem });
      return refuse('The host is no longer signed in with an API key, so it has stopped hosting. Send again to run on your own account.');
    }
    let files: LocalFile[];
    try {
      files = await this.fetchAll(asked.attachments ?? []);
    } catch (err) {
      return refuse(`The host could not fetch a file that came with the message: ${(err as Error).message}`);
    }
    const how: TurnKind | undefined = asked.sync ? 'sync' : asked.merge ? 'merge' : undefined;
    await this.executeTurn(grant, {
      memberId: asked.memberId,
      name: memberName(view, asked.memberId),
      text: asked.text,
      files,
      pointed: asked.pointed ?? [],
      ...(asked.fresh ? { fresh: asked.fresh } : {}),
      ...(asked.pushed ? { pushed: true as const } : {}),
      ...(how ? { how } : {}),
    });
  }

  /** The files that came with a message from the room's log, fetched from the relay to this computer. */
  private async fetchAll(attachments: Attachment[]): Promise<LocalFile[]> {
    const files: LocalFile[] = [];
    for (const attached of attachments) {
      const file = await this.fetchFile(attached);
      files.push({ ...attached, file, mediaType: attached.kind === 'image' ? classify(readFileSync(file)).mediaType : null });
    }
    return files;
  }

  /**
   * Runs a message this person took from someone in a browser, now their own. Its words and files are in the room's log
   * and on the relay, as they are for a host, and it runs here on this person's own account, as any message of theirs.
   */
  private async runTaken(grant: Grant): Promise<void> {
    const view = this.view!;
    const refuse = (reason: string) => void this.send({ type: 'turn.fail', turnId: grant.turnId, reason });
    const asked = view.events.find((e) => e.type === 'prompt' && e.turnId === grant.turnId);
    if (asked?.type !== 'prompt' || asked.memberId !== this.memberId) return refuse('This computer lost track of the message it took, so it was not run.');
    for (let wait = 0; this.running && wait < 100; wait++) await new Promise((r) => setTimeout(r, 20));
    if (this.running) return refuse('This computer is still busy with another turn.');
    let files: LocalFile[];
    try {
      files = await this.fetchAll(asked.attachments ?? []);
    } catch (err) {
      return refuse(`A file that came with the message could not be fetched: ${(err as Error).message}`);
    }
    await this.executeTurn(grant, {
      memberId: this.memberId!,
      name: this.opts.name,
      text: asked.text,
      files,
      pointed: asked.pointed ?? [],
      ...(asked.fresh ? { fresh: asked.fresh } : {}),
    });
  }

  private async executeTurn(grant: Grant, ask: Ask): Promise<void> {
    const { text, files, fresh, pushed, how, pointed } = ask;
    const view = this.view!;
    // A turn run as the room's host is paid by this computer's key, whoever asked, and counts against its limit.
    const hosted = view.host?.memberId === this.memberId;
    const most = hosted ? (this.hosting?.limitUsd ?? view.host?.limitUsd ?? null) : null;
    if (most !== null && !pushed && fresh !== 'empty') {
      const spent = hostSpent(view.events, this.memberId!, roomNow(view));
      if (spent >= most) {
        return void this.send({
          type: 'turn.fail',
          turnId: grant.turnId,
          reason: `The host has spent $${spent.toFixed(2)} in this room in the last 24 hours, and its limit is $${most.toFixed(2)}. Its owner can raise the limit, or the room can go back to each on their own account in Settings.`,
        });
      }
    }
    // The settings as they are now. A change made while this turn runs counts from the next one.
    const settings = view.settings;
    const moved = repositoryMoved(view.events);
    const turnId = grant.turnId;
    const abort = new AbortController();
    // The way in for words the asker adds while it runs. The runner opens it once Claude can be given them.
    const steering: Steering = { take: null };
    this.running = { turnId, abort, steering };

    // Show our own turn as running straight away; the relay's copy of this state follows.
    const started = { type: 'turn.state' as const, turn: { turnId, memberId: ask.memberId, ...(hosted ? { runnerId: this.memberId! } : {}), startedAt: roomNow(view), partial: '', activity: null }, queue: view.queue };
    applyMessage(view, started);
    this.emit(started);

    let unsent = '';
    const flush = () => {
      if (!unsent) return;
      this.send({ type: 'turn.delta', turnId, text: unsent });
      unsent = '';
    };
    // What the turn is doing, as steps and helpers with a beginning and an end. Each is kept here the way
    // the relay keeps it, sent to the relay for everyone else, and shown on this person's own page at once.
    const progress = (report: { step?: StepReport; helper?: HelperReport }) => {
      this.send({ type: 'turn.progress', turnId, ...report });
      const turn = this.view?.turn;
      if (!turn || turn.turnId !== turnId) return;
      const told = reportProgress(turn, report, roomNow(this.view!));
      // A copy, as it stands now: the step and the helper themselves go on changing as the turn does.
      if (told.step || told.helper) this.emit({ type: 'turn.progress', turnId, ...structuredClone(told), ...(turn.earlier ? { earlier: turn.earlier } : {}) });
    };
    // Things said one after another, with no id of their own: saying the next one ends the one before.
    let open: string | null = null;
    let said = 0;
    const close = () => {
      if (open) progress({ step: { id: open, done: true } });
      open = null;
    };
    const activity: TurnEmitter['activity'] = (label, more) => {
      flush();
      const local = { type: 'turn.activity' as const, turnId, text: label };
      this.send(local);
      if (this.view) applyMessage(this.view, local);
      this.emit(local);
      close();
      if (more?.step === false) return;
      if (more?.id) return progress({ step: { id: more.id, label: more.label ?? label, ...(more.helper ? { helper: more.helper } : {}) } });
      open = `said-${++said}`;
      progress({ step: { id: open, label } });
    };
    const beat = setInterval(() => this.send({ type: 'turn.heartbeat', turnId }), TIMING.heartbeatMs);
    const flusher = setInterval(flush, 60);
    // A turn that never ends would hold the room's lock for good, so every turn has a limit.
    const limitMs = this.opts.turnLimitMs ?? TIMING.turnLimitMs;
    const limit = setTimeout(() => {
      if (this.running?.turnId !== turnId) return;
      const length = limitMs >= 60_000 ? `${Math.round(limitMs / 60_000)} minutes` : `${Math.round(limitMs / 1000)} seconds`;
      this.running.stopReason = `Stopped after ${length}, the limit for one turn.`;
      abort.abort();
    }, limitMs);

    try {
      const noModel = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 0, costUsd: null, durationMs: 0, webSearches: 0, webFetches: 0 };
      if (pushed) {
        // The person's own commits, already on the room's branch. They are found and recorded; Claude is not called.
        const repository = settings.workspace;
        if (!repository || !this.opts.runner.pickUp) throw new TurnError('This room has no shared repository to bring commits into.');
        const place = { ...repository, rev: grant.workspaceRev, moved, ...(view.branch ? { branch: view.branch } : {}) };
        let found: { rev: string; filesChanged: number };
        let said: string;
        if (how === 'sync') {
          if (!this.opts.runner.catchUp) throw new TurnError('This copy of the app cannot merge branches.');
          const caught = await this.opts.runner.catchUp(view.id, place, ask.name, (label) => activity(label));
          [found, said] = [caught, describeCaughtUp(caught)];
        } else {
          const picked = await this.opts.runner.pickUp(view.id, place);
          [found, said] = [picked, describePickedUp(picked)];
        }
        const saved = await this.commit({
          type: 'turn.commit',
          turnId,
          text: said,
          workspace: { rev: found.rev, filesChanged: found.filesChanged },
          sessionId: '',
          usage: noModel,
          model: null,
          mode: 'simulated',
        });
        if (saved !== 'saved') this.send({ type: 'turn.fail', turnId, reason: 'The relay did not record the commits, so the room is as it was. They are still on the branch: try again.' });
        return;
      }
      if (fresh === 'empty') {
        // Nothing is asked of Claude. The person's own note, if they wrote one, is what the conversation continues from.
        const saved = await this.commit({
          type: 'turn.commit',
          turnId,
          text: text.trim(),
          sessionId: '',
          usage: noModel,
          model: null,
          mode: 'simulated',
        });
        if (saved === 'saved') this.cache = null;
        else this.send({ type: 'turn.fail', turnId, reason: 'The relay did not accept the fresh start, so the conversation is as it was.' });
        return;
      }
      const transcript = await this.fetchTranscript(grant.transcriptRev);
      const asked = view.events.find((e) => e.type === 'prompt' && e.turnId === turnId);
      const chat = chatFor(view.events, asked?.seq ?? Number.MAX_SAFE_INTEGER).map((c) => ({ speaker: memberName(view, c.memberId), text: c.text }));
      const tasks = view.tasks.map((t) => ({ id: t.id, text: t.text, done: t.done, by: t.byClaude ? 'Claude' : memberName(view, t.by) }));
      const ownChanges = ownChangesFor(view.events, asked?.seq ?? Number.MAX_SAFE_INTEGER).map((c) => ({ speaker: memberName(view, c.memberId), text: c.text, ...(c.sync ? { sync: true } : {}) }));
      const setup = settingsFor(view.events, asked?.seq ?? Number.MAX_SAFE_INTEGER).flatMap((e) => setupNote(e, memberName(view, e.memberId)) ?? []);
      // In a room with a shared repository every file attached so far belongs in this computer's container too.
      const uploads: { path: string; file: string }[] = [];
      if (settings.workspace && !fresh) {
        const attached = new Map<string, Pick<Attachment, 'id' | 'name'>>();
        for (const event of view.events) if (event.type === 'prompt') for (const file of event.attachments ?? []) attached.set(file.id, file);
        for (const file of files) attached.set(file.id, file);
        for (const file of attached.values()) {
          // A file the relay no longer has is left out. The turn can still run.
          const path = await this.fetchFile(file).catch(() => null);
          if (path) uploads.push({ path: uploadPath(file), file: path });
        }
      }
      const result = await this.opts.runner.runTurn(
        {
          roomId: view.id,
          speaker: ask.name,
          // What the person pointed at in the running project goes straight after what they wrote.
          prompt: text + pointedNote(ask.name, pointed),
          ...(providerOf(settings) === 'openai' ? { provider: 'openai' as const } : {}),
          model: settings.model,
          effort: settings.effort,
          web: settings.web,
          ...(agentLevel(settings) === 'off' ? {} : { agents: agentLevel(settings) }),
          attachments: files,
          // Writing the note that a conversation continues from needs no files, so no container is started for it.
          workspace: settings.workspace && !fresh ? { ...settings.workspace, rev: grant.workspaceRev, uploads, moved, ...(view.branch ? { branch: view.branch } : {}), ...(how === 'merge' ? { withBase: true } : {}) } : null,
          transcript: transcript.content,
          sessionId: transcript.sessionId,
          history: this.history(),
          ...(setup.length && !fresh ? { setup } : {}),
          ...(chat.length ? { chat } : {}),
          ...(tasks.length ? { tasks } : {}),
          ...(ownChanges.length && !fresh ? { ownChanges } : {}),
          ...(fresh ? { summarize: { keep: text.trim(), repository: settings.workspace !== null } } : {}),
          // Only a session that is just beginning needs the note; one that is resumed already holds it.
          carried: transcript.content === null ? (freshStart(view.events)?.note ?? null) : null,
          // Run as the room's host, the turn runs on the sign-in kept for hosting, not on this person's own.
          ...(hosted ? { hosted: true } : {}),
        },
        {
          // The relay does not echo our own stream back, so update our copy and UI here as well.
          text: (delta) => {
            // Claude is writing again, so whatever was said to be going on before is over.
            close();
            unsent += delta;
            const local = { type: 'turn.delta' as const, turnId, text: delta };
            if (this.view) applyMessage(this.view, local);
            this.emit(local);
          },
          activity,
          done: (id, failed) => progress({ step: { id, done: true, ...(failed ? { failed: true } : {}) } }),
          helper: (report) => {
            // Starting a helper is the next thing Claude does, so whatever was said to be going on before is over.
            if (report.done === undefined) close();
            progress({ helper: report });
          },
        },
        abort.signal,
        steering,
      );
      flush();
      // Files Claude handed to the room go to the relay first, then the reply names them.
      const shared: string[] = [];
      let notice = result.notice;
      for (const file of (result.files ?? []).slice(0, LIMITS.filesPerMessage)) {
        try {
          await this.putFile(file);
          shared.push(file.id);
          this.files.write(view.id, file.id, readFileSync(file.file));
        } catch (err) {
          notice = `${notice ? `${notice} ` : ''}${file.name} could not be shared with the room: ${(err as Error).message}`;
        }
      }
      // When this turn only added to the session, send just what it added. A turn that starts the conversation
      // afresh sends no session at all: the relay drops the one it has.
      const before = transcript.content;
      const grew = before !== null && result.transcript.startsWith(before);
      const changes = fresh ? [] : taskBlocks(result.text).flatMap(parseTaskChanges);
      const saved = await this.commit({
        type: 'turn.commit',
        turnId,
        text: result.text,
        ...(fresh ? {} : grew ? { transcriptAppend: { baseRev: grant.transcriptRev, text: result.transcript.slice(before.length) } } : { transcript: result.transcript }),
        ...(changes.length ? { tasks: changes } : {}),
        sessionId: result.sessionId,
        usage: result.usage,
        model: result.model,
        mode: result.mode,
        ...(notice ? { notice } : {}),
        ...(result.workspace ? { workspace: result.workspace } : {}),
        ...(shared.length ? { attachments: shared } : {}),
      });
      if (saved === 'saved') {
        this.cache = fresh ? null : { rev: grant.transcriptRev + 1, sessionId: result.sessionId, content: result.transcript };
      } else {
        // A turn the relay turned down never reached the room, so its commit must not stay on the room's branch.
        // When the answer never came, the commit stays: if the relay did keep the turn, the room needs it, and
        // if it did not, the next turn replaces it.
        if (saved === 'refused') {
          await result.undo?.().catch(() => {});
          // Let go of the turn if the relay still has it open, so the room is not left waiting for it to time out.
          this.send({ type: 'turn.fail', turnId, reason: 'The relay did not accept the finished turn, so it was not saved.' });
        }
        this.emit({
          type: 'local.error',
          message:
            saved === 'refused'
              ? 'The reply finished, but the relay did not save it, so it was not shared with the room.'
              : 'The reply finished, but the relay could not be reached to share it.',
        });
      }
    } catch (err) {
      flush();
      const reason = this.running?.stopReason ?? (err instanceof TurnError ? err.message : `Unexpected error: ${(err as Error).message}`);
      this.send({ type: 'turn.fail', turnId, reason });
    } finally {
      clearInterval(beat);
      clearInterval(flusher);
      clearTimeout(limit);
      this.running = null;
    }
  }

  /** Sends a finished turn and waits to hear whether the relay saved it, across a dropped connection if need be. */
  private commit(msg: Extract<ClientMessage, { type: 'turn.commit' }>): Promise<CommitOutcome> {
    return new Promise((resolve) => {
      let sent = false;
      const trySend = () => {
        if (!sent && this.status === 'online' && this.send(msg)) sent = true;
      };
      const settle = (outcome: CommitOutcome) => {
        clearInterval(poll);
        clearTimeout(timer);
        this.commitWaiter = null;
        resolve(outcome);
      };
      const poll = setInterval(() => (this.closed ? settle('unknown') : trySend()), 250);
      const timer = setTimeout(() => settle('unknown'), 60_000);
      this.commitWaiter = {
        settle,
        // After a reconnect the relay's own record says what became of the turn.
        reconnected: (room) => {
          if (room.events.some((e) => e.type === 'reply' && e.turnId === msg.turnId)) return settle('saved');
          if (room.turn?.turnId !== msg.turnId) return settle('refused');
          sent = false;
          trySend();
        },
      };
      trySend();
    });
  }

  /** The committed transcript for this revision. Reuses our copy when we were the last to commit. */
  private fetchTranscript(rev: number): Promise<{ sessionId: string | null; content: string | null }> {
    if (this.cache && this.cache.rev === rev) return Promise.resolve(this.cache);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new TurnError('Could not download the session from the relay.')), 60_000);
      this.transcriptWaiters.push((content) => {
        clearTimeout(timer);
        resolve(content);
      });
      // Say what we already hold, so the relay can send only the rest.
      const have = this.cache && this.cache.content !== null ? { rev: this.cache.rev, length: this.cache.content.length } : undefined;
      this.send({ type: 'transcript.get', ...(have ? { have } : {}) });
    });
  }

  /** The exchanges Claude's session should hold: those since the conversation began, or since it was last started afresh. */
  private history(): HistoryTurn[] {
    const view = this.view!;
    const since = freshStart(view.events)?.seq ?? 0;
    const turns: HistoryTurn[] = [];
    for (const event of view.events) {
      // Commits a person brought in are not something Claude said.
      if (event.type !== 'reply' || event.pushed || event.seq <= since) continue;
      const prompt = view.events.find((e) => e.type === 'prompt' && e.turnId === event.turnId);
      if (prompt?.type === 'prompt') {
        const speaker = memberName(view, prompt.memberId);
        // Words the asker added while Claude worked were part of what it answered.
        const added = view.events.flatMap((e) => (e.type === 'steer' && e.turnId === event.turnId ? [`\n\n${steerText(speaker, e.text)}`] : [])).join('');
        turns.push({ speaker, prompt: prompt.text + pointedNote(speaker, prompt.pointed) + added, reply: event.text });
      }
    }
    return turns;
  }

  private send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ type: 'local.status', status });
  }

  private emit(msg: SessionMessage): void {
    this.opts.onMessage(msg);
  }
}

/** What the room is shown, and Claude is later told, about commits a person brought in themselves. */
/** How one of this person's turns differs from an ordinary message, where only their own app needs to know. */
type TurnKind = 'sync' | 'merge';

/** What Claude is asked when the base branch has to be merged by hand. `base` is the branch's name, or null for the repository's default. */
export function mergeRequest(base: string | null): string {
  return (
    `Merge the newest commits of ${base ?? "the repository's main branch"} into this branch. They are in this repository as refs/mp/base, so run "git merge refs/mp/base". ` +
    'Work out every conflict so that what both sides meant is kept, check that the project still builds and passes its tests if it has any, and commit the merge. ' +
    'Then say in a few lines what clashed and what you did about it. If there is nothing to merge, say so and change nothing.'
  );
}

/** The record of a catch-up that the room keeps, and that Claude is told with the next message. */
export function describeCaughtUp(found: CaughtUp): string {
  const commits = found.commits.map((c) => `- \`${c.rev.slice(0, 7)}\` ${c.subject}${c.author ? ` (${c.author})` : ''}`);
  const unlisted = found.total - found.commits.length;
  const more = found.filesChanged - found.files.length;
  return (
    `Merged ${found.total === 1 ? 'a commit' : `${found.total} commits`} from \`${found.base}\` into the room's branch:\n\n${commits.join('\n')}${unlisted > 0 ? `\n- and ${unlisted} older` : ''}\n\n` +
    `${found.filesChanged} ${found.filesChanged === 1 ? 'file' : 'files'} changed: ${found.files.map((f) => `\`${f}\``).join(', ')}${more > 0 ? `, and ${more} more` : ''}`
  );
}

export function describePickedUp(found: PickedUp): string {
  const commits = found.commits.map((c) => `- \`${c.rev.slice(0, 7)}\` ${c.subject}${c.author ? ` (${c.author})` : ''}`);
  const more = found.filesChanged - found.files.length;
  return (
    `Brought in ${found.commits.length === 1 ? 'a commit' : `${found.commits.length} commits`} from the room's branch:\n\n${commits.join('\n')}\n\n` +
    `${found.filesChanged} ${found.filesChanged === 1 ? 'file' : 'files'} changed: ${found.files.map((f) => `\`${f}\``).join(', ')}${more > 0 ? `, and ${more} more` : ''}`
  );
}
