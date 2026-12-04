import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startClient } from '../src/client/app.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';

// The built app inlines the UI files; tests only need something to serve.
Object.assign(globalThis, { __UI_ASSETS__: { 'index.html': '<!doctype html>' } });

const LAN = '192.168.1.50';

async function client(networkAddresses?: string[]) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-client-'));
  return startClient({
    relayUrl: 'ws://127.0.0.1:1/ws',
    port: 0,
    dataDir,
    runner: new SimulatedRunner({ dataDir }),
    version: 'test',
    open: false,
    networkAddresses,
    log: () => {},
  });
}

/** Asks the client for its page as a browser would when it reached the client under `host`. */
function pageStatus(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: '/', headers: { host: `${host}:${port}` } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on('error', reject)
      .end();
  });
}

/** Opens the UI socket with the Host and Origin a browser on another device would send. */
function uiSocketOpens(port: number, token: string, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ui?t=${token}`, { headers: { host: `${host}:${port}` }, origin: `http://${host}:${port}` });
    ws.on('open', () => {
      ws.close();
      resolve(true);
    });
    ws.on('error', () => resolve(false));
  });
}

test('with network addresses, the chat page and its socket work from another device on the network', async (t) => {
  const running = await client([LAN]);
  t.after(() => running.close());
  const token = new URL(running.url).searchParams.get('t')!;

  assert.deepEqual(running.networkUrls, [`http://${LAN}:${running.port}/?t=${token}`]);
  assert.equal(await pageStatus(running.port, LAN), 200);
  assert.equal(await uiSocketOpens(running.port, token, LAN), true);
  assert.equal(await pageStatus(running.port, 'evil.example'), 404, 'other host names are still refused');
  assert.equal(await uiSocketOpens(running.port, 'wrong-token', LAN), false, 'the link token is still required');
});

test('without network addresses, the chat page answers only to this computer', async (t) => {
  const running = await client();
  t.after(() => running.close());
  const token = new URL(running.url).searchParams.get('t')!;

  assert.deepEqual(running.networkUrls, []);
  assert.equal(await pageStatus(running.port, '127.0.0.1'), 200);
  assert.equal(await pageStatus(running.port, LAN), 404);
  assert.equal(await uiSocketOpens(running.port, token, LAN), false);
});
