import spawn from 'cross-spawn';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, posix, win32 } from 'node:path';
import { OPENAI_NO_REPOSITORY, OPENAI_NO_STEER, safeFileName, type Provider, type TurnUsage } from '../../protocol.ts';
import { composePrompt } from '../attachments.ts';
import { CONTEXT_SYSTEM_PROMPT, NO_REPLAY, ROOM_SYSTEM_PROMPT, WEB_SYSTEM_PROMPT, freshRequest, renderReplay } from './claudeCode.ts';
import { isThreadId, lastUsageTotal, minusUsage, priceOf, rolloutHeader, toLocalRollout, toPortableRollout, usageRecords, type CodexUsage } from './codexRollout.ts';
import { capture, killTree } from './process.ts';
import { TurnError, type HostSignIn, type HostSignInControl, type PaidBy, type RunnerInfo, type Steering, type TurnEmitter, type TurnInput, type TurnResult, type TurnRunner } from './types.ts';

/*
  Runs the turns of rooms on OpenAI with Codex, OpenAI's coding agent, installed and signed in on this computer.
  Everything here was read from Codex's own source at the tag rust-v0.174.0 (commit
  2d42293d1d32079068f1e4ed8aa70fdbf146ec01) and its help, and tried with Codex 0.174.0 against a stand-in for
  OpenAI's API on this computer. docs/openai.md says what was found, with the places in Codex's source.

  One turn is one run of `codex exec --json`, which prints one JSON event a line (codex-rs/exec/src/exec_events.rs).
  A turn on a room's conversation that already exists is `codex exec resume <thread id>`, after the room's rollout
  file has been put where Codex looks for it (see codexRollout.ts). The message is given on Codex's input, never on
  its command line. The app starts the unmodified `codex` program and never reads, stores or sends a credential:
  whatever Codex is signed in with pays for the turn.
*/

export interface CodexRunnerOptions {
  dataDir: string;
  /** Path to the codex program. Defaults to "codex" on PATH, then the places Codex's installers put it. */
  codexPath?: string;
  log?: (line: string) => void;
  /** Keep what Codex printed during the last turn in each room, in last-turn-codex.jsonl beside the room's other files. */
  keepStream?: boolean;
  /** A folder for Codex's sign-in and sessions (its CODEX_HOME), for every turn and every question, in place of its usual one. */
  codexHome?: string;
  /** The folder for the turns this computer runs as a room's host, signed in apart from this person's own. Not used with `codexHome`. */
  hostHome?: string;
}

/** Whose sign-in a turn runs on: this person's own, or the one kept for hosting. */
type Who = 'own' | 'host';

/** How Codex says it is signed in, cut down to what the app uses: the kind of sign-in, never the key. */
export interface CodexStatus {
  status: 'key' | 'plan' | 'out' | 'unknown';
  /** A short name for the kind of sign-in, for the page: "api_key", "chatgpt" and so on. Null when signed out or not said. */
  method: string | null;
}

/**
 * Reads what `codex login status` printed, a line at a time, and keeps only which kind of sign-in it is. Codex prints
 * "API key configured - " followed by the start and end of the key, so nothing after the words that say what it is
 * is ever kept (codex-rs/cli/src/login.rs, run_login_status, at 0.174.0).
 */
export function readCodexStatus(line: string): CodexStatus | null {
  const said = line.trim();
  if (/^API key configured\b/i.test(said) || /^Logged in using an API key\b/i.test(said)) return { status: 'key', method: 'api_key' };
  if (/^Logged in using ChatGPT\b/i.test(said)) return { status: 'plan', method: 'chatgpt' };
  // A personal access token belongs to a ChatGPT account (AuthMode::has_chatgpt_account in codex-rs/protocol/src/auth.rs).
  if (/^Logged in using personal access token\b/i.test(said)) return { status: 'plan', method: 'personal_access_token' };
  if (/^Logged in using Amazon Bedrock\b/i.test(said)) return { status: 'unknown', method: 'bedrock' };
  if (/^Logged in using workload identity\b/i.test(said)) return { status: 'unknown', method: 'workload_identity' };
  if (/^Logged in using access token\b/i.test(said)) return { status: 'unknown', method: 'access_token' };
  if (/^Not logged in\b/i.test(said)) return { status: 'out', method: null };
  return null;
}

/** What pays for turns run on a sign-in of this kind. Only a key may run turns other people asked for. */
export const paidByCodex = (status: CodexStatus | null): PaidBy => (status?.status === 'key' ? 'key' : status?.status === 'plan' ? 'plan' : 'unknown');

/**
 * Asks Codex how it is signed in, in the environment given, which names the folder it keeps its sign-in in. Codex
 * answers on its error output. Each line is looked at for the words that say what kind of sign-in it is, and then
 * dropped. Null when Codex could not be started or said nothing the app knows.
 */
export function codexStatus(bin: string, env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<CodexStatus | null> {
  return new Promise((resolve) => {
    let found: CodexStatus | null = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(found);
    };
    const child = spawn(bin, ['login', 'status'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish();
    }, timeoutMs);
    for (const stream of [child.stdout!, child.stderr!]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        pending += chunk;
        for (let nl = pending.indexOf('\n'); nl >= 0; nl = pending.indexOf('\n')) {
          found ??= readCodexStatus(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
        }
        if (pending.length > 4096) pending = '';
      });
      stream.on('end', () => {
        found ??= readCodexStatus(pending);
        pending = '';
      });
    }
    child.on('error', finish);
    child.on('close', finish);
  });
}

/** Where Codex's installers put the program, for when its folder is not on PATH. */
export function codexLocations(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  if (platform === 'win32') {
    const places: string[] = [];
    // The standalone installer (scripts/install/install.ps1 in Codex's repository), then npm.
    if (env.LOCALAPPDATA) places.push(win32.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    if (env.APPDATA) places.push(win32.join(env.APPDATA, 'npm', 'codex.cmd'));
    return places;
  }
  // The standalone installer puts it in ~/.local/bin (scripts/install/install.sh); Homebrew in its own folders.
  return [posix.join(home, '.local', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex'];
}

/**
 * Codex's own features that act on the computer it runs on, or reach the person's own accounts and setup. Every one
 * of these that this Codex knows is switched off for every turn (an unknown name is an error to Codex, so only the
 * ones `codex features list` names are passed). What is left is its answer, the web search OpenAI runs on its own
 * side where the room allows it, and a JavaScript sandbox with no file system and no network that Codex uses to call
 * tools. Names from codex-rs/features at 0.174.0.
 */
const SWITCHED_OFF = [
  'shell_tool', // running commands on the computer
  'unified_exec', // the same, in a terminal Codex keeps open
  'shell_snapshot',
  'view_image', // opening pictures from the computer's disk
  'apps', // the person's connected ChatGPT apps
  'plugins',
  'remote_plugin',
  'hooks', // the person's own hooks, which run commands
  'memories', // the person's own memories
  'computer_use',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'image_generation',
  'tool_suggest',
  'goals',
  'workspace_dependencies',
  'skill_mcp_dependency_install',
  'multi_agent', // helpers, which are not built for these rooms
  'multi_agent_v2',
];
/** Without these switched off, a turn could reach the computer. A Codex that does not know them is refused. */
const MUST_SWITCH_OFF = ['shell_tool'];

/** Added to Codex's instructions in every room on OpenAI. */
const NO_FILES_PROMPT =
  ' This room has no files and no command line: you cannot read, write or run anything on the computer you run on, and must not try. ' +
  'Work from the conversation and the files people attach, which come with their messages.';

/**
 * A "$name" or "@name" in what people wrote is how Codex is told to load one of the skills or plugins installed on the
 * computer running the turn (codex-rs/skills/src/mentions.rs at 0.174.0). In a room that computer may be someone
 * else's, so the sign is kept from starting a name by a zero-width space after it. The words read the same.
 */
export const unmentionCodex = (text: string): string =>
  text.replace(/\$(?=[A-Za-z0-9_:-])/g, () => '$​').replace(/(^|[\s[(])@(?=[A-Za-z0-9_])/g, (_m, before: string) => `${before}@​`);

/** Failures where trying again in a fresh session would not help. */
type Category = 'auth' | 'limit' | 'model' | 'resume' | null;

class CodexFailure extends TurnError {
  constructor(
    message: string,
    readonly category: Category,
    readonly streamedAny: boolean,
  ) {
    super(message);
  }
}

/** What Codex said went wrong, with anything that looks like part of a key taken out. */
function cleaned(message: string): string {
  return message
    .replace(/\b(sk|rk|sess)-[A-Za-z0-9_*\-.]{3,}/g, '[a key]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

function categoryOf(message: string): Category {
  if (/\b401\b|unauthori[sz]ed|invalid_api_key|incorrect api key|not logged in|log ?in again|refresh token/i.test(message)) return 'auth';
  if (/\b429\b|quota|usage limit|rate limit|insufficient_quota|limit reached/i.test(message)) return 'limit';
  if (/model_not_found|model .{0,40}(does not exist|not found|not supported)/i.test(message)) return 'model';
  if (/no rollout found|thread\/resume/i.test(message)) return 'resume';
  return null;
}

interface Probe {
  found: boolean;
  bin: string;
  version: string | null;
  /** The features this Codex can be told to switch off. */
  features: string[];
  status: CodexStatus | null;
  problems: string[];
  /** The problems with the program itself, which no sign-in would mend. */
  installProblems: string[];
}

const NOT_FOUND =
  'Codex was not found on this computer. If it is installed, start again with --codex followed by the full path to the codex program. Otherwise install it ("npm install -g @openai/codex") and run "codex" once to sign in.';

/**
 * Runs a turn with the Codex that is installed and signed in on this computer. It starts the unmodified `codex` program
 * and never reads, stores or sends a credential: whatever Codex is signed in with, a ChatGPT plan or an API key, is
 * what pays for the turn, and the app reads only which of the two it is.
 */
export class CodexRunner implements TurnRunner {
  private probed: Promise<Probe> | null = null;
  readonly codexHostSignIn?: HostSignInControl;

  constructor(private opts: CodexRunnerOptions) {
    const folder = this.folderFor('host');
    if (folder) {
      this.codexHostSignIn = new CodexHostLogin({
        folder,
        apart: !opts.codexHome,
        codex: async () => {
          const p = await this.probe();
          return { bin: p.found ? p.bin : null, problem: p.installProblems[0] ?? null };
        },
        log: opts.log,
      });
    }
  }

  /** The folder Codex is given for one kind of turn, or null for the one it would use by itself. */
  private folderFor(who: Who): string | null {
    return this.opts.codexHome ?? (who === 'host' ? (this.opts.hostHome ?? null) : null);
  }

  /** Where Codex keeps its sign-in and sessions for one kind of turn: the folder it is given, or its usual one. */
  private homeFor(who: Who): string {
    return this.folderFor(who) ?? (process.env.CODEX_HOME ? process.env.CODEX_HOME : join(homedir(), '.codex'));
  }

  /** The environment Codex runs in for one kind of turn. Nothing is set for the whole app. */
  private envFor(who: Who): NodeJS.ProcessEnv {
    const folder = this.folderFor(who);
    const env: NodeJS.ProcessEnv = folder ? { ...process.env, CODEX_HOME: folder } : { ...process.env };
    // `codex exec` lets an API key in CODEX_API_KEY pay before any sign-in in its folder, while `codex login status`
    // does not look at it (codex-rs/login/src/auth/manager.rs, load_auth; codex-rs/cli/src/login.rs). A turn run as
    // the room's host must be paid by the sign-in kept for hosting, the one Settings shows, so the variable is left
    // out of its environment. Its value is never read.
    if (who === 'host') delete env.CODEX_API_KEY;
    return env;
  }

  async info(): Promise<RunnerInfo> {
    const p = await this.probe();
    const auth = !p.status ? 'sign-in not checked' : p.status.status === 'out' ? 'not signed in' : p.status.status === 'key' ? 'signed in with an API key' : p.status.status === 'plan' ? 'signed in with a ChatGPT plan' : 'signed in';
    return {
      kind: 'codex',
      paidBy: paidByCodex(p.status),
      ready: p.problems.length === 0,
      summary: p.found ? `Codex ${p.version ?? ''}, ${auth}`.replace('  ', ' ') : 'Codex not found',
      problems: p.problems,
      workspace: { ready: false, problems: [OPENAI_NO_REPOSITORY] },
      details: { program: p.found ? p.bin : null, version: p.version, loggedIn: p.status ? p.status.status !== 'out' : null, authMethod: p.status?.method ?? null },
    };
  }

  /** Asks Codex how it is signed in for hosting right now: in the folder kept for that. Only the kind of sign-in is read. */
  async paidBy(_provider?: Provider): Promise<PaidBy> {
    if (this.codexHostSignIn) {
      const now = await this.codexHostSignIn.check();
      return now.status === 'key' ? 'key' : now.status === 'plan' ? 'plan' : 'unknown';
    }
    const p = await this.probe();
    if (!p.found) return 'unknown';
    return paidByCodex(await codexStatus(p.bin, this.envFor('host')));
  }

  async runTurn(input: TurnInput, emit: TurnEmitter, signal: AbortSignal, steering?: Steering): Promise<TurnResult> {
    const p = await this.probe();
    if (!p.found || p.installProblems.length) throw new TurnError(p.installProblems[0] ?? 'Codex is not usable on this computer.');
    if (input.workspace) throw new TurnError(OPENAI_NO_REPOSITORY);
    // Codex is given the message once, when it starts. Words added while it works cannot reach it, and whoever sends
    // some is told why.
    if (steering) steering.take = () => OPENAI_NO_STEER;
    try {
      return await this.attempts(p, input, emit, signal);
    } finally {
      if (steering) steering.take = null;
    }
  }

  /** The turn, resumed from the room's session, and replayed into a fresh one if that cannot be done. */
  private async attempts(p: Probe, input: TurnInput, emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    const canResume = input.transcript !== null && input.sessionId !== null;
    try {
      return await this.attempt(p, input, canResume ? 'native' : 'fresh', emit, signal);
    } catch (err) {
      if (err instanceof CodexFailure && err.category === 'auth') throw new TurnError(this.authFailure(input.hosted === true));
      const replayable = canResume && err instanceof CodexFailure && !err.streamedAny && !signal.aborted && err.category !== 'limit' && err.category !== 'model' && !(err.category && NO_REPLAY.has(err.category));
      if (!replayable) throw err;
      this.opts.log?.(`resume failed (${(err as Error).message}); replaying history into a fresh Codex session`);
      const result = await this.attempt(p, input, 'replay', emit, signal);
      const replayed = `The shared session could not be resumed on ${input.speaker}'s computer, so the conversation was replayed into a fresh one. Reason: ${(err as Error).message}`;
      return { ...result, mode: 'replay', notice: result.notice ? `${replayed} ${result.notice}` : replayed };
    }
  }

  private authFailure(hosted: boolean): string {
    return hosted
      ? 'The computer that hosts this room could not sign in to OpenAI with the API key it uses for hosting. The key may be invalid, expired or out of credit. Whoever runs the host can sign in again: Settings, under "Where turns run", has the command.'
      : 'Codex could not sign in to OpenAI on this computer. Run "codex login" in a terminal and sign in, or check the API key it uses, then send again.';
  }

  private async attempt(p: Probe, input: TurnInput, kind: 'fresh' | 'native' | 'replay', emit: TurnEmitter, signal: AbortSignal): Promise<TurnResult> {
    const roomBase = join(this.opts.dataDir, 'rooms', input.roomId);
    const roomDir = join(roomBase, 'work');
    mkdirSync(roomDir, { recursive: true });
    // A turn run as the room's host runs on the sign-in kept for hosting, and its session is kept in that folder.
    const who: Who = input.hosted ? 'host' : 'own';
    const home = this.homeFor(who);
    // Codex's index of its sessions, kept apart for each turn and thrown away after it, so that Codex reads the room's
    // conversation from the rollout file and from nothing it remembers of an earlier turn on this computer.
    const stateRoot = join(roomBase, 'codex-state');
    for (const old of existsSync(stateRoot) ? readdirSync(stateRoot) : []) rmSync(join(stateRoot, old), { recursive: true, force: true, maxRetries: 2 });
    const state = join(stateRoot, randomUUID());
    mkdirSync(state, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...this.envFor(who), CODEX_SQLITE_HOME: state };
    // What pays is asked now, so that the tab can say whether the turn cost dollars or counted against a plan.
    const paying = codexStatus(p.bin, env).catch(() => null);

    const resume = kind === 'native';
    let restored: string | null = null;
    let restoredAt: string | null = null;
    if (resume) {
      const id = input.sessionId!;
      if (!isThreadId(id)) throw new CodexFailure("The room's session has an id that Codex would not have made.", 'resume', false);
      restored = toLocalRollout(input.transcript!, { roomDir, codexHome: home });
      const header = rolloutHeader(restored);
      if (!header || header.id !== id) throw new CodexFailure("The room's session is not one Codex can read.", 'resume', false);
      // Put the room's committed rollout where Codex looks for it, replacing any older copy on this computer.
      removeRollouts(join(home, 'sessions'), id);
      restoredAt = rolloutPath(home, header.timestamp, id);
      mkdirSync(dirname(restoredAt), { recursive: true });
      writeFileSync(restoredAt, restored);
    }

    const composed = input.summarize
      ? { text: freshRequest(input), images: [] as { file: string; name: string; mediaType: string }[] }
      : composePrompt(input.speaker, input.prompt, input.attachments ?? [], false, { setup: input.setup, chat: input.chat, tasks: input.tasks, ownChanges: input.ownChanges }, 'openai');
    // A session that is just beginning is told what came before: the turns it missed, or the note left for it.
    const words = unmentionCodex(kind === 'replay' || (kind === 'fresh' && input.carried) ? renderReplay(input, composed.text) : composed.text);
    // Pictures are copied into the room's folder first. Codex writes their path into the conversation, and the room's
    // folder is the path that is taken out before the session is shared.
    const pictures = join(roomDir, 'attached', randomUUID().slice(0, 8));
    const images = (composed.images ?? []).map((image, i) => {
      mkdirSync(pictures, { recursive: true });
      // Named for what it is, since the copy Codex is shown may be a smaller one of another kind than the original.
      const kind = /^image\/(png|jpeg|gif|webp)$/.exec(image.mediaType)?.[1] ?? 'png';
      const to = join(pictures, `${i + 1}-${safeFileName(image.name.slice(0, image.name.length - extname(image.name).length) || 'picture')}.${kind === 'jpeg' ? 'jpg' : kind}`);
      copyFileSync(image.file, to);
      return to;
    });

    const prompt = ROOM_SYSTEM_PROMPT + CONTEXT_SYSTEM_PROMPT + (input.web ? WEB_SYSTEM_PROMPT : '') + NO_FILES_PROMPT;
    const args = [
      'exec',
      '--json',
      // The room's folder is not a git repository, and Codex is told to run there anyway.
      '--skip-git-repo-check',
      // The person's own config.toml is not read: their MCP servers, profiles and providers stay theirs. Their rules neither.
      '--ignore-user-config',
      '--ignore-rules',
      // Nothing may be written, and nothing waits for an approval nobody can give.
      '--sandbox',
      'read-only',
      '-c',
      'approval_policy="never"',
      // Codex would tell the model which folder it is in, the shell and the time zone. None of that is the room's business.
      '-c',
      'include_environment_context=false',
      '-c',
      'include_permissions_instructions=false',
      // The skills installed on this computer are not offered, nor the ones that come with Codex.
      '-c',
      'skills.include_instructions=false',
      '-c',
      'skills.bundled.enabled=false',
      '-c',
      'agents.enabled=false',
      // Codex's web search runs on OpenAI's side. It is off unless the room allows it.
      '-c',
      `web_search="${input.web ? 'live' : 'disabled'}"`,
      '-c',
      `developer_instructions=${JSON.stringify(prompt.replace(/"/g, "'").replace(/\\/g, '/'))}`,
      '-c',
      `model_reasoning_effort="${input.effort}"`,
      ...SWITCHED_OFF.filter((name) => p.features.includes(name)).flatMap((name) => ['--disable', name]),
      '--model',
      input.model,
      ...images.map((file) => `--image=${file}`),
      ...(resume ? ['resume', input.sessionId!] : []),
      // The message is read from Codex's input, so it never stands on a command line.
      '-',
    ];
    const keep = this.opts.keepStream ? join(roomBase, 'last-turn-codex.jsonl') : null;
    const started = Date.now();
    let out: Streamed;
    try {
      out = await this.stream(p.bin, args, roomDir, env, words, emit, signal, keep);
    } finally {
      rmSync(pictures, { recursive: true, force: true });
    }
    const threadId = out.threadId ?? (resume ? input.sessionId! : null);
    if (!threadId || !isThreadId(threadId)) throw new TurnError('Codex replied, but did not say which conversation it was, so the turn could not be shared.');
    const file = restoredAt && existsSync(restoredAt) ? restoredAt : findRollout(join(home, 'sessions'), threadId);
    const written = file ? readFileSync(file, 'utf8') : null;
    if (written === null || written === restored) {
      throw new TurnError(`Codex replied, but its session file for ${threadId} was not found under ${join(home, 'sessions')}, so the turn could not be shared.`);
    }
    rmSync(state, { recursive: true, force: true, maxRetries: 2 });
    const transcript = toPortableRollout(written, { roomDir, codexHome: home });

    // What the turn used: each reply Codex recorded since the session was restored, each priced at its own model's
    // rates. A Codex that records no replies one by one is read from its running total instead.
    const added = restored && written.startsWith(restored) ? written.slice(restored.length) : restored ? null : written;
    const records = added === null ? [] : usageRecords(added);
    const fromTotals = records.length ? null : minusUsage(lastUsageTotal(written), restored ? lastUsageTotal(restored) : lastUsageTotal(''));
    const parts = records.length ? records : [{ model: input.model, usage: fromTotals! }];
    const sum = parts.reduce<CodexUsage>((a, r) => ({ input: a.input + r.usage.input, cached: a.cached + r.usage.cached, cacheWrite: a.cacheWrite + r.usage.cacheWrite, output: a.output + r.usage.output, reasoning: a.reasoning + r.usage.reasoning }), { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 });
    const plan = (await paying)?.status === 'plan';
    const priced = parts.map((r) => priceOf(r.model ?? input.model, r.usage) ?? priceOf(input.model, r.usage));
    const cost = plan || priced.some((x) => x === null) ? null : priced.reduce<number>((a, x) => a + (x ?? 0), 0);
    const usage: TurnUsage = {
      inputTokens: Math.max(0, sum.input - sum.cached - sum.cacheWrite),
      outputTokens: sum.output,
      cacheReadTokens: sum.cached,
      cacheWriteTokens: sum.cacheWrite,
      contextTokens: parts.at(-1)!.usage.input,
      costUsd: cost,
      durationMs: Date.now() - started,
      webSearches: out.webSearches,
      webFetches: out.webFetches,
      ...(plan ? { plan: true as const } : cost !== null ? { estimated: true as const } : {}),
    };
    const model = records.at(-1)?.model ?? input.model;
    return { text: out.text.trim(), transcript, sessionId: threadId, usage, model, mode: 'native' };
  }

  /** Starts Codex, gives it the message on its input, and reads its events a line at a time. */
  private stream(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, words: string, emit: TurnEmitter, signal: AbortSignal, keep: string | null): Promise<Streamed> {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      if (keep) {
        try {
          mkdirSync(dirname(keep), { recursive: true });
          writeFileSync(keep, '');
        } catch {
          keep = null;
        }
      }
      let threadId: string | null = null;
      let completed = false;
      let failure: string | null = null;
      let lastError: string | null = null;
      let text = '';
      let stderr = '';
      let buffer = '';
      let webSearches = 0;
      let webFetches = 0;
      /** Something reached the computer Codex runs on, which no room allows. The turn is ended over it. */
      let leaked: string | null = null;
      const startedItems = new Set<string>();
      const write = (piece: string) => {
        if (!piece) return;
        // Each message Codex writes is a paragraph of its own.
        const join = text && !text.endsWith('\n\n') ? (text.endsWith('\n') ? '\n' : '\n\n') : '';
        text += join + piece;
        emit.text(join + piece);
      };
      const leak = (what: string) => {
        if (leaked) return;
        leaked = what;
        killTree(child.pid);
      };
      const onItem = (item: Record<string, any>, done: boolean) => {
        const id = typeof item.id === 'string' ? `codex-${item.id}` : `codex-${randomUUID()}`;
        const begin = (label: string) => {
          if (startedItems.has(id)) return;
          startedItems.add(id);
          emit.activity(label, { id });
        };
        switch (item.type) {
          case 'agent_message':
            if (done && typeof item.text === 'string') write(item.text);
            return;
          case 'web_search': {
            const action = (item.action ?? {}) as Record<string, any>;
            const query = typeof item.query === 'string' && item.query ? item.query : typeof action.query === 'string' ? action.query : '';
            const where = typeof action.url === 'string' ? hostOf(action.url) : '';
            begin(action.type === 'open_page' ? (where ? `Reading ${where}` : 'Reading a web page') : action.type === 'find_in_page' ? (where ? `Looking through ${where}` : 'Looking through a web page') : query ? `Searching the web for "${query.slice(0, 120)}"` : 'Searching the web');
            if (!done) return;
            if (action.type === 'open_page' || action.type === 'find_in_page') webFetches += 1;
            else webSearches += 1;
            emit.done?.(id);
            return;
          }
          case 'mcp_tool_call': {
            begin(`Using ${String(item.tool ?? 'a tool')}${item.server ? ` from ${String(item.server)}` : ''}`);
            if (done) emit.done?.(id, item.status === 'failed' || !!item.error);
            return;
          }
          case 'command_execution':
            // Codex was told it has no command line. A command all the same is one too many.
            return leak('ran a command');
          case 'file_change':
            if (done && item.status === 'completed') return leak('changed files');
            begin('Trying to change a file');
            if (done) emit.done?.(id, true);
            return;
          default:
            return;
        }
      };
      const onLine = (line: string) => {
        if (!line.trim()) return;
        let o: Record<string, any>;
        try {
          o = JSON.parse(line);
        } catch {
          return;
        }
        if (keep) {
          try {
            appendFileSync(keep, `${line}\n`);
          } catch {
            keep = null;
          }
        }
        if (o.type === 'thread.started' && typeof o.thread_id === 'string') threadId = o.thread_id;
        else if (o.type === 'item.started' && o.item) onItem(o.item, false);
        else if (o.type === 'item.completed' && o.item) onItem(o.item, true);
        else if (o.type === 'turn.completed') completed = true;
        else if (o.type === 'turn.failed') failure = String(o.error?.message ?? 'Codex reported an error.');
        else if (o.type === 'error' && typeof o.message === 'string') lastError = o.message;
      };
      const abort = () => killTree(child.pid);
      signal.addEventListener('abort', abort, { once: true });
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        buffer += chunk;
        for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
          onLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
        }
      });
      child.stderr!.setEncoding('utf8');
      child.stderr!.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        signal.removeEventListener('abort', abort);
        reject(new TurnError(err.code === 'ENOENT' ? NOT_FOUND : `Could not start Codex: ${err.message}`));
      });
      child.on('close', (code) => {
        signal.removeEventListener('abort', abort);
        onLine(buffer);
        if (signal.aborted) return reject(new TurnError('Cancelled by the sender.'));
        if (leaked) {
          return reject(new TurnError(`Codex ${leaked} on the computer it runs on, which is never allowed in this room. The turn was stopped and nothing from it was shared.`));
        }
        if (!completed) {
          // Codex's own words, without anything that looks like part of a key, and only the last of what it printed.
          const said = failure ?? lastError ?? (stderr.trim().split('\n').filter((l) => !/^\s*(\d+:|Stack backtrace|at )/.test(l)).slice(0, 3).join(' ') || `Codex stopped without a reply (exit ${code}).`);
          const category = categoryOf(said);
          const message = category === 'limit' ? `Usage limit reached on this account. ${cleaned(said)}` : cleaned(said);
          return reject(new CodexFailure(message, category, text.length > 0));
        }
        resolve({ threadId, text, webSearches, webFetches });
      });
      child.stdin!.on('error', () => {});
      child.stdin!.end(words, 'utf8');
      if (signal.aborted) abort();
    });
  }

  /** Looks at the installed Codex once: version, what it can switch off, and how it is signed in for this person's own turns. */
  private probe(): Promise<Probe> {
    this.probed ??= (async () => {
      const env = this.envFor('own');
      const probe: Probe = { found: false, bin: this.opts.codexPath ?? 'codex', version: null, features: [], status: null, problems: [], installProblems: [] };
      const candidates = this.opts.codexPath ? [this.opts.codexPath] : ['codex', ...codexLocations()];
      let versionOutput = '';
      for (const bin of candidates) {
        if (isAbsolute(bin) && !existsSync(bin)) continue;
        const said = await capture(bin, ['--version'], 15_000, env);
        if (said.started && said.code === 0) {
          probe.bin = bin;
          versionOutput = said.stdout;
          probe.found = true;
          break;
        }
      }
      if (!probe.found) {
        probe.problems.push(NOT_FOUND);
        probe.installProblems = [...probe.problems];
        return probe;
      }
      // "codex-cli 0.174.0"
      probe.version = /(\d+\.\d+\.\d+[^\s]*)/.exec(versionOutput)?.[1] ?? null;
      const help = (await capture(probe.bin, ['exec', '--help'], 15_000, env)).stdout;
      const listed = (await capture(probe.bin, ['features', 'list'], 15_000, env)).stdout;
      probe.features = listed
        .split('\n')
        .map((line) => /^([a-z0-9_.]+)\s/.exec(line.trim())?.[1])
        .filter((name): name is string => !!name);
      const missing = ['--json', '--ignore-user-config', '--skip-git-repo-check', '--sandbox'].filter((flag) => !help.includes(flag));
      if (missing.length || MUST_SWITCH_OFF.some((name) => !probe.features.includes(name))) {
        probe.problems.push(`Codex ${probe.version ?? ''} is too old for shared rooms: it cannot be kept from your own setup and from running commands on this computer. Update it with "npm install -g @openai/codex", or "codex update".`.replace('  ', ' '));
      }
      probe.installProblems = [...probe.problems];
      probe.status = await codexStatus(probe.bin, env);
      if (probe.status?.status === 'out') {
        const folder = this.folderFor('own');
        probe.problems.push(
          folder
            ? `Codex is not signed in, in ${folder}, the folder this app gives it. Sign in there with CODEX_HOME set to that folder.`
            : 'Codex is not signed in on this computer. Run "codex login" in a terminal, sign in, then start this again.',
        );
      }
      return probe;
    })();
    return this.probed;
  }
}

interface Streamed {
  threadId: string | null;
  text: string;
  webSearches: number;
  webFetches: number;
}

function hostOf(address: string): string {
  try {
    return new URL(address).hostname;
  } catch {
    return '';
  }
}

/**
 * Where a restored rollout is put: under sessions/<year>/<month>/<day>, named rollout-<time>-<id>.jsonl, from the time
 * the thread began. Codex finds it by the id in the name (codex-rs/rollout/src/rollout_file_name.rs).
 */
export function rolloutPath(home: string, timestamp: string, id: string): string {
  const at = new Date(timestamp);
  const when = Number.isNaN(at.getTime()) ? new Date() : at;
  const two = (v: number) => String(v).padStart(2, '0');
  const [y, m, d] = [when.getUTCFullYear(), two(when.getUTCMonth() + 1), two(when.getUTCDate())];
  const name = `rollout-${y}-${m}-${d}T${two(when.getUTCHours())}-${two(when.getUTCMinutes())}-${two(when.getUTCSeconds())}-${id}.jsonl`;
  return join(home, 'sessions', String(y), m, d, name);
}

/** Every rollout file of one thread under a sessions folder: its name ends with the id, before any suffix Codex adds. */
function rolloutsOf(sessions: string, id: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.name.startsWith('rollout-') && entry.name.includes(id)) found.push(path);
    }
  };
  walk(sessions, 0);
  return found;
}

function removeRollouts(sessions: string, id: string): void {
  for (const path of rolloutsOf(sessions, id)) rmSync(path, { force: true });
}

/** The rollout Codex just wrote for a thread: the newest plain .jsonl file named for it. */
function findRollout(sessions: string, id: string): string | null {
  let newest: { path: string; mtime: number } | null = null;
  for (const path of rolloutsOf(sessions, id)) {
    if (!path.endsWith('.jsonl')) continue;
    const mtime = statSync(path).mtimeMs;
    if (!newest || mtime > newest.mtime) newest = { path, mtime };
  }
  return newest?.path ?? null;
}

/* ---------- signing in for hosting ---------- */

interface CodexHostLoginOptions {
  folder: string;
  apart: boolean;
  codex(): Promise<{ bin: string | null; problem: string | null }>;
  log?: (line: string) => void;
}

/**
 * The one command that signs Codex in with an API key in the folder kept for hosting. Codex takes a key only on its
 * input (`codex login --with-api-key`, codex-rs/cli/src/login.rs), and its browser sign-in always makes a ChatGPT plan
 * sign-in, whatever else it fetches (codex-rs/login/src/server.rs, persist_tokens_async). So there is nothing for the
 * page to start: the person runs this in a terminal where OPENAI_API_KEY holds the key, and the app never sees it.
 */
export function codexSignInCommand(folder: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `$k = $env:CODEX_HOME; $env:CODEX_HOME = '${folder.replace(/'/g, "''")}'; $env:OPENAI_API_KEY | codex login --with-api-key; $env:CODEX_HOME = $k`;
  return `printenv OPENAI_API_KEY | CODEX_HOME='${folder.replace(/'/g, `'\\''`)}' codex login --with-api-key`;
}

/**
 * How Codex is signed in for hosting, in the folder kept for that, and signing out of it. Signing in is done from a
 * terminal with the command above; the page shows it and asks Codex again when told to.
 */
export class CodexHostLogin implements HostSignInControl {
  state: HostSignIn;
  private listeners: ((state: HostSignIn) => void)[] = [];
  private asking: Promise<void> | null = null;

  constructor(private opts: CodexHostLoginOptions) {
    this.state = { status: 'checking', method: null, email: null, organization: null, problem: null, apart: opts.apart, signingIn: null, note: null, command: codexSignInCommand(opts.folder) };
  }

  onChange(listener: (state: HostSignIn) => void): void {
    this.listeners.push(listener);
  }

  private set(next: Partial<HostSignIn>): void {
    const before = JSON.stringify(this.state);
    this.state = { ...this.state, ...next };
    if (JSON.stringify(this.state) === before) return;
    for (const listener of this.listeners) listener(this.state);
  }

  private env(): NodeJS.ProcessEnv {
    return { ...process.env, CODEX_HOME: this.opts.folder };
  }

  async check(): Promise<HostSignIn> {
    this.asking ??= this.ask().finally(() => (this.asking = null));
    await this.asking;
    return this.state;
  }

  private async ask(): Promise<void> {
    const found = await this.opts.codex();
    if (!found.bin) return this.set({ status: 'unknown', method: null, problem: found.problem });
    // Codex wants its folder to be there. Made here, it is closed to the computer's other accounts.
    mkdirSync(this.opts.folder, { recursive: true, mode: 0o700 });
    const said = await codexStatus(found.bin, this.env());
    this.set({ status: said ? said.status : 'unknown', method: said?.method ?? null, problem: found.problem });
  }

  /** There is no sign-in to start from the page. The page shows the command instead, and asks again when told. */
  async start(): Promise<void> {
    this.set({ note: 'Codex signs in with a key only from a terminal. Run the command shown here, then press Check again.' });
  }

  cancel(): void {}

  async signOut(): Promise<void> {
    const found = await this.opts.codex();
    if (!found.bin) return this.set({ note: found.problem ?? 'Codex could not be started.' });
    this.set({ note: null });
    await capture(found.bin, ['logout'], 20_000, this.env());
    await this.check();
    if (this.state.status === 'out') this.opts.log?.('Signed Codex out of hosting.');
    else this.set({ note: 'Codex did not sign out of hosting. Try again.' });
  }

  close(): void {
    this.listeners = [];
  }
}
