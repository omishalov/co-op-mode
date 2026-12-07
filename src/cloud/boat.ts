import { ProviderError, type CommandResult, type RunOptions, type Vm, type VmProvider, type VmState } from './provider.ts';

/*
  Boat (boat.dev): persistent Ubuntu VMs, billed per second, which cost no machine time while stopped. Built against
  Boat's documented HTTP API, read on 6 December 2026 (https://docs.boat.dev/api/v1.md and the OpenAPI file at
  https://docs.boat.dev/openapi/boat-v1.yaml). Not tried against Boat itself: the tests use a fake that speaks the same API.

  What is used:
    POST   /sandboxes                    make one (type, name, labels, ttlSeconds, noEnv, network), Idempotency-Key
    GET    /sandboxes?label=k=v          list, a page at a time (pageInfo.nextCursor)
    GET    /sandboxes/{id}               one, with sandbox.state
    PATCH  /sandboxes/{id}               ttlSeconds, extendOnly: move the auto-stop on
    POST   /sandboxes/{id}/stop          stop, keeping the disk; then wait for state "archived"
    POST   /sandboxes/{id}/resume        start again; then wait for "ready", "idle" or "running"
    DELETE /sandboxes/{id}               with X-Ascii-Confirm-Delete: <id>
    POST   /sandboxes/{id}/commands      command, env, stdin, timeoutSeconds -> exitCode, stdout, stderr, timedOut
*/

export interface BoatOptions {
  /** Boat's API, https://boat.dev/api/v1 unless a test says otherwise. */
  apiUrl: string;
  /** The operator's Boat API key. A key with the "ci" preset is enough. */
  apiKey: string;
  /** The machine's size: small, default, large or xlarge. */
  size: string;
  /**
   * Boat's own auto-stop, in seconds from start, as a backstop for when this service is not there to stop machines
   * itself. While a room is busy the service moves it on.
   */
  backstopSeconds: number;
  /** How often to look while waiting for a machine to start or stop, and how long to wait at most. */
  pollMs?: number;
  waitMs?: number;
}

/** Boat's states, as this service sees them. */
function stateOf(boat: unknown): VmState {
  switch (String(boat)) {
    case 'init':
    case 'provisioning':
    case 'provisioned':
    case 'cloning':
      return 'starting';
    case 'ready':
    case 'idle':
    case 'running':
      return 'running';
    case 'archiving':
      return 'stopping';
    case 'archived':
      return 'stopped';
    default:
      // "error" and "cancelled": resume, fork or delete it.
      return 'failed';
  }
}

interface BoatSandbox {
  id?: unknown;
  name?: unknown;
  state?: unknown;
  labels?: unknown;
}

const toVm = (raw: BoatSandbox): Vm => ({
  id: String(raw.id ?? ''),
  name: String(raw.name ?? ''),
  state: stateOf(raw.state),
  labels: raw.labels && typeof raw.labels === 'object' ? Object.fromEntries(Object.entries(raw.labels as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : {},
});

export class BoatProvider implements VmProvider {
  readonly name = 'Boat';

  constructor(private opts: BoatOptions) {}

  private async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
    let answer: Response;
    try {
      answer = await fetch(`${this.opts.apiUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.opts.apiKey}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === 'POST' && path.endsWith('/commands') ? 660_000 : 60_000),
      });
    } catch (err) {
      throw new ProviderError(`Boat could not be reached: ${(err as Error).message}`, 0, null);
    }
    const text = await answer.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    if (!answer.ok || parsed.ok === false) {
      // Boat's errors carry a code and a message; the key itself is never in what is said back.
      const error = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as { code?: unknown; message?: unknown };
      const code = typeof error.code === 'string' ? error.code : typeof parsed.code === 'string' ? parsed.code : null;
      const message = typeof error.message === 'string' ? error.message : typeof parsed.message === 'string' ? parsed.message : `HTTP ${answer.status}`;
      throw new ProviderError(`Boat said: ${message}`.slice(0, 500), answer.status, code);
    }
    return parsed;
  }

  async list(): Promise<Vm[]> {
    const found: Vm[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const query = new URLSearchParams({ label: 'co-op-mode=room', limit: '200', ...(cursor ? { cursor } : {}) });
      const said = await this.call('GET', `/sandboxes?${query}`);
      // The list's own field is not named in Boat's pages that were read; these are the likely ones.
      const items = [said.sandboxes, said.items, said.data].find(Array.isArray) as BoatSandbox[] | undefined;
      for (const raw of items ?? []) found.push(toVm(raw));
      const info = said.pageInfo as { nextCursor?: unknown; hasMore?: unknown } | undefined;
      if (!info?.hasMore || typeof info.nextCursor !== 'string') break;
      cursor = info.nextCursor;
    }
    return found.filter((vm) => vm.id && vm.labels['co-op-mode'] === 'room');
  }

  async get(id: string): Promise<Vm> {
    try {
      const said = await this.call('GET', `/sandboxes/${encodeURIComponent(id)}`);
      return toVm((said.sandbox ?? said) as BoatSandbox);
    } catch (err) {
      if (err instanceof ProviderError && err.status === 404) return { id, name: '', state: 'missing', labels: {} };
      throw err;
    }
  }

  async create(spec: { name: string; labels: Record<string, string>; idempotencyKey: string }): Promise<Vm> {
    const said = await this.call(
      'POST',
      '/sandboxes',
      {
        name: spec.name,
        labels: spec.labels,
        type: this.opts.size,
        ttlSeconds: this.opts.backstopSeconds,
        // None of the Boat account's secrets, and no Boat key, go into the machine.
        noEnv: true,
        // Nothing needs to reach the machine from outside; the app in it connects out.
        network: { mode: 'open', inbound: 'boat-only' },
      },
      { 'idempotency-key': spec.idempotencyKey },
    );
    const vm = toVm((said.sandbox ?? said) as BoatSandbox);
    if (!vm.id) throw new ProviderError('Boat made a machine but did not say its id.', 200, null);
    await this.until(vm.id, ['running']);
    return { ...vm, state: 'running' };
  }

  async start(id: string): Promise<void> {
    try {
      await this.call('POST', `/sandboxes/${encodeURIComponent(id)}/resume`, { ttlSeconds: this.opts.backstopSeconds });
    } catch (err) {
      // Already running: nothing to do but make sure it is up.
      if (!(err instanceof ProviderError && err.status === 409 && /running/.test(err.code ?? ''))) throw err;
    }
    await this.until(id, ['running']);
  }

  async stop(id: string): Promise<void> {
    const now = await this.get(id);
    if (now.state === 'stopped' || now.state === 'missing') return;
    if (now.state !== 'stopping') await this.call('POST', `/sandboxes/${encodeURIComponent(id)}/stop`, {});
    await this.until(id, ['stopped']);
  }

  async remove(id: string): Promise<void> {
    try {
      await this.call('DELETE', `/sandboxes/${encodeURIComponent(id)}`, undefined, { 'x-ascii-confirm-delete': id });
    } catch (err) {
      if (!(err instanceof ProviderError && err.status === 404)) throw err;
    }
  }

  async run(id: string, command: string, opts: RunOptions = {}): Promise<CommandResult> {
    const said = await this.call('POST', `/sandboxes/${encodeURIComponent(id)}/commands`, {
      command,
      timeoutSeconds: Math.min(600, Math.max(1, Math.round(opts.timeoutSeconds ?? 120))),
      // Boat keeps commands in a history for days, but not their env or stdin. Secrets travel in those.
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
    });
    return {
      exitCode: typeof said.exitCode === 'number' ? said.exitCode : null,
      stdout: typeof said.stdout === 'string' ? said.stdout : '',
      stderr: typeof said.stderr === 'string' ? said.stderr : '',
      ...(said.timedOut === true ? { timedOut: true } : {}),
    };
  }

  async keepAwake(id: string): Promise<void> {
    await this.call('PATCH', `/sandboxes/${encodeURIComponent(id)}`, { ttlSeconds: this.opts.backstopSeconds, extendOnly: true });
  }

  /** Waits for a machine to reach one of `states`. A machine that fails or goes missing on the way is an error. */
  private async until(id: string, states: VmState[]): Promise<void> {
    const deadline = Date.now() + (this.opts.waitMs ?? 5 * 60_000);
    for (;;) {
      const vm = await this.get(id);
      if (states.includes(vm.state)) return;
      if (vm.state === 'missing') throw new ProviderError('Boat no longer has the machine.', 404, 'not_found');
      if (vm.state === 'failed' && !states.includes('failed')) throw new ProviderError('The machine failed to start on Boat.', 500, 'sandbox_error');
      if (Date.now() > deadline) throw new ProviderError(`The machine did not get to ${states.join(' or ')} in time; it is ${vm.state}.`, 0, 'timeout');
      await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 2000));
    }
  }
}
