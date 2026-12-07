import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { OLD_CONTAINER_LABEL, OLD_PREVIEW_FILE } from '../../compat.ts';
import { MOVED_FROM_FILE } from '../../move.ts';
import { appRepository, githubFullName, roomBranch, sameWorkspace, type WorkspaceSettings } from '../../protocol.ts';
import { proxyAddressFits, type GitRoute, type GitRouter } from './gitAccess.ts';
import { commitChanges, type CommitChanges } from './changes.ts';
import { Docker, WorkspaceError, lastLines, run, type RunResult } from './docker.ts';
import { PREVIEW_FILE, PREVIEW_PORT, SERVE_SCRIPT, SHOT_SCRIPT } from './helpers.ts';
import { ShellText } from './shellText.ts';

export interface WorkspaceOptions {
  roomId: string;
  /** The room's branch as the relay recorded it. Checked by roomBranch(); without one, the room keeps the old name. */
  branch?: string;
  dataDir: string;
  settings: WorkspaceSettings;
  docker: Docker;
  gitBin?: string;
  /** Stop the container from reaching private network addresses. On unless the person opted out. */
  blockLocalNetwork: boolean;
  /** Image with iptables in it, used once per container start to install the block. Built if missing. */
  guardImage?: string;
  /**
   * Whether the room has changed repository since it was made. A copy on this computer that carries no note
   * of which repository it holds is then not trusted to be the right one.
   */
  moved?: boolean;
  /**
   * How git reaches a repository that goes through the Co-op Mode GitHub App: asked each time git needs the network, so
   * that it is always a fresh pass. Without one, such a room cannot fetch or push from this computer.
   */
  router?: () => GitRouter | null;
}

export interface FinishedTurn {
  /** The commit the files are at now, or null when the repository is still empty. */
  rev: string | null;
  /** Whether this turn put a new commit on the room's branch. When false, the room's record must not change. */
  pushed: boolean;
  filesChanged: number;
  notice?: string;
  /** Puts the room's branch back where it was, for when the relay does not accept the turn. */
  undo: () => Promise<void>;
}

const GUARD_IMAGE = 'co-op-mode-netguard:1';
/** The label on each room's container, with the room's id. "clean" finds this app's containers by it. */
const CONTAINER_LABEL = 'co-op-mode.room';
/** True in an image that comes with Playwright's browsers: Microsoft's keeps them in /ms-playwright and says so in this variable. */
const HAS_BROWSERS = '{ [ -d /ms-playwright ] || [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; }';
const GUARD_DOCKERFILE = 'FROM alpine:3.20\nRUN apk add --no-cache iptables ip6tables\n';
const PRIVATE_NETWORKS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'];

/**
 * Rules for the container's own network, installed from a short-lived helper container that shares it.
 * Name lookups stay allowed; everything else addressed to a private range is refused. The room's
 * container has no permission to change these rules.
 */
const GUARD_SCRIPT = `set -e
iptables -N MP_GUARD 2>/dev/null || iptables -F MP_GUARD
# Answers on a connection that someone else opened may go back: that is the person's own browser looking
# at the preview. The container still cannot open a connection to a private address itself.
iptables -A MP_GUARD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN 2>/dev/null || iptables -A MP_GUARD -m state --state ESTABLISHED,RELATED -j RETURN 2>/dev/null || true
for ns in $(awk '/^nameserver/{print $2}' /etc/resolv.conf); do
  case "$ns" in *:*) ;; *)
    iptables -A MP_GUARD -p udp -d "$ns" --dport 53 -j RETURN
    iptables -A MP_GUARD -p tcp -d "$ns" --dport 53 -j RETURN ;;
  esac
done
for net in ${PRIVATE_NETWORKS.join(' ')}; do
  iptables -A MP_GUARD -p tcp -d "$net" -j REJECT --reject-with tcp-reset
  iptables -A MP_GUARD -d "$net" -j REJECT
done
iptables -C OUTPUT -j MP_GUARD 2>/dev/null || iptables -I OUTPUT -j MP_GUARD
(ip6tables -N MP_GUARD 2>/dev/null || ip6tables -F MP_GUARD
 for net in fc00::/7 fe80::/10; do ip6tables -A MP_GUARD -d "$net" -j REJECT; done
 ip6tables -C OUTPUT -j MP_GUARD 2>/dev/null || ip6tables -I OUTPUT -j MP_GUARD) 2>/dev/null || true
iptables -S MP_GUARD | grep -c REJECT`;

/** Commits a person pushed to the room's branch themselves, found there and ready to become part of the room. */
export interface PickedUp {
  /** The commit the branch is at, which the room's files move to. */
  rev: string;
  filesChanged: number;
  /** Newest first, at most fifty. */
  commits: { rev: string; author: string; subject: string }[];
  /** The files that differ, at most thirty of them by name. */
  files: string[];
}

/** A command the person started themselves in the container, from the Terminal tool. */
/** What bringing the base branch into the room's branch came to. */
export interface CaughtUp {
  rev: string;
  filesChanged: number;
  /** The branch that was merged in, by name. */
  base: string;
  /** The commits it brought, newest first, up to thirty of them. */
  commits: { rev: string; author: string; subject: string }[];
  /** How many commits it brought in all. */
  total: number;
  files: string[];
}

export interface ShellRun {
  /** Settles when the command ends. `code` is its exit code, or null when it did not end by itself. */
  done: Promise<{ code: number | null; note?: string }>;
  stop(): void;
}

/** How long one of the person's own commands may run, and how much it may print, before it is stopped. */
export const SHELL_LIMITS = { seconds: 30 * 60, chars: 2_000_000 };

/** A file someone attached to a message: where it goes in the container, and where it is on this computer. */
export interface Upload {
  path: string;
  file: string;
}

/**
 * Tells apart two copies of this app that share one Docker engine but keep their data in different folders.
 * A folder that was moved from where an older install kept it says where that was, so its rooms keep their containers.
 */
function seatOf(dataDir: string): string {
  let folder = resolve(dataDir);
  try {
    const was = readFileSync(join(folder, MOVED_FROM_FILE), 'utf8').trim();
    if (was) folder = was;
  } catch {
    // Not moved: the folder is where it always was.
  }
  return createHash('sha256').update(folder).digest('hex').slice(0, 6);
}

/**
 * One room's files on this computer.
 *
 * The files live in a Docker volume and are only ever touched from inside the room's container.
 * Git on the host talks to the shared repository with the person's own git sign-in, and commits
 * cross between host and container as bundle files. So the container never holds a credential,
 * and the host never runs git inside a folder the container could have tampered with.
 */
export class RoomWorkspace {
  readonly container: string;
  private readonly volume: string;
  private readonly roomDir: string;
  private readonly bare: string;
  private branch: string;
  private readonly git: string;
  private guarded = false;
  private last: Promise<unknown> = Promise.resolve();
  /** Whether this container has been given the helper programs since the app started. */
  private equipped = false;
  /** Where Playwright is installed in the container, when its image has a browser. Known after the container is up. */
  browser: string | null = null;
  /** The command the running preview was started with, or null when none is running. */
  private previewCommand: string | null = null;
  /** Where this room's branch is on the shared repository, as far as the room knows. Null before its first commit. */
  private branchTip: string | null = null;
  /**
   * A commit this computer pushed to the room's branch and could not take back, because the git proxy lets nobody delete
   * the room's branch: the first commit of a turn the relay did not accept. The next push replaces it without saying so.
   */
  private leftover: string | null = null;

  constructor(private opts: WorkspaceOptions) {
    // Two seats on one computer share a Docker engine, so the name carries which seat it belongs to.
    this.container = `mp-${opts.roomId}-${seatOf(opts.dataDir)}`;
    this.volume = `${this.container}-files`;
    this.roomDir = join(opts.dataDir, 'rooms', opts.roomId);
    this.bare = join(this.roomDir, 'repo.git');
    this.branch = roomBranch({ id: opts.roomId, branch: opts.branch });
    this.git = opts.gitBin ?? 'git';
  }

  /**
   * Points this at the repository the room works in now. Nothing on this computer is touched yet: what it
   * holds for the room is put right the next time the container is used.
   */
  /** Takes the room's branch as the relay recorded it, for a workspace made before the room's name for it was known. */
  useBranch(recorded: string): void {
    this.branch = roomBranch({ id: this.opts.roomId, branch: recorded });
  }

  retarget(settings: WorkspaceSettings, moved: boolean): void {
    if (moved) this.opts.moved = true;
    const same = sameWorkspace(this.opts.settings, settings);
    // The same files reached another way, through the GitHub App or with everyone's own access, move nothing here.
    this.opts.settings = settings;
    if (same) return;
    this.branchTip = null;
  }

  /** Brings the container up with the files at `rev`. Returns the commit they are at, or null for an empty repository. */
  prepare(rev: string | null, say: (activity: string) => void, uploads: Upload[] = [], withBase = false): Promise<string | null> {
    return this.oneAtATime(async () => {
      const target = await this.doPrepare(rev, say, uploads);
      // For a turn that is to merge the base branch: its newest commit is put in the container, as refs/mp/base.
      if (withBase) {
        say('Fetching the newest commits');
        const base = await this.fetchBase();
        if (base) await this.carryIn(base.tip, 'refs/mp/base');
      }
      return target;
    });
  }

  /**
   * Brings the newest commits of the branch the room started from into the room's branch, as a merge, and
   * pushes the result. Nobody's work is rewritten. When the two sides changed the same lines the merge is
   * called off, nothing is changed, and the error names the files, so that Claude can be asked to do it.
   */
  catchUp(from: string | null, author: string, say: (activity: string) => void): Promise<CaughtUp> {
    return this.oneAtATime(async () => {
      const { docker } = this.opts;
      if (!from) throw new WorkspaceError('The room has not changed any files yet, so there is nothing to catch up. Its first turn starts from the newest commit anyway.');
      await this.ensureContainer(say);
      await this.checkout(await this.fetchTarget(from, say));
      this.branchTip = from;
      say('Fetching the newest commits');
      const base = await this.fetchBase();
      if (!base) throw new WorkspaceError('The repository has no branch to catch up with.');
      if ((await this.hostTry(['merge-base', '--is-ancestor', base.tip, from])).code === 0) {
        throw new WorkspaceError(`The room's branch already has everything that is on ${base.name}.`);
      }
      await this.carryIn(base.tip, 'refs/mp/base');
      say(`Merging ${base.name}`);
      const identity = ['-c', `user.name=${author.replace(/[<>\n]/g, ' ').trim() || 'Someone'}`, '-c', 'user.email=room@co-op-mode.invalid'];
      const message = `Merge ${base.name} into ${this.branch}`;
      const merged = await docker.exec(this.container, ['git', ...identity, 'merge', '--no-edit', '--no-verify', '-m', message, 'refs/mp/base'], { timeoutMs: 300_000 });
      if (merged.code !== 0) {
        const clash = (await docker.exec(this.container, ['git', '-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
        await docker.exec(this.container, ['git', 'merge', '--abort']);
        await this.checkout(from);
        if (!clash.length) throw new WorkspaceError(`Merging ${base.name} failed, and nothing was changed. ${lastLines(merged.stderr || merged.stdout)}`);
        const named = clash.slice(0, 8).join(', ') + (clash.length > 8 ? ` and ${clash.length - 8} more` : '');
        throw new WorkspaceError(
          `${base.name} and the room's branch changed the same lines in ${clash.length === 1 ? 'one file' : `${clash.length} files`} (${named}), so they could not be put together by themselves. ` +
            'Nothing was changed. "Have Claude merge it" asks Claude to work the conflicts out.',
        );
      }
      const done = await this.doFinish(from, message, author);
      if (!done.pushed || !done.rev) throw new WorkspaceError(`Merging ${base.name} changed nothing.`);
      const log = await this.host(['log', '-n', '30', '--format=%H%x1f%an%x1f%s', `${from}..${base.tip}`], 'Reading the new commits');
      const commits = log
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [rev = '', by = '', subject = ''] = line.split('\x1f');
          return { rev, author: by.slice(0, 80), subject: subject.slice(0, 200) };
        });
      const total = Number((await this.host(['rev-list', '--count', `${from}..${base.tip}`], 'Reading the new commits')).trim()) || commits.length;
      const names = await this.host(['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', from, done.rev], 'Listing the changes');
      const files = names.split('\n').filter(Boolean);
      return { rev: done.rev, filesChanged: files.length, base: base.name, commits, total, files: files.slice(0, 30) };
    });
  }

  /** Commits what the turn changed and pushes it to the room's branch. */
  finish(from: string | null, message: string, author: string): Promise<FinishedTurn> {
    return this.oneAtATime(() => this.doFinish(from, message, author));
  }

  /** Stops the container, which ends everything running in it. The files stay in the volume. */
  stop(): Promise<void> {
    return this.oneAtATime(() => this.doStop());
  }

  /**
   * Starts the project inside the container and returns the address it can be opened at on this computer.
   * With `sync`, the files are first brought to `rev`; without, they are left as they are, for when a turn is running here.
   */
  startPreview(rev: string | null, say: (activity: string) => void, sync: boolean): Promise<string> {
    return this.oneAtATime(async () => {
      await this.ensureContainer(say);
      if (sync) {
        await this.checkout(await this.fetchTarget(rev, say));
        this.branchTip = rev;
      }
      say('Starting the project');
      await this.runPreview();
      return this.waitForPreview();
    });
  }

  /** Brings a running preview to the room's newest commit. Does nothing when no preview is running here. */
  followPreview(rev: string, say: (activity: string) => void): Promise<void> {
    return this.oneAtATime(async () => {
      if (this.previewCommand === null || (await this.opts.docker.containerState(this.container)) !== 'running') return;
      await this.checkout(await this.fetchTarget(rev, say));
      this.branchTip = rev;
      // A dev server picks the new files up by itself. It is only started again if the way to start it changed.
      await this.runPreview();
    });
  }

  stopPreview(): Promise<void> {
    return this.oneAtATime(() => this.killPreview());
  }

  /**
   * Finds the commits someone pushed to the room's branch themselves, on top of the commit the room is at.
   * Nothing is changed by this, here or on the repository: the caller records the new commit with the room,
   * and every computer's container moves to it the next time it is used. Only git on this computer is needed.
   */
  pickUp(from: string | null): Promise<PickedUp> {
    return this.oneAtATime(async () => {
      // A room that has not changed anything yet starts from the base branch, so that is what the commits must build on.
      const base = from ?? (await this.fetchTarget(null, () => {}));
      if (from) await this.fetchTarget(from, () => {}).catch(() => {});
      const fetched = await this.remoteTry('fetch', ['-q', '--no-tags'], [`+refs/heads/${this.branch}:refs/mp/remote`], 600_000);
      if (fetched.code !== 0) {
        if (/couldn't find remote ref|no such ref/i.test(fetched.stderr)) {
          throw new WorkspaceError(`There is no ${this.branch} branch on the repository yet. Push your commits to a branch of that name, then bring them in.`);
        }
        throw new WorkspaceError(this.explain(fetched, 'Fetching your commits'));
      }
      const tip = (await this.host(['rev-parse', 'refs/mp/remote^{commit}'], 'Reading the branch')).trim();
      if (tip === base) throw new WorkspaceError(`There is nothing new on the ${this.branch} branch. Push your commits to it first.`);
      if (base && (await this.hostTry(['merge-base', '--is-ancestor', base, tip])).code !== 0) {
        throw new WorkspaceError(
          `The ${this.branch} branch on the repository does not build on the room's latest commit (${base.slice(0, 7)}), so it was left alone. ` +
            "Pull the room's branch, put your commits on top of it, and push again.",
        );
      }
      const range = base ? [`${base}..${tip}`] : [tip];
      const log = await this.host(['log', '-n', '50', '--format=%H%x1f%an%x1f%s', ...range], 'Reading your commits');
      const commits = log
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [rev = '', author = '', subject = ''] = line.split('\x1f');
          return { rev, author: author.slice(0, 80), subject: subject.slice(0, 200) };
        });
      const names = base
        ? await this.host(['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', base, tip], 'Listing the changes')
        : await this.host(['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', tip], 'Listing the changes');
      const files = names.split('\n').filter(Boolean);
      return { rev: tip, filesChanged: files.length, commits, files: files.slice(0, 30) };
    });
  }

  /**
   * Gets the container ready for a command the person wants to run themselves. A container that had to be
   * started, or one the room has moved past, is brought to `rev` first. With `sync` off the files are left
   * exactly as they are, for when a turn of this person's is working on them.
   */
  openShell(rev: string | null, say: (activity: string) => void, sync: boolean): Promise<void> {
    return this.oneAtATime(async () => {
      const wasUp = (await this.opts.docker.containerState(this.container)) === 'running';
      await this.ensureContainer(say);
      if (!sync || (wasUp && this.branchTip === rev)) return;
      await this.checkout(await this.fetchTarget(rev, say));
      this.branchTip = rev;
    });
  }

  /**
   * Runs one command in the container and hands over what it prints as it arrives. The command is the
   * person's own, typed into the Terminal tool, and it gets what Claude's commands get: bash in the
   * workspace folder, no terminal to draw on, and nothing on its standard input.
   */
  async shell(command: string, onText: (text: string) => void, limits = SHELL_LIMITS): Promise<ShellRun> {
    const { docker } = this.opts;
    const pidFile = `/tmp/mp-shell-${randomBytes(6).toString('hex')}.pid`;
    const shell = (await docker.exec(this.container, ['sh', '-c', 'command -v bash'])).code === 0 ? 'bash' : 'sh';
    const text = new ShellText();
    let printed = 0;
    let why: string | undefined;
    // Ends the command inside the container. `timeout` leads a process group of its own, so this reaches what the command started too.
    const end = (reason: string) => {
      if (why) return;
      why = reason;
      const kill = `p=$(cat ${pidFile} 2>/dev/null) || exit 0; kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; sleep 3; kill -KILL -- -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; true`;
      void docker.exec(this.container, ['sh', '-c', kill], { timeoutMs: 20_000 }).then(() => running.kill());
    };
    const pass = (out: string) => {
      if (!out || why === 'printed') return;
      const room = limits.chars - printed;
      printed += out.length;
      onText(out.length > room ? out.slice(0, Math.max(0, room)) : out);
      if (printed >= limits.chars) end('printed');
    };
    const running = docker.execStream(
      this.container,
      ['sh', '-c', 'echo $$ > "$1"; shift; exec "$@"', 'sh', pidFile, 'timeout', '-k', '5', String(limits.seconds), shell, '-c', `exec 2>&1\n${command}`],
      (chunk) => pass(text.feed(chunk)),
      { TERM: 'dumb', NO_COLOR: '1' },
    );
    const done = running.done.then(async (code) => {
      pass(text.end());
      void docker.exec(this.container, ['rm', '-f', pidFile], { timeoutMs: 20_000 });
      if (why === 'stopped') return { code: null, note: 'Stopped.' };
      if (why === 'printed') return { code: null, note: `Stopped: it printed more than ${Math.round(limits.chars / 1_000_000)} MB.` };
      if (code === 124) return { code: null, note: `Stopped: it ran for ${Math.round(limits.seconds / 60)} minutes.` };
      if ((await docker.containerState(this.container)) !== 'running') return { code: null, note: 'The container was stopped, which ended the command.' };
      return { code };
    });
    return { done, stop: () => end('stopped') };
  }

  /**
   * What one of the room's commits changed, file by file. It is read from this computer's copy of the repository,
   * which is fetched first if it does not have the commit yet, as when the person has not taken a turn since.
   * No container is needed for it.
   */
  async changes(rev: string, before?: string | null): Promise<CommitChanges> {
    const read = (args: string[], maxBytes: number) =>
      run(this.git, ['-C', this.bare, ...args], { timeoutMs: 120_000, maxBytes, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    const here = async () => existsSync(join(this.bare, 'HEAD')) && (await this.hostTry(['cat-file', '-e', `${rev}^{commit}`])).code === 0;
    // Reading a commit that is already here disturbs nothing, so it does not wait for a turn that is being set up.
    if (!(await here())) await this.oneAtATime(() => this.fetchTarget(rev, () => {}));
    try {
      // A commit the room was at before this one that is not in this copy only means the comparison falls back to the commit's own parent.
      const known = before && (await this.hostTry(['cat-file', '-e', `${before}^{commit}`])).code === 0 ? before : null;
      return await commitChanges(read, rev, known);
    } catch (err) {
      throw new WorkspaceError((err as Error).message);
    }
  }

  /** How the project is started: what the repository says, or serving its files as they are. */
  private async previewCommandFor(): Promise<string> {
    let read = PREVIEW_FILE;
    let file = await this.opts.docker.exec(this.container, ['cat', read]);
    if (file.code !== 0) {
      // A project set up before the rename says it in the file's old place.
      read = OLD_PREVIEW_FILE;
      file = await this.opts.docker.exec(this.container, ['cat', read]);
    }
    if (file.code !== 0) return 'mp-serve';
    try {
      const command = (JSON.parse(file.stdout) as { command?: unknown }).command;
      if (typeof command === 'string' && command.trim() && command.length <= 2000) return command.trim();
    } catch {
      // Fall through to the message below.
    }
    throw new WorkspaceError(`${read} could not be read. It should look like {"command": "npm run dev"}. Ask Claude to fix it.`);
  }

  private async runPreview(): Promise<void> {
    const { docker } = this.opts;
    const command = await this.previewCommandFor();
    const alive = (await docker.exec(this.container, ['sh', '-c', 'p=$(cat /tmp/mp-preview.pid 2>/dev/null) && kill -0 "$p" 2>/dev/null'])).code === 0;
    if (alive && command === this.previewCommand) return;
    await this.killPreview();
    // In a session of its own where that is possible, so that stopping it later also stops whatever it started.
    const own = (await docker.exec(this.container, ['sh', '-c', 'command -v setsid'])).code === 0 ? ['setsid'] : [];
    const shell = (await docker.exec(this.container, ['sh', '-c', 'command -v bash'])).code === 0 ? ['bash', '-lc'] : ['sh', '-c'];
    await docker.must(
      ['exec', '-d', '-w', '/workspace', '-e', `PORT=${PREVIEW_PORT}`, '-e', 'HOST=0.0.0.0', this.container, ...own, 'sh', '-c', 'echo $$ > /tmp/mp-preview.pid; exec "$@" > /tmp/mp-preview.log 2>&1', 'sh', ...shell, command],
      'Starting the project',
    );
    this.previewCommand = command;
  }

  private async killPreview(): Promise<void> {
    this.previewCommand = null;
    if ((await this.opts.docker.containerState(this.container)) !== 'running') return;
    await this.opts.docker.exec(this.container, ['sh', '-c', 'p=$(cat /tmp/mp-preview.pid 2>/dev/null) || exit 0; kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; rm -f /tmp/mp-preview.pid']);
  }

  /** The address Docker gave the preview port on this computer. It can change each time the container starts. */
  private async previewAddress(): Promise<string | null> {
    const listed = await this.opts.docker.cli(['port', this.container, `${PREVIEW_PORT}/tcp`]);
    const port = /127\.0\.0\.1:(\d+)/.exec(listed.stdout)?.[1];
    return port ? `http://127.0.0.1:${port}/` : null;
  }

  private async waitForPreview(): Promise<string> {
    const { docker } = this.opts;
    const address = await this.previewAddress();
    if (!address) throw new WorkspaceError('Docker did not open a port for the preview on this computer.');
    const log = async () => lastLines((await docker.exec(this.container, ['sh', '-c', 'tail -n 6 /tmp/mp-preview.log 2>/dev/null'])).stdout, 6);
    for (let waited = 0; waited < 90_000; waited += 500) {
      try {
        // Any answer will do, an error page included: it means the project is listening.
        await fetch(address, { signal: AbortSignal.timeout(3000) });
        return address;
      } catch {
        // Not up yet.
      }
      if ((await docker.exec(this.container, ['sh', '-c', 'p=$(cat /tmp/mp-preview.pid 2>/dev/null) && kill -0 "$p" 2>/dev/null'])).code !== 0) {
        this.previewCommand = null;
        throw new WorkspaceError(`The project stopped as soon as it was started with "${await this.previewCommandFor().catch(() => '?')}". ${await log()}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const blocked = this.opts.blockLocalNetwork ? ' If it is running, the block that keeps the container off your local network may be in the way: try starting the app with --allow-local-network.' : '';
    throw new WorkspaceError(`The project is running but nothing answered on port ${PREVIEW_PORT} within a minute and a half. It has to listen on port ${PREVIEW_PORT} on all interfaces (0.0.0.0).${blocked} ${await log()}`);
  }

  /**
   * A stopped turn can leave a step still running, such as an image download. Whatever is asked next
   * waits for it, so two steps never work on the container at once.
   */
  private oneAtATime<T>(step: () => Promise<T>): Promise<T> {
    const run = this.last.then(step, step);
    this.last = run.catch(() => {});
    return run;
  }

  private async doPrepare(rev: string | null, say: (activity: string) => void, uploads: Upload[]): Promise<string | null> {
    await this.ensureContainer(say);
    const target = await this.fetchTarget(rev, say);
    await this.checkout(target);
    await this.placeUploads(uploads, say);
    this.branchTip = rev;
    return target;
  }

  /**
   * Puts the files people attached to their messages under /uploads. That folder is outside the
   * repository, so nothing in it is committed unless Claude copies it into /workspace.
   */
  private async placeUploads(uploads: Upload[], say: (activity: string) => void): Promise<void> {
    const wanted = uploads.filter((u) => /^\/uploads\/[0-9a-f]{4}\/[^/]+$/.test(u.path));
    if (!wanted.length) return;
    const { docker } = this.opts;
    const listed = await docker.exec(this.container, ['sh', '-c', 'for f in "$@"; do [ -e "$f" ] || printf "%s\\n" "$f"; done', 'sh', ...wanted.map((u) => u.path)]);
    const missing = new Set(listed.stdout.split('\n').filter(Boolean));
    const todo = wanted.filter((u) => missing.has(u.path));
    if (!todo.length) return;
    say(todo.length === 1 ? 'Copying an attached file into the container' : `Copying ${todo.length} attached files into the container`);
    for (const upload of todo) {
      await this.inside(['mkdir', '-p', '--', posix.dirname(upload.path)], 'Copying an attached file into the container');
      await docker.must(['cp', upload.file, `${this.container}:${upload.path}`], 'Copying an attached file into the container', { timeoutMs: 300_000 });
    }
  }

  /** Commits whatever the turn changed, on top of `from`, and pushes it to the room's branch. */
  private async doFinish(from: string | null, message: string, author: string): Promise<FinishedTurn> {
    const identity = ['-c', `user.name=${author.replace(/[<>\n]/g, ' ').trim() || 'Someone'}`, '-c', 'user.email=room@co-op-mode.invalid'];
    await this.inside(['git', 'add', '-A'], 'Staging the changes');
    const staged = await this.opts.docker.exec(this.container, ['git', 'diff', '--cached', '--quiet']);
    if (staged.code === 1) {
      // Hooks in the repository are for people; this commit only carries the files to the next person.
      await this.inside(['git', ...identity, 'commit', '-q', '--no-verify', '-m', message], 'Committing the changes');
    }
    const head = (await this.opts.docker.exec(this.container, ['git', 'rev-parse', '-q', '--verify', 'HEAD^{commit}'])).stdout.trim();
    if (!head || head === from) return { rev: from, pushed: false, filesChanged: 0, undo: async () => {} };

    let rev = head;
    if (from && (await this.opts.docker.exec(this.container, ['git', 'merge-base', '--is-ancestor', from, head])).code !== 0) {
      // History was rewritten during the turn. Keep the files as they are, as one commit on top of where the turn began.
      rev = (await this.inside(['git', ...identity, 'commit-tree', `${head}^{tree}`, '-p', from, '-m', message], 'Recording the changes')).trim();
    }
    await this.inside(['git', 'update-ref', 'refs/mp/out', rev], 'Recording the changes');
    const names = from
      ? await this.inside(['git', 'diff', '--name-only', from, rev], 'Listing the changes')
      : await this.inside(['git', 'ls-tree', '-r', '--name-only', rev], 'Listing the changes');
    const filesChanged = names.split('\n').filter(Boolean).length;

    // Out of the container as a bundle, then into the host's own copy of the repository.
    const bundle = join(this.roomDir, 'out.bundle');
    await this.inside(['git', 'bundle', 'create', '-q', '.git/mp-out.bundle', 'refs/mp/out', ...(from ? [`^${from}`] : [])], 'Packing the changes');
    await this.opts.docker.must(['cp', `${this.container}:/workspace/.git/mp-out.bundle`, bundle], 'Copying the changes out of the container');
    await this.host(['-c', 'fetch.fsckObjects=true', 'fetch', '-q', '--no-tags', bundle, '+refs/mp/out:refs/mp/out'], 'Reading the changes');
    rmSync(bundle, { force: true });
    if ((await this.hostTry(['rev-parse', 'refs/mp/out'])).stdout.trim() !== rev) throw new WorkspaceError('The changes did not arrive intact, so the turn was not shared.');

    const target = `refs/heads/${this.branch}`;
    let notice: string | undefined;
    let push = await this.remoteTry('push', ['-q', '--no-verify'], [`${rev}:${target}`], 300_000);
    if (push.code !== 0 && /rejected|non-fast-forward|fetch first/i.test(push.stderr) && !/refused by Co-op Mode/.test(push.stderr)) {
      // The branch has a commit this room does not know about. The room's record of the files wins.
      const stray = (await this.remoteTry('ls-remote', [], [target], 120_000)).stdout.split(/\s+/)[0] ?? '';
      push = await this.remoteTry('push', ['-q', '--no-verify', `--force-with-lease=${target}:${stray}`], [`${rev}:${target}`], 300_000);
      if (push.code === 0 && stray !== this.leftover) {
        notice =
          `The room's branch held a commit this room did not know about (${stray.slice(0, 7)}). It was replaced. ` +
          "If someone pushed it themselves, it is still in their own copy: pull the room's branch, put it on top, push, and bring it in from Changes before the next message to Claude.";
      }
    }
    if (push.code !== 0) throw new WorkspaceError(this.explain(push, 'Sharing the changes'));
    this.leftover = null;

    const before = this.branchTip;
    this.branchTip = rev;
    return {
      rev,
      pushed: true,
      filesChanged,
      notice,
      undo: async () => {
        // Back to where the branch was, or gone again if this was the room's first commit. Only if it is still ours.
        // Through the GitHub App the room's branch cannot be deleted, so a first commit stays, and the next push replaces it.
        if (!before && this.opts.settings.access === 'app') {
          this.leftover = rev;
          this.branchTip = before;
          return;
        }
        const back = before ? `${before}:${target}` : `:${target}`;
        await this.remoteTry('push', ['-q', '--no-verify', `--force-with-lease=${target}:${rev}`], [back], 300_000);
        this.branchTip = before;
      },
    };
  }

  /** Stops the container. The files stay in its volume for next time. */
  private async doStop(): Promise<void> {
    if ((await this.opts.docker.containerState(this.container)) === 'running') {
      await this.opts.docker.cli(['stop', '-t', '2', this.container], { timeoutMs: 30_000 });
    }
    this.guarded = false;
    this.equipped = false;
    this.previewCommand = null;
  }

  /**
   * Makes sure that what this computer holds for the room belongs to the repository the room works in now.
   * A container and files made for another repository, or from another image, are removed. Files that git
   * ignores, such as installed packages, would otherwise carry over into a project they do not belong to.
   * Everything that was committed is on the shared repository, and is fetched again when it is needed.
   */
  private async settle(say: (activity: string) => void): Promise<void> {
    const { docker, settings } = this.opts;
    const note = join(this.roomDir, 'workspace.json');
    let held: { repo?: unknown; image?: unknown } | null = null;
    try {
      held = JSON.parse(readFileSync(note, 'utf8')) as { repo?: unknown; image?: unknown };
    } catch {
      // Nothing was noted. Either nothing is here yet, or it was made before notes were kept.
    }
    if (held && held.repo === settings.repo && held.image === settings.image) return;
    // A copy with no note was made for the repository the room began with. It is the right one unless the room has moved since.
    if (held || this.opts.moved) {
      say('Clearing out what this room worked on before');
      await docker.cli(['rm', '-f', this.container], { timeoutMs: 60_000 });
      if ((await docker.containerState(this.container)) !== 'missing') {
        throw new WorkspaceError(`The container this room used before could not be removed. Remove it with "docker rm -f ${this.container}", then try again.`);
      }
      const cleared = await docker.cli(['volume', 'rm', '-f', this.volume], { timeoutMs: 60_000 });
      if (cleared.code !== 0) throw new WorkspaceError(`The files this room worked on before could not be cleared from this computer. ${lastLines(cleared.stderr)}`);
      if (!held || held.repo !== settings.repo) rmSync(this.bare, { recursive: true, force: true });
      this.guarded = false;
      this.equipped = false;
      this.previewCommand = null;
      this.branchTip = null;
      this.browser = null;
    }
    mkdirSync(this.roomDir, { recursive: true });
    writeFileSync(note, JSON.stringify({ repo: settings.repo, image: settings.image }));
  }

  private async ensureContainer(say: (activity: string) => void): Promise<void> {
    const { docker, settings } = this.opts;
    const engine = await docker.status();
    if (!engine.ok) throw new WorkspaceError(engine.problem);
    await this.settle(say);

    let state = await docker.containerState(this.container);
    if (state !== 'missing') {
      // A container made before previews existed has no port for one. Its files are in the volume, so it can simply be made again.
      const ports = await docker.cli(['inspect', '-f', '{{json .HostConfig.PortBindings}}', this.container]);
      if (ports.code === 0 && !ports.stdout.includes(`"${PREVIEW_PORT}/tcp"`)) {
        say('Updating the container');
        await docker.must(['rm', '-f', this.container], 'Updating the container', { timeoutMs: 60_000 });
        state = 'missing';
      }
    }
    if (state !== 'running') {
      this.equipped = false;
      this.previewCommand = null;
    }
    if (state === 'missing') {
      if (!(await docker.hasImage(settings.image))) {
        say(`Downloading the container image ${settings.image}, which happens once`);
        await docker.must(['pull', '-q', settings.image], `Downloading the container image ${settings.image}`, { timeoutMs: 30 * 60_000 });
      }
      say('Starting the container');
      await docker.must(
        [
          'run', '-d', '--name', this.container, '--label', `${CONTAINER_LABEL}=${this.opts.roomId}`, '--hostname', 'workspace',
          '-v', `${this.volume}:/workspace`, '-w', '/workspace', '--user', '0:0',
          // No raw sockets and no way to gain privileges. The default set has no network administration either.
          '--cap-drop', 'NET_RAW', '--security-opt', 'no-new-privileges', '--pids-limit', '4096',
          // The preview, reachable only from this computer. Leftover processes are cleaned up, and a browser gets the shared memory it needs.
          '-p', `127.0.0.1::${PREVIEW_PORT}`, '--init', '--shm-size', '1g',
          '--entrypoint', 'sh', settings.image, '-c', 'while :; do sleep 3600; done',
        ],
        'Starting the container',
        { timeoutMs: 120_000 },
      );
      this.guarded = false;
    } else if (state === 'stopped') {
      say('Starting the container');
      await docker.must(['start', this.container], 'Starting the container', { timeoutMs: 120_000 });
      this.guarded = false;
    }
    if (this.opts.blockLocalNetwork && !this.guarded) await this.guard(say);
    this.guarded = true;

    if ((await docker.exec(this.container, ['git', '--version'], { timeoutMs: 30_000 })).code !== 0) {
      throw new WorkspaceError(`The container image ${settings.image} has no git in it. Rooms need an image that includes git, such as node:22-bookworm.`);
    }
    if (!this.equipped) await this.equip(say);
    this.equipped = true;
  }

  /** Gives the container the helper programs and, where its image has a browser, the library that drives it. */
  private async equip(say: (activity: string) => void): Promise<void> {
    const { docker, settings } = this.opts;
    const place = (name: string, script: string) =>
      docker.exec(this.container, ['sh', '-c', 'cat > "$1" && chmod +x "$1"', 'sh', `/usr/local/bin/${name}`], { input: script, timeoutMs: 30_000 });
    await place('mp-serve', SERVE_SCRIPT);
    await place('mp-shot', SHOT_SCRIPT);

    const find = () => docker.exec(this.container, ['sh', '-c', `${HAS_BROWSERS} && d="$(npm root -g 2>/dev/null)/playwright" && [ -f "$d/package.json" ] && echo "$d"`], { timeoutMs: 60_000 });
    let found = (await find()).stdout.trim();
    // Microsoft's browser image has the browsers but not the library that drives them. It must be the matching version.
    const version = /playwright:v(\d+\.\d+\.\d+)/.exec(settings.image)?.[1];
    if (!found && version && (await docker.exec(this.container, ['sh', '-c', HAS_BROWSERS])).code === 0) {
      say('Setting up the browser, which happens once');
      await docker.exec(this.container, ['npm', 'install', '-g', '--no-fund', '--no-audit', `playwright@${version}`], { timeoutMs: 10 * 60_000 });
      found = (await find()).stdout.trim();
    }
    this.browser = found || null;
  }

  private async guard(say: (activity: string) => void): Promise<void> {
    const { docker } = this.opts;
    const image = this.opts.guardImage ?? GUARD_IMAGE;
    const optOut = 'To run without it, start the app again with --allow-local-network.';
    if (!(await docker.hasImage(image))) {
      say('Preparing the network block for the container, which happens once');
      const built = await docker.cli(['build', '-q', '-t', image, '-'], { input: GUARD_DOCKERFILE, timeoutMs: 10 * 60_000 });
      if (built.code !== 0) throw new WorkspaceError(`Could not prepare the block that keeps the container off your local network. ${lastLines(built.stderr)} ${optOut}`);
    }
    const applied = await docker.cli(
      ['run', '--rm', '--network', `container:${this.container}`, '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN', '--cap-add', 'NET_RAW', '--user', '0:0', '--entrypoint', 'sh', image, '-c', GUARD_SCRIPT],
      { timeoutMs: 120_000 },
    );
    const rules = Number(applied.stdout.trim().split('\n').pop());
    if (applied.code !== 0 || !(rules >= PRIVATE_NETWORKS.length * 2)) {
      await docker.cli(['stop', '-t', '1', this.container], { timeoutMs: 30_000 });
      throw new WorkspaceError(`Could not block the container from reaching your local network, so it was stopped. ${lastLines(applied.stderr)} ${optOut}`);
    }
  }

  /** Makes sure the host's copy of the repository has the commit to start from, and returns it. */
  private async fetchTarget(rev: string | null, say: (activity: string) => void): Promise<string | null> {
    mkdirSync(this.roomDir, { recursive: true });
    if (!existsSync(join(this.bare, 'HEAD'))) await this.host(['init', '-q', '--bare'], 'Setting up the repository', 60_000, this.roomDir, ['repo.git']);

    if (rev) {
      const here = async () => (await this.hostTry(['cat-file', '-e', `${rev}^{commit}`])).code === 0;
      if (await here()) return rev;
      say("Fetching the room's files");
      const fetched = await this.remoteTry('fetch', ['-q', '--no-tags'], [`+refs/heads/${this.branch}:refs/mp/remote`], 600_000);
      if (!(await here())) {
        // The branch may be gone, as when it was merged and then deleted. A commit that is still part of the
        // repository can be asked for by its own name, and the next turn puts the branch back.
        await this.remoteTry('fetch', ['-q', '--no-tags'], [`+${rev}:refs/mp/kept`], 600_000);
      }
      if (!(await here())) {
        if (fetched.code !== 0 && !/couldn't find remote ref|no such ref/i.test(fetched.stderr)) throw new WorkspaceError(this.explain(fetched, "Fetching the room's files"));
        throw new WorkspaceError(
          `The room's files are at commit ${rev.slice(0, 7)}, but the repository at ${this.opts.settings.repo} no longer has it, on the ${this.branch} branch or anywhere else. ` +
            'If that branch was deleted, put it back from a copy that still has the commit.',
        );
      }
      return rev;
    }

    // First turn in the room: start from the base branch, or from nothing if the repository is empty.
    say('Fetching the repository');
    return (await this.fetchBase())?.tip ?? null;
  }

  /**
   * Fetches the newest commit of the branch the room started from into this computer's copy of the
   * repository: the branch it was given, or the repository's default. Null for a repository with no branch yet.
   */
  private async fetchBase(): Promise<{ name: string; tip: string } | null> {
    let base = this.opts.settings.base;
    if (!base) {
      const listed = await this.remoteTry('ls-remote', ['--symref'], ['HEAD'], 120_000);
      if (listed.code !== 0) throw new WorkspaceError(this.explain(listed, 'Reaching the repository'));
      base = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(listed.stdout)?.[1] ?? null;
      if (!base) return null;
    }
    const fetched = await this.remoteTry('fetch', ['-q', '--no-tags'], [`+refs/heads/${base}:refs/mp/base`], 600_000);
    if (fetched.code !== 0) throw new WorkspaceError(this.explain(fetched, 'Fetching the repository'));
    return { name: base, tip: (await this.host(['rev-parse', 'refs/mp/base'], 'Fetching the repository')).trim() };
  }

  /**
   * How git reaches the room's repository from here: the repository's own address, with everyone's own access, or the
   * git proxy's, with a pass, when the room's repository goes through the GitHub App.
   */
  private async remote(): Promise<GitRoute> {
    const settings = this.opts.settings;
    if (settings.access !== 'app') return { url: settings.repo, config: [], env: {} };
    const router = this.opts.router?.();
    if (!router) throw new WorkspaceError("This room's repository goes through the Co-op Mode GitHub App, and this copy of the app has no way to reach it there. Update the app.");
    let route: GitRoute;
    try {
      route = await router(this.opts.roomId, settings);
    } catch (err) {
      throw new WorkspaceError((err as Error).message);
    }
    if (!proxyAddressFits(route.url, this.opts.roomId, settings)) {
      throw new WorkspaceError(`The address given for the repository is not the git proxy's for this room and ${githubFullName(appRepository(settings)!)}, so nothing was fetched or pushed.`);
    }
    return route;
  }

  /** One of git's network commands, fetch, push or ls-remote, against the room's repository, the way it is reached. */
  private async remoteTry(command: 'fetch' | 'push' | 'ls-remote', options: string[], refs: string[], timeoutMs: number): Promise<RunResult> {
    let route: GitRoute;
    try {
      route = await this.remote();
    } catch (err) {
      return { code: 1, stdout: '', stderr: `co-op-mode: ${(err as Error).message}`, truncated: false };
    }
    return this.hostTry([...route.config, command, ...options, '--', route.url, ...refs], timeoutMs, undefined, [], route.env, route.drop);
  }

  /** Copies a commit this computer has into the container's repository, and names it `ref` there. Only what the container lacks is sent. */
  private async carryIn(commit: string, ref: string): Promise<void> {
    const { docker } = this.opts;
    if ((await docker.exec(this.container, ['git', 'cat-file', '-e', `${commit}^{commit}`])).code === 0) {
      await this.inside(['git', 'update-ref', ref, commit], 'Unpacking the files');
      return;
    }
    const head = (await docker.exec(this.container, ['git', 'rev-parse', '-q', '--verify', 'HEAD^{commit}'])).stdout.trim();
    const known = head && (await this.hostTry(['cat-file', '-e', `${head}^{commit}`])).code === 0 ? [`^${head}`] : [];
    const bundle = join(this.roomDir, 'base.bundle');
    await this.host(['update-ref', 'refs/mp/carry', commit], 'Packing the files');
    await this.host(['bundle', 'create', '-q', bundle, 'refs/mp/carry', ...known], 'Packing the files', 600_000);
    await docker.must(['cp', bundle, `${this.container}:/workspace/.git/mp-base.bundle`], 'Copying the files into the container', { timeoutMs: 600_000 });
    rmSync(bundle, { force: true });
    await this.inside(['git', 'fetch', '-q', '--no-tags', '.git/mp-base.bundle', `+refs/mp/carry:${ref}`], 'Unpacking the files', 600_000);
    await docker.exec(this.container, ['rm', '-f', '.git/mp-base.bundle']);
  }

  /** Puts the container's files at `target`, discarding anything a failed turn left behind. */
  private async checkout(target: string | null): Promise<void> {
    const { docker } = this.opts;
    const isRepo = (await docker.exec(this.container, ['git', 'rev-parse', '--git-dir'])).code === 0;
    if (!target) {
      // An empty repository: clear out everything, hidden files included, and start a fresh one.
      await this.inside(['sh', '-c', 'rm -rf -- ./* ./.[!.]* ./..?* 2>/dev/null; git init -q && git symbolic-ref HEAD refs/heads/work'], 'Setting up the workspace');
      return;
    }
    if (!isRepo) await this.inside(['sh', '-c', 'git init -q && git symbolic-ref HEAD refs/heads/work'], 'Setting up the workspace');

    if ((await docker.exec(this.container, ['git', 'cat-file', '-e', `${target}^{commit}`])).code !== 0) {
      // Send only what the container is missing: everything up to the target, minus what its current commit already has.
      const head = (await docker.exec(this.container, ['git', 'rev-parse', '-q', '--verify', 'HEAD^{commit}'])).stdout.trim();
      const known = head && (await this.hostTry(['cat-file', '-e', `${head}^{commit}`])).code === 0 ? [`^${head}`] : [];
      const bundle = join(this.roomDir, 'in.bundle');
      await this.host(['update-ref', 'refs/mp/target', target], 'Packing the files');
      await this.host(['bundle', 'create', '-q', bundle, 'refs/mp/target', ...known], 'Packing the files', 600_000);
      await docker.must(['cp', bundle, `${this.container}:/workspace/.git/mp-in.bundle`], 'Copying the files into the container', { timeoutMs: 600_000 });
      rmSync(bundle, { force: true });
      await this.inside(['git', 'fetch', '-q', '--no-tags', '.git/mp-in.bundle', '+refs/mp/target:refs/mp/target'], 'Unpacking the files', 600_000);
      await docker.exec(this.container, ['rm', '-f', '.git/mp-in.bundle']);
    }
    await this.inside(['git', 'checkout', '-q', '-f', '-B', 'work', target], 'Checking out the files', 300_000);
    await this.inside(['git', 'clean', '-q', '-fd'], 'Checking out the files', 300_000);
    await docker.exec(this.container, ['rm', '-f', '.git/mp-out.bundle']);
  }

  private async inside(argv: string[], what: string, timeoutMs = 120_000): Promise<string> {
    const result = await this.opts.docker.exec(this.container, argv, { timeoutMs });
    if (result.code !== 0) throw new WorkspaceError(`${what} failed in the container. ${lastLines(result.stderr || result.stdout)}`);
    return result.stdout;
  }

  /** Git on this computer, in the host's private copy of the repository. It never asks for input on the terminal. */
  private hostTry(args: string[], timeoutMs = 120_000, cwd?: string, tail: string[] = [], more: Record<string, string> = {}, drop: string[] = []): Promise<RunResult> {
    const inRepo = cwd ? [] : ['-C', this.bare];
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...more };
    for (const name of drop) delete env[name];
    return run(this.git, [...inRepo, ...args, ...tail], { timeoutMs, cwd, env });
  }

  private async host(args: string[], what: string, timeoutMs = 120_000, cwd?: string, tail: string[] = []): Promise<string> {
    const result = await this.hostTry(args, timeoutMs, cwd, tail);
    if (result.code !== 0) throw new WorkspaceError(this.explain(result, what));
    return result.stdout;
  }

  private explain(result: RunResult, what: string): string {
    const url = this.opts.settings.repo;
    const said = result.stderr;
    if (/was not found on this computer/.test(said)) return 'Git is not installed on this computer. Install it, then start this again.';
    // Through the GitHub App, what went wrong is said by the app itself, or by the git proxy, in sentences of its own.
    if (this.opts.settings.access === 'app') {
      const own = /^co-op-mode: (.+)$/m.exec(said)?.[1];
      if (own) return own;
      const proxy = said
        .split('\n')
        .map((line) => /^remote: (?:Co-op Mode: )?(.+)$/.exec(line.trim())?.[1]?.trim() ?? '')
        .filter(Boolean)
        .join(' ');
      if (proxy) return `${what} failed. ${proxy.charAt(0).toUpperCase()}${proxy.slice(1)}`;
      if (/Authentication failed|could not read Username|terminal prompts disabled|401/i.test(said)) {
        return `${what} failed: git on this computer did not hand the room's pass to the Co-op Mode GitHub App. Update git, then try again.`;
      }
      return `${what} failed, through the Co-op Mode GitHub App. ${lastLines(said)}`;
    }
    if (/Authentication failed|could not read Username|Permission denied|terminal prompts disabled|403/i.test(said)) {
      return `Git on this computer could not sign in to ${url}. Run "git ls-remote ${url}" in a terminal once to sign in, and check that you can push to that repository.`;
    }
    if (/not found|does not exist|does not appear to be a git repository|couldn't find remote ref/i.test(said)) {
      return `${what} failed: the repository or branch was not found at ${url}. ${lastLines(said, 1)}`;
    }
    return `${what} failed. ${lastLines(said)}`;
  }
}

export interface WorkspaceHostOptions {
  dataDir: string;
  docker?: Docker;
  gitBin?: string;
  blockLocalNetwork?: boolean;
  guardImage?: string;
  /** How a repository that goes through the GitHub App is reached. It can also be set later, as `router`. */
  router?: GitRouter | null;
}

/** Everything on this computer that rooms with a workspace share: the Docker engine, git, and one workspace per room. */
export class WorkspaceHost {
  readonly docker: Docker;
  private rooms = new Map<string, RoomWorkspace>();
  /**
   * How a repository that goes through the Co-op Mode GitHub App is reached from here: with a pass from the relay on
   * someone's own computer, and with the room's token on a room's machine in the cloud. Null until it is known.
   */
  router: GitRouter | null;

  constructor(private opts: WorkspaceHostOptions) {
    this.docker = opts.docker ?? new Docker();
    this.router = opts.router ?? null;
  }

  /**
   * The room's workspace on this computer, for the repository it works in now. `moved` says whether the room
   * has ever changed repository: see WorkspaceOptions.
   */
  for(roomId: string, settings: WorkspaceSettings, moved = false, branch?: string): RoomWorkspace {
    let workspace = this.rooms.get(roomId);
    workspace?.retarget(settings, moved);
    if (branch) workspace?.useBranch(branch);
    if (!workspace) {
      workspace = new RoomWorkspace({
        roomId,
        branch,
        settings,
        dataDir: this.opts.dataDir,
        docker: this.docker,
        gitBin: this.opts.gitBin,
        blockLocalNetwork: this.opts.blockLocalNetwork ?? true,
        guardImage: this.opts.guardImage,
        moved,
        router: () => this.router,
      });
      this.rooms.set(roomId, workspace);
    }
    return workspace;
  }

  /** Whether this computer has what a workspace room needs. */
  async status(): Promise<{ ready: boolean; problems: string[]; docker: string | null; git: string | null }> {
    const problems: string[] = [];
    const engine = await this.docker.status();
    if (!engine.ok) problems.push(engine.problem);
    const git = await run(this.opts.gitBin ?? 'git', ['--version'], { timeoutMs: 20_000 });
    if (git.code !== 0) problems.push('Git is not installed on this computer. Install it, then start this again.');
    return { ready: problems.length === 0, problems, docker: engine.ok ? engine.version : null, git: git.code === 0 ? git.stdout.trim().replace(/^git version /, '') : null };
  }

  /**
   * Removes every container and volume this copy of the app made on this computer, and its copies of the repositories.
   * Nothing in a shared repository is touched, so a room carries on from its last commit afterwards.
   */
  async clean(): Promise<{ containers: number; problem?: string }> {
    const engine = await this.docker.status();
    if (!engine.ok) return { containers: 0, problem: engine.problem };
    // Containers made before the rename carry the old label, so both are looked for.
    const listed: string[] = [];
    for (const label of [CONTAINER_LABEL, OLD_CONTAINER_LABEL]) {
      listed.push((await this.docker.cli(['ps', '-a', '--filter', `label=${label}`, '--format', '{{.Names}}'], { timeoutMs: 60_000 })).stdout);
    }
    const mine = `-${seatOf(this.opts.dataDir)}`;
    const names = [...new Set(listed.join('\n').split('\n'))].map((n) => n.trim()).filter((n) => /^mp-[\w.-]+$/.test(n) && n.endsWith(mine));
    for (const name of names) {
      await this.docker.cli(['rm', '-f', name], { timeoutMs: 60_000 });
      await this.docker.cli(['volume', 'rm', '-f', `${name}-files`], { timeoutMs: 60_000 });
    }
    const rooms = join(this.opts.dataDir, 'rooms');
    if (existsSync(rooms)) {
      for (const room of readdirSync(rooms)) rmSync(join(rooms, room, 'repo.git'), { recursive: true, force: true });
    }
    this.rooms.clear();
    return { containers: names.length };
  }

  /** Stops one room's container, or every room's. The files stay in their volumes. */
  async release(roomId?: string): Promise<void> {
    const targets = roomId ? [this.rooms.get(roomId)].filter((w): w is RoomWorkspace => Boolean(w)) : [...this.rooms.values()];
    await Promise.all(targets.map((w) => w.stop().catch(() => {})));
  }
}
