/**
 * Wire protocol shared by the relay, the local client and the browser UI.
 * Bump PROTOCOL_VERSION on any breaking change; the relay rejects other versions.
 */
import { OLD_ROOM_BRANCH_PREFIX } from './compat.ts';

export const PROTOCOL_VERSION = 18;

export const LIMITS = {
  /** How many people may watch one room at a time through its watch link. */
  watchers: 25,
  nameChars: 40,
  promptChars: 100_000,
  transcriptBytes: 24 * 1024 * 1024,
  partialChars: 2_000_000,
  activityChars: 200,
  wsPayloadBytes: 32 * 1024 * 1024,
  /** One attached file. It travels as base64 in a single message, so it must stay well under wsPayloadBytes. */
  fileBytes: 10 * 1024 * 1024,
  filesPerMessage: 10,
  /** All the files attached in one room. */
  roomFilesBytes: 100 * 1024 * 1024,
  fileNameChars: 100,
  /** One message in the room's chat, which is between the people and does not call Claude. */
  chatChars: 4000,
  /** The room's shared task list. */
  tasks: 200,
  taskChars: 300,
  /** What a running turn is doing: how many steps are kept in view, how many helpers, and how much of each helper's report and steps. */
  turnSteps: 40,
  turnHelpers: 24,
  helperReportChars: 2000,
  helperSteps: 8,
  /** Things in the running project that one message can point at, and how much of each is kept. */
  pointed: 3,
  pointedSelectorChars: 300,
  pointedTextChars: 300,
  pointedHtmlChars: 800,
  /**
   * How many messages may wait for their turn in one room. Everyone in the room is sent every waiting message
   * in full each time the line changes, so this is what keeps that message to a size a phone can take.
   */
  waiting: 20,
  /**
   * Words added to one's own running turn, which Claude reads after the step it is on: how long one may be,
   * and how many one turn may take. A steer is a nudge, not a second message.
   */
  steerChars: 4000,
  steersPerTurn: 10,
  /**
   * Guessing secrets at the relay: room codes, watch links and the relay's password. After this many wrong
   * ones from one network address within the window, that address waits before anything it sends is checked.
   */
  guessFailures: 10,
  guessWindowMs: 10 * 60_000,
  /** How many addresses the relay keeps a count for at once. When it has this many, it forgets the oldest. */
  guessAddresses: 20_000,
  /**
   * How many signs that someone has started writing the relay passes on from one member in a burst. One more
   * comes back each `TIMING.typingRelayGapMs`. A sign that they stopped is always passed on.
   */
  typingBurst: 6,
} as const;

/**
 * Something in the running project that a person pointed at, sent along with their message. All of it was
 * read from the project's page on that person's computer. Positions are in CSS pixels.
 */
export interface Pointed {
  /** The page it is on: the path within the project, with its query. */
  page: string;
  /** A CSS selector that finds the element. */
  selector: string;
  tag: string;
  /** What the element says, cut short. */
  text: string;
  /** The beginning of the element's HTML. */
  html: string;
  /** Where the element is in the page as it was shown: left, top, width, height. */
  box: [number, number, number, number];
  /** Where in the page the click landed. */
  at: [number, number];
  /** How large the page was shown. */
  view: [number, number];
  /** For a canvas: the click in the canvas's own coordinates, and the canvas's own size. */
  canvas?: { at: [number, number]; size: [number, number] };
}

/**
 * How Claude gets to see an attached file.
 * image and pdf are shown to it directly, text is pasted into the message, and anything else is only
 * placed in the room's container, so it needs a room with a shared repository.
 */
export type AttachmentKind = 'image' | 'pdf' | 'text' | 'other';

export interface Attachment {
  id: string;
  name: string;
  kind: AttachmentKind;
  size: number;
}

/** File names end up in a path inside the container, so only plain characters are kept. */
export function safeFileName(input: unknown): string {
  const name = String(input ?? '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[._]+/, '');
  return name.slice(-LIMITS.fileNameChars) || 'file';
}

/** Where an attached file is put in the container of a room with a shared repository. */
export function uploadPath(file: Pick<Attachment, 'id' | 'name'>): string {
  return `/uploads/${file.id.slice(0, 4)}/${safeFileName(file.name)}`;
}

export const isFileId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
export const ATTACHMENT_KINDS: readonly AttachmentKind[] = ['image', 'pdf', 'text', 'other'];

/** The turn holder beats this often; the relay frees the lock after turnTimeoutMs of silence. */
export const TIMING = {
  heartbeatMs: 5_000,
  turnTimeoutMs: 30_000,
  /** How long a turn must have run before someone other than its sender may stop it. */
  stopByOthersAfterMs: 120_000,
  /** The longest one turn may run before the sender's own app stops it. */
  turnLimitMs: 30 * 60_000,
  /** How long a room's owner must have been away before someone else in the room may make themselves the owner. */
  ownerAwayMs: 7 * 24 * 60 * 60_000,
  /**
   * The sign that someone is writing. While they type, their page says so at most this often; it says they
   * stopped once they have not typed for `typingIdleMs`. The relay passes on a sign that they are still writing
   * at most once per member and box in `typingRelayGapMs`, and see `LIMITS.typingBurst`. A page drops a sign it
   * has not heard again for `typingExpireMs`, so a lost "stopped" never leaves it showing.
   */
  typingEveryMs: 2_500,
  typingIdleMs: 4_000,
  typingRelayGapMs: 1_000,
  typingExpireMs: 8_000,
} as const;

/**
 * Whose models a room's turns run on: Anthropic's, through Claude Code, or OpenAI's, through Codex. Picked by whoever
 * makes the room and fixed for the room's life, because a conversation's session belongs to one program. A room's
 * settings leave it out for Claude, which is what every room made before there was a choice runs on.
 */
export const PROVIDERS = ['claude', 'openai'] as const;
export type Provider = (typeof PROVIDERS)[number];

/** How each provider is named to people: the company's models, the program each person runs, and what the room calls the one who answers. */
export const PROVIDER_NAMES: Record<Provider, { label: string; program: string; assistant: string }> = {
  claude: { label: 'Claude', program: 'Claude Code', assistant: 'Claude' },
  openai: { label: 'OpenAI', program: 'Codex', assistant: 'Codex' },
};

/** The provider a room runs on. A room whose settings do not say runs on Claude. */
export const providerOf = (settings: { provider?: Provider }): Provider => settings.provider ?? 'claude';
/** What the room calls the one who answers: "Claude", or "Codex" in a room that runs on OpenAI. */
export const assistantName = (settings: { provider?: Provider }): string => PROVIDER_NAMES[providerOf(settings)].assistant;

/** Models offered for a Claude room. Full names, so a room means the same model on every computer. */
export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
] as const;

/** Effort levels, lowest first. Claude rooms offer all of them; each OpenAI model takes those listed for it below. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/**
 * The models offered for a room that runs on OpenAI, and the reasoning effort each one takes, as Codex offers them.
 * Taken from the model catalog that ships inside Codex 0.174.0: codex-rs/models-manager/models.json at the tag
 * rust-v0.174.0 (commit 2d42293d1d32079068f1e4ed8aa70fdbf146ec01), read on 6 December 2026. These are the models it
 * lists for people to pick ("visibility": "list"), in its own order ("priority"), with their display names and their
 * "supported_reasoning_levels". The levels are the values Codex sends as "reasoning.effort"
 * (codex-rs/protocol/src/openai_models.rs, ReasoningEffort). The first is Codex's own default model.
 *
 * Codex's "ultra" level is left out on purpose: it is "max" plus Codex starting helpers of its own without being asked
 * (proactive multi-agent mode, codex-rs/core/src/session/multi_agents.rs), and helpers are not built for these rooms.
 */
export const OPENAI_MODELS: readonly { id: string; label: string; efforts: readonly Effort[] }[] = [
  { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] },
];

/** The models a room on this provider can use, in the order they are offered. */
export function modelsFor(provider: Provider): readonly { id: string; label: string }[] {
  return provider === 'openai' ? OPENAI_MODELS : MODELS;
}

/** The effort levels a model takes in a room on this provider. A Claude room offers every level for every model. */
export function effortsFor(provider: Provider, model: string): readonly Effort[] {
  return provider === 'openai' ? (OPENAI_MODELS.find((m) => m.id === model)?.efforts ?? []) : EFFORTS;
}

/**
 * The effort a model ends up with when it does not take the one asked for: the highest it takes that is no higher,
 * else its lowest. This is the rule Codex itself applies (codex-rs/core/src/session/model_catalog_settings.rs).
 */
export function nearestEffort(provider: Provider, model: string, effort: Effort): Effort {
  const allowed = effortsFor(provider, model);
  if (!allowed.length || allowed.includes(effort)) return effort;
  const rank = EFFORTS.indexOf(effort);
  return [...allowed].reverse().find((e) => EFFORTS.indexOf(e) <= rank) ?? allowed[0]!;
}

/** Whether a model name is one of OpenAI's, by the list Codex offers and by how OpenAI names its models. Such a model never runs in a Claude room. */
const openAiModel = (model: string): boolean => OPENAI_MODELS.some((m) => m.id === model) || /^(gpt|o\d|codex|chatgpt)\b/i.test(model);

/**
 * Chosen by whoever starts the room, and changed later by anyone in it. Every turn in the room runs with
 * the settings as they are when the turn starts, whoever sends it.
 */
/**
 * How much of the work Claude may hand to helpers of its own during a turn. A subagent is a helper Claude
 * starts for one part of the work; a workflow is a script Claude writes that runs many of them. Each step up
 * can make a turn use several times as much of the sender's plan.
 */
export const AGENT_LEVELS = ['off', 'subagents', 'workflows'] as const;
export type AgentLevel = (typeof AGENT_LEVELS)[number];

export interface RoomSettings {
  /** Whose models the room runs on. Set when the room is made and never changed. Left out for Claude. */
  provider?: Provider;
  model: string;
  effort: Effort;
  /** Whether Claude may search the web and read pages in this room. */
  web: boolean;
  /** Whether Claude may use subagents, or subagents and workflows. Left out when it may not, which is how a room starts. */
  agents?: AgentLevel;
  /** A shared git repository Claude works in, or null for a room that only talks. */
  workspace: WorkspaceSettings | null;
}

/**
 * The room's files live in a git repository that every member can push to. Each person's turns run in a
 * container on their own computer, and a turn ends with a commit on the room's own branch of this repository.
 */
export interface WorkspaceSettings {
  /** Address of the repository, as git understands it. No username or password. */
  repo: string;
  /** Branch the room starts from. Null means the repository's default branch. */
  base: string | null;
  /** Container image every member runs the workspace in. */
  image: string;
  /**
   * How the room reaches the repository. Left out, everyone pushes with their own access: git on each computer signs in
   * by itself, as it always has. 'app': through the Co-op Mode GitHub App, by the cloud service's git proxy, which each
   * computer reaches with a short-lived pass from the relay, and a room's machine in the cloud with its room token. Only
   * the relay sets it, from a grant: someone in the room signed in with GitHub and showed they can push to the repository,
   * on which the app is installed. From protocol 18.
   */
  access?: 'app';
  /** With `access` 'app': the GitHub account that connected the repository, and when, by the relay's clock. Never a token. */
  grant?: { login: string; at: number };
}

/** A repository on GitHub, by its owner and its name. */
export interface GitHubRepo {
  owner: string;
  name: string;
}

/** The address a repository that goes through the GitHub App is recorded under: always this one form. */
export const githubAddress = (repo: GitHubRepo): string => `https://github.com/${repo.owner}/${repo.name}.git`;

/** "owner/name", as GitHub names a repository. */
export const githubFullName = (repo: GitHubRepo): string => `${repo.owner}/${repo.name}`;

const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The repository on GitHub that an address names, however it is written: https://github.com/owner/name(.git),
 * github.com/owner/name, git@github.com:owner/name.git, ssh://git@github.com/owner/name, or plain owner/name. Null for
 * anything else. Used where a repository is connected through the GitHub App, which reaches GitHub and nothing else.
 */
export function githubRepoFrom(input: unknown): GitHubRepo | null {
  const text = String(input ?? '').trim();
  const found =
    /^(?:https:\/\/(?:www\.)?github\.com\/|github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text) ??
    /^([^/\s:@]+)\/([^/\s]+?)(?:\.git)?$/.exec(text);
  if (!found) return null;
  const [, owner = '', name = ''] = found;
  if (!GITHUB_OWNER.test(owner) || !GITHUB_NAME.test(name) || name === '.' || name === '..') return null;
  return { owner, name };
}

/** Whether two repositories on GitHub are the same one. GitHub does not tell names apart by case. */
export const sameGitHubRepo = (a: GitHubRepo | null, b: GitHubRepo | null): boolean =>
  a !== null && b !== null && a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();

/** The repository a room's settings reach through the GitHub App, or null when it has none, or reaches it with everyone's own access. */
export function appRepository(workspace: WorkspaceSettings | null | undefined): GitHubRepo | null {
  return workspace?.access === 'app' ? githubRepoFrom(workspace.repo) : null;
}

/**
 * How long a pass for the cloud service's git proxy lasts. The relay gives one to anyone in a room whose repository goes
 * through the GitHub App, and the cloud service checks it without asking anyone; so a removed member's pass works for
 * at most this long after they were removed.
 */
export const GIT_PASS_MS = 10 * 60_000;
/**
 * What a relay's /app/version says of the Co-op Mode GitHub App, from protocol 18: its install link, when a room's
 * repository can go through it on that relay now, and null otherwise. Only a link to GitHub's own address shape is taken,
 * since pages show it.
 */
export function githubOffered(said: unknown): { install: string } | null {
  const install = said && typeof said === 'object' ? (said as { install?: unknown }).install : undefined;
  // https, or http to this computer for a test.
  return typeof install === 'string' && /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])[^\s"'<>]+$/.test(install) ? { install } : null;
}

/** How long a page that starts connecting a repository through GitHub is good for, once the relay has made it. */
export const GITHUB_TICKET_MS = 10 * 60_000;

export const DEFAULT_IMAGE = 'node:22-bookworm';
/** The image for rooms where Claude gets a browser to test with: Node, plus Chromium and what it needs to run. */
export const BROWSER_IMAGE = 'mcr.microsoft.com/playwright:v1.64.1-noble';

export const DEFAULT_SETTINGS: RoomSettings = { model: 'claude-opus-5-5', effort: 'medium', web: true, workspace: null };

/**
 * What a room on OpenAI starts with: Codex's own default model at the effort Codex's catalog gives it ("low"), with
 * web search. See OPENAI_MODELS for where these come from.
 */
export const OPENAI_DEFAULT_SETTINGS: RoomSettings = { provider: 'openai', model: 'gpt-6.2-sol', effort: 'low', web: true, workspace: null };

/** What a room on a provider starts with when its maker changes nothing. */
export const defaultSettings = (provider: Provider): RoomSettings => (provider === 'openai' ? OPENAI_DEFAULT_SETTINGS : DEFAULT_SETTINGS);

/** Why a room on OpenAI is refused a shared repository, said where someone asks for one. */
export const OPENAI_NO_REPOSITORY = 'A room that runs on OpenAI cannot work in a shared repository yet. Make a Claude room for that, or carry on without one.';
/** Why a room on OpenAI is refused subagents and workflows. */
export const OPENAI_NO_HELPERS = 'Subagents and workflows are not built for rooms that run on OpenAI yet.';
/** Why the person whose turn is running in a room on OpenAI cannot add to it. One sentence, shown where the button would be. */
export const OPENAI_NO_STEER = 'Codex cannot take words added to a turn that is running, so in this room you send them as a message once it is done.';
/** Why a room on OpenAI cannot be hosted in the cloud: a room's machine there runs Claude Code only, for now. The relay and the start pages say it alike. */
export const OPENAI_NO_CLOUD = 'A room on OpenAI cannot be hosted in the cloud yet: the cloud runs Claude rooms only, for now.';
/**
 * Why a room hosted in the cloud is refused a shared repository: its machine holds no git sign-in, and the cloud
 * service's git proxy that would push for it is not built (docs/cloud.md, "What is not built yet"). The relay, the start
 * pages and Settings say it alike.
 */
export const CLOUD_NO_REPOSITORY = 'A room hosted in the cloud cannot work in a shared repository yet: its machine cannot push, so it only talks, for now.';
/**
 * Why a room hosted in the cloud is refused a repository that is not reached through the Co-op Mode GitHub App, on a relay
 * whose cloud service has the app (protocol 18): its machine holds no git sign-in of anyone's, so it pushes only through
 * the app. Said where someone gives such a room a repository in any other way, and where a cloud room is made with one.
 */
export const CLOUD_APP_ONLY = 'A room hosted in the cloud works in a repository only through the Co-op Mode GitHub App, since its machine holds nobody\'s git sign-in. Connect one with GitHub, in Settings, once the room is made.';
/** Why a repository cannot be said to go through the GitHub App by anyone but the relay, which records it from a grant. */
export const APP_NEEDS_GRANT = 'A repository goes through the Co-op Mode GitHub App only once someone who can push to it connects it with GitHub, in Settings.';
/** Why a repository connected through the GitHub App has to be on GitHub. */
export const APP_NEEDS_GITHUB = 'Through the Co-op Mode GitHub App, the repository has to be on GitHub: an address such as https://github.com/owner/project.';
/** Why the GitHub App cannot be used on this relay now: its cloud service does not have it, or is not connected. */
export const APP_NOT_HERE = 'This relay cannot reach repositories through the Co-op Mode GitHub App right now: its cloud service does not have the app, or is not connected. Everyone can still push with their own access.';

/** The start of the name of the branch the relay records on each room it makes. */
export const ROOM_BRANCH_PREFIX = 'co-op-mode/';

/** The branch the relay records on a room it makes, from protocol 16 on. Nobody chooses it, and it never changes. */
export function newRoomBranch(roomId: string): string {
  return `${ROOM_BRANCH_PREFIX}${roomId}`;
}

/**
 * The branch a room commits to. It belongs to the room: nothing else should push to it. It is the name the relay
 * recorded on the room, but only if that is exactly the name the relay makes for this room, so that a relay cannot
 * make an app push anywhere else. A room with no name on record, made before protocol 16, keeps the old one.
 */
export function roomBranch(room: string | { id: string; branch?: string | null }): string {
  const id = typeof room === 'string' ? room : room.id;
  const recorded = typeof room === 'string' ? null : room.branch;
  return recorded === newRoomBranch(id) ? recorded : `${OLD_ROOM_BRANCH_PREFIX}${id}`;
}

function parseWorkspace(input: unknown): WorkspaceSettings | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object') throw new Error('The workspace setting is not valid.');
  const raw = input as Record<string, unknown>;
  const repo = typeof raw.repo === 'string' ? raw.repo.trim() : '';
  if (!repo) return null;
  // Anything starting with "-" could be read by git as an option, and an address with a login in it
  // would hand that login to the relay and everyone in the room.
  if (!/^(https:\/\/|ssh:\/\/|git@|file:\/\/)[^\s'"`\\]{3,300}$/.test(repo)) {
    throw new Error('The repository address must start with https://, ssh:// or git@.');
  }
  if (/^https:\/\/[^/]*@/.test(repo)) {
    throw new Error('Leave the username and password out of the repository address. Git on each computer signs in by itself.');
  }
  const base = raw.base === undefined || raw.base === null || raw.base === '' ? null : raw.base;
  if (base !== null && (typeof base !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,100}$/.test(base) || base.includes('..'))) {
    throw new Error('That branch name is not valid.');
  }
  const image = raw.image === undefined || raw.image === null || raw.image === '' ? DEFAULT_IMAGE : raw.image;
  if (typeof image !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\/:@-]{0,200}$/.test(image)) {
    throw new Error('That container image name is not valid.');
  }
  // Through the GitHub App, the repository is on GitHub. Who connected it is the relay's to say, from a grant, so it is
  // never taken from what a client sent: the relay puts it back.
  if (raw.access === 'app') {
    if (!githubRepoFrom(repo)) throw new Error(APP_NEEDS_GITHUB);
    return { repo, base: base as string | null, image, access: 'app' };
  }
  if (raw.access !== undefined && raw.access !== null && raw.access !== 'own') throw new Error('A repository is reached with everyone\'s own access, or through the Co-op Mode GitHub App.');
  return { repo, base: base as string | null, image };
}

export function modelLabel(id: string): string {
  return MODELS.find((m) => m.id === id)?.label ?? OPENAI_MODELS.find((m) => m.id === id)?.label ?? id;
}

/** "Claude, Opus 5.5" or "OpenAI, GPT-6.2-Sol": the provider with the model, where a room says what it runs on. */
export function modelSaid(settings: Pick<RoomSettings, 'provider' | 'model'>): string {
  return providerOf(settings) === 'openai' ? `OpenAI ${modelLabel(settings.model)}` : modelLabel(settings.model);
}

/**
 * Checks settings sent by a client. Missing fields get the provider's defaults. In a Claude room the model may be
 * any plausible model name, so a newer client can offer a Claude model this relay has not heard of, but never one of
 * OpenAI's. In a room on OpenAI the model has to be one Codex offers, at an effort that model takes, and the room
 * has no shared repository and no helpers, which are not built for it yet.
 */
export function parseSettings(input: unknown): RoomSettings {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const provider = raw.provider === undefined || raw.provider === null ? 'claude' : raw.provider;
  if (typeof provider !== 'string' || !(PROVIDERS as readonly string[]).includes(provider)) throw new Error('A room runs on Claude or on OpenAI, and that is neither.');
  const defaults = defaultSettings(provider as Provider);
  const model = raw.model === undefined ? defaults.model : raw.model;
  const effort = raw.effort === undefined ? defaults.effort : raw.effort;
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,79}$/.test(model)) throw new Error('That model name is not valid.');
  if (typeof effort !== 'string' || !(EFFORTS as readonly string[]).includes(effort)) throw new Error('That effort level is not valid.');
  const web = raw.web === undefined ? defaults.web : raw.web;
  if (typeof web !== 'boolean') throw new Error('The web access setting is not valid.');
  const agents = raw.agents === undefined ? 'off' : raw.agents;
  if (typeof agents !== 'string' || !(AGENT_LEVELS as readonly string[]).includes(agents)) throw new Error('The setting for subagents is not valid.');
  const workspace = parseWorkspace(raw.workspace);
  if (provider === 'openai') {
    const known = OPENAI_MODELS.find((m) => m.id === model);
    if (!known) throw new Error(`${model} is not one of the models Codex offers, and this room runs on OpenAI. Pick one from the list.`);
    if (!known.efforts.includes(effort as Effort)) throw new Error(`${known.label} does not take ${effort} effort. It takes ${known.efforts.join(', ')}.`);
    if (workspace) throw new Error(OPENAI_NO_REPOSITORY);
    if (agents !== 'off') throw new Error(OPENAI_NO_HELPERS);
  } else if (openAiModel(model)) {
    throw new Error(`${modelLabel(model)} is one of OpenAI's models, and this room runs on Claude. Pick one of Claude's.`);
  }
  return { ...(provider === 'openai' ? { provider: 'openai' as const } : {}), model, effort: effort as Effort, web, ...(agents === 'off' ? {} : { agents: agents as AgentLevel }), workspace };
}

/**
 * The settings a new room is asked for on the start page, from the app and from a seat in a browser alike, so that a
 * room is made by the same rules wherever it is made. The relay checks them all; anything left out gets the default of
 * the room's provider. A room where Claude gets a browser uses the image that has one, unless the person named one.
 */
export function settingsAsked(form: { provider?: unknown; model?: unknown; effort?: unknown; web?: unknown; repo?: unknown; base?: unknown; image?: unknown; browser?: unknown }): Partial<RoomSettings> {
  const repo = typeof form.repo === 'string' ? form.repo.trim() : '';
  const workspace = repo ? { repo, base: (form.base as string) || null, image: (form.image as string) || (form.browser ? BROWSER_IMAGE : undefined) } : null;
  return { ...(form.provider === 'openai' ? { provider: 'openai' } : {}), model: form.model, effort: form.effort, web: form.web, workspace } as Partial<RoomSettings>;
}

/** What a room lets Claude hand to helpers. A room that says nothing lets it hand over nothing. */
export const agentLevel = (settings: Pick<RoomSettings, 'agents'>): AgentLevel => settings.agents ?? 'off';

/**
 * Whether two workspace settings mean the same repository, starting branch and container image: the same files. How the
 * repository is reached is not part of it (see sameAccess): reaching the same repository another way moves nothing.
 */
export function sameWorkspace(a: WorkspaceSettings | null, b: WorkspaceSettings | null): boolean {
  if (!a || !b) return a === b;
  return a.repo === b.repo && a.base === b.base && a.image === b.image;
}

/** Whether two workspace settings reach their repository the same way: with everyone's own access, or through the GitHub App by the same grant. */
export function sameAccess(a: WorkspaceSettings | null, b: WorkspaceSettings | null): boolean {
  if (!a || !b) return a === b;
  return (a.access ?? 'own') === (b.access ?? 'own') && a.grant?.login === b.grant?.login && a.grant?.at === b.grant?.at;
}

/**
 * Checks a change to a room's settings, asked for while the room is in use. Only the settings named in it
 * change; the rest stay as they are. `workspace: null` takes the shared repository away.
 */
export function parseSettingsChange(current: RoomSettings, input: unknown): RoomSettings {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const provider = providerOf(current);
  // The provider is the room's for good: its session belongs to one program, and nobody may move it to another's account.
  if (raw.provider !== undefined && raw.provider !== provider) throw new Error("A room's provider is chosen when the room is made, and cannot be changed. Make a new room for the other one.");
  const named: Record<string, unknown> = {};
  for (const key of ['model', 'effort', 'web', 'agents', 'workspace']) if (raw[key] !== undefined) named[key] = raw[key];
  // A new model that does not take the room's effort gets the nearest one it does take, as Codex itself would choose.
  // An effort that is named and does not fit is refused below.
  if (named.model !== undefined && named.effort === undefined && typeof named.model === 'string') {
    named.effort = nearestEffort(provider, named.model, current.effort);
  }
  return parseSettings({ ...current, ...named, provider });
}

export interface Member {
  id: string;
  name: string;
  online: boolean;
  /** When this member was last connected, by the relay's clock. Left out while they are. */
  seen?: number;
  /** When they first came into the room, by the relay's clock. Absent for a seat older than the relay's record of it. */
  joined?: number;
  /** The owner removed them. They stay on the list so their name still shows on what they said, but they are not in the room. */
  gone?: true;
  /**
   * Their seat is a page in a browser, with nothing installed. It sends and reads and never runs a turn: its messages
   * run on the room's host, and wait for one while the room has none.
   */
  browser?: true;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Tokens the model read on the turn's last request: the size of the shared context. */
  contextTokens: number;
  /** Client-side estimate at API rates. Null when the runner can't report one. */
  costUsd: number | null;
  durationMs: number;
  webSearches: number;
  webFetches: number;
  /** How many subagents Claude started itself during the turn, and how many workflows it ran. Left out when none. */
  subagents?: number;
  workflows?: number;
  /**
   * The dollars were worked out by this app from the provider's published prices, because the program reported only
   * tokens. So far that is every turn in a room on OpenAI that ran on an API key. Left out where the program said the cost.
   */
  estimated?: true;
  /**
   * The turn ran on a subscription plan whose program reports no dollars, such as a ChatGPT plan with Codex: what the
   * plan used is the token counts, and `costUsd` is null.
   */
  plan?: true;
}

/**
 * native: resumed the shared Claude Code session.
 * replay: the session could not be resumed, so the history was replayed into a fresh one.
 * simulated: no model was called.
 */
export type RunnerMode = 'native' | 'replay' | 'simulated';

interface EventBase {
  seq: number;
  ts: number;
}

/**
 * How a conversation is started afresh. 'summary': Claude writes a note of where things stand, on the
 * asker's account, and the conversation continues from that note. 'empty': nothing is asked of Claude,
 * and the conversation continues from the asker's own note, or from nothing.
 */
export type FreshKind = 'summary' | 'empty';

export type RoomEvent =
  | (EventBase & { type: 'joined'; memberId: string; name: string })
  /** With `fresh`, a request to start the conversation afresh; its text is what the asker wants kept. */
  | (EventBase & {
      type: 'prompt';
      turnId: string;
      memberId: string;
      text: string;
      attachments?: Attachment[];
      /** What the person pointed at in the running project, to say what the message is about. */
      pointed?: Pointed[];
      fresh?: FreshKind;
      /** A request to bring in commits the person pushed to the room's branch themselves. Claude is not called by it. */
      pushed?: true;
      /** With `pushed`: the commits are not the person's own but the base branch's, merged into the room's branch. */
      sync?: true;
      /** Claude is asked to merge the base branch into the room's, so the turn starts with both in reach. */
      merge?: true;
    })
  /** Something one person said to the others in the room's chat. Claude is not called by it. */
  | (EventBase & { type: 'chat'; memberId: string; text: string })
  | (EventBase & {
      type: 'reply';
      turnId: string;
      /** The member who asked. Unless `host` says otherwise, their machine and login ran the turn. */
      memberId: string;
      /** The room's host, when it ran the turn, on its own API key. */
      host?: string;
      text: string;
      usage: TurnUsage;
      model: string | null;
      mode: RunnerMode;
      notice?: string;
      /** In a workspace room: the commit this turn left the files at, and how many files it changed. */
      workspace?: { rev: string; filesChanged: number };
      /** The helpers Claude used for this reply, with what each did and reported. */
      helpers?: TurnHelper[];
      /** Files Claude handed to the room with this reply. */
      attachments?: Attachment[];
      /** The conversation was started afresh here: the session before this reply is no longer read, and this text is what carries over. */
      fresh?: true;
      /** Not a reply from Claude: the person's own commits were brought into the room, and the text lists them. */
      pushed?: true;
      /** With `pushed`: the room's branch was caught up with the branch it started from, and the text lists what that brought. */
      sync?: true;
    })
  | (EventBase & { type: 'turn_failed'; turnId: string; memberId: string; reason: string })
  /** Someone made a link that lets people watch the room without being in it, or cancelled it. */
  | (EventBase & { type: 'watch'; memberId: string; on: boolean })
  /** A member's app began running the room's turns, or stopped. `by` is who ended it, when that was someone else. */
  | (EventBase & { type: 'host'; memberId: string; on: boolean; limitUsd?: number | null; by?: string; /** The host is the room's machine in the cloud. */ cloud?: true })
  /**
   * Someone changed the room's settings. `before` and `after` hold only the settings that changed.
   * Turns that start after this event run with the new ones.
   */
  | (EventBase & {
      type: 'settings';
      memberId: string;
      before: Partial<RoomSettings>;
      after: Partial<RoomSettings>;
      /**
       * Present when the repository changed: the commit the room's files are at in the repository it has
       * now. Null where the room has not worked in that one before, and when it has none.
       */
      workspaceRev?: string | null;
    })
  /** The room's owner removed someone. `memberId` is who was removed, `by` the owner. */
  | (EventBase & { type: 'removed'; memberId: string; by: string })
  /**
   * Someone changed the order of the waiting messages. `memberId` moved `owner`'s message, which is now `place`
   * in line (from 1) and stands just ahead of `ahead`'s message, or last when `ahead` is null. Never the text.
   */
  | (EventBase & { type: 'moved'; memberId: string; owner: string; place: number; ahead: string | null })
  /**
   * The person whose turn is running added to it, and the app running it handed the words to Claude, which reads
   * them after the step it is on. `at` is how much of the reply had been written by then, so the words can be
   * shown where they came in. Only written once Claude Code has been given them.
   */
  | (EventBase & { type: 'steer'; turnId: string; memberId: string; text: string; at: number })
  /** The owner changed the room's code. The code itself is never in the log, which watchers read too. */
  | (EventBase & { type: 'code'; memberId: string })
  /**
   * `memberId`, who has the app, took `from`'s waiting message, which was sent from a browser in a room with no host, to
   * send it from their own computer as their own. It keeps its place in the line, and runs on their account.
   */
  | (EventBase & { type: 'taken'; memberId: string; from: string })
  /** The room has a new owner. `from` is the owner before; with `taken`, the new owner took it after the old one had been away a week. */
  | (EventBase & { type: 'owner'; memberId: string; from: string | null; taken?: true });

/** One line of the room's shared task list. */
export interface Task {
  /** A small number, counted up within the room, so people and Claude can name a task. */
  id: string;
  text: string;
  done: boolean;
  /** Who added it, or in whose turn Claude did. */
  by: string;
  byClaude?: true;
  ts: number;
}

/** A change to the task list. Claude's changes arrive as a list of these with its reply. */
export type TaskOp = { op: 'add'; text: string } | { op: 'done' | 'reopen' | 'remove'; id: string } | { op: 'edit'; id: string; text: string };

/** One thing Claude, or one of its helpers, did during a turn: a command, a file read, a search. Times are by the relay's clock. */
export interface TurnStep {
  id: string;
  label: string;
  /** The helper that took the step, by the helper's id. Left out for a step of Claude's own. */
  helper?: string;
  at: number;
  /** When it finished. Left out while it is still going. */
  done?: number;
  failed?: true;
}

/** A helper Claude started during a turn: a subagent, or a workflow. */
export interface TurnHelper {
  id: string;
  kind: 'subagent' | 'workflow';
  /** The few words Claude gave the job. */
  name: string;
  at: number;
  done?: number;
  failed?: true;
  /** How many steps it has taken, and the last few of them. */
  steps: number;
  did?: string[];
  /** What it reported back to Claude, cut short. */
  report?: string;
}

/** What the app taking a turn says about a step: that it began, with its label, or that it ended. */
export interface StepReport {
  id: string;
  label?: string;
  helper?: string;
  done?: boolean;
  failed?: boolean;
}
/** The same for a helper: that Claude started one, or that it finished, with what it reported. */
export interface HelperReport {
  id: string;
  kind?: 'subagent' | 'workflow';
  name?: string;
  done?: boolean;
  failed?: boolean;
  report?: string;
}

/**
 * The member whose app runs every turn in the room, whoever asked, signed in there with an API key.
 * A room has one or none. With none, each turn runs on the computer of the person who sent it.
 */
export interface HostState {
  memberId: string;
  /** The most the host will spend in the room in any 24 hours, in dollars. Null when its owner set no limit. */
  limitUsd: number | null;
  since: number;
  /** The host's app is not connected, or has not yet said it is ready. Messages to Claude wait for it. */
  away?: true;
  /**
   * The host is the room's own machine in the cloud, run by the relay's cloud service and paid by whoever runs the
   * relay. It sleeps when the room is quiet and is woken when a message waits for it. From protocol 17.
   */
  cloud?: true;
}

/** What a host has spent in the room in the 24 hours up to `now`, by the cost figure on each reply it ran. */
export function hostSpent(events: RoomEvent[], hostId: string, now: number): number {
  let spent = 0;
  for (const event of events) if (event.type === 'reply' && event.host === hostId && event.ts > now - 86_400_000) spent += event.usage.costUsd ?? 0;
  return spent;
}

export interface ActiveTurn {
  turnId: string;
  /** Who asked. In a room without a host this is also whose computer runs the turn. */
  memberId: string;
  /** The room's host, when it is the one running this turn. Only it may then speak for the turn. */
  runnerId?: string;
  startedAt: number;
  /** Reply text streamed so far, kept so late joiners see the turn in progress. */
  partial: string;
  /** What Claude is doing when it is not writing, such as searching the web. Null while text is streaming. */
  activity: string | null;
  /** The steps taken so far, oldest first, and how many older ones are no longer listed. */
  steps?: TurnStep[];
  earlier?: number;
  /** The helpers Claude has started in this turn. */
  helpers?: TurnHelper[];
  /** When anything was last heard from the turn: text, a step, a helper. By the relay's clock. */
  lastAt?: number;
}

/**
 * A message waiting for its turn. The room and anyone watching see all of it from the moment it is sent, with
 * what the prompt event will carry once it runs: its text, its files, what it points at, and what kind of
 * turn it asks for. The line is first come, first served, but anyone in the room may move a message.
 */
export interface QueueEntry {
  requestId: string;
  memberId: string;
  queuedAt: number;
  text: string;
  /** The files that go with it, as they will be on its prompt event. Left out when none. */
  attachments?: Attachment[];
  /** What the sender pointed at in the running project. Left out when nothing. */
  pointed?: Pointed[];
  /** It starts the conversation afresh, with a note from Claude or without one. */
  fresh?: FreshKind;
  /** It brings in commits the sender pushed themselves; with `sync`, the base branch's. Claude is not called. */
  pushed?: true;
  sync?: true;
  /** Claude is asked to merge the branch the room started from. */
  merge?: true;
  /** The members who gave it a +1, in the order they did. A +1 shows support and moves nothing. */
  plus: string[];
  /** When its sender last changed its words while it waited, by the relay's clock. Left out when never. */
  edited?: number;
}

/** Which box someone is writing in: the one to Claude, or the room chat's. */
export type TypingBox = 'claude' | 'chat';

export interface RoomSnapshot {
  /** The room's permanent identity: its folders and its branch are named after it. It is not enough to join with. */
  id: string;
  /** What a newcomer types to join. The owner can change it. Blank for someone watching. Left out by relays older than this field. */
  code?: string;
  /**
   * The name of the room's branch in its repository, recorded by the relay when it made the room. Left out for a
   * room made before protocol 16, which keeps the old name. Read it with roomBranch(), which checks it.
   */
  branch?: string;
  /** The member who may remove people, change the code and hand the room over. */
  ownerId?: string | null;
  protocol: number;
  createdAt: number;
  settings: RoomSettings;
  members: Member[];
  events: RoomEvent[];
  turn: ActiveTurn | null;
  queue: QueueEntry[];
  /** Increments each time a turn commits a new session transcript. */
  transcriptRev: number;
  sessionId: string | null;
  /** The commit the room's files are at. Null in rooms without a workspace, and before the first change. */
  workspaceRev: string | null;
  tasks: Task[];
  /** The room's watch link and how many people are watching through it. People who watch are not told the key. */
  watch?: WatchState;
  /** The member whose app runs every turn, or null when each turn runs on its sender's computer. */
  host?: HostState | null;
  /**
   * Given to a member whose seat is a page in a browser, and nobody else: what that page asks the relay for the room's
   * visuals with. It opens visuals and nothing more, so it does no harm that a visual, which can read its own address, can read it.
   */
  visuals?: string;
  /** The relay's clock when this was made. The times in a running turn are by that clock, so a computer whose own clock is off still counts them right. */
  now?: number;
}

/** `key` is the secret at the end of the watch link, or null when the room has none. */
export interface WatchState {
  key: string | null;
  watching: number;
  /**
   * Given to someone watching, and nobody else: what their page asks for the room's visuals with. It opens
   * visuals and nothing more, so it does no harm that a visual, which can read its own address, can read it.
   */
  visuals?: string;
}

export type ClientMessage =
  | {
      type: 'hello';
      v: number;
      /**
       * `join` is the room's code, which lets anyone in, or its id, which lets in only someone who already
       * has a seat there, by memberKey. Anything else is answered as a room that does not exist.
       */
      room:
        | {
            create: true;
            settings?: Partial<RoomSettings>;
            /** The relay's own password, on a relay that asks for one to make a room. Never sent when joining. */
            password?: string;
            /**
             * Host the room in the cloud: its own machine, run by the relay's cloud service and paid by whoever runs the
             * relay. Only on a relay that has a password for making rooms and a cloud service connected. From protocol 17.
             */
            cloud?: true;
          }
        | { join: string };
      name: string;
      /** Secret generated by the client. It lets the same person reclaim their seat after a reconnect. */
      memberKey: string;
      client: string;
      /**
       * This seat is a page in a browser, served by the relay, with nothing installed: it never runs a turn and never
       * hosts. The relay grants it no turn, and in a room with no host its messages wait for one.
       */
      browser?: true;
    }
  /**
   * The first thing an invitation page says, in place of "hello": whether the room with this code has a host, and what it
   * runs on, so that it can offer the right way in and say what each needs. Nobody is seated. A code that opens nothing
   * counts as a wrong guess, as it does for "hello".
   */
  | { type: 'peek'; v: number; room: string }
  /** `attachments` names files already sent with file.put. The text may be empty when there are some. */
  | { type: 'turn.request'; requestId: string; text: string; attachments?: string[]; pointed?: Pointed[]; fresh?: FreshKind; pushed?: boolean; sync?: boolean; merge?: boolean }
  /**
   * With `on`, this member's app offers to run every turn in the room from now on. It has to be signed in
   * with an API key there, which only it can know; the relay takes its word, as it does for a turn's reply.
   * Without `on`, the room goes back to each turn on its sender's computer. Anyone in the room can ask for that.
   */
  | { type: 'host.set'; on: boolean; limitUsd?: number | null }
  /** Says something to the people in the room. It is kept in the room's log and given to Claude with the next message to it. */
  | { type: 'chat.send'; text: string }
  /** One change to the shared task list, made by a person. */
  | { type: 'task'; change: TaskOp }
  /** Makes a link people can watch the room through, or cancels it, which also turns away whoever is watching. */
  | { type: 'watch.set'; on: boolean }
  /** The first thing a watcher's page says, in place of "hello". A watcher is given the room to read and can ask for attached pictures; nothing else it sends is acted on. */
  | { type: 'watch'; v: number; key: string }
  /**
   * Changes the room's settings for everyone. Only the settings named change. The model, effort and web
   * access can change at any time and count from the next turn that starts; the repository only between turns.
   */
  | { type: 'settings.change'; change: Partial<RoomSettings> }
  /** The owner removes someone from the room. With `newCode`, the room's code is changed in the same step, so they cannot come straight back. */
  | { type: 'member.remove'; memberId: string; newCode?: boolean }
  /** The owner gives the room a new code. The old one stops letting anyone in. */
  | { type: 'code.change' }
  /** The owner hands the room over to another member; or a member names themselves, once the owner has been away for a week. */
  | { type: 'owner.set'; memberId: string }
  /** Stores one file for the room. `data` is base64. The sender then names it in a turn.request. */
  | { type: 'file.put'; fileId: string; name: string; kind: AttachmentKind; data: string }
  | { type: 'file.get'; fileId: string }
  | { type: 'turn.cancel'; requestId: string }
  /**
   * Moves a waiting message to just before the waiting message `before`, or to the end when `before` is null.
   * Anyone in the room may move any waiting message; the running turn cannot be moved.
   */
  | { type: 'queue.move'; requestId: string; before: string | null }
  /** Gives, or takes back, this member's +1 on someone else's waiting message. */
  | { type: 'queue.plus'; requestId: string; on: boolean }
  /**
   * Takes someone else's waiting message, sent from a browser in a room with no host, to send it from this member's own
   * computer as their own: it keeps its place, and runs on their account. Refused from a browser, and in a room with a host.
   */
  | { type: 'queue.take'; requestId: string }
  /**
   * The sender changes the words of their own waiting message to Claude. Its files, what it points at, its place
   * and its +1s stay. Refused, with a code beginning "edit_", once it has started or was withdrawn.
   */
  | { type: 'queue.edit'; requestId: string; text: string }
  /** This member is writing in a box, or has stopped. Passed on to the others in the room, never to watchers, and kept nowhere. */
  | { type: 'typing'; to: TypingBox; on: boolean }
  /** Adds words to the turn that is running, from the person who asked for it. `steerId` names this steer in the answer. */
  | { type: 'turn.steer'; turnId: string; steerId: string; text: string }
  /** From the app running the turn: whether it handed a steer to Claude, or why not. */
  | { type: 'turn.steered'; turnId: string; steerId: string; ok: boolean; reason?: string }
  | { type: 'turn.delta'; turnId: string; text: string }
  | { type: 'turn.activity'; turnId: string; text: string }
  /** From the app taking the turn: a step began or ended, or a helper was started or finished. */
  | { type: 'turn.progress'; turnId: string; step?: StepReport; helper?: HelperReport }
  | { type: 'turn.heartbeat'; turnId: string }
  /** Asks the relay to tell a turn's sender to stop it. Allowed once the turn has run for a while. */
  | { type: 'turn.stop'; turnId: string }
  | {
      type: 'turn.commit';
      turnId: string;
      text: string;
      /** The whole session transcript. Leave out when sending transcriptAppend, for a turn that starts the conversation afresh, and for one that brings in a person's own commits. */
      transcript?: string;
      /** Only the text added to the transcript this turn, when the rest is unchanged since baseRev. */
      transcriptAppend?: { baseRev: number; text: string };
      workspace?: { rev: string; filesChanged: number };
      /** Files to show with the reply, already sent with file.put. */
      attachments?: string[];
      /** Changes Claude made to the task list in this reply. */
      tasks?: TaskOp[];
      sessionId: string;
      usage: TurnUsage;
      model: string | null;
      mode: RunnerMode;
      notice?: string;
    }
  | { type: 'turn.fail'; turnId: string; reason: string }
  /** `have` lets the relay answer with only the text this client is missing. */
  | { type: 'transcript.get'; have?: { rev: number; length: number } }
  /**
   * Asks for the page that connects a repository on GitHub to this room through the Co-op Mode GitHub App: the relay
   * answers with an address on its cloud service, good for a few minutes and once, which the person opens in a window of
   * its own. Anyone in the room may ask, as anyone may change its settings. `base` and `image` are what the room's
   * repository is to start from and run in, once it is connected. From protocol 18.
   */
  | { type: 'github.start'; id: string; repo: string; base?: string | null; image?: string }
  /**
   * Asks for a pass to the cloud service's git proxy, for this room's repository, in a room whose repository goes through
   * the GitHub App. The app gives it to git for one command at a time and writes it nowhere. From protocol 18.
   */
  | { type: 'git.pass'; id: string }
  | CloudMessage;

/**
 * What the cloud service says to the relay, over a connection of its own to /ws. From protocol 17. Its first
 * message is `cloud.hello`, with the secret the relay was given (CO_OP_MODE_CLOUD_SECRET). The cloud service holds
 * the model key; the relay never sees it, and never calls the cloud service: the cloud service connects to it.
 */
export type CloudMessage =
  /**
   * `roomLimitUsd` is the most each cloud room may spend in any 24 hours, which the relay shows as the host's limit.
   * `github`, from protocol 18, is there when the cloud service has the Co-op Mode GitHub App: `url` is the service's own
   * public address, where its git proxy (`/git`) and the GitHub sign-in (`/github/start`) are, and `install` is the app's
   * install link on GitHub. Nothing secret.
   */
  | { type: 'cloud.hello'; v: number; secret: string; roomLimitUsd: number; github?: { url: string; install: string } }
  /**
   * Someone in a room signed in with GitHub, can push to the repository, and the app is installed on it: the cloud service
   * holds the grant and asks the relay to record it on the room's settings. `memberId` is who asked for the page, by the
   * relay's own signed record of it. The relay answers `cloud.granted` with the same `id`. From protocol 18.
   */
  | { type: 'cloud.grant'; id: string; roomId: string; memberId: string; repo: string; base: string | null; image: string; login: string }
  /** The cloud service has written down the key to the room's Cloud seat. The relay forgets it and keeps only its hash. */
  | { type: 'cloud.ack'; roomId: string }
  /**
   * The cloud service wants to stop the room's machine. If no turn is running, the relay grants nothing more to the
   * cloud host until `cloud.wake`, and says so in its answer (`asleep`). Otherwise it answers with the turn, and nothing changes.
   */
  | { type: 'cloud.sleep'; roomId: string }
  /** The room's machine is being started. The relay may grant turns to the cloud host again once it is connected. */
  | { type: 'cloud.wake'; roomId: string }
  /** The room's machine stopped while this turn ran. The relay ends the turn with the reason, and runs nothing again by itself. */
  | { type: 'cloud.fail'; roomId: string; turnId: string; reason: string };

/** A cloud-hosted room, as the relay tells the cloud service about it. Never its code. */
export interface CloudRoom {
  id: string;
  /** The Cloud seat's member id, and the seat's key until the cloud service has said `cloud.ack`. */
  hostId: string;
  hostKey?: string;
  /** The most it may spend in any 24 hours, in dollars. */
  limitUsd: number | null;
  /** How many messages wait for a turn. */
  waiting: number;
  /** The turn that is running, or null. */
  turn: string | null;
  /** Whether the Cloud seat's app is connected and has said it is hosting. */
  online: boolean;
  /** Whether the relay is granting nothing to the cloud host, because the cloud service asked it to sleep. */
  asleep: boolean;
  /** When anything last happened in the room, by the relay's clock. */
  lastAt: number;
}

/** What the relay says to its cloud service. */
export type RelayToCloud =
  /**
   * Sent once the secret is checked: every cloud room there is. A room missing from it is gone. `grants`, from protocol
   * 18, names every room whose repository goes through the GitHub App, with the repository as "owner/name": a grant the
   * cloud service holds for any other room is no longer wanted.
   */
  | { type: 'cloud.welcome'; rooms: CloudRoom[]; now: number; grants?: { roomId: string; repo: string }[] }
  /** The answer to `cloud.grant`: recorded on the room's settings, or why not, in a sentence for the person who asked. */
  | { type: 'cloud.granted'; id: string; ok: boolean; message?: string }
  /** The room's repository no longer goes through the GitHub App: it was taken away or changed, or the room is gone. */
  | { type: 'cloud.ungrant'; roomId: string }
  /** A cloud room was made, or its state changed. */
  | { type: 'cloud.room'; room: CloudRoom }
  /** A cloud room is gone: removed, or its cloud hosting ended. Its machine is no longer needed. */
  | { type: 'cloud.gone'; roomId: string };

export type RelayMessage =
  | { type: 'welcome'; memberId: string; room: RoomSnapshot }
  | { type: 'error'; code: string; message: string }
  | { type: 'event'; event: RoomEvent }
  | { type: 'members'; members: Member[] }
  | { type: 'turn.state'; turn: ActiveTurn | null; queue: QueueEntry[] }
  | { type: 'turn.delta'; turnId: string; text: string }
  | { type: 'turn.activity'; turnId: string; text: string }
  /** A step or a helper of the running turn, as it now stands, stamped by the relay. */
  | { type: 'turn.progress'; turnId: string; step?: TurnStep; helper?: TurnHelper; earlier?: number }
  /** To the app that is to run the turn. `for` names who asked, when that is someone other than the app's own person. */
  | { type: 'turn.granted'; requestId: string; turnId: string; transcriptRev: number; sessionId: string | null; workspaceRev: string | null; for?: string }
  /** To the person who asked, in a room with a host: their message has gone to the host, which is running it. */
  | { type: 'turn.taken'; requestId: string; turnId: string }
  /** The room has a host, a different one, or none. */
  | { type: 'host'; host: HostState | null }
  | { type: 'turn.stop'; turnId: string; by: string }
  /** To the app running the turn: words its asker added, to hand to Claude. `by` is the asker's member id. */
  | { type: 'turn.steer'; turnId: string; steerId: string; text: string; by: string }
  /** To the person who sent a steer that did not reach Claude: why, with the words, to put back in their message box. */
  | { type: 'steer.refused'; steerId: string; text: string; reason: string }
  /** To the others in the room: `memberId` is writing in a box, or has stopped. Never the words. */
  | { type: 'typing'; memberId: string; to: TypingBox; on: boolean }
  | { type: 'turn.committed'; turnId: string; transcriptRev: number }
  | { type: 'file.stored'; fileId: string }
  | { type: 'file'; fileId: string; data: string }
  | { type: 'file.error'; fileId: string; message: string }
  /** The whole task list, sent whenever it changes. */
  | { type: 'tasks'; tasks: Task[] }
  /** The room's new code, sent to its members when the owner changes it. Never sent to watchers. */
  | { type: 'code'; code: string }
  /** Sent when the watch link is made or cancelled, and when someone starts or stops watching. */
  | ({ type: 'watch.state' } & WatchState)
  /**
   * The answer to "peek": whether the room has a host, and whether it is there, and `provider` 'openai' for a room on
   * OpenAI, left out for Claude as a room's settings leave it out, so that the page can say what each way in needs.
   * `cloud` is there when the room's host is its machine in the cloud, which is away while it sleeps: a browser then
   * needs nothing, and a message wakes it. It is told only to someone with the room's code, who could join and read the
   * room's settings and see its host anyway. The connection is closed after it.
   */
  | { type: 'peeked'; host: 'here' | 'away' | 'none'; provider?: 'openai'; cloud?: true; /** The room's repository goes through the GitHub App, so nobody needs access of their own to it. From protocol 18. */ app?: true }
  /**
   * The answer to `github.start`: the address to open, on the cloud service, good once and until `expiresAt`, with the
   * repository as "owner/name"; or `refused`, a sentence saying why not.
   */
  | { type: 'github.start'; id: string; url?: string; repo?: string; expiresAt?: number; refused?: string }
  /**
   * The answer to `git.pass`: the git proxy's address for this room's repository, and a pass for it that lasts until
   * `expiresAt`; or `refused`, a sentence saying why not.
   */
  | { type: 'git.pass'; id: string; url?: string; pass?: string; expiresAt?: number; refused?: string }
  /** Either the whole transcript in `content`, or the missing end of it in `append`. */
  | { type: 'transcript'; rev: number; sessionId: string | null; content: string | null; append?: { baseRev: number; text: string } }
  | RelayToCloud;

/**
 * A room's code looks like "k7m2-x9qd-4hwn", and its id, or the code of a room made before codes grew, like
 * "k7m2-x9qd": groups of four. Accept any spacing, case or missing dashes when someone types one.
 */
export function normalizeRoomCode(input: string): string {
  const raw = input.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (raw.match(/.{1,4}/g) ?? []).join('-');
}

/** Accepts "host:port", http(s) and ws(s) addresses and returns the relay's WebSocket URL. */
export function normalizeRelayUrl(input: string): string {
  let text = input.trim();
  if (!/^[a-z]+:\/\//i.test(text)) text = `ws://${text}`;
  const url = new URL(text);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/ws';
  return url.toString();
}
