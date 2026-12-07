import type { Provider, WorkspaceSettings } from '../../protocol.ts';
import type { CaughtUp, PickedUp } from '../workspace/workspace.ts';
import type { HostSignInControl, PaidBy, RunnerInfo, Steering, TurnEmitter, TurnInput, TurnResult, TurnRunner } from './types.ts';

/**
 * One runner for each provider a room can run on: Claude Code for Claude rooms, Codex for rooms on OpenAI. The rest
 * of the app holds this one and does not need to know which program a room's turns go to.
 */
export class ProviderRunners implements TurnRunner {
  readonly hostSignIn?: HostSignInControl;
  readonly codexHostSignIn?: HostSignInControl;

  constructor(
    private claude: TurnRunner,
    private openai: TurnRunner,
  ) {
    this.hostSignIn = claude.hostSignIn;
    this.codexHostSignIn = openai.codexHostSignIn ?? openai.hostSignIn;
  }

  private pick(provider: Provider | undefined): TurnRunner {
    return provider === 'openai' ? this.openai : this.claude;
  }

  /** Claude Code's answer, as it always was, with each provider's own beside it. */
  async info(): Promise<RunnerInfo> {
    const [claude, openai] = await Promise.all([this.claude.info(), this.openai.info()]);
    return { ...claude, providers: { claude, openai } };
  }

  async paidBy(provider?: Provider): Promise<PaidBy> {
    return (await this.pick(provider).paidBy?.(provider)) ?? 'unknown';
  }

  runTurn(input: TurnInput, emit: TurnEmitter, signal: AbortSignal, steering?: Steering): Promise<TurnResult> {
    return this.pick(input.provider).runTurn(input, emit, signal, steering);
  }

  /** Commits and branches belong to rooms with a shared repository, which only Claude rooms have so far. */
  pickUp(roomId: string, workspace: WorkspaceSettings & { rev: string | null; moved?: boolean; branch?: string }): Promise<PickedUp> {
    return this.claude.pickUp!(roomId, workspace);
  }

  catchUp(roomId: string, workspace: WorkspaceSettings & { rev: string | null; moved?: boolean; branch?: string }, author: string, say: (activity: string) => void): Promise<CaughtUp> {
    return this.claude.catchUp!(roomId, workspace, author, say);
  }

  async release(roomId?: string): Promise<void> {
    await Promise.all([this.claude.release?.(roomId), this.openai.release?.(roomId)]);
  }
}

/**
 * A provider that cannot run here, said in one sentence: on a room's machine in the cloud, Codex, which has no way yet
 * to run as the room's own user. It runs nothing, and a host that has it refuses to host a room on that provider.
 */
export class NotHere implements TurnRunner {
  constructor(
    private kind: RunnerInfo['kind'],
    private reason: string,
  ) {}

  async info(): Promise<RunnerInfo> {
    return { kind: this.kind, ready: false, paidBy: 'unknown', summary: this.reason, problems: [this.reason], workspace: { ready: false, problems: [this.reason] }, details: { notHere: true } };
  }

  async paidBy(): Promise<PaidBy> {
    return 'unknown';
  }

  async runTurn(): Promise<TurnResult> {
    throw new Error(this.reason);
  }
}
