import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { visualBlocks } from '../ui/markdown.ts';
import {
  agentLevel,
  normalizeRoomCode,
  DEFAULT_SETTINGS,
  LIMITS,
  PROTOCOL_VERSION,
  newRoomBranch,
  TIMING,
  ATTACHMENT_KINDS,
  isFileId,
  parseSettingsChange,
  providerOf,
  OPENAI_NO_STEER,
  OPENAI_NO_REPOSITORY,
  CLOUD_NO_REPOSITORY,
  CLOUD_APP_ONLY,
  APP_NEEDS_GRANT,
  appRepository,
  githubAddress,
  githubRepoFrom,
  sameAccess,
  sameGitHubRepo,
  safeFileName,
  sameWorkspace,
  type GitHubRepo,
  type ActiveTurn,
  type Attachment,
  type ClientMessage,
  type CloudRoom,
  type Member,
  type QueueEntry,
  type RelayMessage,
  type RoomEvent,
  type RoomSettings,
  type FreshKind,
  type HostState,
  type RoomSnapshot,
  type Task,
  type Pointed,
  type TaskOp,
  type TypingBox,
  type WatchState,
} from '../protocol.ts';
import { parsePointed } from '../pointed.ts';
import { finishedHelpers, reportProgress } from '../progress.ts';

/** One connected client, as the room sees it. The transport lives in server.ts. */
export interface Conn {
  send(msg: RelayMessage): void;
  close(): void;
}

export class RelayError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

interface MemberRec {
  id: string;
  name: string;
  /** Blank for a member who was removed, so that no key ever gets their seat back. */
  keyHash: string;
  conn: Conn | null;
  /** When they were last connected, by the room's clock. It decides when the owner has been away long enough to be replaced. */
  seen: number;
  /**
   * When this seat was made. Absent for a seat made before rooms kept this. Only someone who was in the room
   * while the owner was still coming may take over from an owner who has gone.
   */
  joined?: number;
  gone?: true;
  /** The seat is a page in a browser. It never runs a turn, and its messages wait for a host when the room has none. */
  browser?: true;
  /** What a browser seat's page asks for the room's visuals with. Made from the seat's key, so it goes when the seat does. */
  visualsKey?: string;
}

/** What a browser seat asks for the room's visuals with: made from the hash of its key, and no way back to either. */
const seatVisualsKey = (keyHash: string): string => createHash('sha256').update(`seat-visuals:${keyHash}`).digest('hex').slice(0, 32);

/** A waiting message as the room keeps it. What the room is shown of it is `publicQueue`'s. */
type QueuedRequest = QueueEntry & { attachments: Attachment[]; pointed: Pointed[] };

/** Where the bytes of attached files are kept. The room itself only keeps their names and sizes. */
export interface FileStore {
  /** Throws an Error with a message for the sender when the file cannot be kept. */
  put(roomId: string, fileId: string, data: Buffer): void;
  get(roomId: string, fileId: string): Buffer | null;
  remove(roomId: string, fileId: string): void;
}

export class MemoryFileStore implements FileStore {
  private files = new Map<string, Buffer>();
  put(roomId: string, fileId: string, data: Buffer): void {
    this.files.set(`${roomId}/${fileId}`, data);
  }
  get(roomId: string, fileId: string): Buffer | null {
    return this.files.get(`${roomId}/${fileId}`) ?? null;
  }
  remove(roomId: string, fileId: string): void {
    this.files.delete(`${roomId}/${fileId}`);
  }
}

/** A stored file. `sent` turns true once a message that names it has been queued. */
type FileRec = Attachment & { memberId: string; sent: boolean };
/** `steers` counts the words its asker added that reached Claude. */
type LiveTurn = ActiveTurn & { lastBeat: number; fresh?: FreshKind; pushed?: true; sync?: true; steers?: number };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewEvent = DistributiveOmit<RoomEvent, 'seq' | 'ts'>;

export interface PersistedRoom {
  workspaceRev?: string | null;
  id: string;
  createdAt: number;
  /** Absent in rooms saved before settings existed. */
  settings?: RoomSettings;
  seq: number;
  /** `seen` and `gone` are absent in rooms saved before there was an owner, and `seen` for anyone connected when it was saved. */
  members: { id: string; name: string; keyHash: string; seen?: number; joined?: number; gone?: true; browser?: true }[];
  events: RoomEvent[];
  transcript: string | null;
  transcriptRev: number;
  sessionId: string | null;
  /** Absent in rooms saved before files could be attached. */
  files?: FileRec[];
  /** Absent in rooms saved before there was a task list. */
  tasks?: Task[];
  taskSeq?: number;
  /** Absent in rooms saved before the repository could be changed. */
  worked?: Record<string, WorkedIn>;
  /** The secret of the room's watch link, when it has one. */
  watchKey?: string | null;
  /** The member whose app runs every turn, in a room that has a host. */
  host?: HostState | null;
  /** What a newcomer types to join, and who may change it. Absent in rooms saved before there was a code apart from the id. */
  code?: string;
  /** The room's branch in its repository. Absent in rooms made before protocol 16, which keep the old name. */
  branch?: string;
  owner?: string | null;
  /**
   * The messages waiting for their turn, in order, with their +1s. Absent in rooms saved before they were kept.
   * Only a room with a host takes them back after a restart: anywhere else they needed their sender connected.
   */
  queue?: QueuedRequest[];
  /** In a room hosted in the cloud: its Cloud seat, that seat's key until the cloud service has it, and whether it sleeps. */
  cloud?: CloudSeat | null;
}

/**
 * A room hosted in the cloud keeps which seat is its Cloud host. `key` is that seat's key, kept only until the cloud
 * service says it has written it down; from then on the room has only its hash, as for every seat. `asleep` is set
 * while the cloud service is stopping the room's machine: nothing is granted to it then.
 */
interface CloudSeat {
  memberId: string;
  key?: string;
  asleep?: true;
}

/** Where a room's own branch is in a repository it has worked in, and the branch it started from there. */
interface WorkedIn {
  rev: string;
  base: string | null;
}

const newId = (bytes = 6) => randomBytes(bytes).toString('hex');

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** A room's id or code: eight characters that are easy to tell apart and to read out, about 40 bits. */
function randomCode(length: number): string {
  let raw = '';
  for (let i = 0; i < length; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return normalizeRoomCode(raw);
}

/** A room's id: eight characters. It names the room's folders and branch and lets nobody in, so it can be short. */
export const newRoomId = (): string => randomCode(8);

/**
 * A room's code: twelve characters, about 59 bits. It is all that stands between a stranger and the room, and
 * the limit on wrong guesses counts by address, which someone with a great many addresses gets round. At this
 * length even a million guesses a second against a relay full of rooms would take years to find one.
 */
export const newRoomCode = (): string => randomCode(12);

/** The secret at the end of a watch link: twenty-four characters that are easy to tell apart, about 118 bits. */
function newWatchKey(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: 24 }, () => alphabet[randomInt(alphabet.length)]).join('');
}

/**
 * All state for one shared session: who is here, the visible event log, whose turn it is,
 * and the canonical Claude Code transcript. The room never calls a model and never sees a credential.
 *
 * The transcript only changes when a turn commits, so a turn that fails or times out
 * rolls back for free: the next sender starts from the last committed revision.
 */
export class Room {
  readonly createdAt: number;
  private members = new Map<string, MemberRec>();
  private events: RoomEvent[] = [];
  private seq = 0;
  private turn: LiveTurn | null = null;
  private queue: QueuedRequest[] = [];
  /**
   * Steers on their way to the app running the turn, by their id. Nothing is written in the log until that app says
   * it handed the words to Claude, so the room never reads of a steer Claude did not get.
   */
  private steering = new Map<string, { memberId: string; turnId: string; text: string }>();
  /**
   * Who is writing, by member and box: whether the others were last told they are, and when they were last told
   * so. Only in memory: it is never saved, never written in the log, and never sent to watchers.
   */
  private typing = new Map<string, { on: boolean; at: number }>();
  /** How many more signs that they started writing each member may have passed on now, as of when. See `LIMITS.typingBurst`. */
  private typingLeft = new Map<string, { left: number; at: number }>();
  private transcript: string | null = null;
  private transcriptRev = 0;
  private sessionId: string | null = null;
  private workspaceRev: string | null = null;
  private files = new Map<string, FileRec>();
  private filesBytes = 0;
  private tasks: Task[] = [];
  private taskSeq = 0;
  /** The secret of the link people can watch the room through, or null when there is no such link. */
  private watchKey: string | null = null;
  /** The people watching through that link. They are sent what the room is sent, and nothing they send is acted on. */
  private watchers = new Set<Conn>();
  /** The member whose app runs every turn, whoever asked. Null when each turn runs on its sender's computer. */
  private host: HostState | null = null;
  /**
   * Whether the host's app, as it is connected now, has said it will run turns. A host that comes back after
   * a restart says so again; until it does, nothing is sent to it, in case what came back is not a host.
   */
  private hostReady = false;
  /** The repositories the room has left, by address, so that coming back to one carries on from the room's branch there. */
  private worked: Record<string, WorkedIn> = {};
  /** Set for a room hosted in the cloud. See CloudSeat. */
  private cloud: CloudSeat | null = null;
  /**
   * Called when anything the cloud service decides by may have changed: the line, the turn, whether the host is
   * there. The relay that holds the room passes it on. Only rooms hosted in the cloud call it.
   */
  onCloud: () => void = () => {};
  /** Called when the room stops being hosted in the cloud, so that its machine can go. */
  onCloudEnded: () => void = () => {};
  /** Called when the room's repository stops going through the GitHub App, so that the cloud service drops its grant. */
  onUngrant: () => void = () => {};
  /** Whether the relay's cloud service has the GitHub App now. The relay that holds the room sets it. */
  githubOpen: () => boolean = () => false;
  /**
   * Transcript length at each recent revision, for as long as every commit since has only added text.
   * It lets a member who has an older revision download just the part they are missing.
   */
  private lengths = new Map<number, number>();
  /** The member who may remove people, change the code and hand the room over. The first to join, who made it. */
  private owner: string | null = null;
  /**
   * Whether a code is already some room's id or code on this relay. The relay that holds the room sets this,
   * so that a new code never opens, or looks like, another room.
   */
  codeTaken: (code: string) => boolean = () => false;

  constructor(
    readonly id: string,
    /** What every turn runs with. Anyone in the room can change them; the object is replaced, never altered. */
    public settings: RoomSettings = DEFAULT_SETTINGS,
    private now: () => number = Date.now,
    private onChange: () => void = () => {},
    private store: FileStore = new MemoryFileStore(),
    /**
     * What a newcomer types to join. A new room gets one of its own; a room from before there were codes has
     * its id as its code, until its owner changes it.
     */
    private joinCode: string = id,
  ) {
    this.createdAt = now();
    this.branch = newRoomBranch(id);
  }

  /**
   * The name of the room's branch, recorded when the room is made and never changed. Null for a room made before
   * protocol 16: its apps then use the old name, where its commits already are.
   */
  branch: string | null;

  /** The room's current code. Only the relay and the room's members are ever told it. */
  get code(): string {
    return this.joinCode;
  }

  /** Whether `code` is what lets someone into this room now. */
  admits(code: string): boolean {
    return code === this.joinCode;
  }

  /** Whether `keyHash` holds a seat here. Only such a person may come in by the room's id instead of its code. */
  seated(keyHash: string): boolean {
    return [...this.members.values()].some((m) => !m.gone && m.keyHash === keyHash);
  }

  /**
   * Seats a connection. The same memberKey always gets the same seat, so reconnects keep identity. With `browser`, the
   * seat is a page in a browser, which never runs a turn: its page is also given the key it asks for visuals with.
   */
  join(keyHash: string, name: string, conn: Conn, browser = false): string {
    // A removed member's seat is never given back, whatever key is shown.
    let member = [...this.members.values()].find((m) => !m.gone && m.keyHash === keyHash);
    if (member) {
      if (member.conn && member.conn !== conn) {
        member.conn.send({ type: 'error', code: 'replaced', message: 'This seat was opened from another window.' });
        member.conn.close();
      }
      member.name = name;
    } else {
      member = { id: newId(4), name, keyHash, conn: null, seen: this.now(), joined: this.now() };
      this.members.set(member.id, member);
      // Whoever comes in first made the room, and owns it.
      if (!this.owner) this.owner = member.id;
      this.append({ type: 'joined', memberId: member.id, name });
    }
    // What the seat can do goes by how it connected last: a key kept by the app is not one a browser has, and back.
    if (browser) {
      member.browser = true;
      member.visualsKey = seatVisualsKey(keyHash);
    } else {
      delete member.browser;
      delete member.visualsKey;
    }
    member.conn = conn;
    member.seen = this.now();
    conn.send({ type: 'welcome', memberId: member.id, room: { ...this.snapshot(), ...(member.visualsKey ? { visuals: member.visualsKey } : {}) } });
    this.broadcast({ type: 'members', members: this.memberList() }, member.id);
    this.onChange();
    return member.id;
  }

  disconnect(memberId: string, conn: Conn): void {
    const member = this.members.get(memberId);
    if (!member || member.conn !== conn) return;
    member.conn = null;
    member.seen = this.now();
    if (this.host?.memberId === memberId && this.hostReady) {
      this.hostReady = false;
      this.broadcast({ type: 'host', host: this.hostState() });
    }
    // A queued request can't be granted to someone who isn't here. A running turn gets until the heartbeat timeout.
    // In a room with a host the request needs nothing more from its sender, so it stays and runs. Neither does one sent
    // from a browser, which only ever runs on a host: it waits for one, whether or not its page is open.
    if (!this.host && !member.browser) this.dropQueued((q) => q.memberId === memberId);
    this.stopTyping(memberId);
    // Files sent ahead of a message that now will not come.
    this.discard([...this.files.values()].filter((f) => f.memberId === memberId && !f.sent));
    this.broadcast({ type: 'members', members: this.memberList() });
    this.broadcastTurnState();
  }

  handle(memberId: string, msg: ClientMessage): void {
    const member = this.members.get(memberId);
    if (!member?.conn) return;
    switch (msg.type) {
      case 'turn.request': {
        // The id is shown to everyone with the message and names it when it is moved, so it is short and names one message.
        const requestId = typeof msg.requestId === 'string' && msg.requestId.length > 0 && msg.requestId.length <= 200 ? msg.requestId : null;
        if (requestId === null || this.queue.some((q) => q.requestId === requestId)) throw new RelayError('bad_request', 'The message was not sent correctly. Send it again.');
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        const ids = Array.isArray(msg.attachments) ? msg.attachments : [];
        const fresh = msg.fresh === 'summary' || msg.fresh === 'empty' ? msg.fresh : undefined;
        // Bringing in one's own commits only makes sense in a room that has a repository to bring them into.
        const pushed = msg.pushed === true && !fresh && this.settings.workspace !== null;
        // Pointing at something goes with a message to Claude, and with nothing else.
        const pointed = fresh || pushed || !this.settings.workspace ? [] : parsePointed(msg.pointed);
        if (!text && ids.length === 0 && !pointed.length && !fresh && !pushed) throw new RelayError('empty', 'The message is empty.');
        if (text.length > LIMITS.promptChars) throw new RelayError('too_long', 'The message is too long.');
        if (this.turn?.memberId === memberId || this.queue.some((q) => q.memberId === memberId)) {
          throw new RelayError('already_waiting', 'You already have a message running or waiting.');
        }
        if (ids.length > LIMITS.filesPerMessage) throw new RelayError('too_long', `A message can carry at most ${LIMITS.filesPerMessage} files.`);
        if (this.queue.length >= LIMITS.waiting) {
          throw new RelayError('queue_full', `${LIMITS.waiting} messages are already waiting, which is as many as a room can hold. Send yours again once some of them have run.`);
        }
        if (!this.claim(memberId, ids, true)) throw new RelayError('empty', 'An attached file did not reach the relay. Attach it again.');
        const attachments = this.claim(memberId, ids)!;
        // Catching up with the base branch is a kind of bringing commits in: the files change, and Claude is not called.
        const sync = pushed && msg.sync === true;
        const merge = msg.merge === true && !fresh && !pushed && this.settings.workspace !== null;
        this.queue.push({
          requestId,
          memberId,
          queuedAt: this.now(),
          text,
          attachments,
          pointed,
          ...(fresh ? { fresh } : {}),
          ...(pushed ? { pushed: true as const } : {}),
          ...(sync ? { sync: true as const } : {}),
          ...(merge ? { merge: true as const } : {}),
          plus: [],
        });
        // What they were writing has been sent, so the others no longer read that they are writing it.
        this.stopTyping(memberId, 'claude');
        this.pump();
        this.broadcastTurnState();
        this.onChange();
        return;
      }
      case 'chat.send': {
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!text) throw new RelayError('chat_empty', 'The message is empty.');
        if (text.length > LIMITS.chatChars) throw new RelayError('chat_too_long', 'That is too long for the chat.');
        this.stopTyping(memberId, 'chat');
        this.append({ type: 'chat', memberId, text });
        return;
      }
      case 'task': {
        if (!this.applyTasks(memberId, [msg.change], false)) throw new RelayError('bad_task', 'The task list could not be changed that way. It may have changed since you looked.');
        return;
      }
      case 'settings.change': {
        const now = this.settings;
        let next: RoomSettings;
        try {
          next = parseSettingsChange(now, msg.change);
        } catch (err) {
          throw new RelayError('bad_settings', (err as Error).message);
        }
        // A repository goes through the GitHub App only by a grant, which the relay records itself. A change may keep the
        // grant there is, for the same repository, and nothing more.
        if (next.workspace?.access === 'app') {
          const had = now.workspace;
          if (had?.access !== 'app' || !had.grant || !sameGitHubRepo(githubRepoFrom(had.repo), githubRepoFrom(next.workspace.repo))) throw new RelayError('bad_settings', APP_NEEDS_GRANT);
          next = { ...next, workspace: { ...next.workspace, repo: had.repo, grant: had.grant } };
        }
        return this.change(memberId, now, next);
      }
      case 'watch.set': {
        const on = msg.on === true;
        if (on === (this.watchKey !== null)) return;
        if (on) {
          this.watchKey = newWatchKey();
        } else {
          // Cancelling the link turns away whoever is watching, and the old link never works again.
          this.watchKey = null;
          for (const watcher of this.watchers) {
            watcher.send({ type: 'error', code: 'watch_ended', message: 'Someone in the room cancelled it. If you are meant to keep watching, ask them for a new link.' });
            watcher.close();
          }
          this.watchers.clear();
        }
        this.append({ type: 'watch', memberId, on });
        this.tellWatch();
        return;
      }
      case 'watch':
      case 'peek':
        return;
      case 'member.remove':
        return this.remove(memberId, String(msg.memberId ?? ''), msg.newCode === true);
      case 'code.change':
        this.mustOwn(memberId, 'change the code');
        return this.changeCode(memberId);
      case 'owner.set':
        return this.setOwner(memberId, String(msg.memberId ?? ''));
      case 'file.put': {
        const fileId = msg.fileId;
        const refuse = (message: string) => member.conn?.send({ type: 'file.error', fileId: String(fileId), message });
        const already = isFileId(fileId) ? this.files.get(fileId) : undefined;
        // The same file sent again, after a message that did not go through: it is already here.
        if (already && already.memberId === memberId && !already.sent) return void member.conn.send({ type: 'file.stored', fileId: already.id });
        if (!isFileId(fileId) || already || typeof msg.data !== 'string') return void refuse('The file was not sent correctly.');
        const data = Buffer.from(msg.data, 'base64');
        if (data.length === 0) return void refuse('The file is empty.');
        if (data.length > LIMITS.fileBytes) return void refuse(`The file is larger than ${LIMITS.fileBytes / 1024 / 1024} MB.`);
        if (this.filesBytes + data.length > LIMITS.roomFilesBytes) {
          return void refuse(`This room has reached its limit of ${LIMITS.roomFilesBytes / 1024 / 1024} MB of attached files.`);
        }
        const waiting = [...this.files.values()].filter((f) => f.memberId === memberId && !f.sent).length;
        if (waiting >= LIMITS.filesPerMessage) return void refuse(`A message can carry at most ${LIMITS.filesPerMessage} files.`);
        try {
          this.store.put(this.id, fileId, data);
        } catch (err) {
          return void refuse((err as Error).message);
        }
        const kind = ATTACHMENT_KINDS.includes(msg.kind) ? msg.kind : 'other';
        this.files.set(fileId, { id: fileId, name: safeFileName(msg.name), kind, size: data.length, memberId, sent: false });
        this.filesBytes += data.length;
        member.conn.send({ type: 'file.stored', fileId });
        this.onChange();
        return;
      }
      case 'file.get': {
        const fileId = String(msg.fileId);
        const data = this.files.has(fileId) ? this.store.get(this.id, fileId) : null;
        if (data) member.conn.send({ type: 'file', fileId, data: data.toString('base64') });
        else member.conn.send({ type: 'file.error', fileId, message: 'That file is no longer on the relay.' });
        return;
      }
      case 'host.set': {
        if (msg.on === true) {
          if (member.browser) throw new RelayError('host_browser', 'A page in a browser cannot host. Hosting needs the app, on a computer signed in with an API key.');
          if (this.host && this.host.memberId !== memberId) {
            throw new RelayError('has_host', `${this.members.get(this.host.memberId)?.name ?? 'Someone else'} is already this room's host. A room has one at a time.`);
          }
          const asked = typeof msg.limitUsd === 'number' && Number.isFinite(msg.limitUsd) && msg.limitUsd > 0 ? Math.min(Math.round(msg.limitUsd * 100) / 100, 100_000) : null;
          // The Cloud seat's limit is the cloud service's, set when the room was made. Its machine cannot raise it.
          const limitUsd = this.host?.cloud ? this.host.limitUsd : asked;
          // The same host saying so again, as its app does each time it reconnects, is not worth a line in the log.
          if (!this.host || this.host.limitUsd !== limitUsd) {
            this.host = { memberId, limitUsd, since: this.host?.since ?? this.now() };
            this.append({ type: 'host', memberId, on: true, limitUsd });
          }
          this.hostReady = true;
        } else {
          if (!this.host) return;
          // The room's machine in the cloud going away is not the room deciding to stop using it: it is only away.
          if (this.host.cloud && this.host.memberId === memberId) {
            this.hostReady = false;
            this.broadcast({ type: 'host', host: this.hostState() });
            return;
          }
          const was = this.host.memberId;
          const cloud = this.host.cloud === true;
          this.host = null;
          this.hostReady = false;
          this.append({ type: 'host', memberId: was, on: false, ...(was !== memberId ? { by: memberId } : {}), ...(cloud ? { cloud: true as const } : {}) });
          // A room that stops using its machine in the cloud has no more use for it, or for its seat.
          if (cloud) this.endCloud();
        }
        this.broadcast({ type: 'host', host: this.hostState() });
        // Messages that were waiting for the host go to it now; with the host gone, each goes back to its own sender.
        this.pump();
        this.broadcastTurnState();
        this.onChange();
        return;
      }
      case 'turn.cancel': {
        if (this.dropQueued((q) => q.memberId === memberId && q.requestId === msg.requestId)) this.broadcastTurnState();
        return;
      }
      case 'queue.move':
        return this.move(memberId, String(msg.requestId ?? ''), msg.before === null || msg.before === undefined ? null : String(msg.before));
      case 'queue.plus':
        return this.plus(memberId, String(msg.requestId ?? ''), msg.on === true);
      case 'queue.take':
        return this.take(memberId, String(msg.requestId ?? ''));
      case 'queue.edit':
        return this.edit(memberId, String(msg.requestId ?? ''), msg.text);
      case 'typing':
        if (msg.to !== 'claude' && msg.to !== 'chat') return;
        return msg.on === true ? this.startTyping(memberId, msg.to) : this.stopTyping(memberId, msg.to);
      case 'turn.steer':
        return this.steer(memberId, msg);
      case 'turn.steered':
        return this.steered(memberId, msg);
      case 'turn.delta': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (!turn || typeof msg.text !== 'string') return;
        turn.lastBeat = this.now();
        turn.lastAt = this.now();
        turn.activity = null;
        if (turn.partial.length < LIMITS.partialChars) turn.partial += msg.text;
        this.broadcast({ type: 'turn.delta', turnId: turn.turnId, text: msg.text }, memberId);
        return;
      }
      case 'turn.activity': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (!turn || typeof msg.text !== 'string') return;
        turn.lastBeat = this.now();
        turn.lastAt = this.now();
        turn.activity = msg.text.slice(0, LIMITS.activityChars);
        this.broadcast({ type: 'turn.activity', turnId: turn.turnId, text: turn.activity }, memberId);
        return;
      }
      case 'turn.progress': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (!turn) return;
        turn.lastBeat = this.now();
        // Kept here and stamped with this clock, so everyone, and whoever arrives part-way, has the same list and the same times.
        const told = reportProgress(turn, { step: msg.step, helper: msg.helper }, this.now());
        if (told.step || told.helper) this.broadcast({ type: 'turn.progress', turnId: turn.turnId, ...told, ...(turn.earlier ? { earlier: turn.earlier } : {}) }, memberId);
        return;
      }
      case 'turn.heartbeat': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (turn) turn.lastBeat = this.now();
        return;
      }
      case 'turn.stop': {
        const turn = this.turn;
        const holder = turn?.runnerId ?? turn?.memberId;
        // The app running a turn stops it itself, without asking the relay.
        if (!turn || turn.turnId !== msg.turnId || holder === memberId) return;
        // Whoever asked can stop their own turn on the host at any time. Anyone else has to give it a while.
        if (turn.memberId !== memberId && this.now() - turn.startedAt < TIMING.stopByOthersAfterMs) {
          throw new RelayError('too_soon', "A turn can be stopped by someone else once it has run for two minutes.");
        }
        this.members.get(holder!)?.conn?.send({ type: 'turn.stop', turnId: turn.turnId, by: member.name });
        return;
      }
      case 'turn.commit': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (!turn) throw new RelayError('not_holder', 'That turn is no longer active, so its reply was not saved.');
        let next: string | null;
        const append = msg.transcriptAppend;
        const workspace = msg.workspace && /^[0-9a-f]{40,64}$/.test(String(msg.workspace.rev)) ? { rev: String(msg.workspace.rev), filesChanged: Number(msg.workspace.filesChanged) || 0 } : null;
        if (turn.pushed) {
          // The person's own commits come into the room. Claude was not called, so its session is exactly as it was.
          if (!workspace) throw new RelayError('bad_commit', 'No commit came with it, so nothing was brought in.');
          this.workspaceRev = workspace.rev;
          this.turn = null;
          this.steersEnded(turn.turnId);
          this.append({
            type: 'reply',
            turnId: turn.turnId,
            memberId: turn.memberId,
            ...(turn.runnerId ? { host: turn.runnerId } : {}),
            text: String(msg.text ?? ''),
            usage: msg.usage,
            model: null,
            mode: msg.mode,
            workspace,
            pushed: true,
            ...(turn.sync ? { sync: true as const } : {}),
          });
          member.conn.send({ type: 'turn.committed', turnId: turn.turnId, transcriptRev: this.transcriptRev });
          this.pump();
          this.broadcastTurnState();
          return;
        }
        if (turn.fresh) {
          // The conversation starts afresh: nothing of the session is kept, and the reply's text is what carries over.
          next = null;
          this.lengths.clear();
        } else if (append && typeof append.text === 'string') {
          if (append.baseRev !== this.transcriptRev || this.transcript === null) {
            throw new RelayError('stale_transcript', 'The session changed while this turn ran, so its reply was not saved.');
          }
          next = this.transcript + append.text;
        } else if (typeof msg.transcript === 'string') {
          next = msg.transcript;
          this.lengths.clear();
        } else {
          throw new RelayError('bad_commit', 'The turn was sent without a session transcript.');
        }
        if (next !== null && Buffer.byteLength(next) > LIMITS.transcriptBytes) {
          throw new RelayError('transcript_too_large', 'The session transcript is too large for this relay.');
        }
        if (workspace) this.workspaceRev = workspace.rev;
        // Files that do not check out are left off the reply. The reply itself is still worth keeping.
        const wanted = Array.isArray(msg.attachments) ? msg.attachments.slice(0, LIMITS.filesPerMessage) : [];
        const shared = this.claim(memberId, wanted) ?? [];
        this.transcript = next;
        this.transcriptRev += 1;
        if (next !== null) this.lengths.set(this.transcriptRev, next.length);
        for (const rev of this.lengths.keys()) if (rev < this.transcriptRev - 50) this.lengths.delete(rev);
        this.sessionId = next === null ? null : String(msg.sessionId);
        // What the helpers did stays with the reply, so it can be read after the turn.
        const helped = finishedHelpers(turn, this.now());
        this.turn = null;
        this.steersEnded(turn.turnId);
        this.append({
          type: 'reply',
          turnId: turn.turnId,
          memberId: turn.memberId,
          ...(turn.runnerId ? { host: turn.runnerId } : {}),
          text: String(msg.text ?? ''),
          usage: msg.usage,
          model: msg.model ?? null,
          mode: msg.mode,
          ...(msg.notice ? { notice: String(msg.notice) } : {}),
          ...(workspace ? { workspace } : {}),
          ...(helped ? { helpers: helped } : {}),
          ...(shared.length ? { attachments: shared } : {}),
          ...(turn.fresh ? { fresh: true as const } : {}),
        });
        // What Claude asked to change on the task list. A change that does not fit is skipped; the reply stands.
        if (Array.isArray(msg.tasks)) this.applyTasks(turn.memberId, msg.tasks.slice(0, 50), true);
        member.conn.send({ type: 'turn.committed', turnId: turn.turnId, transcriptRev: this.transcriptRev });
        this.pump();
        this.broadcastTurnState();
        return;
      }
      case 'turn.fail': {
        const turn = this.heldTurn(memberId, msg.turnId);
        if (turn) this.failTurn(String(msg.reason || 'The turn failed.').slice(0, 2000));
        return;
      }
      case 'transcript.get': {
        const have = msg.have;
        const base = { type: 'transcript' as const, rev: this.transcriptRev, sessionId: this.sessionId };
        // Their copy is a true beginning of ours only if nothing but appends happened since their revision.
        if (have && this.transcript !== null && have.rev < this.transcriptRev && this.lengths.get(have.rev) === have.length) {
          member.conn.send({ ...base, content: null, append: { baseRev: have.rev, text: this.transcript.slice(have.length) } });
        } else {
          member.conn.send({ ...base, content: this.transcript });
        }
        return;
      }
      case 'hello':
        return;
    }
  }

  /** Why a room hosted in the cloud is refused a repository it would not reach through the GitHub App. */
  private cloudNoRepository(): string {
    return this.githubOpen() ? CLOUD_APP_ONLY : CLOUD_NO_REPOSITORY;
  }

  /**
   * Changes the room's settings from `now` to `next`, as `memberId` asked, by the rules every change follows, and says
   * so in the log. Nothing changes when anything is refused.
   */
  private change(memberId: string, now: RoomSettings, next: RoomSettings): void {
    // A room hosted in the cloud holds nobody's git sign-in, so it works in a repository only through the GitHub App
    // (and, on a relay whose cloud service does not have the app, in none), its own machine included. One saved with a
    // repository before the relay refused it may still take it away, or change anything else.
    if (this.cloud && next.workspace && next.workspace.access !== 'app' && !(sameWorkspace(now.workspace, next.workspace) && sameAccess(now.workspace, next.workspace))) {
      throw new RelayError('bad_settings', this.cloudNoRepository());
    }
    // A room that has worked in a repository has a branch of its own there, and carries on from it.
    // So the branch it started from stays what it was.
    const there = next.workspace?.repo;
    const been = !there ? undefined : now.workspace?.repo === there ? (this.workspaceRev ? { rev: this.workspaceRev, base: now.workspace.base } : undefined) : this.worked[there];
    if (next.workspace && been) {
      if (next.workspace.base !== null && next.workspace.base !== been.base) {
        throw new RelayError(
          'bad_settings',
          `This room already has a branch of its own in that repository${been.base ? `, started from ${been.base},` : ''} and carries on from it. Leave the branch to start from empty.`,
        );
      }
      next = { ...next, workspace: { ...next.workspace, base: been.base } };
    }
    const before: Partial<RoomSettings> = {};
    const after: Partial<RoomSettings> = {};
    if (next.model !== now.model) [before.model, after.model] = [now.model, next.model];
    if (next.effort !== now.effort) [before.effort, after.effort] = [now.effort, next.effort];
    if (next.web !== now.web) [before.web, after.web] = [now.web, next.web];
    // Said in full on both sides, "off" included, so the log can say what it was turned from and to.
    if (agentLevel(next) !== agentLevel(now)) [before.agents, after.agents] = [agentLevel(now), agentLevel(next)];
    const moved = !sameWorkspace(now.workspace, next.workspace);
    // The same files, reached another way: through the GitHub App, or with everyone's own access again.
    const reached = !moved && !sameAccess(now.workspace, next.workspace);
    if (moved || reached) [before.workspace, after.workspace] = [now.workspace, next.workspace];
    if (!Object.keys(after).length) return;
    if (moved) {
      // A turn works in the repository it started in, and ends with a commit there.
      if (this.turn) throw new RelayError('turn_running', 'The repository can be changed once the turn that is running has finished.');
      if (now.workspace && this.workspaceRev) this.worked[now.workspace.repo] = { rev: this.workspaceRev, base: now.workspace.base };
      this.workspaceRev = been?.rev ?? null;
    }
    this.settings = next;
    // The commit the room's files are at goes with any change of repository, or of how it is reached, so that nobody's
    // copy of the room loses it.
    this.append({ type: 'settings', memberId, before, after, ...(moved || reached ? { workspaceRev: this.workspaceRev } : {}) });
    // A grant that no longer stands, for a repository taken away or changed, or reached with everyone's own access again.
    const was = appRepository(now.workspace);
    if (was && !sameGitHubRepo(was, appRepository(next.workspace))) this.onUngrant();
  }

  /** Why `memberId` may not connect a repository through the GitHub App, or null when they may: anyone in the room may change its settings. */
  mayConnect(memberId: string): string | null {
    const member = this.present(memberId);
    if (!member?.conn) return 'Only someone in the room can connect a repository to it.';
    if (this.cloud?.memberId === memberId) return "The room's machine in the cloud does not connect repositories: someone in the room does.";
    if (providerOf(this.settings) === 'openai') return OPENAI_NO_REPOSITORY;
    return null;
  }

  /** Why `memberId` may not have a pass to the git proxy, or null when they may. */
  mayFetch(memberId: string): string | null {
    const member = this.present(memberId);
    if (!member?.conn) return 'Only someone in the room has a pass to its repository.';
    if (member.browser) return 'A seat in a browser runs no git, so it has no use for a pass.';
    if (this.cloud?.memberId === memberId) return "The room's machine in the cloud reaches the repository with its own token.";
    if (!appRepository(this.settings.workspace)) return "This room's repository does not go through the Co-op Mode GitHub App. Everyone pushes with their own access.";
    return null;
  }

  /** The repository the room reaches through the GitHub App, or null. */
  get appRepo(): GitHubRepo | null {
    return appRepository(this.settings.workspace);
  }

  /**
   * Records a grant the cloud service holds: `login`, on GitHub, can push to `repo`, which the app is installed on, and
   * `memberId` asked for it. The room's repository becomes that one, reached through the app, starting from `base` and
   * running in `image` unless the room has worked there before. By the rules any change follows, so a turn running, a
   * room on OpenAI or a member who has left refuses it, and nothing changes.
   */
  applyGrant(memberId: string, repo: GitHubRepo, login: string, base: string | null, image: string): void {
    const member = this.present(memberId);
    if (!member || this.cloud?.memberId === memberId) throw new RelayError('no_member', 'Whoever asked to connect it is no longer in the room, so nothing was connected.');
    const now = this.settings;
    // The same repository keeps the address the room has it by, so that it carries on from its own branch there.
    const address = now.workspace && sameGitHubRepo(githubRepoFrom(now.workspace.repo), repo) ? now.workspace.repo : githubAddress(repo);
    let next: RoomSettings;
    try {
      next = parseSettingsChange(now, { workspace: { repo: address, base, image, access: 'app' } });
    } catch (err) {
      throw new RelayError('bad_settings', (err as Error).message);
    }
    next = { ...next, workspace: { ...next.workspace!, grant: { login: /^[A-Za-z0-9-]{1,39}$/.test(login) ? login : 'someone', at: this.now() } } };
    this.change(memberId, now, next);
    this.onChange();
  }

  /** Called on a timer. Frees the lock when the turn holder has gone silent. */
  tick(): void {
    if (this.turn && this.now() - this.turn.lastBeat > TIMING.turnTimeoutMs) {
      this.failTurn(this.turn.runnerId ? 'Timed out: the host stopped responding, so the turn was rolled back.' : 'Timed out: the sender stopped responding, so the turn was rolled back.');
    }
  }

  /** Whether `key` is the secret of this room's watch link. */
  watchedBy(key: string): boolean {
    if (!this.watchKey || typeof key !== 'string') return false;
    const [mine, theirs] = [Buffer.from(this.watchKey), Buffer.from(key)];
    return mine.length === theirs.length && timingSafeEqual(mine, theirs);
  }

  /** Lets someone watch: they get the room as it is, and from then on what the room is sent. False when the room is full of watchers. */
  addWatcher(conn: Conn): boolean {
    if (this.watchers.size >= LIMITS.watchers) return false;
    this.watchers.add(conn);
    // The room's code is what lets someone join, and the session id is of use only to someone taking turns, so a
    // watcher is given neither. The id is left out too, as it always was.
    conn.send({ type: 'welcome', memberId: '', room: { ...this.snapshot(), id: '', code: '', branch: undefined, sessionId: null, watch: { ...this.watchState(true), visuals: this.visualsKey! } } });
    this.tellWatch();
    return true;
  }

  removeWatcher(conn: Conn): void {
    if (this.watchers.delete(conn)) this.tellWatch();
  }

  /** A watcher asking for an attached picture, so the conversation it reads has its pictures in it. Nothing else is handed over. */
  watcherFile(conn: Conn, fileId: string): void {
    if (!this.watchers.has(conn)) return;
    const file = this.files.get(String(fileId));
    const data = file?.sent && file.kind === 'image' ? this.store.get(this.id, file.id) : null;
    if (data) conn.send({ type: 'file', fileId: file!.id, data: data.toString('base64') });
    else conn.send({ type: 'file.error', fileId: String(fileId), message: 'That picture cannot be shown here.' });
  }

  /**
   * What a watcher's page asks for visuals with. It is made from the watch key and cannot be turned back
   * into it, so a visual that reads its own address learns nothing that opens the room.
   */
  get visualsKey(): string | null {
    if (!this.watchKey) return null;
    // Every request for a visual is matched against every room's key, so the hash is worked out once per watch link.
    if (this.visualsFor?.watchKey !== this.watchKey) {
      this.visualsFor = { watchKey: this.watchKey, key: createHash('sha256').update(`visuals:${this.watchKey}`).digest('hex').slice(0, 32) };
    }
    return this.visualsFor.key;
  }
  private visualsFor: { watchKey: string; key: string } | null = null;

  /** Whether `key` is what the page of one of this room's browser seats asks for visuals with. */
  seatVisuals(key: string): boolean {
    return [...this.members.values()].some((m) => !m.gone && m.visualsKey !== undefined && m.visualsKey === key);
  }

  /** The HTML of one visual in the conversation, for showing to a watcher. */
  visual(seq: number, index: number): string | null {
    const reply = this.events.find((e) => e.seq === seq);
    return reply?.type === 'reply' ? (visualBlocks(reply.text)[index] ?? null) : null;
  }

  private watchState(forWatcher: boolean): WatchState {
    return { key: forWatcher ? null : this.watchKey, watching: this.watchers.size };
  }

  /** Tells everyone whether there is a watch link and how many are watching. Only the people in the room are told the key. */
  private tellWatch(): void {
    for (const m of this.members.values()) m.conn?.send({ type: 'watch.state', ...this.watchState(false) });
    for (const watcher of this.watchers) watcher.send({ type: 'watch.state', ...this.watchState(true) });
    this.onChange();
  }

  snapshot(): RoomSnapshot {
    return {
      id: this.id,
      code: this.joinCode,
      ownerId: this.owner,
      ...(this.branch ? { branch: this.branch } : {}),
      protocol: PROTOCOL_VERSION,
      createdAt: this.createdAt,
      settings: this.settings,
      members: this.memberList(),
      events: this.events,
      turn: this.publicTurn(),
      queue: this.publicQueue(),
      transcriptRev: this.transcriptRev,
      sessionId: this.sessionId,
      workspaceRev: this.workspaceRev,
      tasks: this.tasks,
      watch: this.watchState(false),
      host: this.hostState(),
      now: this.now(),
    };
  }

  get memberCount(): number {
    return this.members.size;
  }

  toJSON(): PersistedRoom {
    return {
      id: this.id,
      createdAt: this.createdAt,
      settings: this.settings,
      seq: this.seq,
      // Someone connected when the room is saved has no last-connected time yet: theirs is now, and stays now for as
      // long as they stay. Writing the time they connected instead would let a restart that comes much later, before
      // their app is back, make a long-connected owner look away for a week. Restored, they count as seen then.
      members: [...this.members.values()].map(({ id, name, keyHash, seen, joined, gone, conn, browser }) => ({
        id,
        name,
        keyHash,
        ...(conn ? {} : { seen }),
        ...(joined === undefined ? {} : { joined }),
        ...(gone ? { gone } : {}),
        ...(browser ? { browser } : {}),
      })),
      events: this.events,
      transcript: this.transcript,
      transcriptRev: this.transcriptRev,
      sessionId: this.sessionId,
      workspaceRev: this.workspaceRev,
      files: [...this.files.values()],
      tasks: this.tasks,
      taskSeq: this.taskSeq,
      worked: this.worked,
      watchKey: this.watchKey,
      host: this.host,
      code: this.joinCode,
      owner: this.owner,
      queue: this.queue,
      ...(this.branch ? { branch: this.branch } : {}),
      ...(this.cloud ? { cloud: this.cloud } : {}),
    };
  }

  static fromJSON(data: PersistedRoom, now: () => number = Date.now, onChange: () => void = () => {}, store?: FileStore): Room {
    // A room saved before there was a code apart from its id keeps its id as its code, until its owner changes it.
    const room = new Room(data.id, { ...DEFAULT_SETTINGS, ...data.settings }, now, onChange, store, typeof data.code === 'string' && data.code ? data.code : data.id);
    // A file that was sent ahead of a message is dropped on a restart: its sender has to connect again anyway.
    for (const file of data.files ?? []) {
      if (file.sent) {
        room.files.set(file.id, file);
        room.filesBytes += file.size;
      } else {
        room.store.remove(room.id, file.id);
      }
    }
    (room as { createdAt: number }).createdAt = data.createdAt;
    // Only the one name the relay makes for this room is taken from the file. A room saved before there was one keeps the old branch.
    room.branch = data.branch === newRoomBranch(data.id) ? data.branch : null;
    room.seq = data.seq;
    room.events = data.events;
    room.transcript = data.transcript;
    room.transcriptRev = data.transcriptRev;
    room.sessionId = data.sessionId;
    room.workspaceRev = data.workspaceRev ?? null;
    room.tasks = data.tasks ?? [];
    room.taskSeq = data.taskSeq ?? room.tasks.length;
    room.worked = data.worked ?? {};
    room.watchKey = data.watchKey ?? null;
    // A member saved before last-connected times were kept, or saved while connected, counts as seen now, so that
    // nobody can take over a room on the strength of a time the relay never recorded.
    for (const m of data.members) {
      room.members.set(m.id, {
        id: m.id,
        name: m.name,
        keyHash: m.gone ? '' : m.keyHash,
        conn: null,
        seen: typeof m.seen === 'number' ? m.seen : now(),
        ...(typeof m.joined === 'number' ? { joined: m.joined } : {}),
        ...(m.gone ? { gone: true as const } : {}),
        ...(m.browser === true && !m.gone ? { browser: true as const, visualsKey: seatVisualsKey(m.keyHash) } : {}),
      });
    }
    // In a room saved before there was an owner, the first member is the owner: whoever made it.
    const owner = data.owner === undefined ? (data.members[0]?.id ?? null) : data.owner;
    room.owner = owner && room.members.has(owner) ? owner : null;
    // The host comes back as the room's host when its app connects again. Until then messages wait for it.
    room.host = data.host && room.members.has(data.host.memberId) ? data.host : null;
    // A room hosted in the cloud keeps its Cloud seat, as long as that seat is still the room's host.
    room.cloud = data.cloud && room.host?.cloud && room.host.memberId === data.cloud.memberId ? { ...data.cloud } : null;
    room.restoreQueue(data.queue ?? []);
    return room;
  }

  /**
   * Makes the room hosted in the cloud, before anyone is in it: a seat named Cloud, for the app on the room's own
   * machine, which becomes the room's host, away until that app connects. `key` is the seat's key, which the relay
   * keeps only until the cloud service has it. The person who made the room joins after this and is its owner.
   */
  makeCloud(key: string, limitUsd: number | null, name = 'Cloud'): void {
    const memberId = newId(4);
    this.members.set(memberId, { id: memberId, name, keyHash: createHash('sha256').update(key).digest('hex'), conn: null, seen: this.now(), joined: this.now() });
    this.append({ type: 'joined', memberId, name });
    this.host = { memberId, limitUsd, since: this.now(), cloud: true };
    this.hostReady = false;
    this.cloud = { memberId, key };
    this.append({ type: 'host', memberId, on: true, limitUsd, cloud: true });
  }

  /** The room as its cloud service is told of it, or null for a room not hosted in the cloud. Never its code. */
  cloudState(): CloudRoom | null {
    if (!this.cloud) return null;
    const seat = this.members.get(this.cloud.memberId);
    return {
      id: this.id,
      hostId: this.cloud.memberId,
      ...(this.cloud.key ? { hostKey: this.cloud.key } : {}),
      limitUsd: this.host?.limitUsd ?? null,
      waiting: this.queue.length,
      turn: this.turn?.turnId ?? null,
      online: Boolean(seat?.conn && this.hostReady),
      asleep: this.cloud.asleep === true,
      lastAt: this.lastActivity(),
    };
  }

  /** The cloud service has written the Cloud seat's key down. From now on the room keeps only its hash. */
  cloudAcked(): void {
    if (!this.cloud?.key) return;
    delete this.cloud.key;
    this.onChange();
  }

  /**
   * The cloud service is about to stop the room's machine. Unless a turn is running, nothing more is granted to the
   * cloud host until it wakes; messages wait for it, as they do for any host that is away. Says whether it sleeps.
   */
  cloudSleep(): boolean {
    if (!this.cloud) return false;
    if (this.turn) return false;
    if (!this.cloud.asleep) {
      this.cloud.asleep = true;
      this.broadcast({ type: 'host', host: this.hostState() });
      this.onChange();
    }
    return true;
  }

  /** The room's machine is starting. Turns are granted to the cloud host again, once its app is connected. */
  cloudWake(): void {
    if (!this.cloud?.asleep) return;
    delete this.cloud.asleep;
    this.broadcast({ type: 'host', host: this.hostState() });
    this.pump();
    this.broadcastTurnState();
    this.onChange();
  }

  /** The room's machine stopped while this turn ran. The turn ends, with the reason, and nothing is run again by itself. */
  cloudFail(turnId: string, reason: string): void {
    if (!this.cloud || !this.turn || this.turn.turnId !== turnId || this.turn.runnerId !== this.cloud.memberId) return;
    this.failTurn(reason.slice(0, 2000));
  }

  /**
   * The room no longer uses its machine in the cloud: someone stopped using the host, or the owner removed the Cloud
   * seat. The seat goes for good, so that its key never lets anyone back in, and the cloud service is told.
   */
  private endCloud(): void {
    const seat = this.cloud ? this.members.get(this.cloud.memberId) : undefined;
    this.cloud = null;
    if (seat && !seat.gone) {
      const conn = seat.conn;
      seat.gone = true;
      seat.keyHash = '';
      seat.conn = null;
      seat.seen = this.now();
      conn?.send({ type: 'error', code: 'removed', message: 'This room no longer uses its machine in the cloud.' });
      conn?.close();
      this.broadcast({ type: 'members', members: this.memberList() });
    }
    this.onCloudEnded();
    this.onChange();
  }

  /** Refuses, with the reason, anyone but the owner. */
  private mustOwn(memberId: string, what: string): void {
    if (this.owner === memberId) return;
    const owner = this.owner ? this.members.get(this.owner) : undefined;
    throw new RelayError('not_owner', `Only the room's owner${owner ? `, ${owner.name},` : ''} can ${what}.`);
  }

  /** A member who is in the room's list and was not removed. */
  private present(memberId: string): MemberRec | null {
    const member = this.members.get(memberId);
    return member && !member.gone ? member : null;
  }

  /**
   * Gives the room a new code. The old one stops letting anyone in at once. The members are told the new one;
   * the log, which watchers read, only says that it changed.
   */
  private changeCode(by: string): void {
    let code = newRoomCode();
    while (code === this.joinCode || code === this.id || this.codeTaken(code)) code = newRoomCode();
    this.joinCode = code;
    for (const m of this.members.values()) m.conn?.send({ type: 'code', code });
    this.append({ type: 'code', memberId: by });
  }

  /**
   * Hands the room to another member. A member may also name themselves, but only once the owner has not
   * been connected for a week, so that a room whose owner has gone for good is not left without one. And only
   * a member who was in the room while the owner was still coming: otherwise anyone who came across an old
   * invitation could walk in, take the room, and remove the owner for good.
   */
  private setOwner(by: string, to: string): void {
    const next = this.present(to);
    if (!next) throw new RelayError('no_member', 'That person is not in this room.');
    if (to === this.owner) return;
    if (to === by && this.owner !== by) {
      const owner = this.owner ? this.members.get(this.owner) : undefined;
      if (owner && (owner.conn || this.now() - owner.seen < TIMING.ownerAwayMs)) {
        throw new RelayError('not_owner', `${owner.name} is the room's owner. Once ${owner.name} has been away for seven days, anyone who was in the room with ${owner.name} can become the owner.`);
      }
      if (owner && (next.joined ?? 0) > owner.seen) {
        throw new RelayError('not_owner', `${owner.name} is the room's owner, and was last here before you came in. Only someone who was in the room with ${owner.name} can become its owner.`);
      }
      const from = this.owner;
      this.owner = to;
      this.append({ type: 'owner', memberId: to, from, taken: true });
      return;
    }
    this.mustOwn(by, 'hand the room over');
    this.owner = to;
    this.append({ type: 'owner', memberId: to, from: by });
  }

  /**
   * Takes someone out of the room for good. Their connection is told why and closed, their seat can never be
   * taken again, and nothing of theirs is left waiting or running. Their name stays, on what they said.
   */
  private remove(by: string, who: string, newCode: boolean): void {
    this.mustOwn(by, 'remove people');
    if (who === by) throw new RelayError('no_member', 'The owner cannot remove themselves. Hand the room over first.');
    const member = this.present(who);
    if (!member) throw new RelayError('no_member', 'That person is not in this room.');
    const owner = this.members.get(by)!;
    const conn = member.conn;
    member.gone = true;
    member.keyHash = '';
    // The key their page asked for visuals with goes with the seat.
    delete member.visualsKey;
    member.conn = null;
    member.seen = this.now();
    this.stopTyping(who);
    conn?.send({ type: 'error', code: 'removed', message: `${owner.name} removed you from the room.` });
    conn?.close();
    this.append({ type: 'removed', memberId: who, by });
    this.broadcast({ type: 'members', members: this.memberList() });
    // What they had waiting will not run, and files they sent ahead are of no use now. Their +1s go too:
    // support from someone who is no longer in the room says nothing to the room.
    this.dropQueued((q) => q.memberId === who);
    for (const q of this.queue) q.plus = q.plus.filter((id) => id !== who);
    this.discard([...this.files.values()].filter((f) => f.memberId === who && !f.sent));
    // A host that is removed takes its hosting with it. A Cloud seat that is removed ends the room's cloud hosting.
    if (this.host?.memberId === who) {
      const cloud = this.host.cloud === true;
      this.host = null;
      this.hostReady = false;
      this.append({ type: 'host', memberId: who, on: false, by, ...(cloud ? { cloud: true as const } : {}) });
      this.broadcast({ type: 'host', host: null });
      if (cloud) this.endCloud();
    }
    // A turn they asked for, or are running as the host, ends now, and says why.
    const turn = this.turn;
    if (turn && (turn.memberId === who || turn.runnerId === who)) {
      const runner = turn.runnerId && turn.runnerId !== who ? this.members.get(turn.runnerId) : undefined;
      runner?.conn?.send({ type: 'turn.stop', turnId: turn.turnId, by: owner.name });
      this.failTurn(`Stopped: ${member.name} was removed from the room.`);
    }
    this.pump();
    this.broadcastTurnState();
    if (newCode) this.changeCode(by);
    this.onChange();
  }

  /** The running turn, if `memberId` is the one running it: the host in a room that has one, otherwise whoever asked. */
  private heldTurn(memberId: string, turnId: string): LiveTurn | null {
    return this.turn && (this.turn.runnerId ?? this.turn.memberId) === memberId && this.turn.turnId === turnId ? this.turn : null;
  }

  private failTurn(reason: string): void {
    if (!this.turn) return;
    const { turnId, memberId } = this.turn;
    this.turn = null;
    this.steersEnded(turnId);
    this.append({ type: 'turn_failed', turnId, memberId, reason });
    this.pump();
    this.broadcastTurnState();
  }

  /** Grants the lock to the next person waiting, if it is free. */
  private pump(): void {
    while (!this.turn && this.queue.length > 0) {
      // With a host, the host runs it, and while the host is away the messages wait for it.
      const host = this.host ? this.members.get(this.host.memberId) : undefined;
      if (this.host && !(this.hostReady && host?.conn && !this.cloud?.asleep)) return;
      // Without one, a message sent from a browser has nothing to run on, so it keeps its place and waits for a host,
      // and the first message behind it whose sender can run it goes now.
      const at = host ? 0 : this.queue.findIndex((q) => !this.members.get(q.memberId)?.browser);
      if (at < 0) return;
      const next = this.queue.splice(at, 1)[0]!;
      const asker = this.members.get(next.memberId);
      // Without a host, a message whose sender has gone cannot be run by anyone.
      if (!asker || (!host && !asker.conn)) {
        this.discard(next.attachments);
        continue;
      }
      const member = host ?? asker;
      const turnId = newId();
      this.turn = {
        turnId,
        memberId: asker.id,
        ...(host ? { runnerId: host.id } : {}),
        startedAt: this.now(),
        partial: '',
        activity: null,
        lastBeat: this.now(),
        ...(next.fresh ? { fresh: next.fresh } : {}),
        ...(next.pushed ? { pushed: true as const } : {}),
        ...(next.sync ? { sync: true as const } : {}),
      };
      this.append({
        type: 'prompt',
        turnId,
        memberId: asker.id,
        text: next.text,
        ...(next.attachments.length ? { attachments: next.attachments } : {}),
        ...(next.pointed?.length ? { pointed: next.pointed } : {}),
        ...(next.fresh ? { fresh: next.fresh } : {}),
        ...(next.pushed ? { pushed: true as const } : {}),
        ...(next.sync ? { sync: true as const } : {}),
        ...(next.merge ? { merge: true as const } : {}),
      });
      member.conn!.send({
        type: 'turn.granted',
        requestId: next.requestId,
        turnId,
        transcriptRev: this.transcriptRev,
        sessionId: this.sessionId,
        workspaceRev: this.workspaceRev,
        // The host's own message needs no telling whose it is: its app is waiting for the grant as it always did.
        ...(member !== asker ? { for: asker.id } : {}),
      });
      if (member !== asker) asker.conn?.send({ type: 'turn.taken', requestId: next.requestId, turnId });
    }
  }

  /**
   * Takes files a member sent ahead and ties them to a message or a reply. Null when any of them is
   * not that member's, was already used, or never arrived. With `check`, nothing is changed.
   */
  private claim(memberId: string, ids: unknown[], check = false): Attachment[] | null {
    const files = ids.map((id) => this.files.get(String(id)));
    if (new Set(ids).size !== ids.length || files.some((f) => !f || f.memberId !== memberId || f.sent)) return null;
    return (files as FileRec[]).map((f) => {
      if (!check) f.sent = true;
      return { id: f.id, name: f.name, kind: f.kind, size: f.size };
    });
  }

  /**
   * Changes the task list. A person's change either fits or is refused; of Claude's, the ones that fit are
   * made and the rest are skipped. Returns whether everything asked for was done.
   */
  private applyTasks(memberId: string, changes: unknown[], byClaude: boolean): boolean {
    let all = true;
    let any = false;
    for (const raw of changes) {
      const change = (raw ?? {}) as Partial<TaskOp> & { text?: unknown; id?: unknown };
      const text = typeof change.text === 'string' ? change.text.replace(/\s+/g, ' ').trim().slice(0, LIMITS.taskChars) : '';
      const task = this.tasks.find((t) => t.id === String(change.id));
      if (change.op === 'add' && text && this.tasks.length < LIMITS.tasks) {
        this.tasks.push({ id: String(++this.taskSeq), text, done: false, by: memberId, ...(byClaude ? { byClaude: true as const } : {}), ts: this.now() });
      } else if (change.op === 'done' && task) task.done = true;
      else if (change.op === 'reopen' && task) task.done = false;
      else if (change.op === 'edit' && task && text) task.text = text;
      else if (change.op === 'remove' && task) this.tasks = this.tasks.filter((t) => t !== task);
      else {
        all = false;
        continue;
      }
      any = true;
    }
    if (any) {
      this.broadcast({ type: 'tasks', tasks: this.tasks });
      this.onChange();
    }
    return all;
  }

  /** When the room was last used: its newest event, or its creation. */
  lastActivity(): number {
    return this.events.at(-1)?.ts ?? this.createdAt;
  }

  get occupied(): boolean {
    return [...this.members.values()].some((m) => m.conn !== null);
  }

  /** Removes the room's files from the store, before the room itself is dropped. */
  destroy(): void {
    for (const id of this.files.keys()) this.store.remove(this.id, id);
    this.files.clear();
    this.filesBytes = 0;
  }

  /** Forgets files whose message will never be shown. */
  private discard(files: { id: string }[]): void {
    for (const { id } of files) {
      const file = this.files.get(id);
      if (!file) continue;
      this.files.delete(id);
      this.filesBytes -= file.size;
      this.store.remove(this.id, id);
    }
    if (files.length) this.onChange();
  }

  private append(event: NewEvent): void {
    const full = { ...event, seq: ++this.seq, ts: this.now() } as RoomEvent;
    this.events.push(full);
    this.broadcast({ type: 'event', event: full });
    this.onChange();
  }

  private broadcast(msg: RelayMessage, exceptMemberId?: string): void {
    for (const m of this.members.values()) {
      if (m.conn && m.id !== exceptMemberId) m.conn.send(msg);
    }
    // Everything the room is told at large is what a watcher is there to read.
    for (const watcher of this.watchers) watcher.send(msg);
    // The line, the turn and the host are what the cloud service wakes and puts to sleep the room's machine by.
    if (this.cloud && (msg.type === 'turn.state' || msg.type === 'host' || msg.type === 'members' || msg.type === 'event')) this.onCloud();
  }

  /** Whether the room has a host now, and whether it is there to run anything: what an invitation page is told. */
  hostNow(): 'here' | 'away' | 'none' {
    return !this.host ? 'none' : this.hostReady && this.members.get(this.host.memberId)?.conn ? 'here' : 'away';
  }

  /** The room's host as the room is told of it: with whether its app is there to run anything. */
  private hostState(): HostState | null {
    return this.host ? { ...this.host, ...(this.hostReady && !this.cloud?.asleep ? {} : { away: true as const }) } : null;
  }

  private broadcastTurnState(): void {
    this.broadcast({ type: 'turn.state', turn: this.publicTurn(), queue: this.publicQueue() });
  }

  private memberList(): Member[] {
    return [...this.members.values()].map((m) => ({
      id: m.id,
      name: m.name,
      online: m.conn !== null,
      ...(m.conn ? {} : { seen: m.seen }),
      ...(m.joined === undefined ? {} : { joined: m.joined }),
      ...(m.gone ? { gone: true as const } : {}),
      ...(m.browser ? { browser: true as const } : {}),
    }));
  }

  private publicTurn(): ActiveTurn | null {
    if (!this.turn) return null;
    const { turnId, memberId, runnerId, startedAt, partial, activity, steps, earlier, helpers, lastAt } = this.turn;
    return { turnId, memberId, ...(runnerId ? { runnerId } : {}), startedAt, partial, activity, ...(steps?.length ? { steps } : {}), ...(earlier ? { earlier } : {}), ...(helpers?.length ? { helpers } : {}), ...(lastAt ? { lastAt } : {}) };
  }

  /** The waiting messages as the room and its watchers see them: all of each, as its prompt event will have it. */
  private publicQueue(): QueueEntry[] {
    return this.queue.map((q) => ({
      requestId: q.requestId,
      memberId: q.memberId,
      queuedAt: q.queuedAt,
      text: q.text,
      ...(q.attachments.length ? { attachments: q.attachments } : {}),
      ...(q.pointed.length ? { pointed: q.pointed } : {}),
      ...(q.fresh ? { fresh: q.fresh } : {}),
      ...(q.pushed ? { pushed: true as const } : {}),
      ...(q.sync ? { sync: true as const } : {}),
      ...(q.merge ? { merge: true as const } : {}),
      plus: [...q.plus],
      ...(q.edited ? { edited: q.edited } : {}),
    }));
  }

  /**
   * Words the asker adds to their own running turn. They go to the app running it, the asker's own or the host;
   * only once it says Claude has them are they written in the log. Anything that stops them is said to the asker,
   * with the words, so they can be sent again.
   */
  private steer(memberId: string, msg: Extract<ClientMessage, { type: 'turn.steer' }>): void {
    const steerId = typeof msg.steerId === 'string' && msg.steerId.length > 0 && msg.steerId.length <= 100 ? msg.steerId : null;
    if (steerId === null || this.steering.has(steerId)) throw new RelayError('bad_request', 'The steer was not sent correctly. Send it again.');
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    const refuse = (reason: string) => this.members.get(memberId)?.conn?.send({ type: 'steer.refused', steerId, text, reason });
    const turn = this.turn;
    if (!turn || turn.turnId !== msg.turnId) return refuse('Your turn had already finished, so there was nothing to add to. Send it as a message instead.');
    if (turn.memberId !== memberId) return refuse('Only the person whose turn is running can add to it.');
    // Codex takes a turn's words once, when it starts. Nothing can be added to it while it runs.
    if (providerOf(this.settings) === 'openai') return refuse(OPENAI_NO_STEER);
    if (turn.fresh || turn.pushed) return refuse('This turn does not ask Claude anything that can be added to. Send it as a message once it is done.');
    if (!text) return refuse('There was nothing in it to add.');
    if (text.length > LIMITS.steerChars) return refuse(`A steer can be at most ${LIMITS.steerChars.toLocaleString('en')} characters. Send it as a message once this turn is done.`);
    const waiting = [...this.steering.values()].filter((s) => s.turnId === turn.turnId).length;
    if ((turn.steers ?? 0) + waiting >= LIMITS.steersPerTurn) return refuse(`One turn can take ${LIMITS.steersPerTurn} steers. Send this as a message once it is done.`);
    const runner = this.members.get(turn.runnerId ?? turn.memberId);
    if (!runner?.conn) return refuse('The computer running your turn is not connected right now. Try again in a moment.');
    this.steering.set(steerId, { memberId, turnId: turn.turnId, text });
    runner.conn.send({ type: 'turn.steer', turnId: turn.turnId, steerId, text, by: memberId });
  }

  /** The app running the turn says whether it handed a steer to Claude. Only then is it in the log, where it came in. */
  private steered(memberId: string, msg: Extract<ClientMessage, { type: 'turn.steered' }>): void {
    const steerId = String(msg.steerId ?? '');
    const pending = this.steering.get(steerId);
    const turn = this.heldTurn(memberId, String(msg.turnId ?? ''));
    if (!pending || !turn || pending.turnId !== turn.turnId) return;
    this.steering.delete(steerId);
    if (msg.ok === true) {
      turn.steers = (turn.steers ?? 0) + 1;
      turn.lastBeat = this.now();
      this.append({ type: 'steer', turnId: turn.turnId, memberId: pending.memberId, text: pending.text, at: turn.partial.length });
      return;
    }
    const reason = typeof msg.reason === 'string' && msg.reason.trim() ? msg.reason.trim().slice(0, 500) : 'Claude could not take it.';
    this.members.get(pending.memberId)?.conn?.send({ type: 'steer.refused', steerId, text: pending.text, reason });
  }

  /** A turn has ended. Steers still on their way to it will never reach Claude, and their senders are told so. */
  private steersEnded(turnId: string): void {
    for (const [steerId, pending] of this.steering) {
      if (pending.turnId !== turnId) continue;
      this.steering.delete(steerId);
      this.members.get(pending.memberId)?.conn?.send({ type: 'steer.refused', steerId, text: pending.text, reason: 'The turn finished before Claude could take it in. Send it as a message instead.' });
    }
  }

  /** Takes out of the line every waiting message that `which` picks, with its files. Says whether there were any. */
  private dropQueued(which: (q: QueuedRequest) => boolean): boolean {
    const dropped = this.queue.filter(which);
    if (!dropped.length) return false;
    for (const q of dropped) this.discard(q.attachments);
    this.queue = this.queue.filter((q) => !which(q));
    this.onChange();
    return true;
  }

  /** A waiting message by its id, or a plain refusal for one that has started or been withdrawn since the asker looked. */
  private waiting(requestId: string): QueuedRequest {
    const found = this.queue.find((q) => q.requestId === requestId);
    if (!found) throw new RelayError('not_waiting', 'That message is no longer waiting: it has started, or was withdrawn.');
    return found;
  }

  /**
   * Puts a waiting message just before another, or last. Both are looked up by id when the move arrives, so
   * two people moving at once each get a whole, valid line, the later move applied to what the earlier left.
   */
  private move(by: string, requestId: string, before: string | null): void {
    const moving = this.waiting(requestId);
    if (before !== null && before !== requestId && !this.queue.some((q) => q.requestId === before)) {
      throw new RelayError('not_waiting', 'The message you moved it next to is no longer waiting. Look at the line again and move it once more.');
    }
    const rest = this.queue.filter((q) => q !== moving);
    const at = before === null ? rest.length : before === requestId ? this.queue.indexOf(moving) : rest.findIndex((q) => q.requestId === before);
    rest.splice(at, 0, moving);
    if (rest.every((q, i) => q === this.queue[i])) return;
    this.queue = rest;
    const place = rest.indexOf(moving);
    this.append({ type: 'moved', memberId: by, owner: moving.memberId, place: place + 1, ahead: rest[place + 1]?.memberId ?? null });
    this.broadcastTurnState();
  }

  /**
   * Someone with the app takes a message that was sent from a browser and is waiting for a host, to send it from their
   * own computer as their own. It keeps its place, words, files and +1s; it is theirs from now on, and runs on their
   * account. Only while the room has no host: with one, the host runs it.
   */
  private take(by: string, requestId: string): void {
    const entry = this.waiting(requestId);
    const taker = this.members.get(by)!;
    const from = this.members.get(entry.memberId);
    if (taker.browser) throw new RelayError('take_browser', 'A page in a browser cannot run a message. Someone with the app can send it from their own computer.');
    if (this.host) throw new RelayError('take_hosted', "This room has a host, which runs every message. Nobody needs to send it from their own computer.");
    if (!from?.browser || entry.memberId === by) throw new RelayError('take_not_waiting', 'Only a message sent from a browser waits for a host. This one runs on its sender\'s own computer.');
    if (this.turn?.memberId === by || this.queue.some((q) => q.memberId === by)) {
      throw new RelayError('take_busy', 'You already have a message running or waiting. You can send this one once yours has run.');
    }
    entry.memberId = by;
    entry.plus = entry.plus.filter((id) => id !== by);
    this.append({ type: 'taken', memberId: by, from: from.id });
    this.pump();
    this.broadcastTurnState();
    this.onChange();
  }

  /** Gives or takes back a +1. Saying the same twice changes nothing. */
  private plus(by: string, requestId: string, on: boolean): void {
    const entry = this.waiting(requestId);
    if (entry.memberId === by) throw new RelayError('own_plus', 'A +1 is for someone else\'s message. Yours is in the line already.');
    if (on === entry.plus.includes(by)) return;
    entry.plus = on ? [...entry.plus, by] : entry.plus.filter((id) => id !== by);
    this.broadcastTurnState();
    this.onChange();
  }

  /**
   * The sender changes the words of their own waiting message. Only the words: its files, what it points at, its
   * place and its +1s stay. It is checked as a new message is. Nothing is written in the log; the room is sent the
   * line, as for a +1. Once the message has started, the relay is the judge: the change is refused, and the turn
   * runs with the words the room already read in its prompt.
   */
  private edit(by: string, requestId: string, raw: unknown): void {
    const entry = this.queue.find((q) => q.requestId === requestId);
    if (!entry) throw new RelayError('edit_not_waiting', 'Your message had already started, or was withdrawn, so the change was not made.');
    if (entry.memberId !== by) throw new RelayError('edit_not_yours', 'Only the person who sent a message can change its words.');
    if (entry.fresh || entry.pushed || entry.sync || entry.merge) throw new RelayError('edit_not_editable', 'Only a message that asks Claude something can be changed. Withdraw this one and ask again instead.');
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text && !entry.attachments.length && !entry.pointed.length) throw new RelayError('edit_empty', 'The message would be empty. Write something, or withdraw it instead.');
    if (text.length > LIMITS.promptChars) throw new RelayError('edit_too_long', 'The message is too long. Make it shorter and save it again.');
    if (text === entry.text) return;
    entry.text = text;
    entry.edited = this.now();
    this.broadcastTurnState();
    this.onChange();
  }

  /**
   * Tells the others in the room that a member is writing. Saying it again too soon is dropped, and so is starting
   * once they have started too often lately, so that nobody can make the relay talk to everyone as fast as they
   * can type, or switch it on and off.
   */
  private startTyping(memberId: string, to: TypingBox): void {
    const key = `${memberId} ${to}`;
    const last = this.typing.get(key);
    if (last?.on && this.now() - last.at < TIMING.typingRelayGapMs) return;
    const budget = this.typingLeft.get(memberId);
    const left = budget ? Math.min(LIMITS.typingBurst, budget.left + (this.now() - budget.at) / TIMING.typingRelayGapMs) : LIMITS.typingBurst;
    this.typingLeft.set(memberId, { left: left >= 1 ? left - 1 : left, at: this.now() });
    if (left < 1) return;
    this.typing.set(key, { on: true, at: this.now() });
    this.tellTyping(memberId, to, true);
  }

  /** Tells the others a member has stopped writing, in one box or both, if they were told otherwise. */
  private stopTyping(memberId: string, to?: TypingBox): void {
    for (const box of to ? [to] : (['claude', 'chat'] as const)) {
      const key = `${memberId} ${box}`;
      const last = this.typing.get(key);
      if (!last?.on) continue;
      // When it was last said they are writing is kept: saying they stopped is always passed on, and does not count.
      this.typing.set(key, { on: false, at: last.at });
      this.tellTyping(memberId, box, false);
    }
  }

  /** To the members other than the one writing, and never to a watcher: a watcher only reads what was said. */
  private tellTyping(memberId: string, to: TypingBox, on: boolean): void {
    for (const m of this.members.values()) if (m.conn && m.id !== memberId) m.conn.send({ type: 'typing', memberId, to, on });
  }

  /**
   * The waiting messages saved with the room. With a host they run without their senders, so they keep their
   * places and their +1s, and so does one sent from a browser, which waits for a host. Any other needed its sender
   * connected, and nobody is after a restart.
   */
  private restoreQueue(saved: QueuedRequest[]): void {
    for (const q of saved) {
      const sender = this.present(q.memberId);
      if (!sender || (!this.host && !sender.browser)) {
        this.discard(q.attachments ?? []);
        continue;
      }
      this.queue.push({ ...q, attachments: q.attachments ?? [], pointed: q.pointed ?? [], plus: (q.plus ?? []).filter((id) => this.present(id)) });
    }
  }
}
