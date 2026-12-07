import { BROWSER_IMAGE, modelLabel, roomBranch, type Attachment, type TurnUsage } from '../protocol.ts';
import { repositoryAt, type RoomView, type SettingsEvent } from '../roomState.ts';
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
  /** True when the commit is the base branch merged into the room's branch. */
  sync: boolean;
}

/**
 * The turns that changed the files of the repository the room works in now, newest first. A room that
 * has moved made its earlier commits somewhere else; those are in the conversation, and not here.
 */
export function commits(view: RoomView): Commit[] {
  const asks = new Map<string, string>();
  const found: Commit[] = [];
  const here = view.settings.workspace?.repo ?? null;
  const where = repositoryAt(view);
  for (const event of view.events) {
    if (event.type === 'prompt') asks.set(event.turnId, event.text);
    // Only a reply whose turn changed the files carries a commit.
    if (event.type !== 'reply' || !event.workspace || where(event.seq) !== here) continue;
    found.push({ rev: event.workspace.rev, filesChanged: event.workspace.filesChanged, memberId: event.memberId, ts: event.ts, ask: asks.get(event.turnId) ?? '', own: event.pushed === true, sync: event.sync === true });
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
  /** Some of the dollars were worked out by this app from published prices, not said by the program. Left out when none were. */
  estimated?: true;
  /** How many of the turns ran on a plan that reports no dollars, such as a ChatGPT plan with Codex. Left out when none did. */
  plan?: number;
}

export const readTokens = (u: TurnUsage): number => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/**
 * What each person's messages have used, and how long the conversation is now. `rows` is what ran on each
 * person's own account. `hosted` is what a host ran on its key, by who asked, with `hosted.total` for all of it.
 */
export function tab(view: RoomView): {
  rows: Map<string, TabRow>;
  hosted: { rows: Map<string, TabRow>; total: TabRow };
  context: number;
  total: TabRow;
  /** True when the newest reply started the conversation afresh. */
  afresh: boolean;
} {
  const rows = new Map<string, TabRow>();
  const hosted = { rows: new Map<string, TabRow>(), total: { turns: 0, tokens: 0, cost: 0, priced: false } as TabRow };
  const total: TabRow = { turns: 0, tokens: 0, cost: 0, priced: false };
  let context = 0;
  let afresh = false;
  for (const event of view.events) {
    if (event.type !== 'reply') continue;
    const into = event.host ? hosted.rows : rows;
    const row = into.get(event.memberId) ?? { turns: 0, tokens: 0, cost: 0, priced: false };
    for (const sum of event.host ? [row, hosted.total, total] : [row, total]) {
      sum.turns += 1;
      sum.tokens += readTokens(event.usage) + event.usage.outputTokens;
      if (event.usage.costUsd !== null) {
        sum.cost += event.usage.costUsd;
        sum.priced = true;
        if (event.usage.estimated) sum.estimated = true;
      }
      if (event.usage.plan) sum.plan = (sum.plan ?? 0) + 1;
    }
    into.set(event.memberId, row);
    context = event.usage.contextTokens;
    afresh = event.fresh === true;
  }
  return { rows, hosted, context, total, afresh };
}

/**
 * What a change to the room's settings did, as the ends of a sentence that starts with who did it:
 * "changed the model from Opus 5.5 to Sonnet 5.5". `after` is a sentence of its own to follow, or nothing.
 */
export function settingsSaid(event: Pick<SettingsEvent, 'before' | 'after' | 'workspaceRev'>): { did: string[]; after: string } {
  const { before, after } = event;
  const did: string[] = [];
  let then = '';
  if (after.model !== undefined) did.push(`changed the model from ${modelLabel(before.model ?? '')} to ${modelLabel(after.model)}`);
  if (after.effort !== undefined) did.push(`changed the effort from ${before.effort} to ${after.effort}`);
  if (after.web !== undefined) did.push(after.web ? 'turned web access on' : 'turned web access off');
  if (after.agents !== undefined) {
    const was = before.agents ?? 'off';
    did.push(
      after.agents === 'workflows'
        ? was === 'subagents'
          ? 'let Claude run workflows as well as subagents'
          : 'let Claude use subagents and workflows'
        : after.agents === 'subagents'
          ? was === 'workflows'
            ? 'switched workflows off, leaving subagents on'
            : 'let Claude use subagents'
          : `switched ${was === 'workflows' ? 'subagents and workflows' : 'subagents'} off`,
    );
    if (after.agents !== 'off' && was === 'off') then = 'A turn can now use several times as much of the sender\'s plan.';
  }
  if ('workspace' in after) {
    const was = before.workspace ?? null;
    const now = after.workspace ?? null;
    const browser = (image: string) => image === BROWSER_IMAGE;
    if (!now && was) {
      did.push(`took away the shared repository, ${repoName(was.repo)}`);
      then = 'The room only talks now. What was committed is still in the repository.';
    } else if (now && (!was || was.repo !== now.repo)) {
      const app = now.access === 'app' ? `, through the Co-op Mode GitHub App${now.grant ? `, signed in on GitHub as ${now.grant.login}` : ''}` : '';
      did.push(`${was ? `moved the room to ${repoName(now.repo)}, from ${repoName(was.repo)}` : `gave the room a shared repository, ${repoName(now.repo)}`}${browser(now.image) ? ', with a browser for Claude' : ''}${app}`);
      then = `${event.workspaceRev ? 'The room has worked there before, and carries on from its own branch.' : ''} ${
        app ? "Everyone in the room fetches it and pushes to the room's branch through the app, with no access of their own." : "Each person's container is made for it the next time they need one."
      }`.trim();
    } else if (now && was) {
      // The same repository, reached another way.
      if ((now.access ?? 'own') !== (was.access ?? 'own')) {
        if (now.access === 'app') {
          did.push(`connected ${repoName(now.repo)} through the Co-op Mode GitHub App${now.grant ? `, signed in on GitHub as ${now.grant.login}` : ''}`);
          then = "Everyone in the room fetches it and pushes to the room's branch through the app, with no access of their own.";
        } else {
          did.push(`set ${repoName(now.repo)} back to everyone pushing with their own access`);
          then = "Each person's git signs in by itself again, so everyone who runs messages needs permission to push to it.";
        }
      }
      if (was.image !== now.image) {
        did.push(browser(now.image) ? 'gave Claude a browser for testing the project' : browser(was.image) ? "took away Claude's browser" : `changed the container image to ${now.image}`);
        then = "Each person's container is made again the next time they need one. The files are the same.";
      }
      if (was.base !== now.base) did.push(`changed the branch the room starts from to ${now.base ?? "the repository's default"}`);
    }
  }
  return { did, after: then };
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
  const head = name(roomBranch(view));
  return `${page}/compare/${repo.base ? `${name(repo.base)}...${head}` : head}?expand=1`;
}

/** "project" from "https://github.com/you/project.git". */
export function repoName(repo: string): string {
  return repo.replace(/[\/]+$/, '').replace(/\.git$/, '').split(/[\/:]/).pop() || repo;
}
