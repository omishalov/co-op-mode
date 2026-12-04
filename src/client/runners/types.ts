import type { Effort, RunnerMode, TurnUsage } from '../../protocol.ts';

/** One finished exchange, used only when a session has to be replayed into a fresh one. */
export interface HistoryTurn {
  speaker: string;
  prompt: string;
  reply: string;
}

export interface TurnInput {
  roomId: string;
  /** Display name of the person sending this turn. */
  speaker: string;
  prompt: string;
  /** The room's model and effort. Every sender runs with these, not with their own defaults. */
  model: string;
  effort: Effort;
  /** The room's committed transcript in portable form, or null before the first turn. */
  transcript: string | null;
  sessionId: string | null;
  history: HistoryTurn[];
}

export interface TurnResult {
  text: string;
  /** The updated transcript in portable form, ready to store on the relay. */
  transcript: string;
  sessionId: string;
  usage: TurnUsage;
  model: string | null;
  mode: RunnerMode;
  notice?: string;
}

export interface RunnerInfo {
  kind: 'claude' | 'simulated';
  ready: boolean;
  /** One line for the UI, such as "Claude Code 2.1.336, signed in". */
  summary: string;
  problems: string[];
  details: Record<string, unknown>;
}

/**
 * The only thing the rest of the client knows about running a turn.
 * Workspace sync will swap in a runner that works inside a container; nothing else should change.
 */
export interface TurnRunner {
  info(): Promise<RunnerInfo>;
  runTurn(input: TurnInput, onDelta: (text: string) => void, signal: AbortSignal): Promise<TurnResult>;
}

/** An error whose message is safe and useful to show to everyone in the room. */
export class TurnError extends Error {}
