import { roomBranch, type Attachment, type TurnUsage } from '../protocol.ts';
import type { RoomView } from '../roomState.ts';
import { visualBlocks } from './markdown.ts';

/*
  What the tools beside the conversation show. Everything here is read out of the room's events,
  so a tool is always in step with the conversation and needs nothing of its own from the relay.
*/

/** One turn that changed the room's files. */
export interface Commit {
  rev: string;
  filesChanged: number;
  /** Whose turn it was. */
  memberId: string;
  ts: number;
  /** What that person asked for. */
  ask: string;
  /** True when these are the person's own commits, brought in, and not Claude's work. */
  own: boolean;
}

/** The turns that changed the files, newest first. */
export function commits(view: RoomView): Commit[] {
  const asks = new Map<string, string>();
  const found: Commit[] = [];
  for (const event of view.events) {
    if (event.type === 'prompt') asks.set(event.turnId, event.text);
    // Only a reply whose turn changed the files carries a commit.
    if (event.type !== 'reply' || !event.workspace) continue;
    found.push({ rev: event.workspace.rev, filesChanged: event.workspace.filesChanged, memberId: event.memberId, ts: event.ts, ask: asks.get(event.turnId) ?? '', own: event.pushed === true });
  }
  return found.reverse();
}

/** A file someone attached, or one Claude handed to the room. */
export interface SharedFile {
  file: Attachment;
  /** Who attached it, or whose turn Claude shared it in. */
  memberId: string;
  fromClaude: boolean;
  ts: number;
}

/** Every file in the conversation, newest first. */
export function sharedFiles(view: RoomView): SharedFile[] {
  const found: SharedFile[] = [];
  for (const event of view.events) {
    if (event.type !== 'prompt' && event.type !== 'reply') continue;
    for (const file of event.attachments ?? []) found.push({ file, memberId: event.memberId, fromClaude: event.type === 'reply', ts: event.ts });
  }
  return found.reverse();
}

/** A visual Claude drew. `seq` and `index` are its address: which reply, and which block in it. */
export interface Visual {
  seq: number;
  index: number;
  memberId: string;
  ts: number;
}

/** Every visual in the conversation, oldest first. */
export function visuals(view: RoomView): Visual[] {
  const found: Visual[] = [];
  for (const event of view.events) {
    if (event.type !== 'reply' || !event.text.includes('visual')) continue;
    visualBlocks(event.text).forEach((_, index) => found.push({ seq: event.seq, index, memberId: event.memberId, ts: event.ts }));
  }
  return found;
}

export interface TabRow {
  turns: number;
  tokens: number;
  cost: number;
  /** False while none of this person's replies came with a price. */
  priced: boolean;
}

export const readTokens = (u: TurnUsage): number => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/** What each person's messages have used, and how long the conversation is now. */
export function tab(view: RoomView): { rows: Map<string, TabRow>; context: number; total: TabRow; /** True when the newest reply started the conversation afresh. */ afresh: boolean } {
  const rows = new Map<string, TabRow>();
  const total: TabRow = { turns: 0, tokens: 0, cost: 0, priced: false };
  let context = 0;
  let afresh = false;
  for (const event of view.events) {
    if (event.type !== 'reply') continue;
    const row = rows.get(event.memberId) ?? { turns: 0, tokens: 0, cost: 0, priced: false };
    for (const sum of [row, total]) {
      sum.turns += 1;
      sum.tokens += readTokens(event.usage) + event.usage.outputTokens;
      if (event.usage.costUsd !== null) {
        sum.cost += event.usage.costUsd;
        sum.priced = true;
      }
    }
    rows.set(event.memberId, row);
    context = event.usage.contextTokens;
    afresh = event.fresh === true;
  }
  return { rows, context, total, afresh };
}

/** "https://github.com/you/project" for a repository that is on GitHub, however its address is written. */
export function githubPage(repo: string): string | null {
  const found = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(repo);
  return found ? `https://github.com/${found[1]}/${found[2]}` : null;
}

/**
 * Where on GitHub a pull request can be opened from the room's branch into the branch the room started from.
 * Null when the repository is not on GitHub, or the room has not changed anything yet and so has no branch there.
 */
export function pullRequestPage(view: RoomView): string | null {
  const repo = view.settings.workspace;
  const page = repo && githubPage(repo.repo);
  if (!repo || !page || !commits(view).length) return null;
  // A branch name may contain slashes, which stay as they are in the address. Everything else is escaped.
  const name = (branch: string) => branch.split('/').map(encodeURIComponent).join('/');
  const head = name(roomBranch(view.id));
  return `${page}/compare/${repo.base ? `${name(repo.base)}...${head}` : head}?expand=1`;
}

/** "project" from "https://github.com/you/project.git". */
export function repoName(repo: string): string {
  return repo.replace(/[\/]+$/, '').replace(/\.git$/, '').split(/[\/:]/).pop() || repo;
}
