// A stand-in for Boat (boat.dev), for the cloud service's tests. It speaks the part of Boat's HTTP API the cloud service
// uses (https://docs.boat.dev/api/v1.md, read 6 December 2026), and its "VMs" are folders on this computer with local
// processes in them. Each one has its own HOME, a few stand-ins for system programs (sudo and systemctl), and a clean
// environment, as a new machine would.
//
// What it imitates of a machine:
//  - Commands run with bash in the machine's HOME, with the env and stdin given, and a time limit. Like Boat, it keeps a
//    history of commands, without their env and stdin.
//  - "sudo" runs the command as it is, with /etc, /workspace and /uploads moved into the machine's folder.
//  - "systemctl" keeps services written to /etc/systemd/system: "enable" marks one to start with the machine, "start"
//    runs its ExecStart with its EnvironmentFile, again whenever it exits (Restart=always), in a process group of its own.
//  - Stopping a machine ends every process in it and keeps its folder. Starting it again starts its enabled services, as
//    Boat says a resumed machine does. A crash ends every process and leaves the machine in "error".
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';

type State = 'provisioning' | 'ready' | 'archiving' | 'archived' | 'error';

export interface FakeSandbox {
  id: string;
  name: string;
  labels: Record<string, string>;
  state: State;
  /** The machine's folder: its "/" for the places sudo moves, with home/user as HOME. */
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

const SUDO = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const root = process.env.FAKE_ROOT;
let args = process.argv.slice(2);
while (args.length && args[0].startsWith('-')) args.shift();
args = args.map((a) => (/^\\/(etc|workspace|uploads)(\\/|$)/.test(a) ? root + a : a));
const done = spawnSync(args[0], args.slice(1), { stdio: 'inherit' });
process.exit(done.status === null ? 1 : done.status);
`;

const SYSTEMCTL = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, openSync } = require('node:fs');
const { join } = require('node:path');
const root = process.env.FAKE_ROOT;
const words = process.argv.slice(2).filter((a) => a !== '--quiet' && a !== '--no-pager');
const now = words.includes('--now');
const [command, ...names] = words.filter((a) => a !== '--now');
const unit = (n) => join(root, 'etc/systemd/system', n.replace(/\\.service$/, '') + '.service');
const pidFile = (n) => join(root, 'run', n.replace(/\\.service$/, '') + '.pid');
const alive = (n) => { try { const pid = Number(readFileSync(pidFile(n), 'utf8')); process.kill(pid, 0); return pid; } catch { return 0; } };
function start(n) {
  if (alive(n)) return;
  if (!existsSync(unit(n))) { console.error('Unit ' + n + ' not found.'); process.exit(5); }
  mkdirSync(join(root, 'run'), { recursive: true });
  mkdirSync(join(root, 'var/log'), { recursive: true });
  const log = openSync(join(root, 'var/log', n.replace(/\\.service$/, '') + '.log'), 'a');
  // A service starts from the machine's own environment, not from that of whoever started it.
  const env = JSON.parse(readFileSync(join(root, 'machine-env.json'), 'utf8'));
  const child = spawn(process.execPath, [join(__dirname, 'supervise.js'), unit(n)], { detached: true, stdio: ['ignore', log, log], env });
  writeFileSync(pidFile(n), String(child.pid));
  child.unref();
}
function stop(n) {
  const pid = alive(n);
  if (pid) { try { process.kill(-pid, 'SIGTERM'); } catch {} }
  rmSync(pidFile(n), { force: true });
}
switch (command) {
  case 'daemon-reload': break;
  case 'enable': for (const n of names) { mkdirSync(join(root, 'systemd-enabled'), { recursive: true }); writeFileSync(join(root, 'systemd-enabled', n.replace(/\\.service$/, '')), ''); if (now) start(n); } break;
  case 'disable': for (const n of names) rmSync(join(root, 'systemd-enabled', n.replace(/\\.service$/, '')), { force: true }); break;
  case 'start': for (const n of names) start(n); break;
  case 'stop': for (const n of names) stop(n); break;
  case 'restart': for (const n of names) { stop(n); start(n); } break;
  case 'is-active': process.exit(names.every((n) => alive(n)) ? 0 : 3);
  default: console.error('fake systemctl: ' + command + ' is not done here'); process.exit(1);
}
`;

const SUPERVISE = `const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const unitFile = process.argv[2];
const read = () => {
  const lines = readFileSync(unitFile, 'utf8').split('\\n');
  const value = (key) => (lines.find((l) => l.startsWith(key + '=')) || '').slice(key.length + 1).trim();
  const env = { ...process.env };
  const file = value('EnvironmentFile');
  if (file) for (const line of readFileSync(file, 'utf8').split('\\n')) { const at = line.indexOf('='); if (at > 0) env[line.slice(0, at)] = line.slice(at + 1); }
  return { argv: value('ExecStart').split(/\\s+/).filter(Boolean), cwd: value('WorkingDirectory') || undefined, env, wait: Number(value('RestartSec') || 1) * 1000 };
};
let child = null;
let stopping = false;
const run = () => {
  const unit = read();
  child = spawn(unit.argv[0], unit.argv.slice(1), { cwd: unit.cwd, env: unit.env, stdio: 'inherit' });
  child.on('exit', () => { if (!stopping) setTimeout(run, unit.wait); });
};
process.on('SIGTERM', () => { stopping = true; if (child) child.kill('SIGTERM'); setTimeout(() => process.exit(0), 200); });
run();
`;

export interface FakeBoatOptions {
  key: string;
  port?: number;
  /** Folders to put on each machine's PATH, ahead of the system's: where node, the stand-in claude and the like are. */
  path: string[];
  /** More of each machine's environment, from its folder. */
  env?: (dir: string, home: string) => Record<string, string>;
  /** How long a machine takes to start or stop. */
  delayMs?: number;
}

export async function startFakeBoat(opts: FakeBoatOptions): Promise<FakeBoat> {
  const root = mkdtempSync(join(tmpdir(), 'fake-boat-'));
  const shims = join(root, '_shims');
  mkdirSync(shims);
  for (const [name, text] of [['sudo', SUDO], ['systemctl', SYSTEMCTL]] as const) {
    writeFileSync(join(shims, name), text);
    chmodSync(join(shims, name), 0o755);
  }
  writeFileSync(join(shims, 'supervise.js'), SUPERVISE);
  const sandboxes = new Map<string, FakeSandbox>();
  const idempotent = new Map<string, string>();
  const history: FakeBoat['history'] = [];
  const calls: Record<string, number> = {};
  const delay = opts.delayMs ?? 30;
  const machineEnv = (box: FakeSandbox): Record<string, string> => ({
    PATH: [shims, ...opts.path, '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    HOME: box.home,
    USER: 'user',
    LOGNAME: 'user',
    LANG: 'C.UTF-8',
    FAKE_ROOT: box.dir,
    ...(opts.env?.(box.dir, box.home) ?? {}),
  });

  const servicePids = (id: string): number[] => {
    const box = sandboxes.get(id);
    const run = box ? join(box.dir, 'run') : '';
    if (!box || !existsSync(run)) return [];
    return readdirSync(run).map((f) => Number(readFileSync(join(run, f), 'utf8'))).filter((pid) => pid > 0);
  };
  const endAll = (box: FakeSandbox): void => {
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
      const child = spawn(join(shims, 'systemctl'), ['start', name], { env: machineEnv(box), stdio: 'ignore' });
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
        for (const sub of ['home/user', 'etc/systemd/system', 'var/log']) mkdirSync(join(dir, sub), { recursive: true });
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
        writeFileSync(join(dir, 'machine-env.json'), JSON.stringify(machineEnv(box)));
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
