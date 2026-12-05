import { DEFAULT_SETTINGS, type ActiveTurn, type Member, type QueueEntry, type RelayMessage, type RoomEvent, type RoomSettings, type RoomSnapshot, type Task } from './protocol.ts';

/** A client-side copy of a room, kept current by applying relay messages. Used by the local client and the browser UI. */
export interface RoomView {
  id: string;
  settings: RoomSettings;
  members: Member[];
  events: RoomEvent[];
  turn: ActiveTurn | null;
  queue: QueueEntry[];
  transcriptRev: number;
  /** The commit the room's files are at, in a room with a workspace. */
  workspaceRev: string | null;
  tasks: Task[];
}

export function viewFromSnapshot(room: RoomSnapshot): RoomView {
  return {
    id: room.id,
    settings: { ...DEFAULT_SETTINGS, ...room.settings },
    members: [...room.members],
    events: [...room.events],
    turn: room.turn ? { ...room.turn } : null,
    queue: [...room.queue],
    transcriptRev: room.transcriptRev,
    workspaceRev: room.workspaceRev ?? null,
    tasks: [...(room.tasks ?? [])],
  };
}

export function applyMessage(view: RoomView, msg: RelayMessage): void {
  switch (msg.type) {
    case 'event': {
      const last = view.events[view.events.length - 1];
      if (last && msg.event.seq <= last.seq) return;
      view.events.push(msg.event);
      if (msg.event.type === 'reply' && msg.event.workspace) view.workspaceRev = msg.event.workspace.rev;
      if ((msg.event.type === 'reply' || msg.event.type === 'turn_failed') && view.turn?.turnId === msg.event.turnId) {
        view.turn = null;
      }
      return;
    }
    case 'members':
      view.members = msg.members;
      return;
    case 'turn.state': {
      // The sender streams locally ahead of the relay, so never let a relay copy shorten the text on screen.
      const keep = view.turn && msg.turn && view.turn.turnId === msg.turn.turnId && view.turn.partial.length > msg.turn.partial.length;
      view.turn = msg.turn ? { ...msg.turn, partial: keep ? view.turn!.partial : msg.turn.partial } : null;
      view.queue = msg.queue;
      return;
    }
    case 'turn.delta':
      if (view.turn?.turnId === msg.turnId) {
        view.turn.partial += msg.text;
        view.turn.activity = null;
      }
      return;
    case 'turn.activity':
      if (view.turn?.turnId === msg.turnId) view.turn.activity = msg.text;
      return;
    case 'turn.committed':
      view.transcriptRev = msg.transcriptRev;
      return;
    case 'tasks':
      view.tasks = msg.tasks;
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
