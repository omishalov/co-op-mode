import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { roomBranch, type WorkspaceSettings } from '../../protocol.ts';
import { Docker, WorkspaceError, lastLines, run, type RunResult } from './docker.ts';

export interface WorkspaceOptions {
  roomId: string;
  dataDir: string;
  settings: WorkspaceSettings;
  docker: Docker;
  gitBin?: string;
  /** Stop the container from reaching private network addresses. On unless the person opted out. */
  blockLocalNetwork: boolean;
  /** Image with iptables in it, used once per container start to install the block. Built if missing. */
  guardImage?: string;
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

const GUARD_IMAGE = 'multiplayer-netguard:1';
const GUARD_DOCKERFILE = 'FROM alpine:3.20\nRUN apk add --no-cache iptables ip6tables\n';
const PRIVATE_NETWORKS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'];

/**
 * Rules for the container's own network, installed from a short-lived helper container that shares it.
 * Name lookups stay allowed; everything else addressed to a private range is refused. The room's
 * container has no permission to change these rules.
 */
const GUARD_SCRIPT = `set -e
iptables -N MP_GUARD 2>/dev/null || iptables -F MP_GUARD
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

/** A file someone attached to a message: where it goes in the container, and where it is on this computer. */
export interface Upload {
  path: string;
  file: string;
}

/** Tells apart two copies of this app that share one Docker engine but keep their data in different folders. */
const seatOf = (dataDir: string): string => createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 6);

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
  private readonly branch: string;
  private readonly git: string;
  private guarded = false;
  private last: Promise<unknown> = Promise.resolve();
  /** Where this room's branch is on the shared repository, as far as the room knows. Null before its first commit. */
  private branchTip: string | null = null;

  constructor(private opts: WorkspaceOptions) {
    // Two seats on one computer share a Docker engine, so the name carries which seat it belongs to.
    this.container = `mp-${opts.roomId}-${seatOf(opts.dataDir)}`;
    this.volume = `${this.container}-files`;
    this.roomDir = join(opts.dataDir, 'rooms', opts.roomId);
    this.bare = join(this.roomDir, 'repo.git');
    this.branch = roomBranch(opts.roomId);
    this.git = opts.gitBin ?? 'git';
  }

  /** Brings the container up with the files at `rev`. Returns the commit they are at, or null for an empty repository. */
  prepare(rev: string | null, say: (activity: string) => void, uploads: Upload[] = []): Promise<string | null> {
    return this.oneAtATime(() => this.doPrepare(rev, say, uploads));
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
    const identity = ['-c', `user.name=${author.replace(/[<>\n]/g, ' ').trim() || 'Someone'}`, '-c', 'user.email=room@multiplayer.invalid'];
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
    const url = this.opts.settings.repo;
    let notice: string | undefined;
    let push = await this.hostTry(['push', '-q', '--no-verify', '--', url, `${rev}:${target}`], 300_000);
    if (push.code !== 0 && /rejected|non-fast-forward|fetch first/i.test(push.stderr)) {
      // The branch has a commit this room does not know about. The room's record of the files wins.
      const stray = (await this.hostTry(['ls-remote', '--', url, target], 120_000)).stdout.split(/\s+/)[0] ?? '';
      push = await this.hostTry(['push', '-q', '--no-verify', `--force-with-lease=${target}:${stray}`, '--', url, `${rev}:${target}`], 300_000);
      if (push.code === 0) notice = `The room's branch held a commit this room did not know about (${stray.slice(0, 7)}). It was replaced.`;
    }
    if (push.code !== 0) throw new WorkspaceError(this.explain(push, 'Sharing the changes'));

    const before = this.branchTip;
    this.branchTip = rev;
    return {
      rev,
      pushed: true,
      filesChanged,
      notice,
      undo: async () => {
        // Back to where the branch was, or gone again if this was the room's first commit. Only if it is still ours.
        const back = before ? `${before}:${target}` : `:${target}`;
        await this.hostTry(['push', '-q', '--no-verify', `--force-with-lease=${target}:${rev}`, '--', url, back], 300_000);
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
  }

  private async ensureContainer(say: (activity: string) => void): Promise<void> {
    const { docker, settings } = this.opts;
    const engine = await docker.status();
    if (!engine.ok) throw new WorkspaceError(engine.problem);

    const state = await docker.containerState(this.container);
    if (state === 'missing') {
      if (!(await docker.hasImage(settings.image))) {
        say(`Downloading the container image ${settings.image}, which happens once`);
        await docker.must(['pull', '-q', settings.image], `Downloading the container image ${settings.image}`, { timeoutMs: 30 * 60_000 });
      }
      say('Starting the container');
      await docker.must(
        [
          'run', '-d', '--name', this.container, '--label', `multiplayer.room=${this.opts.roomId}`, '--hostname', 'workspace',
          '-v', `${this.volume}:/workspace`, '-w', '/workspace', '--user', '0:0',
          // No raw sockets and no way to gain privileges. The default set has no network administration either.
          '--cap-drop', 'NET_RAW', '--security-opt', 'no-new-privileges', '--pids-limit', '4096',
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
    const url = this.opts.settings.repo;

    if (rev) {
      if ((await this.hostTry(['cat-file', '-e', `${rev}^{commit}`])).code === 0) return rev;
      say("Fetching the room's files");
      await this.host(['fetch', '-q', '--no-tags', '--', url, `+refs/heads/${this.branch}:refs/mp/remote`], "Fetching the room's files", 600_000);
      if ((await this.hostTry(['cat-file', '-e', `${rev}^{commit}`])).code !== 0) {
        throw new WorkspaceError(`The room's files are at commit ${rev.slice(0, 7)}, but the ${this.branch} branch of the repository does not have it.`);
      }
      return rev;
    }

    // First turn in the room: start from the base branch, or from nothing if the repository is empty.
    say('Fetching the repository');
    let base = this.opts.settings.base;
    if (!base) {
      const listed = await this.hostTry(['ls-remote', '--symref', '--', url, 'HEAD'], 120_000);
      if (listed.code !== 0) throw new WorkspaceError(this.explain(listed, 'Reaching the repository'));
      base = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(listed.stdout)?.[1] ?? null;
      if (!base) return null;
    }
    await this.host(['fetch', '-q', '--no-tags', '--', url, `+refs/heads/${base}:refs/mp/base`], 'Fetching the repository', 600_000);
    return (await this.host(['rev-parse', 'refs/mp/base'], 'Fetching the repository')).trim();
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
  private hostTry(args: string[], timeoutMs = 120_000, cwd?: string, tail: string[] = []): Promise<RunResult> {
    const inRepo = cwd ? [] : ['-C', this.bare];
    return run(this.git, [...inRepo, ...args, ...tail], { timeoutMs, cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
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
}

/** Everything on this computer that rooms with a workspace share: the Docker engine, git, and one workspace per room. */
export class WorkspaceHost {
  readonly docker: Docker;
  private rooms = new Map<string, RoomWorkspace>();

  constructor(private opts: WorkspaceHostOptions) {
    this.docker = opts.docker ?? new Docker();
  }

  for(roomId: string, settings: WorkspaceSettings): RoomWorkspace {
    let workspace = this.rooms.get(roomId);
    if (!workspace) {
      workspace = new RoomWorkspace({
        roomId,
        settings,
        dataDir: this.opts.dataDir,
        docker: this.docker,
        gitBin: this.opts.gitBin,
        blockLocalNetwork: this.opts.blockLocalNetwork ?? true,
        guardImage: this.opts.guardImage,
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
    const listed = await this.docker.cli(['ps', '-a', '--filter', 'label=multiplayer.room', '--format', '{{.Names}}'], { timeoutMs: 60_000 });
    const mine = `-${seatOf(this.opts.dataDir)}`;
    const names = listed.stdout.split('\n').map((n) => n.trim()).filter((n) => /^mp-[\w.-]+$/.test(n) && n.endsWith(mine));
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
