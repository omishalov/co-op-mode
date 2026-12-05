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
 * The chat Claude is given along with a message to it: what the people said to each other since the last
 * message Claude answered. Chat that went with a turn which then failed is given again, because a failed
 * turn leaves nothing behind in Claude's session.
 */
export function chatFor(events: RoomEvent[], promptSeq: number): ChatEvent[] {
  const answered = new Set(events.filter((e) => e.type === 'reply').map((e) => (e as { turnId: string }).turnId));
  let since = 0;
  for (const event of events) {
    if (event.type === 'prompt' && event.seq < promptSeq && answered.has(event.turnId)) since = event.seq;
  }
  return events.filter((e): e is ChatEvent => e.type === 'chat' && e.seq > since && e.seq < promptSeq);
}

/** How far down the chat Claude has read: everything said before this point in the log has been given to it. */
export function chatGiven(view: Pick<RoomView, 'events' | 'turn'>): number {
  const answered = new Set(view.events.filter((e) => e.type === 'reply').map((e) => (e as { turnId: string }).turnId));
  let given = 0;
  for (const event of view.events) {
    if (event.type === 'prompt' && (answered.has(event.turnId) || view.turn?.turnId === event.turnId)) given = event.seq;
  }
  return given;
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
