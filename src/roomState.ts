import { absorbProgress, mergeProgress } from './progress.ts';
import { DEFAULT_SETTINGS, TIMING, newRoomBranch, type ActiveTurn, type HostState, type Member, type QueueEntry, type RelayMessage, type RoomEvent, type RoomSettings, type RoomSnapshot, type Task, type TypingBox, type WatchState } from './protocol.ts';

/** A client-side copy of a room, kept current by applying relay messages. Used by the local client and the browser UI. */
export interface RoomView {
  id: string;
  /** What a newcomer types to join. Blank where this copy is a watcher's, which is never told it. */
  code?: string;
  /** The member who may remove people, change the code and hand the room over. */
  ownerId?: string | null;
  /** The room's branch as the relay recorded it. Read it with roomBranch(). */
  branch?: string;
  settings: RoomSettings;
  members: Member[];
  events: RoomEvent[];
  turn: ActiveTurn | null;
  queue: QueueEntry[];
  transcriptRev: number;
  /** The commit the room's files are at, in a room with a workspace. */
  workspaceRev: string | null;
  tasks: Task[];
  /** The room's watch link, and how many people are watching through it. Left out where the room has never had one. */
  watch?: WatchState;
  /** The member whose app runs every turn in the room, or null when each turn runs on its sender's computer. */
  host: HostState | null;
  /** How far the relay's clock is ahead of this computer's, in milliseconds. The times in a running turn are by the relay's clock. */
  clockAhead?: number;
  /** Who else is writing, in which box, and when this computer last heard so, by its own clock. Never the words. */
  writing?: { memberId: string; to: TypingBox; at: number }[];
}

/**
 * The others writing in a box now, in the order they began. A sign not heard again for a while has gone,
 * even if the word that they stopped was lost on the way.
 */
export function writersNow(view: Pick<RoomView, 'writing' | 'members'>, to: TypingBox, me: string | null, now = Date.now()): string[] {
  return (view.writing ?? []).filter((w) => w.to === to && w.memberId !== me && now - w.at < TIMING.typingExpireMs && view.members.some((m) => m.id === w.memberId && m.online)).map((w) => w.memberId);
}

/** The time by the relay's clock, as near as this computer can tell. */
export const roomNow = (view: Pick<RoomView, 'clockAhead'>): number => Date.now() + (view.clockAhead ?? 0);

export function viewFromSnapshot(room: RoomSnapshot): RoomView {
  return {
    id: room.id,
    code: room.code ?? room.id,
    ownerId: room.ownerId ?? null,
    // Only the one name a relay makes for this room is kept, so a relay cannot point the app's pushes anywhere else.
    ...(room.branch === newRoomBranch(room.id) ? { branch: room.branch } : {}),
    settings: { ...DEFAULT_SETTINGS, ...room.settings },
    members: [...room.members],
    events: [...room.events],
    turn: room.turn ? { ...room.turn } : null,
    queue: [...room.queue],
    transcriptRev: room.transcriptRev,
    workspaceRev: room.workspaceRev ?? null,
    tasks: [...(room.tasks ?? [])],
    watch: room.watch ?? { key: null, watching: 0 },
    host: room.host ?? null,
    ...(typeof room.now === 'number' ? { clockAhead: room.now - Date.now() } : {}),
  };
}

export function applyMessage(view: RoomView, msg: RelayMessage): void {
  switch (msg.type) {
    case 'event': {
      const last = view.events[view.events.length - 1];
      if (last && msg.event.seq <= last.seq) return;
      view.events.push(msg.event);
      if (msg.event.type === 'reply' && msg.event.workspace) view.workspaceRev = msg.event.workspace.rev;
      if (msg.event.type === 'settings') {
        // A new object each time, so a turn that is running keeps the settings it started with.
        view.settings = { ...view.settings, ...msg.event.after };
        if ('workspace' in msg.event.after) view.workspaceRev = msg.event.workspaceRev ?? null;
      }
      if (msg.event.type === 'owner') view.ownerId = msg.event.memberId;
      if ((msg.event.type === 'reply' || msg.event.type === 'turn_failed') && view.turn?.turnId === msg.event.turnId) {
        view.turn = null;
      }
      return;
    }
    case 'members':
      view.members = msg.members;
      // Someone who is no longer connected is not writing anything.
      if (view.writing) view.writing = view.writing.filter((w) => msg.members.some((m) => m.id === w.memberId && m.online));
      return;
    case 'typing': {
      const rest = (view.writing ?? []).filter((w) => !(w.memberId === msg.memberId && w.to === msg.to));
      const was = view.writing?.find((w) => w.memberId === msg.memberId && w.to === msg.to);
      // A sign that is heard again keeps its place, so the names do not change places as people type.
      view.writing = msg.on ? (was ? (view.writing ?? []).map((w) => (w === was ? { ...w, at: Date.now() } : w)) : [...rest, { memberId: msg.memberId, to: msg.to, at: Date.now() }]) : rest;
      return;
    }
    case 'host':
      view.host = msg.host;
      return;
    case 'turn.state': {
      // The sender streams locally ahead of the relay, so never let a relay copy shorten the text on screen.
      const same = view.turn && msg.turn && view.turn.turnId === msg.turn.turnId ? view.turn : null;
      const keep = same !== null && same.partial.length > msg.turn!.partial.length;
      // The same goes for what the turn is doing: the app taking the turn knows of a step before the relay does.
      view.turn = msg.turn ? { ...msg.turn, partial: keep ? same!.partial : msg.turn.partial, ...(same ? mergeProgress(same, msg.turn) : {}) } : null;
      view.queue = msg.queue;
      return;
    }
    case 'turn.delta':
      if (view.turn?.turnId === msg.turnId) {
        view.turn.partial += msg.text;
        view.turn.activity = null;
        view.turn.lastAt = roomNow(view);
      }
      return;
    case 'turn.activity':
      if (view.turn?.turnId === msg.turnId) {
        view.turn.activity = msg.text;
        view.turn.lastAt = roomNow(view);
      }
      return;
    case 'turn.progress':
      if (view.turn?.turnId === msg.turnId) absorbProgress(view.turn, msg, roomNow(view));
      return;
    case 'turn.committed':
      view.transcriptRev = msg.transcriptRev;
      return;
    case 'tasks':
      view.tasks = msg.tasks;
      return;
    case 'code':
      view.code = msg.code;
      return;
    case 'watch.state':
      view.watch = { key: msg.key, watching: msg.watching };
      return;
    default:
      return;
  }
}

export function memberName(view: RoomView, memberId: string): string {
  return view.members.find((m) => m.id === memberId)?.name ?? 'Someone';
}

export type ChatEvent = Extract<RoomEvent, { type: 'chat' }>;

/**
 * The last point in the log at which Claude was told what the people had been doing: the newest ordinary
 * message, before `promptSeq`, that it answered. Starting afresh and bringing in commits do not count,
 * because nothing is passed along with those, and neither does a turn that failed, because a failed turn
 * leaves nothing behind in Claude's session.
 */
function lastTold(events: RoomEvent[], promptSeq: number, running?: string): number {
  const answered = new Set(events.filter((e) => e.type === 'reply').map((e) => (e as { turnId: string }).turnId));
  let since = 0;
  for (const event of events) {
    if (event.type !== 'prompt' || event.fresh || event.pushed || event.seq >= promptSeq) continue;
    if (answered.has(event.turnId) || event.turnId === running) since = event.seq;
  }
  return since;
}

/** The chat Claude is given along with a message to it: what the people said to each other since it was last told. */
export function chatFor(events: RoomEvent[], promptSeq: number): ChatEvent[] {
  const since = lastTold(events, promptSeq);
  return events.filter((e): e is ChatEvent => e.type === 'chat' && e.seq > since && e.seq < promptSeq);
}

/** How far down the chat Claude has read: everything said before this point in the log has been given to it. */
export function chatGiven(view: Pick<RoomView, 'events' | 'turn'>): number {
  return lastTold(view.events, Number.MAX_SAFE_INTEGER, view.turn?.turnId);
}

/**
 * The changes people made to the repository themselves that Claude has not been told about yet: commits
 * brought into the room since it was last told. Each is the reply that recorded them.
 */
export function ownChangesFor(events: RoomEvent[], promptSeq: number): Extract<RoomEvent, { type: 'reply' }>[] {
  const since = lastTold(events, promptSeq);
  return events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply' && e.pushed === true && e.seq > since && e.seq < promptSeq);
}

/**
 * Where the conversation was last started afresh, and the note it continues from. Claude's session holds
 * nothing from before that point. Null in a conversation that has never been started afresh.
 */
export function freshStart(events: RoomEvent[]): { seq: number; note: string } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'reply' && event.fresh) return { seq: event.seq, note: event.text };
  }
  return null;
}

export type SettingsEvent = Extract<RoomEvent, { type: 'settings' }>;

/**
 * The changes to the room's settings that Claude has not been told about yet, and that change what it can
 * do: whether it has the web, whether it may use subagents, and which repository it works in. The model and the effort are not its concern.
 */
export function settingsFor(events: RoomEvent[], promptSeq: number): SettingsEvent[] {
  const since = lastTold(events, promptSeq);
  return events.filter((e): e is SettingsEvent => e.type === 'settings' && e.seq > since && e.seq < promptSeq && ('web' in e.after || 'agents' in e.after || 'workspace' in e.after));
}

/** Whether the room has ever been moved to another repository, or given one or had it taken away, since it was made. */
export function repositoryMoved(events: RoomEvent[]): boolean {
  return events.some((e) => e.type === 'settings' && 'workspace' in e.after);
}

/**
 * Says which repository the room was working in at any point in its log, by address. The log only records
 * the changes, so this starts from where the room is now and walks back through them.
 */
export function repositoryAt(view: Pick<RoomView, 'events' | 'settings'>): (seq: number) => string | null {
  const changes: { seq: number; repo: string | null }[] = [];
  let repo = view.settings.workspace?.repo ?? null;
  for (let i = view.events.length - 1; i >= 0; i--) {
    const event = view.events[i]!;
    if (event.type !== 'settings' || !('workspace' in event.after)) continue;
    changes.unshift({ seq: event.seq, repo });
    repo = event.before.workspace?.repo ?? null;
  }
  const first = repo;
  return (seq) => {
    let found = first;
    for (const change of changes) if (change.seq < seq) found = change.repo;
    return found;
  };
}
