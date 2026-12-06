import type { AgentLevel, Effort, HelperReport, Provider, RunnerMode, TurnUsage, WorkspaceSettings } from '../../protocol.ts';
import type { LocalFile } from '../attachments.ts';
import type { CaughtUp, PickedUp } from '../workspace/workspace.ts';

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
  /** Whose models the room runs on, and so which program runs the turn: Claude Code, or Codex for 'openai'. Left out for Claude. */
  provider?: Provider;
  /** The room's model and effort. Every sender runs with these, not with their own defaults. */
  model: string;
  effort: Effort;
  /** Whether the room lets Claude use subagents, or subagents and workflows. Left out when it does not. */
  agents?: AgentLevel;
  /** Whether the room lets Claude search the web and read pages. */
  web: boolean;
  /** Files attached to this message. */
  attachments?: LocalFile[];
  /**
   * The room's shared repository and the commit its files are at, or null in a room that only talks.
   * `uploads` lists every file attached in the room so far, to be placed in the container.
   */
  workspace:
    | (WorkspaceSettings & {
        rev: string | null;
        uploads?: { path: string; file: string }[];
        /** Whether the room has ever changed repository. */
        moved?: boolean;
        /** The room's branch as the relay recorded it, if it did. */
        branch?: string;
        /** For a turn that is to merge the base branch: put its newest commit in the container, as refs/mp/base. */
        withBase?: boolean;
      })
    | null;
  /** The room's committed transcript in portable form, or null before the first turn and after the conversation is started afresh. */
  transcript: string | null;
  sessionId: string | null;
  /** The exchanges since the conversation began, or since it was last started afresh. */
  history: HistoryTurn[];
  /** What the people said to each other in the room's chat since Claude was last given it, oldest first. */
  chat?: { speaker: string; text: string }[];
  /** Changes people made to the repository themselves that Claude has not been told about yet, each as the note the room recorded. */
  ownChanges?: { speaker: string; text: string; sync?: boolean }[];
  /** Changes to the room's setup that Claude has not been told about yet and that change what it can do, each as a sentence. */
  setup?: string[];
  /** The room's shared task list, when it has anything on it. `by` is a name. */
  tasks?: { id: string; text: string; done: boolean; by: string }[];
  /**
   * Set on the turn that starts the conversation afresh: Claude is asked for a note of where things stand
   * instead of being given `prompt`. `keep` is what the asker wants the note to be sure to hold.
   */
  summarize?: { keep: string; /** Whether the room has a shared repository, whose files carry over by themselves. */ repository: boolean };
  /** The note the conversation continues from, after it was started afresh. Given to a session that is just beginning. */
  carried?: string | null;
  /**
   * Set when this computer runs the turn as the room's host. Claude Code is then given the folder kept for hosting,
   * whose sign-in is an API key, apart from the sign-in this person's own turns use.
   */
  hosted?: boolean;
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
  /** Files Claude handed to the room during the turn. */
  files?: LocalFile[];
  /** Set when the turn put a new commit on the room's branch. */
  workspace?: { rev: string; filesChanged: number };
  /** Takes that commit back off the branch, for when the relay does not accept the turn. */
  undo?: () => Promise<void>;
}

/**
 * What pays for the turns a runner takes: an API key, a person's Claude plan, nothing at all because no model
 * is called, or it could not be told. Only a key, or nothing, may run turns that other people asked for.
 */
export type PaidBy = 'key' | 'plan' | 'nothing' | 'unknown';

export interface RunnerInfo {
  kind: 'claude' | 'codex' | 'simulated';
  ready: boolean;
  /** What paid for this runner's turns when the app started. Asked again before each turn run for someone else. */
  paidBy?: PaidBy;
  /** One line for the UI, such as "Claude Code 2.1.336, signed in". */
  summary: string;
  problems: string[];
  /** Whether this computer can take turns in rooms with a workspace: Docker running and git installed. */
  workspace: { ready: boolean; problems: string[] };
  details: Record<string, unknown>;
  /**
   * The same, for each provider this copy of the app can run turns for, where that differs by provider: Claude Code for
   * Claude rooms, Codex for rooms on OpenAI. Left out by a runner that runs every room the same way, such as the simulated one.
   */
  providers?: Partial<Record<Provider, RunnerInfo>>;
}

/**
 * The only thing the rest of the client knows about running a turn.
 * Workspace sync will swap in a runner that works inside a container; nothing else should change.
 */
/** How a runner reports progress while a turn is under way. */
export interface TurnEmitter {
  /** More of the reply's text. */
  text(delta: string): void;
  /**
   * What is being done while Claude is not writing, such as 'Searching the web for "x"'. Said like this it
   * is taken to follow the last thing said this way, which is then over. With an `id` it is a step of its
   * own, which lasts until `done` is called with the same id; `helper` names the helper taking it, and
   * `label` is how the step reads on its own, without the helper's name in front. `step: false` says it only,
   * as the line of the moment, where something else already stands for it in the list.
   */
  activity(label: string, more?: { id?: string; helper?: string; label?: string; step?: false }): void;
  /** A step that was given an id has finished. */
  done?(id: string, failed?: boolean): void;
  /** Claude started a helper, or one finished and reported back. */
  helper?(report: HelperReport): void;
}

/**
 * How this computer is signed in for hosting: in the folder Claude Code is given for the turns this computer runs as
 * a room's host, as "claude auth status" says. Nothing in it is secret: the kind of sign-in, and the email and the
 * organisation Claude Code names. The app never sees a key, a token or a sign-in code.
 */
export interface HostSignIn {
  /**
   * 'checking' until Claude Code has been asked. 'out' when it says it is not signed in there. 'key' and 'plan' as
   * for PaidBy. 'unknown' when it is signed in some way the app does not know, or did not say.
   */
  status: 'checking' | 'out' | 'key' | 'plan' | 'unknown';
  /** The name Claude Code gives the sign-in, such as "api_key". Null when it is not signed in, or did not say. */
  method: string | null;
  email: string | null;
  organization: string | null;
  /** Why no turn can run here whatever the sign-in, such as Claude Code not being found. Null when turns can. */
  problem: string | null;
  /** Whether the folder is for hosting alone. False when the app was started with --claude-config, whose folder is for every turn. */
  apart: boolean;
  /**
   * For Codex: there is no sign-in to start from the page, because Codex signs in with an API key only by reading it
   * from its input. This is the one command to run in a terminal instead, with the folder kept for hosting filled in.
   */
  command?: string;
  /**
   * A sign-in under way, started from the page. `link` is the sign-in page Claude Code printed, when it is on one of
   * Anthropic's own sites; `refused` says it printed one somewhere else, which is not shown.
   */
  signingIn: { since: number; link: string | null; refused: boolean } | null;
  /** Why the last sign-in or sign-out did not work, in a sentence. */
  note: string | null;
}

/** Signing this computer in and out for hosting, with Claude Code's own commands, in the folder kept for hosting. */
export interface HostSignInControl {
  /** What is known now. */
  readonly state: HostSignIn;
  /** Called with the new state each time it changes. */
  onChange(listener: (state: HostSignIn) => void): void;
  /** Asks Claude Code again how it is signed in there. */
  check(): Promise<HostSignIn>;
  /** Starts Claude Code's own sign-in with a key from the Console. One at a time. */
  start(): Promise<void>;
  /** Ends a sign-in that is under way. */
  cancel(): void;
  signOut(): Promise<void>;
  /** Ends whatever is running, as the app closes. */
  close(): void;
}

export interface TurnRunner {
  info(): Promise<RunnerInfo>;
  /**
   * What would pay for a turn this computer runs as a room's host, in a room on this provider (Claude when not said).
   * Asked afresh each time, since a sign-in can change while the app runs.
   */
  paidBy?(provider?: Provider): Promise<PaidBy>;
  /** Signing in for hosting from the page. Left out where there is no folder kept for hosting, or no Claude Code. */
  hostSignIn?: HostSignInControl;
  /** The same for rooms on OpenAI: how Codex is signed in, in the folder kept for hosting with it. */
  codexHostSignIn?: HostSignInControl;
  /** Finds the commits a person pushed to the room's branch themselves, on top of `rev`. No model is called. */
  pickUp?(roomId: string, workspace: WorkspaceSettings & { rev: string | null; moved?: boolean; branch?: string }): Promise<PickedUp>;
  /** Merges the base branch's newest commits into the room's branch, when the two fit together. No model is called. */
  catchUp?(roomId: string, workspace: WorkspaceSettings & { rev: string | null; moved?: boolean; branch?: string }, author: string, say: (activity: string) => void): Promise<CaughtUp>;
  /**
   * Runs one turn. With `steering`, the runner sets `steering.take` for as long as words its asker adds can still
   * be handed to Claude in this turn, and sets it back to null when they cannot.
   */
  runTurn(input: TurnInput, emit: TurnEmitter, signal: AbortSignal, steering?: Steering): Promise<TurnResult>;
  /** Lets go of what a room was using on this computer, such as its container. With no room, everything. */
  release?(roomId?: string): Promise<void>;
}

/**
 * The way into a turn that is running, for words its asker adds to it: a steer. The session makes one for each
 * turn and hands it to the runner, which keeps `take` set while Claude can still be given more.
 */
export interface Steering {
  /** Hands the words to Claude. Null when they were taken; otherwise why not, in one sentence for the person who sent them. */
  take: ((text: string) => string | null) | null;
}

/** An error whose message is safe and useful to show to everyone in the room. */
export class TurnError extends Error {}
