import spawn from 'cross-spawn';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { OLD_ENV_PREFIX } from '../../compat.ts';
import { Docker, run, type RunOptions, type RunResult, type Streamed } from './docker.ts';
import { PREVIEW_PORT } from './helpers.ts';
import type { RoomUser } from './roomUser.ts';

export interface MachineOptions {
  /** Where the helper programs go. By default .co-op-mode/bin in the home folder of whoever runs this. */
  binDir?: string;
  /**
   * The room's own user, on a machine set up with two: every command the room's files see is run as that user, and
   * the room's files are reached only as that user. Without it, commands run as this program's own user.
   */
  room?: RoomUser | null;
}

/**
 * The room's machine as its "container", for a host whose whole computer is the room's: a VM in the cloud that runs
 * nothing but this one room. The room's files are in /workspace on the machine itself and commands run there directly,
 * with no Docker. The machine is the sandbox, so there is no container around it and no network block in it.
 *
 * It answers the few docker commands RoomWorkspace and the room's tools use, so that everything else about a room
 * with a repository works as it does in a container: git hands commits in and out as bundles, one commit per turn.
 * A computer that is anybody's own keeps using Docker; this is only for `co-op-mode host --machine`.
 *
 * `root` is where /workspace, /uploads and the like are: "/" on the room's machine. Tests give it a folder of their
 * own, and paths the room's commands are given are then moved under it. A command's own text is not rewritten, so
 * a test can only use the paths it is given.
 *
 * On a machine set up with two users (`room`), the host's app runs as one and this runs everything the room's files
 * see as the other, through the launcher sudo allows: git in /workspace, the room's commands, the preview, and the
 * copies in and out. Git in a folder the room can change runs the room's hooks and settings, so it is never run there
 * as the host. The room's user has its own home, where the helper programs go.
 */
export class Machine extends Docker {
  /** Where the helper programs go that a container keeps in /usr/local/bin, which an ordinary user cannot write to. */
  readonly binDir: string;
  /** The room's own user, when the machine has one. */
  readonly room: RoomUser | null;
  /** Whether "the container" is up: the room's files are there and its commands may run. */
  private up = false;
  /**
   * Whether "the container" was removed, as when the room moved to another repository: it is missing, as a removed
   * container is, until it is made again, although the machine's /workspace is still there to be cleared and used.
   */
  private removed = false;
  /** Programs started in the background, such as the preview, by their process group. Stopping ends them. */
  private background = new Set<number>();

  constructor(
    readonly root = '/',
    opts: MachineOptions = {},
  ) {
    super('machine');
    this.room = opts.room ?? null;
    this.binDir = opts.binDir ?? join(root === '/' ? homedir() : root, '.co-op-mode', 'bin');
  }

  /** How the room's tool server is told to work on this machine. It runs as the room's user, with the same helpers. */
  override serverArgs(): string[] {
    return ['--machine-root', this.root, '--machine-bin', this.binDir];
  }

  /** A path as the room's commands name it, on this machine. */
  place(path: string): string {
    if (path === '/usr/local/bin' || path.startsWith('/usr/local/bin/')) return join(this.binDir, path.slice('/usr/local/bin'.length));
    if (this.root === '/') return path;
    for (const prefix of ['/workspace', '/uploads']) {
      if (path === prefix || path.startsWith(`${prefix}/`)) return join(this.root, path);
    }
    return path;
  }

  /**
   * The environment the room's commands run in: this program's own, without anything that belongs to the host. In
   * the cloud that holds the room's token for the model proxy, which a command has no use for. As the room's user,
   * nothing of this program's environment goes with them: only the helpers' folder on PATH, and `more`.
   */
  private env(more: Record<string, string> = {}): NodeJS.ProcessEnv {
    if (this.room) return { PATH: [this.binDir, this.room.opts.path].filter(Boolean).join(delimiter), ...more };
    const env: NodeJS.ProcessEnv = {};
    const hosts = ['ANTHROPIC_', 'CLAUDE_', 'CO_OP_MODE_', OLD_ENV_PREFIX, 'OPENAI_', 'CODEX_', 'BOAT_', 'ASCII_'];
    for (const [name, value] of Object.entries(process.env)) {
      if (hosts.some((prefix) => name.toUpperCase().startsWith(prefix))) continue;
      env[name] = value;
    }
    env.PATH = [this.binDir, process.env.PATH ?? ''].filter(Boolean).join(delimiter);
    return { ...env, ...more };
  }

  override async status(): Promise<{ ok: true; version: string } | { ok: false; problem: string }> {
    return { ok: true, version: 'this machine' };
  }

  override async containerState(): Promise<'running' | 'stopped' | 'missing'> {
    if (this.removed || !existsSync(this.place('/workspace'))) return 'missing';
    return this.up ? 'running' : 'stopped';
  }

  override async hasImage(): Promise<boolean> {
    return true;
  }

  override exec(_container: string, argv: string[], opts: RunOptions = {}): Promise<RunResult> {
    return this.run(argv, { ...opts, cwd: this.place('/workspace') });
  }

  override execStream(_container: string, argv: string[], onData: (chunk: Buffer) => void, env: Record<string, string> = {}): Streamed {
    const [bin, ...args] = this.mapped(argv);
    const child = this.room
      ? this.room.spawn([bin!, ...args], { cwd: this.place('/workspace'), env: this.env(env) }, ['ignore', 'pipe', 'pipe'])
      : spawn(bin!, args, { cwd: this.place('/workspace'), env: this.env(env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    const done = new Promise<number | null>((resolve) => {
      child.on('error', () => resolve(null));
      child.on('close', (code) => resolve(code));
    });
    return { done, kill: () => void child.kill() };
  }

  /** The docker commands RoomWorkspace gives, done on this machine. Anything else is refused, so that nothing is done by accident. */
  override async cli(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', truncated: false });
    const no = (stderr: string): RunResult => ({ code: 1, stdout: '', stderr, truncated: false });
    const [command, ...rest] = args;
    switch (command) {
      case 'version':
        return ok('this machine\n');
      case 'pull':
      case 'build':
        return ok();
      case 'image':
        return ok('this machine\n');
      case 'container':
        // container inspect --format {{.State.Running}} <name>
        return (await this.containerState()) === 'missing' ? no('No such container') : ok(`${this.up}\n`);
      case 'inspect':
        // The preview's port is the machine's own.
        return (await this.containerState()) === 'missing' ? no('No such container') : ok(`{"${PREVIEW_PORT}/tcp":[{"HostIp":"127.0.0.1","HostPort":"${PREVIEW_PORT}"}]}\n`);
      case 'port':
        return ok(`127.0.0.1:${PREVIEW_PORT}\n`);
      case 'ps':
        return ok();
      case 'run':
      case 'start': {
        if (this.room) {
          // The machine's setup made /workspace and /uploads the room user's own. The helpers go in that user's home.
          if (!existsSync(this.place('/workspace')) || !existsSync(this.place('/uploads'))) return no(`This machine has no /workspace and /uploads for ${this.room.name}: its setup did not finish.`);
          const made = await this.room.run(['mkdir', '-p', '--', this.binDir], { timeoutMs: 30_000 });
          if (made.code !== 0) return no(made.stderr || `Could not make ${this.binDir}.`);
        } else {
          if (command === 'run') {
            mkdirSync(this.place('/workspace'), { recursive: true });
            mkdirSync(this.place('/uploads'), { recursive: true });
          }
          mkdirSync(this.binDir, { recursive: true });
        }
        this.up = true;
        this.removed = false;
        return ok(command === 'run' ? 'this machine\n' : '');
      }
      case 'stop':
        this.endBackground();
        this.up = false;
        return ok();
      case 'rm':
        // The room's files stay, as a container's stay in its volume. It is missing until it is made again.
        this.endBackground();
        this.up = false;
        this.removed = true;
        return ok();
      case 'volume': {
        // volume rm -f <name>: the files the room worked on before, in another repository, are cleared.
        if (rest[0] !== 'rm') return no(`docker volume ${rest[0]} is not done on this machine.`);
        if (this.room) {
          const clear = 'for d in "$@"; do [ -d "$d" ] && find "$d" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; done; true';
          const cleared = await this.room.run(['sh', '-c', clear, 'sh', this.place('/workspace'), this.place('/uploads')], { timeoutMs: 120_000 });
          return cleared.code === 0 ? ok() : no(cleared.stderr || 'Could not clear the files.');
        }
        for (const place of ['/workspace', '/uploads']) {
          const dir = this.place(place);
          if (!existsSync(dir)) continue;
          for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
        }
        return ok();
      }
      case 'cp': {
        const paths = rest.filter((a) => a !== '-L');
        const inside = paths.map((p) => /^[^/:]+:(?=\/)/.test(p));
        const [from, to] = paths.map((p) => this.place(p.replace(/^[^/:]+:(?=\/)/, '')));
        if (!from || !to) return no('docker cp needs two paths.');
        if (this.room) {
          // Into the room's files or out of them, always as the room's user: what it reads there, it could read anyway.
          let copied;
          if (inside[0] && !inside[1]) {
            mkdirSync(dirname(to), { recursive: true });
            copied = await this.room.copyOut(from, to, { timeoutMs: opts.timeoutMs });
          } else if (!inside[0] && inside[1]) {
            copied = await this.room.copyIn(from, to, opts.timeoutMs);
          } else return no('docker cp copies between this computer and the container.');
          if (copied.code === 0) return ok();
          if (inside[0]) rmSync(to, { force: true });
          return no(copied.stderr.trim() || `Could not copy ${from}.`);
        }
        try {
          if (!existsSync(from) || !statSync(from).isFile()) return no(`Could not find the file ${from}`);
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(from, to);
          return ok();
        } catch (err) {
          return no((err as Error).message);
        }
      }
      case 'exec': {
        // exec [-i] [-d] [-w dir] [-e NAME=value]... <container> <argv...>
        let detached = false;
        let cwd = '/workspace';
        const env: Record<string, string> = {};
        let i = 0;
        for (; i < rest.length; i++) {
          const flag = rest[i]!;
          if (flag === '-i') continue;
          if (flag === '-d') detached = true;
          else if (flag === '-w') cwd = rest[++i] ?? cwd;
          else if (flag === '-e') {
            const [name, ...value] = (rest[++i] ?? '').split('=');
            if (name) env[name] = value.join('=');
          } else break;
        }
        const argv = rest.slice(i + 1);
        if (!argv.length) return no('Nothing to run.');
        if (!detached) return this.run(argv, { ...opts, cwd: this.place(cwd), env: this.env(env) });
        const [bin, ...more] = this.mapped(argv);
        // As the room's user, the process group is sudo's, which passes a signal on to the program it started.
        const child = this.room
          ? this.room.spawn([bin!, ...more], { cwd: this.place(cwd), env: this.env(env) }, 'ignore', true)
          : spawn(bin!, more, { cwd: this.place(cwd), env: this.env(env), stdio: 'ignore', detached: true, windowsHide: true });
        child.on('error', () => {});
        if (child.pid) this.background.add(child.pid);
        child.on('exit', () => child.pid && this.background.delete(child.pid));
        child.unref();
        return ok();
      }
      default:
        return no(`docker ${command} is not done on this machine.`);
    }
  }

  private mapped(argv: string[]): string[] {
    return argv.map((a) => (a.startsWith('/') ? this.place(a) : a));
  }

  private async run(argv: string[], opts: RunOptions): Promise<RunResult> {
    const [bin, ...args] = this.mapped(argv);
    if (this.room) {
      const env = Object.fromEntries(Object.entries(opts.env ?? this.env()).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
      const done = await this.room.run([bin!, ...args], { cwd: opts.cwd, env, input: opts.input, timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes ?? 8 * 1024 * 1024 });
      return { code: done.code, stdout: this.unplace(done.stdout.toString('utf8')), stderr: this.unplace(done.stderr), truncated: done.truncated };
    }
    const done = await run(bin!, args, { ...opts, env: opts.env ?? this.env() });
    return { ...done, stdout: this.unplace(done.stdout), stderr: this.unplace(done.stderr) };
  }

  /** A command's output, with paths under `root` said as the room's commands name them. Nothing changes where root is "/". */
  private unplace(text: string): string {
    if (this.root === '/') return text;
    let said = text;
    for (const prefix of ['/workspace', '/uploads']) said = said.split(join(this.root, prefix)).join(prefix);
    return said;
  }

  /** Ends what was started in the background, and what that started. */
  private endBackground(): void {
    for (const pid of this.background) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* already gone */
        }
      }
    }
    this.background.clear();
  }
}
