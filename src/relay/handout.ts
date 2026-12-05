import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BuildStamp } from '../build.ts';
import { PROTOCOL_VERSION, normalizeRoomCode } from '../protocol.ts';
import { VISUAL_HEADERS, visualDocument } from '../visualPage.ts';

/*
  What the relay answers over plain HTTP, besides the WebSocket that rooms run on: the app itself, so that
  nobody has to pass the file around; a script that installs it; and two small pages that say how.

  The relay hands out the very file it is running, so an app that came from a relay always speaks that
  relay's protocol. Whoever runs the relay therefore decides what code the people who install from it run.
*/

/** What a relay says about the build of the app it hands out. */
export interface OfferedBuild extends BuildStamp {
  version: string;
  protocol: number;
  sha256: string;
  bytes: number;
}

export interface HandoutOptions {
  version: string;
  build: BuildStamp;
  /** The built app, as one file. Null for a relay started from source, which has nothing to hand out. */
  appFile: string | null;
  /** The page a watch link opens. Null for a relay started from source. */
  watch?: WatchAssets | null;
  /**
   * Whether making a room here needs the relay's password. Said in every answer to /app/version, which the app
   * reads before it shows its start page, so the page can ask for the password before anyone tries without it.
   */
  makeRoomPassword?: boolean;
  /** The HTML of one visual in the room that `visualsKey` belongs to, or null when there is no such room or visual. */
  visual?: (visualsKey: string, seq: number, index: number) => string | null;
}

/** The three files of the page a watch link opens. */
export interface WatchAssets {
  html: string;
  css: string;
  js: string;
}



/** Room codes as the relay makes them. Anything else in an address is not passed on into a script or a page. */
/** A code as rooms have them now, or the shorter kind an older room still has. */
const ROOM = /^[a-z0-9]{4}-[a-z0-9]{4}(-[a-z0-9]{4})?$/;

/**
 * The address people reach this relay at, read from the request. Behind a host's proxy the request arrives
 * as plain HTTP with a header saying what it was. A host name with anything unusual in it is refused,
 * because the address is written into scripts.
 */
export function publicBase(req: IncomingMessage): string | null {
  const host = String(req.headers.host ?? '');
  if (!/^[a-z0-9.-]{1,253}(:\d{1,5})?$/i.test(host)) return null;
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim();
  return `${forwarded === 'https' ? 'https' : 'http'}://${host.toLowerCase()}`;
}

/** The installer for Windows. Everything is inside one block, so nothing is left behind in the person's PowerShell session. */
export function windowsInstaller(base: string, room: string): string {
  return `# Installs Multiplayer on Windows. Run it in PowerShell:
#   irm ${base}/install.ps1 | iex
& {
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell draws a progress bar that slows a download to a crawl.
  $ProgressPreference = 'SilentlyContinue'
  $base = '${base}'
  $room = '${room}'
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
  Write-Host "Installing Multiplayer from $base"
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Multiplayer needs Node.js, and it is not installed on this computer. Get the LTS version from https://nodejs.org, then run this again.' -ForegroundColor Yellow
    return
  }
  $major = 0
  try { $major = [int](node -p "process.versions.node.split('.')[0]") } catch { }
  if ($major -lt 18) {
    Write-Host "Multiplayer needs Node.js 18 or newer, and this computer has $(node -v). Get the LTS version from https://nodejs.org, then run this again." -ForegroundColor Yellow
    return
  }
  $dir = Join-Path $HOME '.multiplayer\\app'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $file = Join-Path $dir 'multiplayer.cjs'
  Invoke-WebRequest -UseBasicParsing -Uri "$base/app/multiplayer.cjs" -OutFile "$file.download"
  Copy-Item -Force "$file.download" $file
  Remove-Item -Force "$file.download"
  $installArgs = @($file, 'install', '--relay', $base)
  if ($room) { $installArgs += @('--room', $room) }
  node @installArgs
}
`;
}

/** The installer for macOS and Linux. */
export function unixInstaller(base: string, room: string): string {
  return `#!/bin/sh
# Installs Multiplayer on macOS and Linux. Run it in a terminal:
#   curl -fsSL ${base}/install.sh | sh
set -eu
base='${base}'
room='${room}'
echo "Installing Multiplayer from $base"
if ! command -v node >/dev/null 2>&1; then
  echo 'Multiplayer needs Node.js, and it is not installed on this computer. Get the LTS version from https://nodejs.org, then run this again.' >&2
  exit 1
fi
major=$(node -p "process.versions.node.split('.')[0]")
if [ "$major" -lt 18 ]; then
  echo "Multiplayer needs Node.js 18 or newer, and this computer has $(node -v). Get the LTS version from https://nodejs.org, then run this again." >&2
  exit 1
fi
dir="$HOME/.multiplayer/app"
mkdir -p "$dir"
file="$dir/multiplayer.cjs"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$base/app/multiplayer.cjs" -o "$file.download"
elif command -v wget >/dev/null 2>&1; then
  wget -q "$base/app/multiplayer.cjs" -O "$file.download"
else
  echo 'Neither curl nor wget is installed, so the app could not be downloaded.' >&2
  exit 1
fi
mv "$file.download" "$file"
if [ -n "$room" ]; then
  exec node "$file" install --relay "$base" --room "$room"
else
  exec node "$file" install --relay "$base"
fi
`;
}

const STYLE = `
:root { --table: #1f3b33; --paper: #f7f8f4; --rule: #dfe4dc; --ink: #18231e; --ink-soft: #55625b; --focus: #f2b705;
  --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif;
  --sans: 'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif;
  --mono: 'Cascadia Code', 'Cascadia Mono', Consolas, ui-monospace, Menlo, monospace; }
* { box-sizing: border-box; }
html { min-height: 100%; background: var(--table) radial-gradient(90rem 44rem at 50% 0%, #27493f 0%, var(--table) 100%) no-repeat; }
body { margin: 0; padding: 2.5rem 1rem 3rem; color: var(--ink); font: 16px/1.5 var(--sans); }
main { max-width: 40rem; margin: 0 auto; padding: 2.2rem 2.4rem 2.4rem; border-radius: 3px; background: var(--paper); box-shadow: 0 1px 0 rgba(0, 0, 0, 0.25), 0 14px 30px rgba(0, 0, 0, 0.22); }
h1, h2, p, ol { margin: 0; }
h1 { font: 400 2.2rem/1.15 var(--serif); }
h2 { margin-top: 2rem; padding-top: 1.4rem; border-top: 1px solid var(--rule); font: 400 1.45rem/1.2 var(--serif); }
p { margin-top: 0.8rem; max-width: 34rem; }
a { color: inherit; }
.lede { font: 1.12rem/1.5 var(--serif); color: var(--ink-soft); }
.soft { color: var(--ink-soft); font-size: 0.92rem; }
.code { font: 600 1em var(--mono); letter-spacing: 0.04em; white-space: nowrap; }
h3 { margin: 1.4rem 0 0; font: 600 0.98rem/1.3 var(--sans); }
.line { display: flex; gap: 0.6rem; align-items: stretch; margin-top: 0.5rem; }
.line code { flex: 1; min-width: 0; padding: 0.6rem 0.75rem; border: 1px solid var(--rule); border-radius: 3px; background: #fff; font: 0.86rem/1.5 var(--mono); overflow-wrap: anywhere; user-select: all; }
button { flex: none; padding: 0 0.9rem; border: 0; border-radius: 3px; background: var(--ink); color: #fff; font: 600 0.9rem var(--sans); cursor: pointer; }
button:hover { background: #2b3a33; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
@media (max-width: 520px) { main { padding: 1.5rem 1.2rem 1.7rem; } .line { flex-direction: column; } button { padding: 0.55rem 0.9rem; } }
`;

// The pages allow one script, this one, by its hash. It copies a command when its button is pressed.
const SCRIPT = `
for (const button of document.querySelectorAll('button[data-copy]')) {
  button.addEventListener('click', () => {
    const text = document.getElementById(button.dataset.copy).textContent;
    navigator.clipboard.writeText(text).then(() => {
      const label = button.textContent;
      button.textContent = 'Copied';
      setTimeout(() => (button.textContent = label), 1500);
    });
  });
}
`;

const hashOf = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const PAGE_POLICY = `default-src 'none'; style-src ${hashOf(STYLE)}; script-src ${hashOf(SCRIPT)}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

const copyLine = (id: string, text: string, label = 'Copy'): string =>
  `<div class="line"><code id="${id}">${text}</code><button type="button" data-copy="${id}">${label}</button></div>`;

/** The two commands that install the app, for a page. `room` is empty or a room code to open with. */
function installSteps(base: string, room: string): string {
  const ask = room ? `?room=${room}` : '';
  // PowerShell reads "&" in a bare address as its own, so the address is quoted there.
  return `<p class="soft">You need <a href="https://nodejs.org">Node.js</a> 18 or newer, and Claude Code, signed in.</p>
<h3>On Windows, open PowerShell and paste this</h3>
${copyLine('windows', `irm '${base}/install.ps1${ask}' | iex`)}
<h3>On a Mac or Linux, open Terminal and paste this</h3>
${copyLine('unix', `curl -fsSL '${base}/install.sh${ask}' | sh`)}
<p class="soft">It downloads one file into <span class="code">.multiplayer/app</span> in your home folder, remembers this relay, makes a Multiplayer shortcut on your Desktop (on Linux, in the applications menu), and starts the app${
    room ? ' with the room code filled in' : ''
  }. After that, start it from the shortcut. When this relay has a newer build, the app says so and asks before it takes it.</p>`;
}

function landingPage(base: string, hasApp: boolean): string {
  return page(
    'Multiplayer',
    `<h1>Multiplayer</h1>
<p class="lede">Shared rooms for Claude Code. Everyone in a room is in one conversation with Claude, and each message runs on its sender's own Claude Code, so each person pays for what they send.</p>
<h2>Get the app</h2>
${hasApp ? installSteps(base, '') : '<p>This relay was started from source, so it has no build of the app to hand out.</p>'}
<h2>Already have it?</h2>
<p>Start Multiplayer from its shortcut. To join someone's room, enter the code they gave you.</p>`,
  );
}

function invitePage(base: string, room: string, hasApp: boolean): string {
  return page(
    `Room ${room} on Multiplayer`,
    `<h1>You are invited to room <span class="code">${room}</span></h1>
<p class="lede">It is a shared room for Claude Code. Everyone in it is in one conversation with Claude, and each message runs on its sender's own Claude Code, so each person pays for what they send.</p>
<h2>Already have Multiplayer?</h2>
<p>Start it, and enter this code under "Someone gave you a code".</p>
${copyLine('room', room, 'Copy code')}
<h2>First time?</h2>
${hasApp ? installSteps(base, room) : '<p>This relay was started from source, so it has no build of the app to hand out. Ask whoever invited you for the app.</p>'}`,
  );
}

/**
 * Answers the relay's plain HTTP requests. Returns false for an address it does not know, which the caller
 * turns into "not found".
 */
export function createHandout(opts: HandoutOptions): (req: IncomingMessage, res: ServerResponse) => boolean {
  // Read once, so that what is served is always what the hash was taken of, whatever happens to the file later.
  let app: Buffer | null = null;
  try {
    if (opts.appFile) app = readFileSync(opts.appFile);
  } catch {
    app = null;
  }
  const offered: OfferedBuild | null = app
    ? { version: opts.version, protocol: PROTOCOL_VERSION, ...opts.build, sha256: createHash('sha256').update(app).digest('hex'), bytes: app.length }
    : null;
  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, more: Record<string, string> = {}) =>
    void res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...more }).end(body);

  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const url = new URL(req.url ?? '/', 'http://relay');
    const path = url.pathname;
    if (path === '/healthz') return send(res, 200, 'text/plain', 'ok'), true;
    if (path === '/app/version') {
      // Whether a room needs the password is said either way, since a relay started from source has rooms too.
      const makeRoomPassword = opts.makeRoomPassword === true;
      if (!offered) return send(res, 404, 'application/json', JSON.stringify({ error: 'This relay has no build of the app to hand out.', makeRoomPassword })), true;
      return send(res, 200, 'application/json', JSON.stringify({ ...offered, makeRoomPassword })), true;
    }
    if (path === '/app/multiplayer.cjs') {
      if (!app) return send(res, 404, 'text/plain', 'This relay has no build of the app to hand out.\n'), true;
      return send(res, 200, 'text/javascript; charset=utf-8', app, { 'content-disposition': 'attachment; filename="multiplayer.cjs"' }), true;
    }

    // The page a watch link opens is the same for every room and holds nothing of the room. The key is the
    // part of the link after the "#", which a browser keeps to itself: it is never in a request, so it is in
    // nobody's access log. The page asks for the room with it over the WebSocket.
    if (path === '/watch' || path === '/watch-app.js' || path === '/watch-app.css' || path.startsWith('/watch-visual/')) {
      const watch = opts.watch ?? null;
      if (!watch) return send(res, 404, 'text/plain', 'This relay was started from source and has no watching page.\n'), true;
      if (path === '/watch-app.js') return send(res, 200, 'text/javascript; charset=utf-8', watch.js), true;
      if (path === '/watch-app.css') return send(res, 200, 'text/css; charset=utf-8', watch.css), true;
      const shown = /^\/watch-visual\/([a-f0-9]{32})\/(\d{1,9})\/(\d{1,3})$/.exec(path);
      if (shown) {
        const code = opts.visual?.(shown[1]!, Number(shown[2]), Number(shown[3])) ?? null;
        if (code === null) return false;
        return void res.writeHead(200, VISUAL_HEADERS).end(visualDocument(code)), true;
      }
      const base = path === '/watch' ? publicBase(req) : null;
      if (!base) return false;
      return (
        send(res, 200, 'text/html; charset=utf-8', watch.html, {
          // Scripts and styles only from this relay; pictures only the ones the page made itself from what
          // the relay sent it; nothing may be fetched from anywhere else, whatever Claude wrote in a reply.
          'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self' ${base.replace(/^http/, 'ws')}; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'referrer-policy': 'no-referrer',
          'x-robots-tag': 'noindex, nofollow',
        }),
        true
      );
    }

    const invited = /^\/join\/([^/]{1,20})$/.exec(path);
    if (path !== '/' && path !== '/install.ps1' && path !== '/install.sh' && !invited) return false;
    const base = publicBase(req);
    if (!base) return send(res, 400, 'text/plain', 'This relay was reached under a name it cannot repeat safely.\n'), true;
    const html = { 'content-security-policy': PAGE_POLICY, 'referrer-policy': 'no-referrer' };
    if (path === '/') return send(res, 200, 'text/html; charset=utf-8', landingPage(base, app !== null), html), true;
    if (invited) {
      const room = normalizeRoomCode(decodeURIComponent(invited[1]!));
      if (!ROOM.test(room)) return false;
      return send(res, 200, 'text/html; charset=utf-8', invitePage(base, room, app !== null), html), true;
    }
    // An installer. A room code that is not one is left out, never written into the script.
    const asked = normalizeRoomCode(url.searchParams.get('room') ?? '');
    const room = ROOM.test(asked) ? asked : '';
    if (!app) return send(res, 404, 'text/plain', 'This relay has no build of the app to hand out.\n'), true;
    return send(res, 200, 'text/plain; charset=utf-8', path === '/install.ps1' ? windowsInstaller(base, room) : unixInstaller(base, room)), true;
  };
}
