import type { IncomingMessage, ServerResponse } from 'node:http';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { costOf, type ApiUsage } from './prices.ts';

/*
  The model proxy. Claude Code on a room's machine has ANTHROPIC_BASE_URL pointed here and the room's token as its
  ANTHROPIC_API_KEY. The token opens this and nothing else: one room, the model API only, up to the room's limit. Here
  the real key is put on the request, and what the API says it used is counted against the room.

  What Claude Code needs of a gateway, from https://code.claude.com/docs/en/llm-gateway-protocol.md (6 December 2026):
  POST /v1/messages (as /v1/messages?beta=true) and, optionally, /v1/messages/count_tokens; anthropic-version and
  anthropic-beta forwarded unchanged; the stream passed on as it comes, not buffered; error bodies passed on unmodified.

  One upstream today, Anthropic's. Codex will need a second (OpenAI's Responses API) beside it: see docs/cloud.md.
*/

export interface ProxyOptions {
  /** The model API, https://api.anthropic.com unless a test says otherwise. */
  upstream: string;
  /** The operator's key. It is put on requests to the upstream, and nowhere else. */
  apiKey: string;
  /** The room a token is for, or null for a token that opens nothing. */
  roomFor(token: string): string | null;
  /** Why the room may not spend now, in a sentence for the people in it, or null when it may. */
  refusal(roomId: string): string | null;
  /** Counts what a request cost the room. `known` is false for a model the price table does not know. */
  charge(roomId: string, usd: number, model: string, known: boolean): void;
  log?: (line: string) => void;
}

/** The paths that are let through. Everything else under /model is not found. */
const ROUTES = new Map([
  ['/v1/messages', { counted: true }],
  ['/v1/messages/count_tokens', { counted: false }],
]);

/** The largest request let through: the API's own limit on a request to /v1/messages. */
const MAX_BODY = 32 * 1024 * 1024;

/** Headers passed on to the upstream, as they came. The credential is never among them: the real key replaces it. */
const FORWARD = ['anthropic-version', 'anthropic-beta', 'content-type', 'accept', 'content-encoding'];
/** Headers passed back from the upstream, besides its status. */
const BACK = (name: string): boolean => ['content-type', 'request-id', 'retry-after', 'x-should-retry'].includes(name) || name.startsWith('anthropic-ratelimit-');

/** An answer in the API's own shape, which Claude Code shows as it is and, for these statuses, does not try again. */
function apiError(res: ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-should-retry': 'false' }).end(JSON.stringify({ type: 'error', error: { type, message } }));
}

/** The token a request carries: as an API key, which is how Claude Code sends ANTHROPIC_API_KEY, or as a bearer token. */
function tokenOf(req: IncomingMessage): string {
  const key = req.headers['x-api-key'];
  if (typeof key === 'string' && key) return key.trim();
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
  return bearer?.[1] ?? '';
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

/** The request's JSON, read through whatever compression Claude Code put on it. The body itself is passed on as it came. */
function readJson(body: Buffer, encoding: string | undefined): Record<string, unknown> | null {
  try {
    const plain = encoding === 'gzip' ? gunzipSync(body) : encoding === 'deflate' ? inflateSync(body) : encoding === 'br' ? brotliDecompressSync(body) : body;
    const parsed = JSON.parse(plain.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Reads usage as the stream goes by, without holding it up: message_start carries the message's usage and model, and
 * each message_delta carries the counts so far ("cumulative", in the API's words), which replace the earlier ones.
 */
class UsageReader {
  usage: ApiUsage = {};
  model: string | null = null;
  private pending = '';
  private json = '';
  constructor(private streamed: boolean) {}

  feed(text: string): void {
    if (!this.streamed) {
      // A plain answer is one JSON object. Only its beginning and its usage matter, and it is never large.
      if (this.json.length < 4 * 1024 * 1024) this.json += text;
      return;
    }
    this.pending += text;
    for (let end = this.pending.indexOf('\n\n'); end >= 0; end = this.pending.indexOf('\n\n')) {
      this.event(this.pending.slice(0, end));
      this.pending = this.pending.slice(end + 2);
    }
    if (this.pending.length > 1024 * 1024) this.pending = '';
  }

  end(): void {
    if (this.streamed) {
      if (this.pending.trim()) this.event(this.pending);
      return;
    }
    try {
      const whole = JSON.parse(this.json) as { usage?: ApiUsage; model?: unknown };
      if (whole.usage) this.usage = whole.usage;
      if (typeof whole.model === 'string') this.model = whole.model;
    } catch {
      /* not an answer with usage in it */
    }
  }

  private event(block: string): void {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) return;
    let event: { type?: unknown; message?: { usage?: ApiUsage; model?: unknown }; usage?: ApiUsage };
    try {
      event = JSON.parse(data) as typeof event;
    } catch {
      return;
    }
    if (event.type === 'message_start') {
      if (event.message?.usage) this.usage = { ...event.message.usage };
      if (typeof event.message?.model === 'string') this.model = event.message.model;
    } else if (event.type === 'message_delta' && event.usage) {
      for (const [name, value] of Object.entries(event.usage)) if (value !== null && value !== undefined) (this.usage as Record<string, unknown>)[name] = value;
    }
  }
}

/**
 * Answers a request to /model/…, with `path` the part after /model. Returns when the answer has been sent in full.
 */
export async function proxyModel(opts: ProxyOptions, req: IncomingMessage, res: ServerResponse, path: string, search: string): Promise<void> {
  // Claude Code warms the connection with HEAD /api/hello, which a gateway may answer or refuse.
  if (path === '/api/hello') return void res.writeHead(200, { 'cache-control': 'no-store' }).end();
  const route = ROUTES.get(path);
  if (!route || req.method !== 'POST') return apiError(res, 404, 'not_found_error', 'Only the model API is reachable here.');

  const token = tokenOf(req);
  const roomId = token ? opts.roomFor(token) : null;
  if (!roomId) {
    req.resume();
    return apiError(res, 401, 'authentication_error', "This token does not open anything here. A room's machine gets a new one each time it is made.");
  }
  const refusal = opts.refusal(roomId);
  if (refusal) {
    req.resume();
    return apiError(res, 403, 'permission_error', refusal);
  }

  const body = await readBody(req);
  if (!body) return apiError(res, 413, 'request_too_large', 'The request is larger than the model API takes.');
  const encoding = typeof req.headers['content-encoding'] === 'string' ? req.headers['content-encoding'].trim().toLowerCase() : undefined;
  const asked = readJson(body, encoding);
  if (!asked) return apiError(res, 400, 'invalid_request_error', 'The request was not JSON.');
  const model = typeof asked.model === 'string' ? asked.model : '';
  const streamed = asked.stream === true;

  const headers: Record<string, string> = { 'x-api-key': opts.apiKey, 'user-agent': 'co-op-mode-cloud' };
  for (const name of FORWARD) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  const upstream = new AbortController();
  // A machine that hangs up stops the request upstream too. What was used up to then is still counted.
  res.on('close', () => {
    if (!res.writableFinished) upstream.abort();
  });
  let answer: Response;
  try {
    answer = await fetch(`${opts.upstream.replace(/\/+$/, '')}${path}${search}`, { method: 'POST', headers, body: new Uint8Array(body), signal: upstream.signal });
  } catch (err) {
    opts.log?.(`model proxy: the model API could not be reached for room ${roomId}: ${(err as Error).message}`);
    return apiError(res, 502, 'api_error', 'The model API could not be reached from the cloud service. Try again in a moment.');
  }

  const back: Record<string, string> = { 'cache-control': 'no-store' };
  answer.headers.forEach((value, name) => {
    if (BACK(name)) back[name] = value;
  });
  res.writeHead(answer.status, back);
  const reader = new UsageReader(streamed && answer.ok);
  const decoder = new TextDecoder();
  try {
    if (answer.body) {
      for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
        if (answer.ok && route.counted) reader.feed(decoder.decode(chunk, { stream: true }));
      }
    }
  } catch {
    // The stream was cut, from either end. What it said up to then is counted below.
  } finally {
    res.end();
    if (answer.ok && route.counted) {
      reader.end();
      const priced = reader.model ?? model;
      const cost = costOf(priced, reader.usage);
      if (cost.usd > 0) opts.charge(roomId, cost.usd, priced, cost.known);
    }
  }
}
