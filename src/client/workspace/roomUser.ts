import spawn from 'cross-spawn';
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';

/*
  The room's own user, on a machine that has two: the host's app runs as one user, and Claude Code, with every
  command it runs, as another that has no sudo and can read none of the host's files (the room's seat, the host's
  environment, the app's data). A room's machine in the cloud is set up that way; see src/cloud/vmSetup.ts.

  The host reaches that user only through sudo, which lets it run one program as the room's user: a launcher that
  starts the program with an environment of its own and no way to gain privileges. The host reaches the room's files
  only that way too. Everything the room's user can change, a session file or a file Claude shares, is read and
  written with that user's permissions, so that a link the room puts in its place, to the host's seat say, reaches
  nothing the room could not reach already.
*/

/** The launcher sudo lets the host run as the room's user, as the machine's setup puts it there. */
export const ROOM_LAUNCHER = '/usr/local/libexec/co-op-mode/room';
/** Beside the launcher, readable by the room's user and root only: the room's way to the model, which the launcher gives Claude Code. */
export const ROOM_MODEL_ENV = '/usr/local/libexec/co-op-mode/room.env';

export interface RoomUserOptions {
  /** The room's user, by name. */
  name: string;
  /** Where the launcher is on this machine. */
  launcher: string;
  /** The PATH the room's programs get. */
  path: string;
  /** sudo, by default from PATH. */
  sudo?: string;
}

/** How a program is started as the room's user. */
export interface AsRoom {
  /** The folder it starts in, as the room's user names it. Its home folder when left out. */
  cwd?: string;
  /** Variables for it, beyond the room user's own HOME, USER and the like. Nothing else of this program's environment goes with it. */
  env?: Record<string, string | undefined>;
  /** With the room's way to the model, the proxy's address and the room's token. Only Claude Code is started with it. */
  model?: boolean;
}

export interface RoomRun extends AsRoom {
  input?: string | Buffer;
  /** A file of the host's to hand the program as its input, for what is too large to hold, such as a git bundle. */
  inputFile?: string;
  /** A file of the host's to write what the program prints to, in place of holding it. */
  outputFile?: string;
  timeoutMs?: number;
  /** Stop taking output past this many bytes; `truncated` then says so. */
  maxBytes?: number;
}

export interface RoomRunResult {
  /** The program's exit code, or null when it was stopped or could not start. */
  code: number | null;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
}

/** Writes its input to the file named, through a new file beside it, making the folder first. Run as the room's user. */
const WRITE = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1.new" && mv -f -- "$1.new" "$1"';

export class RoomUser {
  /** The room user's home folder, where the room's files are. Known once `ready` has been answered. */
  home = '';

  constructor(readonly opts: RoomUserOptions) {}

  get name(): string {
    return this.opts.name;
  }

  /**
   * The command that runs `argv` as the room's user. It is started from "/", because the room's folders are closed to
   * the host; the launcher moves into `cwd`. Only the variables given go with it, and PATH.
   */
  command(argv: string[], as: AsRoom = {}): { bin: string; args: string[] } {
    const vars = Object.entries({ PATH: this.opts.path, ...as.env })
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .map(([name, value]) => `${name}=${value}`);
    return {
      bin: this.opts.sudo ?? 'sudo',
      args: ['-n', '-u', this.opts.name, '--', this.opts.launcher, ...(as.model ? ['--model'] : []), ...(as.cwd ? ['--cwd', as.cwd] : []), ...vars, '--', ...argv],
    };
  }

  /** Starts `argv` as the room's user. Signals sent to the child reach the program: sudo passes them on. */
  spawn(argv: string[], as: AsRoom, stdio: StdioOptions, detached = false): ChildProcess {
    const { bin, args } = this.command(argv, as);
    // sudo starts the program with an environment of its own, so this one only has to let sudo itself be found and run.
    return spawn(bin, args, { cwd: '/', env: process.env, stdio, detached, windowsHide: true });
  }

  /** Runs `argv` as the room's user to its end. */
  run(argv: string[], opts: RoomRun = {}): Promise<RoomRunResult> {
    return new Promise((resolve) => {
      const limit = opts.maxBytes ?? (opts.outputFile ? Number.POSITIVE_INFINITY : 64 * 1024 * 1024);
      const out: Buffer[] = [];
      let size = 0;
      let truncated = false;
      let stderr = '';
      let settled = false;
      const child = this.spawn(argv, opts, ['pipe', 'pipe', 'pipe']);
      const file = opts.outputFile ? createWriteStream(opts.outputFile, { mode: 0o600 }) : null;
      const written = file ? new Promise<void>((done) => file.on('close', done).on('error', () => done())) : Promise.resolve();
      const finish = (code: number | null, extra = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        file?.end();
        void written.then(() => resolve({ code, stdout: Buffer.concat(out), stderr: stderr + extra, truncated }));
      };
      const timer = opts.timeoutMs
        ? setTimeout(() => {
            child.kill();
            finish(null, `\nTimed out after ${Math.round(opts.timeoutMs! / 1000)} seconds.`);
          }, opts.timeoutMs)
        : undefined;
      child.stdout!.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (size >= limit) {
          truncated = true;
          return;
        }
        const part = size + chunk.length > limit ? chunk.subarray(0, limit - size) : chunk;
        if (part.length < chunk.length) truncated = true;
        size += part.length;
        if (file) file.write(part);
        else out.push(part);
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
      });
      child.on('error', (err: NodeJS.ErrnoException) => finish(null, err.code === 'ENOENT' ? 'sudo was not found on this machine.' : err.message));
      child.on('close', (code) => finish(code));
      child.stdin!.on('error', () => {});
      if (opts.inputFile) {
        const from = createReadStream(opts.inputFile);
        from.on('error', (err) => {
          stderr += err.message;
          child.stdin!.end();
        });
        from.pipe(child.stdin!);
      } else child.stdin!.end(opts.input ?? '');
    });
  }

  /** Asks for the room user's home folder, which also shows that sudo and the launcher work. Throws with what went wrong. */
  async ready(): Promise<string> {
    const said = await this.run(['sh', '-c', 'printf "%s" "$HOME"'], { timeoutMs: 30_000 });
    const home = said.stdout.toString('utf8');
    if (said.code !== 0 || !home.startsWith('/')) {
      throw new Error(
        `This machine is set up for the room to run as its own user, ${this.opts.name}, but that user could not be reached through sudo and ${this.opts.launcher}: ` +
          `${said.stderr.trim().split('\n').slice(-2).join(' ') || `exit ${said.code}`}`,
      );
    }
    this.home = home;
    return home;
  }

  /** A file of the room's, as the room's user reads it. Null when it cannot be read, or is larger than `maxBytes`. */
  async read(path: string, maxBytes: number): Promise<Buffer | null> {
    const done = await this.run(['cat', '--', path], { maxBytes: maxBytes + 1, timeoutMs: 120_000 });
    return done.code === 0 && !done.truncated && done.stdout.length <= maxBytes ? done.stdout : null;
  }

  /** Writes a file of the room's, as the room's user, making its folder first. Throws when it cannot. */
  async write(path: string, data: string | Buffer): Promise<void> {
    const done = await this.run(['sh', '-c', WRITE, 'sh', path], { input: data, timeoutMs: 120_000 });
    if (done.code !== 0) throw new Error(`Could not write ${path} as ${this.opts.name}: ${done.stderr.trim() || `exit ${done.code}`}`);
  }

  /** Copies a file of the host's into the room's files, as the room's user. */
  async copyIn(from: string, to: string, timeoutMs = 600_000): Promise<RoomRunResult> {
    return this.run(['sh', '-c', WRITE, 'sh', to], { inputFile: from, timeoutMs });
  }

  /** Copies a file of the room's out to a file of the host's, as the room's user reads it. */
  async copyOut(from: string, to: string, opts: { maxBytes?: number; timeoutMs?: number } = {}): Promise<RoomRunResult> {
    return this.run(['cat', '--', from], { outputFile: to, maxBytes: opts.maxBytes, timeoutMs: opts.timeoutMs ?? 600_000 });
  }
}
