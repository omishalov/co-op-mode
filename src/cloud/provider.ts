/**
 * Where rooms' machines come from. The cloud service knows a provider only by this, so another can be put in Boat's
 * place: anything that makes Linux machines with systemd, runs a command in one, stops one keeping its disk, and
 * starts it again. The machine is set up through `run` alone (see vmSetup.ts).
 */
export type VmState = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed' | 'missing';

export interface Vm {
  id: string;
  name: string;
  state: VmState;
  labels: Record<string, string>;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface RunOptions {
  /** Variables for this command only. Secrets go here or in `stdin`, never in the command, which a provider may keep a history of. */
  env?: Record<string, string>;
  stdin?: string;
  timeoutSeconds?: number;
}

export interface VmProvider {
  readonly name: string;
  /** Every machine the provider has with the label `co-op-mode=room`: the ones this service made. */
  list(): Promise<Vm[]>;
  /** One machine as it is now; `state: 'missing'` when the provider no longer has it. */
  get(id: string): Promise<Vm>;
  /**
   * Makes a machine and waits until commands can be run in it. The same `idempotencyKey` again gives the same machine,
   * so a request repeated after a restart does not make a second one.
   */
  create(spec: { name: string; labels: Record<string, string>; idempotencyKey: string }): Promise<Vm>;
  /** Starts a stopped machine, with its disk as it was, and waits until it is up. Its enabled services start by themselves. */
  start(id: string): Promise<void>;
  /** Stops a machine, keeping its disk, and waits until it has stopped. A stopped machine costs no machine time. */
  stop(id: string): Promise<void>;
  /** Deletes a machine and its disk for good. */
  remove(id: string): Promise<void>;
  /** Runs a shell command in a machine and waits for it to end. */
  run(id: string, command: string, opts?: RunOptions): Promise<CommandResult>;
  /**
   * Moves the provider's own auto-stop on, for a machine that is busy. The provider's auto-stop is only a backstop, for
   * when this service is not there to stop machines itself.
   */
  keepAwake?(id: string): Promise<void>;
}

/** A provider refused or failed. `code` is the provider's own name for it, where it gave one. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** The labels this service puts on a room's machine. */
export const roomLabels = (roomId: string): Record<string, string> => ({ 'co-op-mode': 'room', 'co-op-mode-room': roomId });
