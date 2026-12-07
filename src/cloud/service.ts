import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { CloudRoom } from '../protocol.ts';
import { clientAddress } from '../relay/address.ts';
import { GuessLimit, slowDownMessage } from '../relay/guesses.ts';
import { githubFullName, githubRepoFrom } from '../protocol.ts';
import { looksLikePass, readPass } from '../passes.ts';
import { GitHubApp, type GitHubAppSettings } from './github.ts';
import { proxyGit, type GitAccess } from './gitProxy.ts';
import { ProviderError, roomLabels, type VmProvider, type VmState } from './provider.ts';
import { proxyModel } from './proxy.ts';
import { createSignIn } from './signIn.ts';
import { RelayLink } from './relayLink.ts';
import { CloudState, hashToken, monthOf, type RoomRecord } from './state.ts';
import { sendFavicon, sendStatus, statusAllowed, statusPage, type StatusView } from './status.ts';
import { setUpMachine } from './vmSetup.ts';

/** Everything the cloud service is told when it starts. See cli.ts for where each comes from. */
export interface CloudSettings {
  /** The relay, wss://… */
  relay: string;
  /** The secret the relay was given for its cloud service. */
  secret: string;
  /** This service's own address, which rooms' machines reach the model proxy at. */
  publicUrl: string;
  /** The operator's Anthropic key, and where the model API is. */
  anthropicKey: string;
  anthropicUrl: string;
  /** The status page's password. Without one the page is off. */
  statusPassword: string | null;
  /** The most a room may spend in any 24 hours, and all rooms in a calendar month, in dollars. */
  roomLimitUsd: number;
  monthlyLimitUsd: number;
  /** How many rooms' machines may be awake at once. */
  maxVms: number;
  /** How long a room's machine stays awake with nothing to do. */
  idleMs: number;
  /** Where the service keeps its record. Null keeps it in memory, for tests. */
  dataDir: string | null;
  port: number;
  host: string;
  /** How many proxies sit in front of the service, for counting wrong status passwords by the visitor's address. */
  trustProxies?: number;
  /**
   * The Co-op Mode GitHub App, when the operator has given the service its settings and secrets: then the service has
   * a git proxy at /git and the GitHub sign-in at /github, and rooms can reach their repository through the app. Left
   * out, there is neither, and everything is as it was before protocol 18.
   */
  github?: GitHubAppSettings | null;
}

export interface CloudOptions extends CloudSettings {
  provider: VmProvider;
  log?: (line: string) => void;
  now?: () => number;
  /** How often the room loop looks at every room. Five seconds. */
  tickMs?: number;
  /** How long a machine or a room the relay no longer lists is kept before it is deleted. A day. */
  orphanMs?: number;
  /** How often the provider's own auto-stop is moved on while a room is busy. Fifteen minutes. */
  extendMs?: number;
  /** How long a machine may be awake with messages waiting and its host not connected before it is set up again. */
  repairMs?: number;
}

export interface RunningCloud {
  port: number;
  state: CloudState;
  link: RelayLink;
  /** The GitHub App's side of the service, when it has one. */
  github: GitHubApp | null;
  /** Runs the room loop once, now, and waits for what it started. */
  tick(): Promise<void>;
  status(): StatusView;
  /** Stops at once, as a crash would: work under way is let go and nothing more is written. */
  close(): Promise<void>;
}

const AWAKE: RoomRecord['vmState'][] = ['starting', 'running'];
const usd = (n: number): string => `$${n.toFixed(2)}`;
/** A room's token: 32 random bytes, and nothing about it shaped like an Anthropic key, so Claude Code treats it as a gateway's. */
const newToken = (): string => `coop_${randomBytes(32).toString('base64url')}`;
const vmStateOf = (state: VmState): RoomRecord['vmState'] => (state === 'missing' ? 'none' : state);

/**
 * The cloud service: one machine per room hosted in the cloud, woken when a message waits for it and put to sleep when
 * the room is quiet, and the model proxy those machines spend through. It holds the model key and the provider's key;
 * neither ever reaches the relay or a machine.
 */
export async function startCloud(opts: CloudOptions): Promise<RunningCloud> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const provider = opts.provider;
  const state = new CloudState(opts.dataDir);
  const orphanMs = opts.orphanMs ?? 24 * 60 * 60_000;
  const extendMs = opts.extendMs ?? 15 * 60_000;
  const repairMs = opts.repairMs ?? 3 * 60_000;
  const publicUrl = opts.publicUrl.replace(/\/+$/, '');
  const proxyUrl = `${publicUrl}/model`;
  const github = opts.github ? new GitHubApp(opts.github, now) : null;
  let closed = false;
  const save = (): void => {
    if (!closed) state.save();
  };
  const note = (room: RoomRecord, text: string): void => {
    room.note = { at: now(), text: text.slice(0, 400) };
    log(`room ${room.id}: ${text}`);
  };

  /** What each room's machine is being made to do. One thing at a time per room. */
  const ops = new Map<string, Promise<void>>();
  /** Rooms put to sleep early to make room for another, at the cap of machines awake at once. */
  const evicting = new Set<string>();
  /** Rooms whose machine is being made or started now. They count towards the cap from the moment it is asked for. */
  const waking = new Set<string>();
  /** When each room's machine was last asked about, while a turn of its runs with its host away. */
  const checkedAt = new Map<string, number>();
  /** When each room's machine was last set up again because its host had not connected. */
  const repairedAt = new Map<string, number>();
  const act = (room: RoomRecord, what: string, work: () => Promise<void>): void => {
    if (ops.has(room.id) || closed) return;
    const op = work()
      .catch((err: Error) => {
        if (!closed) note(room, `${what} failed: ${err.message}`);
      })
      .finally(() => {
        ops.delete(room.id);
        save();
      });
    ops.set(room.id, op);
  };

  // ---- The relay link --------------------------------------------------------------------------------------------

  /** Takes in what the relay says about a room. A seat's key is written down before the relay is told it may forget it. */
  const upsert = (live: CloudRoom): RoomRecord => {
    const room = state.room(live.id, live.hostId);
    room.hostId = live.hostId;
    room.limitUsd = live.limitUsd;
    room.live = live;
    room.missingSince = null;
    if (live.turn || live.waiting > 0) room.lastBusy = now();
    if (live.hostKey && live.hostKey !== room.hostKey) {
      room.hostKey = live.hostKey;
      save();
    }
    if (live.hostKey) link.send({ type: 'cloud.ack', roomId: live.id });
    return room;
  };
  const link = new RelayLink({
    relay: opts.relay,
    secret: opts.secret,
    roomLimitUsd: opts.roomLimitUsd,
    github: github ? { url: publicUrl, install: github.installUrl() } : null,
    log,
    onWelcome: (rooms, _now, grants) => {
      const listed = new Set(rooms.map((r) => r.id));
      for (const live of rooms) upsert(live);
      // A room the relay does not list is gone, unless the relay came up without its rooms by mistake: it is given a day.
      for (const room of state.rooms.values()) if (!listed.has(room.id) && !room.gone) room.missingSince ??= now();
      // A grant for a room whose repository no longer goes through the app, as the relay says, is no longer wanted.
      const granted = new Map(grants.map((g) => [g.roomId, g.repo.toLowerCase()]));
      for (const [roomId, grant] of Object.entries(state.grants)) {
        if (granted.get(roomId) !== grant.repo.toLowerCase()) {
          delete state.grants[roomId];
          log(`room ${roomId}: its repository no longer goes through the GitHub App, as the relay says, so its grant was dropped`);
        }
      }
      save();
      kick();
    },
    onUngrant: (roomId) => {
      if (!state.grants[roomId]) return;
      delete state.grants[roomId];
      save();
      log(`room ${roomId}: its repository no longer goes through the GitHub App, so its grant was dropped`);
    },
    onRoom: (live) => {
      upsert(live);
      kick();
    },
    onGone: (roomId) => {
      const room = state.rooms.get(roomId);
      if (!room) return;
      room.gone = true;
      // The token stops opening the proxy at once; the machine is deleted by the room loop.
      room.tokenHash = null;
      // A grant is the room's, not its machine's: a room that stops being hosted in the cloud keeps its repository
      // through the app, reached from people's own computers. The relay says when it goes (cloud.ungrant).
      save();
      log(`room ${roomId} is gone, so its machine is being deleted`);
      kick();
    },
  });

  // ---- Machines --------------------------------------------------------------------------------------------------

  /** Makes the room's machine, or adopts the one an earlier request made, and sets it up. */
  async function make(room: RoomRecord): Promise<void> {
    if (!room.hostKey) throw new Error("The key to this room's Cloud seat was lost, so its machine cannot join the room. Make the room again.");
    // The same request again, after a restart or a lost answer, gets the same machine. A new one is asked for only once
    // the one before is known to be gone.
    const generation = room.creating ?? room.generation + 1;
    room.creating = generation;
    room.generation = generation;
    save();
    const vm = await provider.create({ name: `co-op-mode-${room.id}`, labels: roomLabels(room.id), idempotencyKey: `co-op-mode-${room.id}-${generation}` });
    room.creating = null;
    room.vm = { id: vm.id, made: now(), setup: 'pending' };
    room.vmState = 'running';
    room.awakeSince = now();
    save();
    await setUp(room);
  }

  /** Puts the app on the room's machine, with a new token: the one before stops opening the proxy from this moment. */
  async function setUp(room: RoomRecord): Promise<void> {
    if (!room.vm || !room.hostKey) return;
    const token = newToken();
    room.tokenHash = hashToken(token);
    room.tokenAt = now();
    room.vm.setup = 'pending';
    save();
    await setUpMachine(provider, room.vm.id, {
      relayUrl: link.url,
      roomId: room.id,
      hostKey: room.hostKey,
      token,
      proxyUrl,
      limitUsd: room.limitUsd ?? opts.roomLimitUsd,
      ...(github ? { gitProxyUrl: `${publicUrl}/git` } : {}),
    });
    room.vm.setup = 'done';
    room.vm.git = github !== null;
    room.note = null;
    save();
    log(`room ${room.id}: its machine is set up and its host started`);
  }

  /** Wakes the room's machine: makes it the first time, starts it when it sleeps, and tells the relay it may grant to it again. */
  async function wake(room: RoomRecord): Promise<void> {
    link.send({ type: 'cloud.wake', roomId: room.id });
    evicting.delete(room.id);
    if (!room.vm) return make(room);
    const vm = await provider.get(room.vm.id);
    if (vm.state === 'missing') {
      note(room, 'The provider no longer had the machine, so a new one is being made. Only what was never committed is lost.');
      room.vm = null;
      return make(room);
    }
    if (vm.state !== 'running' && vm.state !== 'starting') {
      room.vmState = 'starting';
      save();
      try {
        await provider.start(room.vm.id);
      } catch (err) {
        // Past the provider's keeping time the disk is gone and the machine cannot start: a new one is made.
        if (err instanceof ProviderError && (err.status === 404 || /expired|not_found/.test(err.code ?? ''))) {
          note(room, 'The machine could not be started again, so a new one is being made.');
          await provider.remove(room.vm.id).catch(() => {});
          room.vm = null;
          return make(room);
        }
        throw err;
      }
      log(`room ${room.id}: its machine is awake`);
    }
    room.vmState = 'running';
    room.awakeSince = now();
    save();
    // A machine set up before the service had the GitHub App does not know where the git proxy is: it is set up again.
    if (room.vm.setup !== 'done' || (github && !room.vm.git)) await setUp(room);
  }

  async function sleep(room: RoomRecord): Promise<void> {
    if (!room.vm) return;
    room.vmState = 'stopping';
    save();
    await provider.stop(room.vm.id);
    room.vmState = 'stopped';
    room.awakeSince = null;
    evicting.delete(room.id);
    log(`room ${room.id}: its machine is asleep`);
  }

  async function remove(room: RoomRecord): Promise<void> {
    room.tokenHash = null;
    if (room.vm) await provider.remove(room.vm.id);
    state.rooms.delete(room.id);
    save();
    log(`room ${room.id}: its machine was deleted`);
  }

  /** How many machines are awake, or being woken, other than `except`'s. */
  const awake = (except?: string): number =>
    new Set([...[...state.rooms.values()].filter((r) => !r.gone && AWAKE.includes(r.vmState)).map((r) => r.id), ...waking].filter((id) => id !== except)).size;

  /** Makes room for one more machine, at the cap, by putting the one that has been idle longest to sleep. True when there is room. */
  function roomForOne(room: RoomRecord): boolean {
    if (awake(room.id) < opts.maxVms) return true;
    const idle = [...state.rooms.values()]
      .filter((r) => r.id !== room.id && AWAKE.includes(r.vmState) && r.live && !r.live.turn && !r.live.waiting && now() - r.lastBusy >= 60_000 && !evicting.has(r.id))
      .sort((a, b) => a.lastBusy - b.lastBusy)[0];
    if (idle) {
      evicting.add(idle.id);
      log(`room ${idle.id}: put to sleep early, to make room for room ${room.id}`);
    }
    if (!room.note?.text.startsWith('Waiting for a free machine')) note(room, `Waiting for a free machine: ${opts.maxVms} are awake, which is the most allowed at once.`);
    return false;
  }

  // ---- The room loop ---------------------------------------------------------------------------------------------

  async function check(room: RoomRecord, turnId: string): Promise<void> {
    if (!room.vm) return;
    const vm = await provider.get(room.vm.id);
    if (vm.state === 'running' || vm.state === 'starting') return;
    // The machine stopped under the turn. The relay ends it at once with a plain reason; nothing is run again by itself.
    room.vmState = vmStateOf(vm.state);
    room.awakeSince = null;
    link.send({
      type: 'cloud.fail',
      roomId: room.id,
      turnId,
      reason: "The room's machine in the cloud stopped before the reply was finished, so nothing from this turn was saved. Send the message again: the machine is started again for it.",
    });
    note(room, `The machine stopped in the middle of a turn (the provider says it is ${vm.state}). The turn was ended.`);
  }

  function step(room: RoomRecord): void {
    if (ops.has(room.id)) return;
    if (room.gone) return act(room, 'Deleting the machine', () => remove(room));
    if (room.missingSince && now() - room.missingSince > orphanMs) {
      room.gone = true;
      room.tokenHash = null;
      log(`room ${room.id}: the relay has not listed it for a day, so it is taken to be gone`);
      return act(room, 'Deleting the machine', () => remove(room));
    }
    const live = room.live;
    // Nothing is decided about a room until the relay has said how it stands, and while the link is down.
    if (!live || !link.up || room.missingSince) return;
    const busy = live.turn !== null || live.waiting > 0;
    if (busy) room.lastBusy = Math.max(room.lastBusy, now());
    const up = AWAKE.includes(room.vmState);

    // A turn runs and its host has gone: has the machine stopped under it?
    if (live.turn && !live.online && room.vm && up && now() - (checkedAt.get(room.id) ?? 0) > 3000) {
      checkedAt.set(room.id, now());
      const turnId = live.turn;
      return act(room, 'Checking the machine', () => check(room, turnId));
    }
    // A message waits and the host is not there to take it: wake the machine.
    if (live.waiting > 0 && (!live.online || live.asleep)) {
      if (up && room.vm?.setup === 'done' && !live.asleep) {
        // Awake, and its host is not there. Usually it is still starting; after a while it is set up again.
        if (room.awakeSince && now() - room.awakeSince > repairMs && now() - (repairedAt.get(room.id) ?? 0) > repairMs) {
          repairedAt.set(room.id, now());
          note(room, 'The machine is awake but its host has not connected, so it is being set up again.');
          return act(room, 'Setting the machine up again', () => setUp(room));
        }
        return;
      }
      if (!up && !roomForOne(room)) return;
      // Counted as awake from the moment it is asked for (the work begins at once, before anything is waited for).
      return act(room, 'Waking the machine', async () => {
        waking.add(room.id);
        try {
          await wake(room);
        } finally {
          waking.delete(room.id);
        }
      });
    }
    // Idle long enough, or wanted for another room: ask the relay to stop granting, and once it has, stop the machine.
    const idleFor = now() - room.lastBusy;
    if (up && room.vm && !busy && (idleFor >= opts.idleMs || evicting.has(room.id))) {
      if (!live.asleep) {
        link.send({ type: 'cloud.sleep', roomId: room.id });
        return;
      }
      return act(room, 'Putting the machine to sleep', () => sleep(room));
    }
    // Busy for a long time: the provider's own auto-stop is moved on, so that it does not stop a room at work.
    if (up && room.vm && busy && provider.keepAwake && now() - (room.extendedAt ?? room.awakeSince ?? 0) > extendMs) {
      room.extendedAt = now();
      const id = room.vm.id;
      return act(room, "Moving the provider's auto-stop on", () => provider.keepAwake!(id));
    }
  }

  /** Machines with this service's label that belong to no room it knows. Deleted after a day. Adopted if the room turns up. */
  function orphans(): void {
    for (const [vmId, orphan] of Object.entries(state.orphans)) {
      const room = orphan.room ? state.rooms.get(orphan.room) : undefined;
      if (room && !room.gone && !room.vm) {
        // Taken to be awake: if it is not, putting it to sleep when the room is quiet does no harm, and if it is, that is
        // what stops it. It is set up again before it runs anything.
        room.vm = { id: vmId, made: now(), setup: 'pending' };
        room.vmState = 'running';
        room.awakeSince = now();
        delete state.orphans[vmId];
        save();
        continue;
      }
      if (now() - orphan.since < orphanMs || ops.has(`orphan:${vmId}`)) continue;
      const op = provider
        .remove(vmId)
        .then(() => {
          delete state.orphans[vmId];
          log(`deleted machine ${vmId}, which belonged to no room for a day`);
        })
        .catch((err: Error) => log(`could not delete machine ${vmId}: ${err.message}`))
        .finally(() => {
          ops.delete(`orphan:${vmId}`);
          save();
        });
      ops.set(`orphan:${vmId}`, op);
    }
  }

  let ticking = false;
  async function tick(): Promise<void> {
    if (closed || ticking) return;
    ticking = true;
    try {
      for (const room of [...state.rooms.values()]) step(room);
      orphans();
      save();
    } finally {
      ticking = false;
    }
    await Promise.all([...ops.values()]);
  }
  let kicked = false;
  const kick = (): void => {
    if (kicked || closed) return;
    kicked = true;
    setImmediate(() => {
      kicked = false;
      void tick();
    });
  };

  // ---- Before anything else: what the provider has, against what the record says ----------------------------------

  async function reconcile(): Promise<void> {
    const vms = await provider.list();
    const ids = new Set(vms.map((vm) => vm.id));
    for (const room of state.rooms.values()) {
      if (room.vm && !ids.has(room.vm.id)) {
        note(room, 'The provider no longer has the machine. A new one is made when a message needs it.');
        room.vm = null;
        room.vmState = 'none';
        room.awakeSince = null;
      }
    }
    for (const vm of vms) {
      const roomId = vm.labels['co-op-mode-room'] ?? null;
      const room = roomId ? state.rooms.get(roomId) : undefined;
      if (room && !room.gone && (!room.vm || room.vm.id === vm.id)) {
        // A machine that was being made when the service stopped is taken on, and set up again before it is used.
        if (!room.vm) room.vm = { id: vm.id, made: now(), setup: 'pending' };
        room.vmState = vmStateOf(vm.state);
        if (AWAKE.includes(room.vmState)) room.awakeSince ??= now();
        else room.awakeSince = null;
      } else if (!state.orphans[vm.id]) {
        state.orphans[vm.id] = { since: now(), room: roomId };
      }
    }
    save();
  }
  for (;;) {
    try {
      await reconcile();
      break;
    } catch (err) {
      log(`Could not list the machines at ${provider.name} (${(err as Error).message}). Trying again in ten seconds; nothing is started until then.`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  // ---- The model proxy and the status page -----------------------------------------------------------------------

  const guesses = new GuessLimit({ now });
  const refusal = (roomId: string): string | null => {
    const room = state.rooms.get(roomId);
    if (!room || room.gone) return 'This room is no longer hosted in the cloud.';
    const limit = room.limitUsd ?? opts.roomLimitUsd;
    const day = state.spentDay(roomId, now());
    if (day >= limit) {
      return `This room has spent ${usd(day)} on the model in the last 24 hours, and its limit in the cloud is ${usd(limit)}. Messages run again as the older spending passes a day old, or each person can run their own messages on their own account, in Settings.`;
    }
    const month = state.spentMonth(now());
    if (month >= opts.monthlyLimitUsd) {
      return `The cloud service that hosts this room has spent ${usd(month)} on the model this month, which is all its operator allows. It runs messages again next month, or once whoever runs the relay raises the limit.`;
    }
    return null;
  };
  // ---- The GitHub App: the git proxy, and the sign-in that makes a grant ---------------------------------------------

  /** Whether a credential opens git for a room: a member's pass from the relay, or a cloud room's own token. */
  const gitAccess = (credential: string, roomId: string): GitAccess => {
    let room: string;
    if (looksLikePass(credential)) {
      const pass = readPass(opts.secret, credential, now());
      if (!pass) return { ok: false, status: 403, message: 'this pass has run out, or was not made for this. The app gets a new one by itself; if this keeps happening, you may no longer be in the room.' };
      room = pass.roomId;
    } else {
      const record = state.roomByToken(credential);
      if (!record) return { ok: false, status: 403, message: "this token does not open anything here. A room's machine gets a new one each time it is set up." };
      room = record.id;
    }
    if (room !== roomId) return { ok: false, status: 403, message: 'this pass is for another room.' };
    const grant = state.grants[roomId];
    const repo = grant ? githubRepoFrom(grant.repo) : null;
    if (!grant || !repo) return { ok: false, status: 403, message: "this room's repository does not go through the Co-op Mode GitHub App. Connect it in the room's Settings." };
    return { ok: true, installationId: grant.installationId, repo };
  };
  const signIn = github
    ? createSignIn({
        app: github,
        publicUrl,
        secret: opts.secret,
        now,
        log,
        guess: (req, wrong) => {
          const from = clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], opts.trustProxies ?? 0);
          if (wrong) guesses.fail(from);
          return guesses.wait(from);
        },
        grant: async (grant) => {
          // Kept here first, so that the room can push the moment the relay has recorded it; taken back if it does not.
          const before = state.grants[grant.roomId];
          state.grants[grant.roomId] = { repo: grant.repo, installationId: grant.installationId, login: grant.login, memberId: grant.memberId, at: now() };
          save();
          const answer = await link.ask({ type: 'cloud.grant', id: randomBytes(9).toString('hex'), roomId: grant.roomId, memberId: grant.memberId, repo: grant.repo, base: grant.base, image: grant.image, login: grant.login });
          if (answer?.ok) return null;
          if (before) state.grants[grant.roomId] = before;
          else delete state.grants[grant.roomId];
          save();
          return answer?.message ?? 'The relay could not be reached from the cloud service just now, so nothing was connected. Try again in a minute.';
        },
      })
    : null;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://cloud');
    const path = url.pathname;
    if (path === '/healthz') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    if (path === '/favicon.svg') return sendFavicon(res);
    if (github && (path === '/git' || path.startsWith('/git/'))) {
      void proxyGit(
        {
          access: gitAccess,
          token: (installationId, repo, write) => github.token(installationId, repo, write),
          refused: (installationId) => github.forget(installationId),
          gitUrl: opts.github!.webUrl,
          count: (roomId, direction, bytes, push) => state.countGit(roomId, direction, bytes, push === 'push', now()),
          log,
        },
        req,
        res,
        path.slice('/git'.length),
        url.search,
      ).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
      return;
    }
    if (signIn?.handle(req, res, url)) return;
    if (path === '/model' || path.startsWith('/model/')) {
      void proxyModel(
        {
          upstream: opts.anthropicUrl,
          apiKey: opts.anthropicKey,
          roomFor: (token) => state.roomByToken(token)?.id ?? null,
          refusal,
          charge: (roomId, spent, model, known) => {
            state.charge(roomId, spent, now());
            const room = state.rooms.get(roomId);
            if (room && !known && !room.unknownModels.includes(model) && room.unknownModels.length < 10) room.unknownModels.push(model.slice(0, 80));
            save();
          },
          log,
        },
        req,
        res,
        path.slice('/model'.length),
        url.search,
      ).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
      return;
    }
    if (path === '/status') {
      const from = clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], opts.trustProxies ?? 0);
      const wait = guesses.wait(from);
      if (wait) return void res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': String(Math.ceil(wait / 1000)) }).end(`${slowDownMessage(wait)}\n`);
      if (!opts.statusPassword) return void res.writeHead(404, { 'content-type': 'text/plain' }).end('The status page is off: CO_OP_MODE_CLOUD_STATUS_PASSWORD is not set.\n');
      if (!statusAllowed(req, opts.statusPassword)) {
        if (req.headers.authorization) guesses.fail(from);
        return void res.writeHead(401, { 'www-authenticate': 'Basic realm="Co-op Mode cloud service", charset="UTF-8"', 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('Sign in with the status password.\n');
      }
      return sendStatus(res, statusPage(status()));
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found.\n');
  });

  function status(): StatusView {
    const at = now();
    return {
      now: at,
      provider: provider.name,
      relay: { url: link.url, up: link.up },
      limits: { roomUsd: opts.roomLimitUsd, monthUsd: opts.monthlyLimitUsd, maxVms: opts.maxVms, idleMinutes: Math.round(opts.idleMs / 60_000) },
      month: { name: monthOf(at), spent: state.spentMonth(at) },
      awake: [...state.rooms.values()].filter((r) => !r.gone && AWAKE.includes(r.vmState)).length,
      rooms: [...state.rooms.values()].map((r) => ({
        id: r.id,
        vm: r.vm?.id ?? null,
        vmState: r.vmState,
        online: r.live?.online ?? false,
        waiting: r.live?.waiting ?? 0,
        turn: Boolean(r.live?.turn),
        asleep: r.live?.asleep ?? false,
        spentDay: state.spentDay(r.id, at),
        limitUsd: r.limitUsd ?? opts.roomLimitUsd,
        spentMonth: r.spend.months[monthOf(at)] ?? 0,
        lastBusy: r.lastBusy,
        awakeSince: r.awakeSince,
        tokenAt: r.tokenAt,
        note: r.note,
        unknownModels: r.unknownModels,
        missingSince: r.missingSince,
        gone: r.gone,
      })),
      orphans: Object.entries(state.orphans).map(([vm, o]) => ({ vm, room: o.room, since: o.since })),
      github: github ? { slug: github.settings.slug, appId: github.settings.appId, install: github.installUrl() } : null,
      grants: Object.entries(state.grants).map(([room, g]) => ({ room, repo: g.repo, login: g.login, at: g.at, ...(state.git[room] ?? { up: 0, down: 0, pushes: 0, lastAt: null }) })),
    };
  }

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : opts.port);
    });
  });
  link.start();
  const loop = setInterval(() => void tick(), opts.tickMs ?? 5000);
  loop.unref?.();

  if (github) log(`The GitHub App ${github.settings.slug} is set up: rooms can reach their repository through it, at ${publicUrl}/git.`);
  return {
    port,
    state,
    link,
    github,
    tick,
    status,
    close: () =>
      new Promise<void>((done) => {
        closed = true;
        clearInterval(loop);
        link.close();
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}
