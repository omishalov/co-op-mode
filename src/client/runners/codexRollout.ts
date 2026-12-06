/**
 * Moving a Codex session between computers, and reading what it used.
 *
 * Codex keeps each conversation (a "thread") as one JSONL file, its rollout, under $CODEX_HOME/sessions, named
 * rollout-<time>-<thread id>.jsonl. `codex exec resume <id>` finds it by the id in its name: first in an SQLite index
 * of its own, and when that has no row for the id, by looking through the file names, after which it adds the row
 * (codex-rs/rollout/src/list.rs, find_thread_path_by_id_str_in_subdir, at Codex 0.174.0). The file is the record; the
 * index is a view that Codex rebuilds from it. So a rollout written into another computer's sessions folder carries on
 * there, as long as nothing in it belongs to the first computer. Checked with Codex 0.174.0 itself, against a stand-in
 * for OpenAI's API on the same computer: a turn run in one folder and one CODEX_HOME was resumed from a copy of its
 * rollout in another folder and another CODEX_HOME, with an empty index, and the second turn read the first.
 *
 * What in a rollout belongs to one computer, and what is done about it before the file leaves:
 * - The room's working folder, which holds the person's account name: in the session's header, each turn's settings
 *   and Codex's record of the environment. It is swapped for ROOM_DIR_TOKEN, as for Claude Code (transcript.ts), and
 *   swapped back for the next computer's own folder. Pictures given to Codex are copied into that folder first, so
 *   their paths go the same way.
 * - The folder Codex keeps its sign-in in (CODEX_HOME), which can appear in a path Codex records. Swapped for
 *   CODEX_HOME_TOKEN, and back for the next computer's own.
 * - The ChatGPT user and account that started the thread (session_meta creator_user_id and creator_account_id). Removed.
 *   Without them any account may list the thread, which is what lets the next person's Codex carry on with it.
 * - The plan's limits and credits, which Codex writes after each reply (event_msg token_count rate_limits). Removed.
 * - The sender's personal AGENTS.md, which Codex reads from CODEX_HOME whatever it is told and puts in the conversation
 *   as a message that starts "# AGENTS.md instructions", and again in its world_state record
 *   (core/src/context/world_state/agents_md.rs). The message's text is replaced and the record emptied before the file
 *   leaves the computer.
 * Lines that need none of this are left exactly as Codex wrote them.
 */
import { ROOM_DIR_TOKEN } from './transcript.ts';

/** What stands for the folder Codex keeps its sign-in in, in a shared rollout. */
export const CODEX_HOME_TOKEN = '{{CO_OP_MODE_CODEX_HOME}}';

const AGENTS_HEAD = '# AGENTS.md instructions';
const AGENTS_REMOVED = `${AGENTS_HEAD}\n\n<INSTRUCTIONS>\nPersonal instructions were removed before this session was shared.\n</INSTRUCTIONS>`;

/** The same folder as it might be written: native, with forward slashes, with a lowercase drive letter, with its backslashes doubled. */
function pathVariants(dir: string): string[] {
  const forward = dir.replace(/\\/g, '/');
  const lowerDrive = (p: string) => (/^[A-Z]:/.test(p) ? p[0]!.toLowerCase() + p.slice(1) : p);
  return [...new Set([dir, forward, lowerDrive(dir), lowerDrive(forward)])].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** Every string in a value, through `fn`. Encrypted reasoning is the API's own and is never touched. */
function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = k === 'encrypted_content' ? v : mapStrings(v, fn);
    return out;
  }
  return value;
}

/** Rewrites each line that `fn` changes. Lines it leaves alone, and lines that are not JSON, stay byte for byte as they were. */
function eachLine(jsonl: string, fn: (entry: Record<string, any>) => Record<string, any>): string {
  return jsonl
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line;
      let entry: Record<string, any>;
      try {
        entry = JSON.parse(line);
      } catch {
        return line;
      }
      if (!entry || typeof entry !== 'object') return line;
      const before = JSON.stringify(entry);
      const after = fn(entry);
      const text = JSON.stringify(after);
      return text === before ? line : text;
    })
    .join('\n');
}

/** The message Codex makes of a personal AGENTS.md, with the text taken out. */
function withoutPersonalInstructions(entry: Record<string, any>): Record<string, any> {
  const payload = entry.payload;
  if (entry.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user' || !Array.isArray(payload.content)) return entry;
  if (!payload.content.some((c: any) => typeof c?.text === 'string' && c.text.startsWith(AGENTS_HEAD))) return entry;
  return { ...entry, payload: { ...payload, content: payload.content.map((c: any) => (typeof c?.text === 'string' && c.text.startsWith(AGENTS_HEAD) ? { ...c, text: AGENTS_REMOVED } : c)) } };
}

/** A rollout as it can be shared: nothing in it names this computer, its folders, or the account that wrote it. */
export function toPortableRollout(jsonl: string, where: { roomDir: string; codexHome: string | null }): string {
  const room = pathVariants(where.roomDir);
  const home = where.codexHome ? pathVariants(where.codexHome) : [];
  const swap = (s: string): string => {
    for (const v of room) if (s.includes(v)) s = s.split(v).join(ROOM_DIR_TOKEN);
    for (const v of home) if (s.includes(v)) s = s.split(v).join(CODEX_HOME_TOKEN);
    return s;
  };
  return eachLine(jsonl, (raw) => {
    let entry = raw;
    if (entry.type === 'session_meta' && entry.payload && typeof entry.payload === 'object') {
      const { creator_user_id: _user, creator_account_id: _account, ...payload } = entry.payload;
      entry = { ...entry, payload };
    }
    if (entry.type === 'event_msg' && entry.payload?.type === 'token_count' && entry.payload.rate_limits != null) {
      entry = { ...entry, payload: { ...entry.payload, rate_limits: null } };
    }
    if (entry.type === 'world_state' && entry.payload?.state?.agents_md && Object.keys(entry.payload.state.agents_md).length) {
      entry = { ...entry, payload: { ...entry.payload, state: { ...entry.payload.state, agents_md: {} } } };
    }
    entry = withoutPersonalInstructions(entry);
    return mapStrings(entry, swap) as Record<string, any>;
  });
}

/** A shared rollout made local to this computer: the placeholders become this computer's own folders. */
export function toLocalRollout(jsonl: string, where: { roomDir: string; codexHome: string }): string {
  return eachLine(jsonl, (entry) =>
    mapStrings(entry, (s) => (s.includes(ROOM_DIR_TOKEN) || s.includes(CODEX_HOME_TOKEN) ? s.split(ROOM_DIR_TOKEN).join(where.roomDir).split(CODEX_HOME_TOKEN).join(where.codexHome) : s)) as Record<string, any>,
  );
}

/** The thread's id and when it began, from the rollout's first line. Null for something that is not a Codex rollout. */
export function rolloutHeader(jsonl: string): { id: string; timestamp: string } | null {
  const first = jsonl.slice(0, jsonl.indexOf('\n') < 0 ? undefined : jsonl.indexOf('\n'));
  try {
    const entry = JSON.parse(first) as { type?: string; payload?: { id?: unknown; timestamp?: unknown } };
    if (entry.type !== 'session_meta' || typeof entry.payload?.id !== 'string') return null;
    return { id: entry.payload.id, timestamp: typeof entry.payload.timestamp === 'string' ? entry.payload.timestamp : new Date().toISOString() };
  } catch {
    return null;
  }
}

/** A thread id as Codex makes them: a UUID. Only such a name is put in a file name or on a command line. */
export const isThreadId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

/** The tokens of one reply from the API, as Codex records them. `input` includes the cached and the cache-write tokens. */
export interface CodexUsage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const usageOf = (u: any): CodexUsage => ({ input: n(u?.input_tokens), cached: n(u?.cached_input_tokens), cacheWrite: n(u?.cache_write_input_tokens), output: n(u?.output_tokens), reasoning: n(u?.reasoning_output_tokens) });

/**
 * The replies a stretch of rollout records, one per request to the API, each with its model: Codex writes a
 * token_usage_record line after every reply (Codex 0.174.0). Empty for a Codex that does not.
 */
export function usageRecords(jsonl: string): { model: string | null; usage: CodexUsage }[] {
  const found: { model: string | null; usage: CodexUsage }[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"token_usage_record"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; payload?: { model?: unknown; usage?: unknown } };
      if (entry.type === 'token_usage_record' && entry.payload?.usage) found.push({ model: typeof entry.payload.model === 'string' ? entry.payload.model : null, usage: usageOf(entry.payload.usage) });
    } catch {
      /* not a line to read */
    }
  }
  return found;
}

/** The thread's running total as of the end of a rollout: the last token_count Codex wrote. Zero before any. */
export function lastUsageTotal(jsonl: string): CodexUsage {
  const lines = jsonl.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"token_count"')) continue;
    try {
      const entry = JSON.parse(lines[i]!) as { type?: string; payload?: { type?: string; info?: { total_token_usage?: unknown } } };
      if (entry.type === 'event_msg' && entry.payload?.type === 'token_count' && entry.payload.info?.total_token_usage) return usageOf(entry.payload.info.total_token_usage);
    } catch {
      /* keep looking */
    }
  }
  return usageOf(null);
}

/** Dollars per million tokens. */
interface Rates {
  input: number;
  cached: number;
  /** A write to the prompt cache, at the 30-minute rate. */
  cacheWrite: number;
  output: number;
}

/**
 * OpenAI's Standard prices for the models Codex offers, in dollars per million tokens, from the pricing page at
 * https://developers.openai.com/api/docs/pricing (its Markdown copy, https://developers.openai.com/api/docs/pricing.md),
 * fetched on 6 December 2026; the copy served was dated 5 December 2026. "Short" is a request of up to 272,000 input
 * tokens and "long" one over that, which the page prices whole at the long rates. Cache writes are taken at the
 * page's 30-minute write price; gpt-5.5 lists none, so its cache writes are counted as ordinary input. Reasoning
 * tokens are counted in the output tokens, as the API reports them. Web searches have a price of their own, which
 * this leaves out. These change: what the tab shows is an estimate, and it says so.
 */
export const OPENAI_PRICES: Record<string, { short: Rates; long: Rates }> = {
  'gpt-6.2-sol': { short: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 }, long: { input: 4, cached: 0.2, cacheWrite: 5, output: 15 } },
  'gpt-6.2-astra': { short: { input: 8, cached: 0.4, cacheWrite: 10, output: 40 }, long: { input: 16, cached: 0.8, cacheWrite: 20, output: 60 } },
  'gpt-6-astra': { short: { input: 10, cached: 1, cacheWrite: 12.5, output: 50 }, long: { input: 20, cached: 2, cacheWrite: 25, output: 75 } },
  'gpt-6.1-sol': { short: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 }, long: { input: 4, cached: 0.2, cacheWrite: 5, output: 15 } },
  'gpt-6.1-terra': { short: { input: 1, cached: 0.05, cacheWrite: 1.25, output: 5 }, long: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 7.5 } },
  'gpt-6-sol': { short: { input: 2, cached: 0.2, cacheWrite: 2.5, output: 10 }, long: { input: 4, cached: 0.4, cacheWrite: 5, output: 15 } },
  'gpt-6-luna': { short: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 }, long: { input: 0.2, cached: 0.02, cacheWrite: 0.25, output: 0.75 } },
  'gpt-5.6-sol': { short: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 30 }, long: { input: 10, cached: 1, cacheWrite: 12.5, output: 45 } },
  'gpt-5.6-terra': { short: { input: 2, cached: 0.2, cacheWrite: 2.5, output: 12 }, long: { input: 4, cached: 0.4, cacheWrite: 5, output: 18 } },
  'gpt-5.6-luna': { short: { input: 0.2, cached: 0.02, cacheWrite: 0.25, output: 1.2 }, long: { input: 0.4, cached: 0.04, cacheWrite: 0.5, output: 1.8 } },
  'gpt-5.5': { short: { input: 5, cached: 0.5, cacheWrite: 5, output: 30 }, long: { input: 10, cached: 1, cacheWrite: 10, output: 45 } },
};

/** Above this many input tokens in one request, the whole request is priced at the long-context rates. */
export const LONG_CONTEXT_TOKENS = 272_000;

/** What one reply cost at OpenAI's published prices, or null for a model the table does not have. */
export function priceOf(model: string, usage: CodexUsage): number | null {
  const table = OPENAI_PRICES[model];
  if (!table) return null;
  const rates = usage.input > LONG_CONTEXT_TOKENS ? table.long : table.short;
  const plain = Math.max(0, usage.input - usage.cached - usage.cacheWrite);
  return (plain * rates.input + usage.cached * rates.cached + usage.cacheWrite * rates.cacheWrite + usage.output * rates.output) / 1_000_000;
}

export const minusUsage = (a: CodexUsage, b: CodexUsage): CodexUsage => ({
  input: Math.max(0, a.input - b.input),
  cached: Math.max(0, a.cached - b.cached),
  cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
  output: Math.max(0, a.output - b.output),
  reasoning: Math.max(0, a.reasoning - b.reasoning),
});
