import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

/*
  A door in front of a room's preview, on this computer, so that a person can point at something in the
  running project.

  The project runs in a container and answers on a port Docker picks. The page that shows it is on another
  port, and a browser lets one page look into another only when both come from the same place. So the app
  cannot ask the project's page what was clicked. Instead, the preview is shown through this door: it passes
  everything on to the project unchanged, except that a page of HTML gets one line added, which loads a
  small script. That script does nothing until the page around it asks, and then it says which element the
  person clicked. The project's own files are never changed.

  The door listens on this computer only, and answers only when it is called by this computer's own name,
  so a page somewhere else cannot reach the project through it by pointing a name of its own here.

  When the app was started so that its page can be opened from other devices on the network, the door
  answers there too, so that the person sees the project from the device they are sitting at. Out there it
  wants a key, which only the app's own page is given. The key arrives once in the address, is kept by the
  browser as a cookie that the project's scripts cannot read, and is taken back out of everything that is
  passed on to the project.
*/

/** Where the door serves the script from. A project is unlikely to have a file of this name. */
export const POINT_PATH = '/__multiplayer_point.js';

/** How a page on another device shows the key the first time, and the cookie its browser then keeps it in. */
export const KEY_PARAM = '__multiplayer_key';
const KEY_COOKIE = '__multiplayer_preview';

/** A page of HTML larger than this is passed on as it is, without the script. */
const INJECT_LIMIT = 8 * 1024 * 1024;

/**
 * The script the door adds to the project's pages. It is written out as text here because it runs in the
 * project's page, not in the app. It takes orders only from the page that frames it, and it only ever
 * reports; it changes nothing in the project's page but an outline of its own while pointing is on.
 */
export const pointScript = (allowed: string[]): string => `(() => {
  if (window.__multiplayerPoint || window.parent === window) return;
  window.__multiplayerPoint = true;
  // The only pages this script answers to, and the only ones it tells anything: the app's own, on this computer.
  const allowed = ${JSON.stringify(allowed)};
  const tell = (what, more) => { for (const to of allowed) window.parent.postMessage(Object.assign({ multiplayerPoint: what }, more || {}), to); };
  let on = false, box = null, tag = null;
  const cut = (s, n) => (s.length > n ? s.slice(0, n) : s);
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\\\$&'));
  // A short way to find the element again: its id if it has one, or its place under the nearest thing that does.
  function step(el) {
    const name = el.tagName.toLowerCase();
    if (el.id) return name + '#' + esc(el.id);
    const classes = [...el.classList].filter((c) => /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c)).slice(0, 2).map((c) => '.' + c).join('');
    const same = el.parentElement ? [...el.parentElement.children].filter((c) => c.tagName === el.tagName) : [];
    // Its place among the others is only said when its classes do not already tell it apart from them.
    const alike = classes ? same.filter((c) => c.matches(name + classes)) : same;
    return name + classes + (alike.length > 1 ? ':nth-of-type(' + (same.indexOf(el) + 1) + ')' : '');
  }
  function selector(el) {
    const steps = [];
    for (let at = el; at && at.nodeType === 1 && steps.length < 6; at = at.parentElement) {
      steps.unshift(step(at));
      if (at.id || at === document.body) break;
    }
    return steps.join(' > ');
  }
  function describe(el, x, y) {
    const r = el.getBoundingClientRect();
    const shell = el.cloneNode(false).outerHTML;
    const open = shell.replace(/<\\/[^>]+>$/, '');
    const found = {
      page: location.pathname + location.search,
      selector: selector(el),
      tag: el.tagName.toLowerCase(),
      text: cut((el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('alt') || el.value || '').replace(/\\s+/g, ' ').trim(), 300),
      html: cut(el.children.length ? open + ' …' : cut(el.outerHTML, 800), 800),
      box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      at: [Math.round(x), Math.round(y)],
      view: [window.innerWidth, window.innerHeight],
    };
    if (el.tagName === 'CANVAS' && r.width && r.height) {
      found.canvas = { at: [Math.round(((x - r.left) / r.width) * el.width), Math.round(((y - r.top) / r.height) * el.height)], size: [el.width, el.height] };
    }
    return found;
  }
  function under(x, y) {
    if (box) box.style.display = 'none';
    if (tag) tag.style.display = 'none';
    const el = document.elementFromPoint(x, y);
    if (box) box.style.display = '';
    if (tag) tag.style.display = '';
    return el && el !== document.documentElement ? el : document.body;
  }
  function outline(el) {
    if (!box || !el) return;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    tag.textContent = step(el) + '  ' + Math.round(r.width) + ' × ' + Math.round(r.height);
    const below = r.bottom + 26 < window.innerHeight;
    Object.assign(tag.style, { left: Math.max(4, Math.min(r.left, window.innerWidth - 240)) + 'px', top: (below ? r.bottom + 4 : Math.max(4, r.top - 24)) + 'px' });
  }
  const move = (e) => outline(under(e.clientX, e.clientY));
  const block = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
  function pick(e) {
    block(e);
    const el = under(e.clientX, e.clientY);
    const found = describe(el, e.clientX, e.clientY);
    stop();
    tell('picked', { pointed: found });
  }
  const key = (e) => { if (e.key === 'Escape') { block(e); stop(); tell('cancelled'); } };
  const swallow = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'contextmenu', 'dblclick'];
  function start() {
    if (on) return;
    on = true;
    box = document.createElement('div');
    tag = document.createElement('div');
    Object.assign(box.style, { position: 'fixed', zIndex: 2147483646, pointerEvents: 'none', border: '2px solid #f2b705', background: 'rgba(242,183,5,0.14)', boxSizing: 'border-box', left: '-10px', top: '-10px', width: '0', height: '0' });
    Object.assign(tag.style, { position: 'fixed', zIndex: 2147483647, pointerEvents: 'none', padding: '2px 6px', background: '#18231e', color: '#fff', font: '12px/1.4 ui-monospace, Menlo, Consolas, monospace', borderRadius: '2px', whiteSpace: 'nowrap', maxWidth: '236px', overflow: 'hidden', textOverflow: 'ellipsis', left: '-400px', top: '0' });
    document.documentElement.append(box, tag);
    document.documentElement.style.setProperty('cursor', 'crosshair', 'important');
    addEventListener('mousemove', move, true);
    addEventListener('click', pick, true);
    addEventListener('keydown', key, true);
    for (const name of swallow) addEventListener(name, block, true);
  }
  function stop() {
    if (!on) return;
    on = false;
    removeEventListener('mousemove', move, true);
    removeEventListener('click', pick, true);
    removeEventListener('keydown', key, true);
    for (const name of swallow) removeEventListener(name, block, true);
    document.documentElement.style.removeProperty('cursor');
    if (box) box.remove();
    if (tag) tag.remove();
    box = tag = null;
  }
  addEventListener('message', (e) => {
    if (e.source !== window.parent || !allowed.includes(e.origin) || !e.data || typeof e.data !== 'object') return;
    if (e.data.multiplayerPoint === 'start') start();
    if (e.data.multiplayerPoint === 'stop') stop();
    if (e.data.multiplayerPoint === 'hello') tell('ready');
  });
  tell('ready');
})();
`;

const TAG = `<script src="${POINT_PATH}"></script>`;

/** Adds the script to a page of HTML: in the head where there is one, so it is there before the page's own scripts ask for anything. */
export function withPointer(html: string): string {
  const head = /<head[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + TAG + html.slice(head.index + head[0].length);
  const start = /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  return start ? html.slice(0, start.index + start[0].length) + TAG + html.slice(start.index + start[0].length) : TAG + html;
}

export interface PreviewFront {
  /** Puts the door in front of the project at `upstream`, and gives the address to show the preview at on this computer. */
  show(upstream: string): Promise<string>;
  /** What a page on another device has to show to be let in. Null when the door answers this computer only. */
  readonly key: string | null;
  close(): void;
}

export interface FrontOptions {
  /** Where the app's own page is served from. The script in the project's page talks to pages from there and to no others. */
  allowed: () => string[];
  /** The addresses other devices on the network reach this computer at. With any, the door answers there too, to whoever holds the key. */
  network?: string[];
}

/** The path and query of a request, without the key. */
function withoutKey(url: string): string {
  const at = new URL(url, 'http://door');
  at.searchParams.delete(KEY_PARAM);
  return at.pathname + at.search;
}

export function createPreviewFront(opts: FrontOptions): PreviewFront {
  const network = opts.network ?? [];
  const key = network.length ? randomBytes(16).toString('hex') : null;
  let server: Server | null = null;
  let listening: Promise<number> | null = null;
  let target: { host: string; port: number } | null = null;

  const same = (given: string | null | undefined): boolean => {
    if (!key || typeof given !== 'string') return false;
    const [mine, theirs] = [Buffer.from(key), Buffer.from(given)];
    return mine.length === theirs.length && timingSafeEqual(mine, theirs);
  };
  const cookies = (req: IncomingMessage): string[] => String(req.headers.cookie ?? '').split(';').map((c) => c.trim()).filter(Boolean);
  const cookieKey = (req: IncomingMessage): string | null => cookies(req).find((c) => c.startsWith(`${KEY_COOKIE}=`))?.slice(KEY_COOKIE.length + 1) ?? null;

  /**
   * Who is calling. "here" is this computer, called by its own name. "there" is another device on the
   * network, calling one of the addresses the app said it can be reached at; it still has to show the key.
   * Anything else is refused: a name from elsewhere pointed here, or this computer's own name used from outside.
   */
  function caller(req: IncomingMessage, port: number): 'here' | 'there' | null {
    const from = req.socket.remoteAddress ?? '';
    const local = from === '127.0.0.1' || from === '::1' || from === '::ffff:127.0.0.1';
    const host = String(req.headers.host ?? '');
    if (['127.0.0.1', 'localhost'].some((name) => host === `${name}:${port}`)) return local ? 'here' : null;
    return key && network.some((address) => host === `${address}:${port}`) ? 'there' : null;
  }

  /** What is passed on to the project: everything the browser sent, less the key. */
  function forwarded(req: IncomingMessage): IncomingMessage['headers'] {
    // Asked for as it is, not compressed, so that a page of HTML can be read and added to.
    const headers: IncomingMessage['headers'] = { ...req.headers, 'accept-encoding': 'identity' };
    const kept = cookies(req).filter((c) => !c.startsWith(`${KEY_COOKIE}=`));
    if (kept.length) headers.cookie = kept.join('; ');
    else delete headers.cookie;
    return headers;
  }

  function pass(req: IncomingMessage, res: ServerResponse, port: number): void {
    const who = caller(req, port);
    if (!who || !target) return void res.writeHead(404).end();
    if (who === 'there') {
      // The first request from another device shows the key in its address. It is traded for a cookie the
      // project's scripts cannot read, and the address is asked for again without it. An address that still
      // has the key in it, as the frame's does each time it is loaded, is sent round the same way, so the
      // project is never asked for an address with the key in it.
      const shown = new URL(req.url ?? '/', 'http://door').searchParams.get(KEY_PARAM);
      const known = same(cookieKey(req));
      if (shown !== null) {
        if (req.method !== 'GET' || !(same(shown) || known)) return void res.writeHead(404).end();
        return void res.writeHead(302, { location: withoutKey(req.url ?? '/'), 'set-cookie': `${KEY_COOKIE}=${key}; Path=/; HttpOnly; SameSite=Lax`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
      }
      if (!known) return void res.writeHead(404).end();
    }
    if (req.method === 'GET' && req.url?.split('?')[0] === POINT_PATH) {
      return void res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(pointScript(opts.allowed()));
    }
    const headers = forwarded(req);
    const out = request({ host: target.host, port: target.port, method: req.method, path: req.url, headers }, (back) => {
      const type = String(back.headers['content-type'] ?? '');
      const plain = !back.headers['content-encoding'] || back.headers['content-encoding'] === 'identity';
      if (req.method !== 'GET' || !/^text\/html\b/i.test(type) || !plain || back.statusCode !== 200) {
        res.writeHead(back.statusCode ?? 502, back.headers);
        return void back.pipe(res);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let given = false;
      back.on('data', (chunk: Buffer) => {
        if (given) return void res.write(chunk);
        chunks.push(chunk);
        size += chunk.length;
        if (size > INJECT_LIMIT) {
          // Too large to hold. It goes on as it came.
          given = true;
          res.writeHead(200, back.headers);
          for (const held of chunks) res.write(held);
        }
      });
      back.on('end', () => {
        if (given) return void res.end();
        const page = Buffer.from(withPointer(Buffer.concat(chunks).toString('utf8')), 'utf8');
        const { 'content-length': _length, 'transfer-encoding': _chunked, ...rest } = back.headers;
        res.writeHead(200, { ...rest, 'content-length': String(page.length) });
        res.end(page);
      });
      back.on('error', () => res.destroy());
    });
    out.on('error', () => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('The project is not answering. It may be starting again.');
    });
    req.pipe(out);
  }

  /** A connection the project keeps open, as a development server does to reload the page. It is joined to the project as it is. */
  function join(req: IncomingMessage, socket: Duplex, head: Buffer, port: number): void {
    const who = caller(req, port);
    if (!who || !target || (who === 'there' && !same(cookieKey(req)))) return void socket.destroy();
    const kept = cookies(req).filter((c) => !c.startsWith(`${KEY_COOKIE}=`));
    const up = connect(target.port, target.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        // The key stays out of what the project is sent here too.
        if (req.rawHeaders[i]!.toLowerCase() === 'cookie') continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      if (kept.length) lines.push(`Cookie: ${kept.join('; ')}`);
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  }

  return {
    show(upstream) {
      const to = new URL(upstream);
      target = { host: to.hostname, port: Number(to.port) };
      listening ??= new Promise<number>((resolve, reject) => {
        const made = createServer((req, res) => pass(req, res, (made.address() as AddressInfo).port));
        made.on('upgrade', (req, socket, head) => join(req, socket, head, (made.address() as AddressInfo).port));
        made.once('error', reject);
        made.listen(0, network.length ? '0.0.0.0' : '127.0.0.1', () => {
          server = made;
          resolve((made.address() as AddressInfo).port);
        });
      });
      return listening.then((port) => `http://127.0.0.1:${port}/`);
    },
    key,
    close() {
      target = null;
      listening = null;
      server?.closeAllConnections?.();
      server?.close();
      server = null;
    },
  };
}
