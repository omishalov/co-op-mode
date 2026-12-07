import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FAVICON_SVG } from '../brand.ts';
import { FAVICON_POLICY } from '../relay/handout.ts';

/** What the status page shows. Never a room's code, a seat's key, a token or a key. */
export interface StatusView {
  now: number;
  provider: string;
  relay: { url: string; up: boolean };
  limits: { roomUsd: number; monthUsd: number; maxVms: number; idleMinutes: number };
  month: { name: string; spent: number };
  awake: number;
  rooms: {
    id: string;
    vm: string | null;
    vmState: string;
    online: boolean;
    waiting: number;
    turn: boolean;
    asleep: boolean;
    spentDay: number;
    limitUsd: number;
    spentMonth: number;
    lastBusy: number;
    awakeSince: number | null;
    tokenAt: number | null;
    note: { at: number; text: string } | null;
    unknownModels: string[];
    missingSince: number | null;
    gone: boolean;
  }[];
  orphans: { vm: string; room: string | null; since: number }[];
  /** The GitHub App, when the service has it: its name, its ID and its install link. Never its key or secret. */
  github?: { slug: string; appId: string | null; install: string } | null;
  /** Rooms whose repository goes through the app, with who connected it and what went through the git proxy. Never a token. */
  grants?: { room: string; repo: string; login: string; at: number; up: number; down: number; pushes: number; lastAt: number | null }[];
}

const STYLE = `
:root { color-scheme: light dark; --table: #1f3b33; --paper: #f7f8f4; --rule: #dfe4dc; --ink: #18231e; --soft: #55625b; --good: #1f6b45; --warn: #9a3412;
  --sans: 'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif;
  --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif; --mono: 'Cascadia Mono', Consolas, ui-monospace, Menlo, monospace; }
@media (prefers-color-scheme: dark) { :root { --table: #0d211b; --paper: #24221e; --rule: #3c3832; --ink: #ebe4d3; --soft: #ada592; --good: #7fd1a4; --warn: #f0a37a; } }
* { box-sizing: border-box; }
html { background: var(--table); }
body { margin: 0; padding: 2rem 1rem; color: var(--ink); font: 15px/1.45 var(--sans); }
main { max-width: 68rem; margin: 0 auto; padding: 1.8rem 2rem 2rem; background: var(--paper); border-radius: 3px; box-shadow: 0 14px 30px rgba(0,0,0,.22); }
h1 { margin: 0; font: 400 1.9rem/1.2 var(--serif); }
h2 { margin: 1.8rem 0 .6rem; padding-top: 1.1rem; border-top: 1px solid var(--rule); font: 400 1.3rem/1.2 var(--serif); }
p { margin: .5rem 0 0; }
.soft { color: var(--soft); }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: .8rem 1.4rem; margin-top: 1.2rem; }
.fact b { display: block; font: 400 1.35rem/1.2 var(--serif); }
.fact span { color: var(--soft); font-size: .86rem; }
.rows { overflow-x: auto; }
table { width: 100%; min-width: 44rem; border-collapse: collapse; font-size: .9rem; }
@media (max-width: 600px) { main { padding: 1.2rem 1rem 1.4rem; } }
th { text-align: left; font-weight: 600; color: var(--soft); border-bottom: 1px solid var(--rule); padding: .35rem .5rem; }
td { border-bottom: 1px solid var(--rule); padding: .45rem .5rem; vertical-align: top; }
td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
code { font: .85rem var(--mono); }
a { color: var(--good); }
.on { color: var(--good); font-weight: 600; }
.warn { color: var(--warn); }
.bar { height: .35rem; background: var(--rule); border-radius: 2px; margin-top: .25rem; overflow: hidden; }
.bar i { display: block; height: 100%; background: var(--good); }
.bar i.full { background: var(--warn); }
${Array.from({ length: 11 }, (_, i) => `.bar i.w${i} { width: ${i * 10}%; }`).join('\n')}
`;

const hashOf = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
/** No script at all, the one style by its hash, the tab's icon from here, and nothing may frame the page or send a form. */
export const STATUS_POLICY = `default-src 'none'; style-src ${hashOf(STYLE)}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const usd = (n: number): string => `$${n.toFixed(2)}`;
function ago(now: number, then: number | null): string {
  if (!then) return 'never';
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
const bytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);
const bar = (part: number, whole: number): string => {
  const share = whole > 0 ? Math.min(1, part / whole) : 0;
  // Widths come from the page's one stylesheet, in tenths: the policy lets no style in from anywhere else.
  return `<div class="bar"><i class="w${Math.round(share * 10)}${share >= 1 ? ' full' : ''}"></i></div>`;
};

export function statusPage(view: StatusView): string {
  const rooms = view.rooms
    .filter((r) => !r.gone)
    .sort((a, b) => b.lastBusy - a.lastBusy)
    .map((r) => {
      const where = r.vm ? `<code>${esc(r.vm)}</code>` : '<span class="soft">none yet</span>';
      const machine = r.vmState === 'running' ? '<span class="on">awake</span>' : r.vmState === 'failed' ? '<span class="warn">failed</span>' : esc(r.vmState === 'none' ? 'not made' : r.vmState);
      const host = r.online ? '<span class="on">connected</span>' : !r.vm ? '<span class="soft">no machine</span>' : r.asleep ? 'asleep' : 'away';
      const work = [r.turn ? 'a turn running' : '', r.waiting ? `${r.waiting} waiting` : ''].filter(Boolean).join(', ') || '<span class="soft">idle</span>';
      const notes = [
        r.note ? `<span class="warn">${esc(r.note.text)}</span> <span class="soft">(${ago(view.now, r.note.at)})</span>` : '',
        r.unknownModels.length ? `Priced at the dearest rates: ${r.unknownModels.map((m) => `<code>${esc(m)}</code>`).join(', ')}` : '',
        r.missingSince ? `<span class="warn">Not listed by the relay since ${ago(view.now, r.missingSince)}</span>` : '',
      ]
        .filter(Boolean)
        .join('<br />');
      return `<tr>
        <td><code>${esc(r.id)}</code></td>
        <td>${machine}<br />${where}</td>
        <td>${host}</td>
        <td>${work}<br /><span class="soft">last busy ${ago(view.now, r.lastBusy || null)}</span></td>
        <td class="num">${usd(r.spentDay)} of ${usd(r.limitUsd)}${bar(r.spentDay, r.limitUsd)}</td>
        <td class="num">${usd(r.spentMonth)}</td>
        <td>${notes || '<span class="soft">nothing</span>'}</td>
      </tr>`;
    })
    .join('');
  const grants = view.github
    ? `<h2>Repositories through the GitHub App</h2>
       <p class="soft">The app is <a href="${esc(view.github.install.replace(/\/installations\/new$/, ''))}">${esc(view.github.slug)}</a>${view.github.appId ? `, ID ${esc(view.github.appId)}` : ''}. Rooms reach these repositories through its git proxy, at /git: fetching all of each, and pushing to the room's own branch only.</p>
       ${
         view.grants?.length
           ? `<div class="rows"><table><tr><th>Room</th><th>Repository</th><th>Connected by</th><th>Pushed</th><th>Fetched</th><th>Last used</th></tr>${view.grants
               .map(
                 (g) =>
                   `<tr><td><code>${esc(g.room)}</code></td><td><code>${esc(g.repo)}</code></td><td>${esc(g.login)}<br /><span class="soft">${ago(view.now, g.at)}</span></td><td class="num">${bytes(g.up)}<br /><span class="soft">${g.pushes} push${g.pushes === 1 ? '' : 'es'}</span></td><td class="num">${bytes(g.down)}</td><td>${ago(view.now, g.lastAt)}</td></tr>`,
               )
               .join('')}</table></div>`
           : '<p class="soft">None yet.</p>'
       }`
    : '';
  const orphans = view.orphans.length
    ? `<h2>Machines without a room</h2>
       <p class="soft">The provider has these, labelled as this service's, but the relay lists no such room. Each is deleted a day after it was first seen so.</p>
       <div class="rows"><table><tr><th>Machine</th><th>Room on its label</th><th>Seen so</th></tr>${view.orphans
         .map((o) => `<tr><td><code>${esc(o.vm)}</code></td><td>${o.room ? `<code>${esc(o.room)}</code>` : '<span class="soft">none</span>'}</td><td>${ago(view.now, o.since)}</td></tr>`)
         .join('')}</table></div>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<meta http-equiv="refresh" content="20" />
<title>Co-op Mode cloud service</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>Co-op Mode cloud service</h1>
<p class="soft">As of ${esc(new Date(view.now).toISOString().replace('T', ' ').slice(0, 19))} UTC. The page loads itself again every 20 seconds.</p>
<div class="facts">
  <div class="fact"><b class="${view.relay.up ? 'on' : 'warn'}">${view.relay.up ? 'Connected' : 'Not connected'}</b><span>to the relay at ${esc(view.relay.url)}</span></div>
  <div class="fact"><b>${view.awake} of ${view.limits.maxVms}</b><span>machines awake, on ${esc(view.provider)}</span></div>
  <div class="fact"><b>${usd(view.month.spent)} of ${usd(view.limits.monthUsd)}</b><span>spent on the model in ${esc(view.month.name)}</span>${bar(view.month.spent, view.limits.monthUsd)}</div>
  <div class="fact"><b>${usd(view.limits.roomUsd)}</b><span>a room in any 24 hours; machines sleep after ${view.limits.idleMinutes} quiet minute${view.limits.idleMinutes === 1 ? '' : 's'}</span></div>
  <div class="fact"><b class="${view.github ? 'on' : ''}">${view.github ? 'GitHub App on' : 'No GitHub App'}</b><span>${view.github ? `${view.grants?.length ?? 0} repositor${view.grants?.length === 1 ? 'y' : 'ies'} reached through it` : 'rooms in the cloud only talk'}</span></div>
</div>
<h2>Rooms</h2>
${
  rooms
    ? `<div class="rows"><table><tr><th>Room</th><th>Machine</th><th>Host</th><th>Work</th><th>Last 24 hours</th><th>This month</th><th>Notes</th></tr>${rooms}</table></div>`
    : '<p class="soft">No room is hosted in the cloud yet.</p>'
}
${grants}
${orphans}
</main>
</body>
</html>
`;
}

/**
 * Whether a request carries the status password, by HTTP Basic sign-in with any user name. The comparison takes the same
 * time whatever was sent. With no password set, the page is off.
 */
export function statusAllowed(req: IncomingMessage, password: string | null): boolean {
  if (!password) return false;
  const given = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
  if (!given) return false;
  const decoded = Buffer.from(given, 'base64').toString('utf8');
  const typed = decoded.slice(decoded.indexOf(':') + 1);
  const hash = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(hash(typed), hash(password));
}

export function sendStatus(res: ServerResponse, html: string): void {
  res
    .writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': STATUS_POLICY,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'x-robots-tag': 'noindex, nofollow',
    })
    .end(html);
}

export function sendFavicon(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400', 'content-security-policy': FAVICON_POLICY }).end(FAVICON_SVG);
}
