// A stand-in for Anthropic's model API, for the cloud service's tests. It answers POST /v1/messages, streamed or not,
// and /v1/messages/count_tokens, the way the API documents them, with usage the test chooses. It takes one key, and
// writes down every request it was sent, so a test can see what reached it and with which credential.
import { createServer, type IncomingMessage } from 'node:http';
import { gunzipSync } from 'node:zlib';

export interface FakeModelRequest {
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown> | null;
}

export interface FakeModel {
  url: string;
  port: number;
  requests: FakeModelRequest[];
  /** The usage each answer reports. A test changes it to make answers dearer. */
  usage: Record<string, unknown>;
  /** While set, requests are held unanswered, as a slow model would hold them, until `release`. */
  hold: boolean;
  held: number;
  release(): void;
  close(): Promise<void>;
}

export async function startFakeModel(opts: { key: string; port?: number }): Promise<FakeModel> {
  const requests: FakeModelRequest[] = [];
  const model: FakeModel = {
    url: '',
    port: 0,
    requests,
    usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 },
    hold: false,
    held: 0,
    release: () => {
      for (const go of waiting.splice(0)) go();
    },
    close: () => {
      model.release();
      server.closeAllConnections();
      return new Promise((done) => server.close(() => done()));
    },
  };
  const waiting: (() => void)[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', async () => {
      if (model.hold) {
        model.held += 1;
        await new Promise<void>((go) => waiting.push(go));
      }
      let body: Record<string, unknown> | null = null;
      try {
        const raw = Buffer.concat(parts);
        body = JSON.parse((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8')) as Record<string, unknown>;
      } catch {
        body = null;
      }
      const path = new URL(req.url ?? '/', 'http://model').pathname;
      requests.push({ path, headers: req.headers, body });
      const error = (status: number, type: string, message: string) =>
        void res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_fake' }).end(JSON.stringify({ type: 'error', error: { type, message } }));
      if (req.headers['x-api-key'] !== opts.key) return error(401, 'authentication_error', 'invalid x-api-key');
      if (req.method !== 'POST') return error(405, 'invalid_request_error', 'POST only');
      if (path === '/v1/messages/count_tokens') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 123 }));
      if (path !== '/v1/messages') return error(404, 'not_found_error', 'Not found');
      const name = typeof body?.model === 'string' ? body.model : 'claude-opus-5-5';
      const usage = { ...model.usage };
      if (body?.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_fake', 'anthropic-ratelimit-requests-limit': '50' });
        const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        // As the API streams: the message with its usage first, the text, then the counts so far, then the end.
        send('message_start', { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model: name, content: [], usage: { ...usage, output_tokens: 1 } } });
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send('ping', { type: 'ping' });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage });
        send('message_stop', { type: 'message_stop' });
        return void res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake' }).end(
        JSON.stringify({ id: 'msg_fake', type: 'message', role: 'assistant', model: name, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage }),
      );
    });
  });
  model.port = await new Promise<number>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  model.url = `http://127.0.0.1:${model.port}`;
  return model;
}
