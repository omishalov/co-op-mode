import spawn from 'cross-spawn';
import { TurnError } from '../runners/types.ts';

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** True when the output was cut because it passed the size limit. */
  truncated: boolean;
}

export interface RunOptions {
  input?: string;
  timeoutMs?: number;
  /** Stop collecting output past this many bytes. */
  maxBytes?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs a program with its arguments as a plain list. Nothing here ever goes through a shell on this
 * computer, so text that came from the model or from another person in the room cannot become a
 * command on the host.
 */
export function run(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const limit = opts.maxBytes ?? 8 * 1024 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let settled = false;
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const finish = (code: number | null, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') + extra, truncated });
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill();
          finish(null, `\nTimed out after ${Math.round(opts.timeoutMs! / 1000)} seconds.`);
        }, opts.timeoutMs)
      : undefined;
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      if (size >= limit) {
        truncated = true;
        return;
      }
      const room = limit - size;
      into.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      if (chunk.length > room) truncated = true;
      size += Math.min(chunk.length, room);
    };
    child.stdout!.on('data', collect(out));
    child.stderr!.on('data', collect(err));
    child.on('error', (e: NodeJS.ErrnoException) => finish(null, e.code === 'ENOENT' ? `${bin} was not found on this computer.` : e.message));
    child.on('close', (code) => finish(code));
    child.stdin!.on('error', () => {});
    child.stdin!.end(opts.input ?? '');
  });
}

export interface Streamed {
  /** Settles when the program ends, with its exit code, or null if it could not be run or was killed. */
  done: Promise<number | null>;
  /** Ends the program on this computer. What it started elsewhere, such as inside a container, is not reached by this. */
  kill(): void;
}

/** Runs a program and hands over what it prints as it arrives, standard output and standard error together. */
export function stream(bin: string, args: string[], onData: (chunk: Buffer) => void, opts: { env?: NodeJS.ProcessEnv } = {}): Streamed {
  const child = spawn(bin, args, { env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  const done = new Promise<number | null>((resolve) => {
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
  return { done, kill: () => void child.kill() };
}

/** A failed step whose message is fit to show to the room. */
export class WorkspaceError extends TurnError {}

/** The few docker commands the workspace needs. */
export class Docker {
  constructor(readonly bin = 'docker') {}

  cli(args: string[], opts?: RunOptions): Promise<RunResult> {
    return run(this.bin, args, opts);
  }

  /** How the room's tool server, which Claude Code starts, is told to reach the same engine. */
  serverArgs(): string[] {
    return this.bin === 'docker' ? [] : ['--docker', this.bin];
  }

  /** Runs docker and returns its output, or throws with docker's own complaint. */
  async must(args: string[], what: string, opts?: RunOptions): Promise<string> {
    const result = await this.cli(args, opts);
    if (result.code !== 0) throw new WorkspaceError(`${what} failed. ${lastLines(result.stderr || result.stdout)}`);
    return result.stdout;
  }

  /** Whether the Docker engine is installed and running. */
  async status(): Promise<{ ok: true; version: string } | { ok: false; problem: string }> {
    const result = await this.cli(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 20_000 });
    if (result.code === 0 && result.stdout.trim()) return { ok: true, version: result.stdout.trim() };
    if (/was not found on this computer/.test(result.stderr)) {
      return { ok: false, problem: 'Docker is not installed. Install Docker Desktop, start it, then start this again.' };
    }
    return { ok: false, problem: 'Docker is installed but not running. Start Docker Desktop, then start this again.' };
  }

  async containerState(name: string): Promise<'running' | 'stopped' | 'missing'> {
    const result = await this.cli(['container', 'inspect', '--format', '{{.State.Running}}', name], { timeoutMs: 20_000 });
    if (result.code !== 0) return 'missing';
    return result.stdout.trim() === 'true' ? 'running' : 'stopped';
  }

  async hasImage(image: string): Promise<boolean> {
    return (await this.cli(['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 20_000 })).code === 0;
  }

  /** Runs a program inside a container, in the workspace folder, and hands over its output as it arrives. */
  execStream(container: string, argv: string[], onData: (chunk: Buffer) => void, env: Record<string, string> = {}): Streamed {
    const vars = Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
    return stream(this.bin, ['exec', '-w', '/workspace', ...vars, container, ...argv], onData);
  }

  /** Runs a program inside a container, in the workspace folder. Arguments are passed as they are. */
  exec(container: string, argv: string[], opts: RunOptions = {}): Promise<RunResult> {
    return this.cli(['exec', '-i', '-w', '/workspace', container, ...argv], opts);
  }
}

export function lastLines(text: string, count = 3): string {
  return text.trim().split('\n').slice(-count).join(' ').trim();
}
