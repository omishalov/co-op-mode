// The programs a fake Boat machine has in place of the system's own: sudo, systemctl, and the tools for users and
// files that the machine's setup uses. Each machine is a folder on this computer, and this file is started as
//   node fakeMachine.cjs <the machine's folder> <program> [argument...]
// by a small script of that program's name on the machine's PATH (see fakeBoat.ts).
//
// The machine has users of its own, in <folder>/etc/passwd and <folder>/etc/group. How far they are kept apart
// depends on how the tests run:
//  - "separate", when the fake Boat runs as root: the room's user runs as a real user id of its own, so the kernel
//    itself refuses it whatever another user's files are closed to. The host's user runs as root with every capability
//    taken away but the two that switching user needs, standing in for sudo, which is set-user-ID root on a real
//    machine: it owns its own files, and the kernel refuses it the room's as it would on a real machine.
//  - "shared", otherwise: everything runs as the one user the tests run as, and the kernel refuses nothing. The users
//    are then modeled: chown records an owner for each file, and this machine's cat and ls refuse, as the kernel
//    would, what the recorded owner and the file's real mode close to whoever reads it. Nothing else is checked.
// Either way, sudo follows the rules the setup wrote in <folder>/etc/sudoers.d, beside one of Boat's own that its
// "user" may run anything, and refuses whatever runs with no_new_privs, as sudo does.
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { dirname, join, relative, resolve } = require('node:path');

const root = process.argv[2];
const program = process.argv[3];
const args = process.argv.slice(4);
const machineEnv = () => JSON.parse(fs.readFileSync(join(root, 'machine-env.json'), 'utf8'));
const separate = machineEnv().FAKE_USERS === 'separate';
/** The one user that sudo lets start programs as another, which therefore keeps the capabilities to switch. */
const SWITCHER = 'coop-host';

// ---- The machine's users ------------------------------------------------------------------------------------------

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const users = () =>
  lines(join(root, 'etc/passwd')).map((line) => {
    const [name, , uid, gid, , home, shell] = line.split(':');
    return { name, uid: Number(uid), gid: Number(gid), home, shell };
  });
const groups = () =>
  lines(join(root, 'etc/group')).map((line) => {
    const [name, , gid, members = ''] = line.split(':');
    return { name, gid: Number(gid), members: members.split(',').filter(Boolean) };
  });
const user = (name) => users().find((u) => u.name === name);
const groupOf = (gid) => groups().find((g) => g.gid === gid);
const writeGroups = (all) => fs.writeFileSync(join(root, 'etc/group'), all.map((g) => `${g.name}:x:${g.gid}:${g.members.join(',')}`).join('\n') + '\n');
/** In "separate", the real ids a user's programs run as. Users with none run as root. */
const realIdsFile = join(root, 'etc/fake-real-ids.json');
const realIds = () => (fs.existsSync(realIdsFile) ? JSON.parse(fs.readFileSync(realIdsFile, 'utf8')) : {});
const realOf = (name) => realIds()[name] ?? { uid: 0, gid: 0 };

function noNewPrivs() {
  try {
    return /^NoNewPrivs:\s*1$/m.test(fs.readFileSync('/proc/self/status', 'utf8'));
  } catch {
    return false;
  }
}

/** Who is running this. In "separate" a real id says so; otherwise the name sudo and systemd hand on, or no_new_privs, which only the room's programs have. */
function whoami() {
  if (separate && process.getuid() !== 0) {
    const found = Object.entries(realIds()).find(([, id]) => id.uid === process.getuid());
    return found ? found[0] : String(process.getuid());
  }
  if (process.env.FAKE_USER) return process.env.FAKE_USER;
  return noNewPrivs() ? 'coop-room' : 'user';
}

/** Places the setup makes, which are in the machine's folder. */
const MAPPED = /^\/(etc|workspace|uploads|home\/coop-[a-z]+|opt\/co-op-mode|usr\/local\/libexec\/co-op-mode)(\/|$)/;
const place = (path) => (typeof path === 'string' && MAPPED.test(path) ? join(root, path) : path);

/** The program and arguments that run `argv` as `name`: through setpriv in "separate", as it is in "shared". */
function asUser(name, argv) {
  if (!separate) return argv;
  if (name === SWITCHER) return ['setpriv', '--inh-caps=-all,+setuid,+setgid', '--ambient-caps=-all,+setuid,+setgid', '--bounding-set=-all,+setuid,+setgid', '--', ...argv];
  const id = realIds()[name];
  return id ? ['setpriv', `--reuid=${id.uid}`, `--regid=${id.gid}`, '--clear-groups', '--inh-caps=-all', '--', ...argv] : argv;
}

/** The environment a user's programs start with: the machine's own, as sudo and systemd give it, with that user's HOME and name. */
function envFor(name, more = {}) {
  const u = user(name);
  return { ...machineEnv(), HOME: u.home, USER: name, LOGNAME: name, SHELL: u.shell, FAKE_USER: name, ...more };
}

// ---- Owners, as chown records them, and the checks cat and ls make with them in "shared" ---------------------------

const ownersFile = join(root, 'etc/fake-owners.json');
const owners = () => (fs.existsSync(ownersFile) ? JSON.parse(fs.readFileSync(ownersFile, 'utf8')) : {});
const key = (st) => `${st.dev}:${st.ino}`;
/** A file's owner: the one chown gave it, or else its folder's, as a file a program makes belongs to whoever works there. */
function ownerOf(path) {
  const known = owners();
  for (let at = path; at.startsWith(root); at = dirname(at)) {
    try {
      const found = known[key(fs.statSync(at))];
      if (found) return found;
    } catch {
      /* not there */
    }
    if (at === root) break;
  }
  return { user: 'root', group: 'root' };
}
/** Whether `who` may read `path` (and, for a folder, list it), by the modeled owners and the real modes. */
function mayRead(path, who) {
  if (who === 'root' || who === 'user') return true;
  let full;
  try {
    full = fs.realpathSync(resolve(path));
  } catch {
    return true; // missing: the real program says so
  }
  if (full !== root && !full.startsWith(`${root}/`)) return true;
  const u = user(who);
  const steps = relative(root, full).split('/').filter(Boolean);
  let at = root;
  for (let i = 0; i < steps.length; i++) {
    at = join(at, steps[i]);
    const st = fs.statSync(at);
    const owner = ownerOf(at);
    const bits = owner.user === who ? (st.mode >> 6) & 7 : u && groupOf(u.gid)?.name === owner.group ? (st.mode >> 3) & 7 : st.mode & 7;
    const need = i < steps.length - 1 ? 1 : 4;
    if ((bits & need) !== need) return false;
  }
  return true;
}

// ---- sudo's rules ---------------------------------------------------------------------------------------------------

function sudoRules() {
  // Boat's own: its "user" has passwordless sudo.
  const rules = [{ who: 'user', runas: ['ALL'], commands: ['ALL'] }];
  const dir = join(root, 'etc/sudoers.d');
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    // sudo reads no file whose name has a dot or ends with "~".
    if (name.includes('.') || name.endsWith('~')) continue;
    for (const line of fs.readFileSync(join(dir, name), 'utf8').split('\n')) {
      const rule = /^\s*([A-Za-z0-9_%-]+)\s+ALL\s*=\s*\(([^)]*)\)\s*NOPASSWD:\s*(.+?)\s*$/.exec(line);
      if (rule) rules.push({ who: rule[1], runas: rule[2].split(',').map((r) => r.trim().split(':')[0]), commands: rule[3].split(',').map((c) => c.trim()) });
    }
  }
  return rules;
}

// ---- The programs ---------------------------------------------------------------------------------------------------

function sudo() {
  const rest = [...args];
  let target = 'root';
  let list = false;
  let listFor = null;
  while (rest.length && rest[0].startsWith('-')) {
    const flag = rest.shift();
    if (flag === '--') break;
    if (flag === '-n') continue;
    if (flag === '-u') target = rest.shift();
    else if (flag === '-l') list = true;
    else if (flag === '-U') listFor = rest.shift();
    else if (flag === '-E' || flag.startsWith('--preserve-env')) return fail('sudo: sorry, you are not allowed to preserve the environment');
    else return fail(`fake sudo: ${flag} is not done here`);
  }
  if (noNewPrivs()) {
    console.error('sudo: The "no new privileges" flag is set, which prevents sudo from running as root.');
    process.exit(1);
  }
  const caller = whoami();
  const rules = sudoRules();
  if (list) {
    const whose = listFor ?? caller;
    if (whose !== caller && caller !== 'user' && caller !== 'root') return fail('sudo: you are not allowed to list the privileges of other users');
    const mine = rules.filter((r) => r.who === whose);
    if (!mine.length) console.log(`User ${whose} is not allowed to run sudo on fake-boat.`);
    else {
      console.log(`User ${whose} may run the following commands on fake-boat:`);
      for (const r of mine) console.log(`    (${r.runas.join(', ')}) NOPASSWD: ${r.commands.join(', ')}`);
    }
    process.exit(0);
  }
  if (!rest.length) return fail('usage: sudo [-n] [-u user] [--] command');
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) return fail(`sudo: sorry, you are not allowed to set the following environment variables: ${rest[0].split('=')[0]}`);
  if (!user(target)) return fail(`sudo: unknown user ${target}`);
  const argv = rest.map(place);
  const allowed = rules.some((r) => r.who === caller && (r.runas.includes('ALL') || r.runas.includes(target)) && r.commands.some((c) => c === 'ALL' || place(c) === argv[0]));
  if (!allowed) return fail('sudo: a password is required');
  const [bin, ...more] = asUser(target, argv);
  const child = spawn(bin, more, { stdio: 'inherit', env: envFor(target, { SUDO_USER: caller }) });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('error', () => fail(`sudo: ${argv[0]}: command not found`));
  child.on('exit', (code, signal) => process.exit(code ?? 128 + (require('node:os').constants.signals[signal] ?? 1)));
}

function systemctl() {
  const words = args.filter((a) => a !== '--quiet' && a !== '--no-pager');
  const now = words.includes('--now');
  const [command, ...names] = words.filter((a) => a !== '--now');
  const base = (n) => n.replace(/\.service$/, '');
  const unit = (n) => join(root, 'etc/systemd/system', `${base(n)}.service`);
  const pidFile = (n) => join(root, 'run', `${base(n)}.pid`);
  const alive = (n) => {
    try {
      const pid = Number(fs.readFileSync(pidFile(n), 'utf8'));
      process.kill(pid, 0);
      return pid;
    } catch {
      return 0;
    }
  };
  const start = (n) => {
    if (alive(n)) return;
    if (!fs.existsSync(unit(n))) fail(`Unit ${n} not found.`, 5);
    fs.mkdirSync(join(root, 'run'), { recursive: true });
    fs.mkdirSync(join(root, 'var/log'), { recursive: true });
    const log = fs.openSync(join(root, 'var/log', `${base(n)}.log`), 'a');
    // A service starts from the machine's own environment, not from that of whoever started it.
    const child = spawn(process.execPath, [__filename, root, 'supervise', unit(n)], { detached: true, stdio: ['ignore', log, log], env: machineEnv() });
    fs.writeFileSync(pidFile(n), String(child.pid));
    child.unref();
  };
  const stop = (n) => {
    const pid = alive(n);
    if (pid) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
    fs.rmSync(pidFile(n), { force: true });
  };
  const enabled = join(root, 'systemd-enabled');
  switch (command) {
    case 'daemon-reload':
      break;
    case 'enable':
      for (const n of names) {
        fs.mkdirSync(enabled, { recursive: true });
        fs.writeFileSync(join(enabled, base(n)), '');
        if (now) start(n);
      }
      break;
    case 'disable':
      for (const n of names) fs.rmSync(join(enabled, base(n)), { force: true });
      break;
    case 'start':
      names.forEach(start);
      break;
    case 'stop':
      names.forEach(stop);
      break;
    case 'restart':
      for (const n of names) {
        stop(n);
        start(n);
      }
      break;
    case 'is-active':
      process.exit(names.every((n) => alive(n)) ? 0 : 3);
      break;
    default:
      fail(`fake systemctl: ${command} is not done here`);
  }
}

/** Runs a unit's ExecStart as its User, with its EnvironmentFile, again whenever it exits (Restart=always). */
function supervise() {
  const unitFile = args[0];
  const read = () => {
    const unitLines = fs.readFileSync(unitFile, 'utf8').split('\n');
    const value = (name) => (unitLines.find((l) => l.startsWith(`${name}=`)) ?? '').slice(name.length + 1).trim();
    const who = value('User') || 'root';
    const env = who === 'root' ? machineEnv() : envFor(who);
    const file = place(value('EnvironmentFile'));
    if (file) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const at = line.indexOf('=');
        if (at > 0 && !line.startsWith('#')) env[line.slice(0, at)] = line.slice(at + 1);
      }
    }
    return {
      argv: asUser(who, value('ExecStart').split(/\s+/).filter(Boolean).map(place)),
      cwd: place(value('WorkingDirectory')) || undefined,
      env,
      umask: value('UMask') ? parseInt(value('UMask'), 8) : null,
      wait: Number(value('RestartSec') || 1) * 1000,
    };
  };
  let child = null;
  let stopping = false;
  const run = () => {
    const unit = read();
    if (unit.umask !== null) process.umask(unit.umask);
    child = spawn(unit.argv[0], unit.argv.slice(1), { cwd: unit.cwd, env: unit.env, stdio: 'inherit' });
    child.on('exit', () => {
      if (!stopping) setTimeout(run, unit.wait);
    });
  };
  process.on('SIGTERM', () => {
    stopping = true;
    if (child) child.kill('SIGTERM');
    setTimeout(() => process.exit(0), 200);
  });
  run();
}

function useradd() {
  const rest = [...args];
  const name = rest.pop();
  const opt = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined);
  if (user(name)) fail(`useradd: user '${name}' already exists`, 9);
  const taken = new Set(users().map((u) => u.uid));
  let uid = rest.includes('--system') ? 999 : 1001;
  while (taken.has(uid)) uid += rest.includes('--system') ? -1 : 1;
  const all = groups();
  let gid;
  if (opt('--gid')) {
    const g = all.find((x) => x.name === opt('--gid'));
    if (!g) fail(`useradd: group '${opt('--gid')}' does not exist`, 6);
    gid = g.gid;
  } else {
    if (all.some((g) => g.name === name)) fail(`useradd: group ${name} exists - if you want to add this user to that group, use -g.`, 9);
    gid = uid;
    all.push({ name, gid, members: [] });
    writeGroups(all);
  }
  const home = opt('--home-dir') ?? `/home/${name}`;
  fs.appendFileSync(join(root, 'etc/passwd'), `${name}:x:${uid}:${gid}::${home}:${opt('--shell') ?? '/bin/sh'}\n`);
  if (separate && name !== SWITCHER) {
    // A real id of its own, which no account on this computer has.
    const ids = realIds();
    const base = 3_000_000 + (process.pid % 100_000) * 10;
    let real = base;
    while (Object.values(ids).some((id) => id.uid === real)) real += 1;
    ids[name] = { uid: real, gid: real };
    fs.writeFileSync(realIdsFile, JSON.stringify(ids));
  }
  if (rest.includes('--create-home')) {
    fs.mkdirSync(home, { recursive: true, mode: 0o750 });
    fs.chmodSync(home, 0o750);
    record(home, name, groupOf(gid).name);
  }
}

function usermod() {
  const rest = [...args];
  const name = rest.pop();
  if (!user(name)) fail(`usermod: user '${name}' does not exist`, 6);
  const at = rest.findIndex((a) => a === '--groups' || a === '-G');
  if (at < 0) fail('fake usermod: only --groups is done here');
  const wanted = (rest[at + 1] ?? '').split(',').filter(Boolean);
  const append = rest.includes('-a') || rest.includes('--append');
  writeGroups(groups().map((g) => ({ ...g, members: wanted.includes(g.name) ? [...new Set([...g.members, name])] : append ? g.members : g.members.filter((m) => m !== name) })));
}

function id() {
  const flags = args.filter((a) => a.startsWith('-')).join('').replace(/-/g, '');
  const name = args.find((a) => !a.startsWith('-')) ?? whoami();
  const u = user(name);
  if (!u) fail(`id: '${name}': no such user`);
  const own = groupOf(u.gid);
  const extra = groups().filter((g) => g.members.includes(name) && g.gid !== u.gid);
  const all = [own, ...extra];
  if (flags.includes('u')) console.log(flags.includes('n') ? u.name : u.uid);
  else if (flags.includes('G')) console.log(all.map((g) => (flags.includes('n') ? g.name : g.gid)).join(' '));
  else if (flags.includes('g')) console.log(flags.includes('n') ? own.name : own.gid);
  else console.log(`uid=${u.uid}(${u.name}) gid=${own.gid}(${own.name}) groups=${all.map((g) => `${g.gid}(${g.name})`).join(',')}`);
}

function getent() {
  const [db, name] = args;
  const file = db === 'passwd' ? 'etc/passwd' : db === 'group' ? 'etc/group' : null;
  const line = file && lines(join(root, file)).find((l) => l.split(':')[0] === name);
  if (!line) process.exit(2);
  console.log(line);
}

function passwd() {
  // Every account on the fake machine is locked, as useradd leaves a new one.
  const name = args.find((a) => !a.startsWith('-'));
  if (!user(name)) fail(`passwd: user '${name}' does not exist`);
  if (args.includes('--status') || args.includes('-S')) console.log(`${name} L 2026-12-06 0 99999 7 -1`);
}

function record(path, owner, group) {
  const known = owners();
  known[key(fs.statSync(path))] = { user: owner, group };
  fs.writeFileSync(ownersFile, JSON.stringify(known));
}

function chown() {
  const flags = args.filter((a) => a.startsWith('-'));
  const [spec, ...paths] = args.filter((a) => !a.startsWith('-'));
  const [owner, group = owner] = spec.split(':');
  if (!user(owner)) fail(`chown: invalid user: '${spec}'`);
  if (!groups().some((g) => g.name === group)) fail(`chown: invalid group: '${spec}'`);
  for (const path of paths) {
    if (!fs.existsSync(path)) fail(`chown: cannot access '${path}': No such file or directory`);
    record(path, owner, group);
  }
  if (separate) {
    const ids = realOf(owner);
    const gid = realOf(group).gid;
    const done = spawnSync(systemProgram('chown'), [...flags, `${ids.uid}:${gid}`, ...paths], { stdio: 'inherit', argv0: 'chown' });
    process.exit(done.status ?? 1);
  }
}

function visudo() {
  // sudo's own checker where this computer has one, which reads the file without needing root.
  if (fs.existsSync('/usr/sbin/visudo')) {
    const done = spawnSync('/usr/sbin/visudo', args, { stdio: 'inherit' });
    process.exit(done.status ?? 1);
  }
  const file = args[args.indexOf('-cf') + 1] ?? args[args.length - 1];
  const bad = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#') && !/^Defaults\S*\s+\S/.test(l) && !/^\S+\s+ALL=\([^)]+\)\s+NOPASSWD:\s+\S+$/.test(l));
  if (bad.length) fail(`${file}: syntax error near line: ${bad[0]}`);
  console.log(`${file}: parsed OK`);
}

/** cat and ls: in "shared", refused what the modeled owners close to the reader; then the real one. */
function reader(name) {
  if (!separate) {
    const me = whoami();
    const paths = args.filter((a) => !a.startsWith('-') || a === '-');
    for (const path of name === 'ls' && !paths.length ? ['.'] : paths) {
      if (path === '-' || mayRead(path, me)) continue;
      console.error(name === 'ls' ? `ls: cannot open directory '${path}': Permission denied` : `cat: ${path}: Permission denied`);
      process.exit(name === 'ls' ? 2 : 1);
    }
  }
  const done = spawnSync(systemProgram(name), args, { stdio: 'inherit', argv0: name });
  process.exit(done.status ?? 1);
}

/** This computer's own program of that name, not the stand-in on the machine's PATH. */
const systemProgram = (name) => ['/usr/bin', '/bin'].map((d) => join(d, name)).find((p) => fs.existsSync(p)) ?? name;

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

const programs = { sudo, systemctl, supervise, useradd, usermod, id, getent, passwd, chown, visudo, cat: () => reader('cat'), ls: () => reader('ls') };
if (!programs[program]) fail(`fake machine: no program ${program}`);
programs[program]();
