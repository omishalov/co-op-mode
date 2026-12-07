import spawn from 'cross-spawn';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { capture, direct, killTree, type Launch } from './process.ts';
import type { HostSignIn, HostSignInControl, PaidBy } from './types.ts';

/**
 * What pays, from the name Claude Code gives its sign-in in "claude auth status". An API key, a program that
 * hands one out, or a cloud provider's own account is billed to whoever owns it. A Claude plan, or a token
 * made from one, is a person's subscription. Anything else is not known, and is treated as not allowed.
 */
export function paidByMethod(loggedIn: boolean | null, method: string | null): PaidBy {
  if (loggedIn !== true) return 'unknown';
  // A sign-in with "claude auth login --console" reports api_key (with apiKeySource "/login managed key"), read from
  // Claude Code 2.1.337's own status code; so does a key given in ANTHROPIC_API_KEY.
  if (method === 'api_key' || method === 'api_key_helper' || method === 'third_party') return 'key';
  if (method === 'claude.ai' || method === 'oauth_token') return 'plan';
  return 'unknown';
}

/** What "claude auth status" said, cut down to what the app uses. Never a key or a token. */
export interface AuthStatus {
  loggedIn: boolean | null;
  method: string | null;
  email: string | null;
  organization: string | null;
  /** Where Claude Code keeps its sessions, when it said so. */
  projectsDir: string | null;
}

/** A short piece of text Claude Code said, kept only when it reads as a name, never as anything shaped like a key. */
function plain(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) return null;
  if (/sk-[a-z]/i.test(text) || /[A-Za-z0-9_\-+/=]{32,}/.test(text)) return null;
  return text;
}

/** The parts of Claude Code's answer the app reads. The rest is not looked at. */
export function readStatus(raw: Record<string, unknown>): AuthStatus {
  const first = (...names: string[]): unknown => names.map((name) => raw[name]).find((value) => typeof value === 'string');
  const email = plain(first('email', 'emailAddress', 'accountEmail'), 254);
  const projects = typeof raw.projectsDirectory === 'string' && raw.projectsDirectory ? raw.projectsDirectory : null;
  return {
    loggedIn: typeof raw.loggedIn === 'boolean' ? raw.loggedIn : null,
    method: plain(raw.authMethod, 40),
    email: email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null,
    organization: plain(first('orgName', 'organizationName', 'organization'), 120),
    projectsDir: projects,
  };
}

/**
 * Asks Claude Code how it is signed in, in the environment given, which names the folder it keeps its sign-in in.
 * Only the answer's few plain fields are read. Null when it gave no answer that could be read.
 */
export async function authStatus(bin: string, env: NodeJS.ProcessEnv, launch: Launch = direct): Promise<AuthStatus | null> {
  // "--json" asks for the form the app reads. A Claude Code that does not know it is asked without.
  for (const args of [['auth', 'status', '--json'], ['auth', 'status']]) {
    const said = await capture(bin, args, 10_000, env, launch);
    if (!said.started) return null;
    try {
      const parsed = JSON.parse(said.stdout) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return readStatus(parsed as Record<string, unknown>);
    } catch {
      /* not JSON: try the next way of asking */
    }
  }
  return null;
}

/** The sites a sign-in page may be on, for the page to link to it. Anything else is not shown. */
export const SIGN_IN_HOSTS = ['platform.claude.com', 'console.anthropic.com', 'claude.ai', 'claude.com'];

/**
 * The first web address in a line Claude Code printed while signing in. It is kept when it is an https page on one
 * of Anthropic's own sites, and refused when it is anywhere else. Null when the line has no address.
 */
export function signInLink(line: string): { link: string | null; refused: boolean } | null {
  const found = /\bhttps?:\/\/[^\s"'<>`]+/i.exec(line);
  if (!found) return null;
  try {
    const url = new URL(found[0]);
    const ours = url.protocol === 'https:' && SIGN_IN_HOSTS.includes(url.hostname) && !url.username && !url.password && url.port === '';
    return ours ? { link: url.href, refused: false } : { link: null, refused: true };
  } catch {
    return { link: null, refused: true };
  }
}

/** How a sign-in can end, besides by being signed in. */
type Ending = 'signed-in' | 'cancelled' | 'timeout' | 'failed' | 'not-started';

/** One sign-in under way: Claude Code's sign-in command, and the clocks watching it. */
interface Run {
  child: ChildProcess | null;
  timers: NodeJS.Timeout[];
  polling: boolean;
}

const SIGN_IN_LIMIT_MS = 10 * 60_000;
const POLL_MS = 2000;
/** How much of one stream's output is looked through for the sign-in page. Claude Code prints a few short lines. */
const READ_AT_MOST = 16_384;

const NOT_STARTED = 'Claude Code could not be started to sign in. Check that it is installed, then try again.';
const FAILED = 'Claude Code stopped before the sign-in was finished, so this computer is not signed in for hosting. Try again, or sign in from a terminal as the README says.';

const duration = (ms: number): string => {
  const [n, unit] = ms >= 60_000 ? [Math.round(ms / 60_000), 'minute'] : [Math.max(1, Math.round(ms / 1000)), 'second'];
  return n === 10 && unit === 'minute' ? 'ten minutes' : `${n} ${unit}${n === 1 ? '' : 's'}`;
};

export interface HostLoginOptions {
  /** The folder Claude Code is given for hosting. Signing in and out happens there and nowhere else. */
  folder: string;
  /** Whether the folder is for hosting alone, apart from the sign-in this person's own turns use. */
  apart: boolean;
  /** Finds Claude Code: the program, and why no turn could run with it (not found, too old), or null. */
  claude(): Promise<{ bin: string | null; problem: string | null }>;
  /** How long a sign-in may take before it is stopped. Ten minutes. */
  limitMs?: number;
  /** How often Claude Code is asked whether the sign-in has finished. Every two seconds. */
  pollMs?: number;
  log?: (line: string) => void;
}

/**
 * Signs this computer in and out for hosting, with Claude Code's own commands, in the folder kept for hosting.
 * Claude Code does the sign-in and keeps the key in that folder. This app starts "claude auth login --console",
 * reads what it prints only to find the address of its sign-in page, never writes to it, and asks
 * "claude auth status" until it says it is signed in. Nothing of the sign-in is logged, kept or sent.
 */
export class HostLogin implements HostSignInControl {
  state: HostSignIn;
  private listeners: ((state: HostSignIn) => void)[] = [];
  private run: Run | null = null;
  private asking: Promise<void> | null = null;
  private closed = false;

  constructor(private opts: HostLoginOptions) {
    this.state = { status: 'checking', method: null, email: null, organization: null, problem: null, apart: opts.apart, signingIn: null, note: null };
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

  /** The environment Claude Code runs in for hosting: this app's own, with the folder kept for hosting. */
  private env(): NodeJS.ProcessEnv {
    return { ...process.env, CLAUDE_CONFIG_DIR: this.opts.folder };
  }

  async check(): Promise<HostSignIn> {
    // Several asking at once share the one answer.
    this.asking ??= this.ask().finally(() => (this.asking = null));
    await this.asking;
    return this.state;
  }

  private async ask(): Promise<void> {
    const found = await this.opts.claude();
    if (!found.bin) return this.set({ status: 'unknown', method: null, email: null, organization: null, problem: found.problem });
    const said = await authStatus(found.bin, this.env());
    this.set({ ...signedIn(said), problem: found.problem });
  }

  async start(): Promise<void> {
    if (this.run || this.closed) return;
    const run: Run = { child: null, timers: [], polling: false };
    this.run = run;
    this.set({ signingIn: { since: Date.now(), link: null, refused: false }, note: null });
    const found = await this.opts.claude();
    if (this.run !== run) return;
    if (!found.bin) return this.end(run, 'not-started', found.problem);
    let child: ChildProcess;
    try {
      // Claude Code would make the folder itself. Made here, it is closed to the computer's other accounts.
      mkdirSync(this.opts.folder, { recursive: true, mode: 0o700 });
      // Its input is left open and nothing is ever written to it. The sign-in is finished in the browser, which
      // tells Claude Code by itself.
      child = spawn(found.bin, ['auth', 'login', '--console'], { env: this.env(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      return this.end(run, 'not-started');
    }
    run.child = child;
    child.stdin!.on('error', () => {});
    this.opts.log?.('Signing in for hosting. Claude Code is waiting for the sign-in to be finished in the browser.');
    // What Claude Code prints is looked through for one thing, the sign-in page, and is kept nowhere.
    let looking = true;
    for (const stream of [child.stdout!, child.stderr!]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        if (!looking) return;
        pending += chunk;
        for (let nl = pending.indexOf('\n'); nl >= 0 && looking; nl = pending.indexOf('\n')) {
          const page = signInLink(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          if (!page) continue;
          // An address on another site is not shown, and the page says so. One on Anthropic's own ends the looking.
          if (page.link) looking = false;
          if (this.run === run && this.state.signingIn) this.set({ signingIn: { ...this.state.signingIn, ...page } });
        }
        if (!looking || pending.length > READ_AT_MOST) pending = '';
      });
    }
    child.on('error', () => this.end(run, 'not-started'));
    child.on('close', () => void this.exited(run));
    run.timers.push(setTimeout(() => this.end(run, 'timeout'), this.opts.limitMs ?? SIGN_IN_LIMIT_MS));
    run.timers.push(setInterval(() => void this.poll(run), this.opts.pollMs ?? POLL_MS));
  }

  /** Asks Claude Code whether the sign-in has finished. When it has, the sign-in command is ended. */
  private async poll(run: Run): Promise<void> {
    if (this.run !== run || run.polling) return;
    run.polling = true;
    try {
      const found = await this.opts.claude();
      const said = found.bin ? await authStatus(found.bin, this.env()) : null;
      if (this.run !== run || said?.loggedIn !== true) return;
      this.set({ ...signedIn(said), problem: found.problem });
      this.end(run, 'signed-in');
    } finally {
      run.polling = false;
    }
  }

  /** Claude Code's sign-in command ended by itself: as it does once the browser has finished, or on an error. */
  private async exited(run: Run): Promise<void> {
    if (this.run !== run) return;
    run.child = null;
    await this.check();
    if (this.run !== run) return;
    this.end(run, this.state.status === 'out' || this.state.status === 'unknown' || this.state.status === 'checking' ? 'failed' : 'signed-in');
  }

  private end(run: Run, how: Ending, why?: string | null): void {
    if (this.run !== run) return;
    this.run = null;
    for (const timer of run.timers) clearTimeout(timer);
    const child = run.child;
    run.child = null;
    if (child && child.exitCode === null && child.signalCode === null) killTree(child.pid);
    // Its own words are never shown: they could hold the sign-in page's address, or more.
    const note =
      how === 'timeout'
        ? `The sign-in was not finished within ${duration(this.opts.limitMs ?? SIGN_IN_LIMIT_MS)}, so it was stopped. Press Sign in for hosting to try again.`
        : how === 'failed'
          ? FAILED
          : how === 'not-started'
            ? (why ?? NOT_STARTED)
            : null;
    this.set({ signingIn: null, note });
    this.opts.log?.(
      how === 'signed-in' ? 'Signed in for hosting.' : how === 'cancelled' ? 'The sign-in for hosting was cancelled.' : 'The sign-in for hosting ended without signing in.',
    );
    if (how !== 'signed-in' && !this.closed) void this.check();
  }

  cancel(): void {
    if (this.run) this.end(this.run, 'cancelled');
  }

  async signOut(): Promise<void> {
    if (this.run) this.end(this.run, 'cancelled');
    const found = await this.opts.claude();
    if (!found.bin) return this.set({ note: found.problem ?? NOT_STARTED });
    this.set({ note: null });
    await capture(found.bin, ['auth', 'logout'], 20_000, this.env());
    await this.check();
    if (this.state.status === 'out') this.opts.log?.('Signed out of hosting.');
    else this.set({ note: 'Claude Code did not sign out of hosting. Try again.' });
  }

  close(): void {
    this.closed = true;
    if (this.run) this.end(this.run, 'cancelled');
    this.listeners = [];
  }
}

/** The sign-in as the page shows it, from what Claude Code said. */
function signedIn(said: AuthStatus | null): Pick<HostSignIn, 'status' | 'method' | 'email' | 'organization'> {
  if (!said || said.loggedIn === null) return { status: 'unknown', method: null, email: null, organization: null };
  if (!said.loggedIn) return { status: 'out', method: null, email: null, organization: null };
  const paid = paidByMethod(true, said.method);
  return { status: paid === 'key' ? 'key' : paid === 'plan' ? 'plan' : 'unknown', method: said.method, email: said.email, organization: said.organization };
}
