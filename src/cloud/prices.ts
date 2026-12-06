/**
 * What the model API charges, so that the cloud service can count each room's spending from the API's own usage
 * figures. Dollars per million tokens, from Anthropic's pricing page as read on 6 December 2026:
 * https://platform.claude.com/docs/en/about-claude/pricing
 */
export interface Rates {
  input: number;
  output: number;
  /** Writing to the prompt cache with the default 5-minute lifetime, and with the 1-hour one. */
  write5m: number;
  write1h: number;
  /** Reading from the cache. */
  read: number;
}

/** Rates with the cache priced the usual way: writes at 1.25 and 2 times the input, reads at a tenth of it. */
const usual = (input: number, output: number): Rates => ({ input, output, write5m: input * 1.25, write1h: input * 2, read: input * 0.1 });

interface Priced {
  /** Matches the model's id, with or without a date or other suffix after it. */
  match: RegExp;
  rates: Rates;
  /** Haiku 5.5 charges more for a prompt above this many tokens, cache reads and writes included. */
  over?: { tokens: number; rates: Rates };
}

export const PRICES: Priced[] = [
  { match: /^claude-fable-5-2\b/, rates: { input: 8, output: 40, write5m: 10, write1h: 16, read: 0.2 } },
  { match: /^claude-opus-5-5\b/, rates: { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 } },
  { match: /^claude-sonnet-5-5\b/, rates: { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 } },
  {
    match: /^claude-haiku-5-5\b/,
    rates: { input: 0.1, output: 0.5, write5m: 0.125, write1h: 0.2, read: 0.01 },
    over: { tokens: 100_000, rates: { input: 0.5, output: 2.5, write5m: 0.625, write1h: 1, read: 0.05 } },
  },
  // Older models a Claude Code may still ask for, for its own small tasks.
  { match: /^claude-opus-(5|4-[5-8])\b/, rates: usual(5, 25) },
  { match: /^claude-sonnet-5\b/, rates: usual(2, 10) },
  { match: /^claude-sonnet-4(-[56])?\b/, rates: usual(3, 15) },
  { match: /^claude-haiku-4-5\b/, rates: usual(1, 5) },
];

/** The dearest rates there are. A model the table does not know is counted at these, so that a limit is never too generous. */
export const DEAREST: Rates = { input: 8, output: 40, write5m: 10, write1h: 16, read: 0.2 };

/** One web search, at $10 per 1,000. */
export const WEB_SEARCH_USD = 0.01;

/** The usage the API reports on a message: on the answer, or in a stream on message_start and message_delta. */
export interface ApiUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  server_tool_use?: { web_search_requests?: number; web_fetch_requests?: number };
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * What one message cost, in dollars, and whether the model was one the table knows. Cache writes are split by their
 * lifetime when the API says how (the `cache_creation` object, whose parts add up to `cache_creation_input_tokens`);
 * otherwise they are counted at the 5-minute rate.
 */
export function costOf(model: string, usage: ApiUsage): { usd: number; known: boolean } {
  const found = PRICES.find((p) => p.match.test(model));
  const input = n(usage.input_tokens);
  const read = n(usage.cache_read_input_tokens);
  const written = n(usage.cache_creation_input_tokens);
  const oneHour = n(usage.cache_creation?.ephemeral_1h_input_tokens);
  const fiveMin = usage.cache_creation ? n(usage.cache_creation.ephemeral_5m_input_tokens) : written;
  // Whatever is not accounted for by the split is counted as the dearer kind.
  const unsplit = Math.max(0, written - oneHour - fiveMin);
  const prompt = input + read + written;
  const rates = !found ? DEAREST : found.over && prompt > found.over.tokens ? found.over.rates : found.rates;
  const tokens = input * rates.input + n(usage.output_tokens) * rates.output + fiveMin * rates.write5m + (oneHour + unsplit) * rates.write1h + read * rates.read;
  const usd = tokens / 1_000_000 + n(usage.server_tool_use?.web_search_requests) * WEB_SEARCH_USD;
  return { usd, known: found !== undefined };
}
