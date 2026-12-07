// A stand-in for Boat (boat.dev), for the cloud service's tests. It speaks the part of Boat's HTTP API the cloud service
// uses (https://docs.boat.dev/api/v1.md, read 6 December 2026), and its "VMs" are folders on this computer with local
// processes in them. Each one has its own HOME, its own users, stand-ins for the system programs its setup uses (sudo,
// systemctl, useradd and the like: see fakeMachine.cjs), and a clean environment, as a new machine would.
//
// What it imitates of a machine:
//  - Commands run with bash in the machine's HOME, as its "user", with the env and stdin given, and a time limit. Like
//    Boat, it keeps a history of commands, without their env and stdin.
//  - The places the setup makes (/etc, /home/coop-*, /opt/co-op-mode, /usr/local/libexec/co-op-mode, /workspace and
//    /uploads) are in the machine's folder: sudo moves them there, in the arguments it is given.
//  - Users: "user", with passwordless sudo as Boat's has, and those the setup adds. Run as root, the fake gives the room's
//    user a real user id of its own and the kernel keeps it out of the host's files; run as anyone else, it models
//    that (see fakeMachine.cjs). `users` says which.
//  - "systemctl" keeps services written to /etc/systemd/system: "enable" marks one to start with the machine, "start"
//    runs its ExecStart as its User with its EnvironmentFile, again whenever it exits (Restart=always), in a process
//    group of its own.
//  - Stopping a machine ends every process in it and keeps its folder. Starting it again starts its enabled services, as
//    Boat says a resumed machine does. A crash ends every process and leaves the machine in "error".
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type State = 'provisioning' | 'ready' | 'archiving' | 'archived' | 'error';

/** The stand-ins for the machine's own programs, in fakeMachine.cjs. */
const MACHINE_PROGRAMS = ['sudo', 'systemctl', 'useradd', 'usermod', 'id', 'getent', 'passwd', 'chown', 'visudo', 'cat', 'ls'];
const FAKE_MACHINE = join(dirname(fileURLToPath(import.meta.url)), 'fakeMachine.cjs');

export interface FakeSandbox {
  id: string;
  name: string;
  labels: Record<string, string>;
  state: State;
  /** The machine's folder: its "/" for the places the setup makes, with home/user as HOME. */
  dir: string;
  home: string;
  created: Record<string, unknown>;
  ttlSeconds: number | null;
  patched: number;
  commands: Set<ChildProcess>;
}

export interface FakeBoat {
  url: string;
  port: number;
  root: string;
  /** How the machines' users are kept apart: by the kernel ("separate", when the tests run as root), or modeled ("shared"). */
  users: 'separate' | 'shared';
  sandboxes: Map<string, FakeSandbox>;
  /** Every command run, as Boat's history keeps it: the command, never its env or stdin. */
  history: { sandbox: string; command: string }[];
  /** How many times each kind of request came. */
  calls: Record<string, number>;
  /** Ends every process in a machine at once and leaves it in "error", as a machine that died would be. */
  crash(id: string): void;
  /** The process ids running in a machine's services. */
  servicePids(id: string): number[];
  close(): Promise<void>;
}

export interface FakeBoatOptions {
  key: string;
  port?: number;
  /** How the machines' users are kept apart. By default "separate" when this runs as root, and "shared" otherwise. */
  users?: 'separate' | 'shared';
  /** Folders to put on each machine's PATH, ahead of the system's: where node, the stand-in claude and the like are. */
  path: string[];
  /** More of each machine's environment, from its folder. */
  env?: (dir: string, home: string) => Record<string, string>;
  /** How long a machine takes to start or stop. */
  delayMs?: number;
}

export async function startFakeBoat(opts: FakeBoatOptions): Promise<FakeBoat> {
  const users = opts.users ?? ((process.env.FAKE_BOAT_USERS as 'separate' | 'shared' | undefined) || (process.getuid?.() === 0 ? 'separate' : 'shared'));
  if (users === 'separate' && process.getuid?.() !== 0) throw new Error('A fake Boat keeps its machines\' users apart by the kernel only when it runs as root.');
  const root = mkdtempSync(join(tmpdir(), 'fake-boat-'));
  // The room's user, with an id of its own, has to be able to reach its machine's folder.
  if (users === 'separate') chmodSync(root, 0o755);
  const sandboxes = new Map<string, FakeSandbox>();
  const idempotent = new Map<string, string>();
  const history: FakeBoat['history'] = [];
  const calls: Record<string, number> = {};
  const delay = opts.delayMs ?? 30;
  const machineEnv = (box: FakeSandbox): Record<string, string> => ({
    PATH: [join(box.dir, '.fake', 'bin'), ...opts.path, '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].join(':'),
    HOME: box.home,
    USER: 'user',
    LOGNAME: 'user',
    LANG: 'C.UTF-8',
    FAKE_ROOT: box.dir,
    FAKE_USER: 'user',
    FAKE_USERS: users,
    ...(opts.env?.(box.dir, box.home) ?? {}),
  });
  /** A new machine: Boat's "user" with its home, and the stand-ins for the system's programs on its PATH. */
  const makeMachine = (box: FakeSandbox): void => {
    for (const sub of ['home/user', 'etc/systemd/system', 'etc/sudoers.d', 'var/log', '.fake/bin']) mkdirSync(join(box.dir, sub), { recursive: true });
    writeFileSync(join(box.dir, 'etc/passwd'), `root:x:0:0:root:/root:/bin/bash\nuser:x:1000:1000::${box.home}:/bin/bash\n`);
    writeFileSync(join(box.dir, 'etc/group'), 'root:x:0:\nuser:x:1000:\nsudo:x:27:user\n');
    for (const name of MACHINE_PROGRAMS) {
      writeFileSync(join(box.dir, '.fake/bin', name), `#!/bin/sh\nexec '${process.execPath}' '${FAKE_MACHINE}' '${box.dir}' ${name} "$@"\n`);
      chmodSync(join(box.dir, '.fake/bin', name), 0o755);
    }
    writeFileSync(join(box.dir, 'machine-env.json'), JSON.stringify(machineEnv(box)));
  };

  const servicePids = (id: string): number[] => {
    const box = sandboxes.get(id);
    const run = box ? join(box.dir, 'run') : '';
    if (!box || !existsSync(run)) return [];
    return readdirSync(run).map((f) => Number(readFileSync(join(run, f), 'utf8'))).filter((pid) => pid > 0);
  };
  /** In "separate", the real user ids the machine's own users run as, whose processes are all the machine's. */
  const machineUids = (box: FakeSandbox): number[] => {
    try {
      return Object.values(JSON.parse(readFileSync(join(box.dir, 'etc/fake-real-ids.json'), 'utf8')) as Record<string, { uid: number }>).map((id) => id.uid);
    } catch {
      return [];
    }
  };
  const endAll = (box: FakeSandbox): void => {
    // Everything its users run, background programs included, as a machine that stops ends them.
    for (const uid of users === 'separate' ? machineUids(box) : []) {
      for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
        try {
          if (new RegExp(`^Uid:\\s+${uid}\\s`, 'm').test(readFileSync(`/proc/${pid}/status`, 'utf8'))) process.kill(Number(pid), 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
    for (const pid of servicePids(box.id)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    rmSync(join(box.dir, 'run'), { recursive: true, force: true });
    for (const child of box.commands) {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    box.commands.clear();
  };
  /** A resumed machine starts its enabled services by itself. */
  const bootServices = (box: FakeSandbox): void => {
    const enabled = join(box.dir, 'systemd-enabled');
    if (!existsSync(enabled)) return;
    for (const name of readdirSync(enabled)) {
      const child = spawn(join(box.dir, '.fake', 'bin', 'systemctl'), ['start', name], { env: machineEnv(box), stdio: 'ignore' });
      child.on('error', () => {});
    }
  };
  const view = (box: FakeSandbox) => ({ id: box.id, name: box.name, state: box.state, labels: box.labels, ttlSeconds: box.ttlSeconds, type: box.created.type ?? 'default' });

  const runCommand = (box: FakeSandbox, body: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      const env = { ...machineEnv(box), ...((body.env as Record<string, string>) ?? {}) };
      const child = spawn('bash', ['-c', String(body.command ?? '')], { cwd: box.home, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      box.commands.add(child);
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      child.stdout!.on('data', (c: Buffer) => (stdout += c.toString()));
      child.stderr!.on('data', (c: Buffer) => (stderr += c.toString()));
      const timer = setTimeout(
        () => {
          timedOut = true;
          try {
            process.kill(-child.pid!, 'SIGKILL');
          } catch {
            /* gone */
          }
        },
        Math.min(600, Number(body.timeoutSeconds) || 30) * 1000,
      );
      child.stdin!.on('error', () => {});
      child.stdin!.end(typeof body.stdin === 'string' ? body.stdin : '');
      child.on('close', (code) => {
        clearTimeout(timer);
        box.commands.delete(child);
        resolve({ ok: true, type: 'command.finished', success: code === 0, exitCode: code, stdout, stderr, timedOut });
      });
    });

  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', async () => {
      const send = (status: number, body: Record<string, unknown>) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      const fail = (status: number, code: string, message: string) => send(status, { ok: false, type: 'sandbox.error', status, code, message, error: { code, message, details: {} }, requestId: 'req_fake' });
      if (req.headers.authorization !== `Bearer ${opts.key}`) return fail(401, 'unauthorized', 'Missing or invalid token.');
      let body: Record<string, unknown> = {};
      try {
        body = parts.length ? (JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>) : {};
      } catch {
        return fail(400, 'invalid_json', 'The body is not JSON.');
      }
      const url = new URL(req.url ?? '/', 'http://boat');
      const path = url.pathname.replace(/^\/api\/v1/, '');
      const [, , id, action] = path.split('/');
      const kind = `${req.method} ${action ?? (id ? 'sandbox' : 'sandboxes')}`;
      calls[kind] = (calls[kind] ?? 0) + 1;
      if (!path.startsWith('/sandboxes')) return fail(404, 'not_found', 'Not found.');
      if (!id) {
        if (req.method === 'GET') {
          const [key, value] = (url.searchParams.get('label') ?? '').split('=');
          const found = [...sandboxes.values()].filter((b) => !key || b.labels[key] === value);
          return send(200, { ok: true, type: 'sandbox.list', sandboxes: found.map(view), pageInfo: { hasMore: false, nextCursor: null, limit: 100 } });
        }
        if (req.method !== 'POST') return fail(405, 'method', 'No.');
        const again = req.headers['idempotency-key'];
        if (typeof again === 'string' && idempotent.has(again)) {
          const box = sandboxes.get(idempotent.get(again)!);
          if (box) return send(200, { ok: true, type: 'sandbox.created', status: box.state, ttlSeconds: box.ttlSeconds, sandbox: view(box) });
        }
        const sid = `sbx_${randomBytes(6).toString('hex')}`;
        const dir = join(root, sid);
        const home = join(dir, 'home', 'user');
        const box: FakeSandbox = {
          id: sid,
          name: String(body.name ?? ''),
          labels: (body.labels as Record<string, string>) ?? {},
          state: 'provisioning',
          dir,
          home,
          created: body,
          ttlSeconds: (body.ttlSeconds as number | null) ?? 3600,
          patched: 0,
          commands: new Set(),
        };
        makeMachine(box);
        sandboxes.set(sid, box);
        if (typeof again === 'string') idempotent.set(again, sid);
        setTimeout(() => box.state === 'provisioning' && (box.state = 'ready'), delay);
        return send(201, { ok: true, type: 'sandbox.created', status: 'provisioning', ttlSeconds: box.ttlSeconds, sandbox: view(box) });
      }
      const box = sandboxes.get(id);
      if (!box) return fail(404, 'not_found', 'No such sandbox, or not visible to your account.');
      if (!action) {
        if (req.method === 'GET') return send(200, { ok: true, type: 'sandbox.info', sandbox: view(box) });
        if (req.method === 'PATCH') {
          box.patched += 1;
          if (body.ttlSeconds !== undefined) box.ttlSeconds = body.ttlSeconds as number | null;
          return send(200, { ok: true, type: 'sandbox.updated', sandbox: view(box) });
        }
        if (req.method === 'DELETE') {
          if (req.headers['x-ascii-confirm-delete'] !== id) return fail(409, 'confirm_delete_mismatch', 'X-Ascii-Confirm-Delete must be the sandbox id.');
          endAll(box);
          sandboxes.delete(id);
          rmSync(box.dir, { recursive: true, force: true });
          return send(202, { ok: true, type: 'deletion.accepted', operationId: `bdop_${randomBytes(16).toString('hex')}` });
        }
      }
      if (action === 'stop' && req.method === 'POST') {
        if (box.state === 'archived') return send(200, { ok: true, type: 'stop.status', id: 'stp_none', stop: { id: 'stp_none', status: 'completed' } });
        box.state = 'archiving';
        endAll(box);
        setTimeout(() => (box.state = 'archived'), delay);
        return send(202, { ok: true, type: 'stop.started', id: 'stp_fake', stop: { id: 'stp_fake', status: 'pending' } });
      }
      if (action === 'resume' && req.method === 'POST') {
        if (box.state === 'ready') return send(200, { ok: true, type: 'sandbox.resumed', id, status: 'ready', sandbox: view(box) });
        if (box.state !== 'archived' && box.state !== 'error') return fail(409, 'sandbox_busy', `The sandbox is ${box.state}.`);
        box.state = 'provisioning';
        if (body.ttlSeconds !== undefined) box.ttlSeconds = body.ttlSeconds as number | null;
        setTimeout(() => {
          if (box.state !== 'provisioning') return;
          box.state = 'ready';
          bootServices(box);
        }, delay);
        return send(202, { ok: true, type: 'sandbox.resuming', id, status: 'provisioning', sandbox: view(box) });
      }
      if (action === 'commands' && req.method === 'POST') {
        if (box.state !== 'ready') return fail(409, box.state === 'provisioning' ? 'sandbox_starting' : 'machine_not_running', `The sandbox is ${box.state}.`);
        history.push({ sandbox: id, command: String(body.command ?? '') });
        return send(200, await runCommand(box, body));
      }
      return fail(404, 'not_found', 'Not found.');
    });
  });
  const port = await new Promise<number>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  return {
    url: `http://127.0.0.1:${port}/api/v1`,
    port,
    root,
    users,
    sandboxes,
    history,
    calls,
    servicePids,
    crash: (id) => {
      const box = sandboxes.get(id);
      if (!box) return;
      endAll(box);
      box.state = 'error';
    },
    close: () =>
      new Promise((done) => {
        for (const box of sandboxes.values()) endAll(box);
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
