import { DEFAULT_SETTINGS, type ActiveTurn, type Member, type QueueEntry, type RelayMessage, type RoomEvent, type RoomSettings, type RoomSnapshot } from './protocol.ts';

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
    default:
      return;
  }
}

export function memberName(view: RoomView, memberId: string): string {
  return view.members.find((m) => m.id === memberId)?.name ?? 'Someone';
}
