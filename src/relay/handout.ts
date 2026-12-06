import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FAVICON_SVG, PRODUCT, lockupHtml } from '../brand.ts';
import { OLD_APP_FILE, OLD_DATA_FOLDER, OLD_ENV_PREFIX } from '../compat.ts';
import { DATA_FOLDER, NAMES } from '../install.ts';
import type { BuildStamp } from '../build.ts';
import { PROTOCOL_VERSION, normalizeRoomCode } from '../protocol.ts';
import { VISUAL_HEADERS, visualDocument } from '../visualPage.ts';

/*
  What the relay answers over plain HTTP, besides the WebSocket that rooms run on: the app itself, so that
  nobody has to pass the file around; a script that installs it; two small pages that say how; and the tab's icon.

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
  /**
   * Whether a room can be hosted in the cloud here right now: the relay has a password for making rooms and its cloud
   * service is connected. Said in every answer to /app/version, so the start page can offer it. From protocol 17.
   */
  cloudRooms?: () => boolean;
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

/**
 * The installer for Windows. Everything is inside one block, so nothing is left behind in the person's PowerShell session.
 *
 * A room's code comes from the person's own command line, never from the address the script was fetched at,
 * so that it is in nobody's access log. The command a page shows is
 *   & ([scriptblock]::Create((irm <relay>/install.ps1))) '<code>'
 * which runs the script as a block of its own with the code as its argument: it works the same in Windows
 * PowerShell 5.1 and in PowerShell 7, and sets nothing that outlives it. `room` is only for the old form of
 * the address, install.ps1?room=<code>, which commands copied before this change still use.
 *
 * CO_OP_MODE_NO_START, when set, installs without starting the app, and CO_OP_MODE_NO_SHORTCUT without making
 * shortcuts: for the tests, and for anyone who would rather not. The tests need both on Windows, where the
 * Desktop and the Start menu are found from the registry and cannot be pointed at a folder of the test's own.
 * Each is also read under the name it had before the rename.
 *
 * The app goes into .co-op-mode in the home folder. While only the folder of an install from before the rename
 * is there, the download goes into that one, under the app's old name, and the app's own install step moves the
 * folder before it installs anything: so nobody ends up with a second, empty install.
 */
export function windowsInstaller(base: string, room: string): string {
  return `# Installs Co-op Mode on Windows. Run it in PowerShell:
#   irm ${base}/install.ps1 | iex
# or, to open a room straight away, with the room's code at the end:
#   & ([scriptblock]::Create((irm ${base}/install.ps1))) 'k7m2-x9qd-4hwn'
& {
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell draws a progress bar that slows a download to a crawl.
  $ProgressPreference = 'SilentlyContinue'
  $base = '${base}'
  # Written in here only by the old form of the address, install.ps1?room=<code>.
  $room = '${room}'
  if ($args.Count -gt 0) {
    # Only a room code is passed on to the app: letters and digits, with spaces and dashes ignored, 8 or 12 of them.
    $given = [string]$args[0]
    $plain = ''
    if ($given -cmatch '^[A-Za-z0-9 -]{1,40}\\z') { $plain = ($given -replace '[ -]', '').ToLowerInvariant() }
    if ($plain.Length -eq 8 -or $plain.Length -eq 12) {
      $room = [regex]::Replace($plain, '(.{4})(?!$)', '$1-')
    } else {
      Write-Host 'What came after the install command is not a room code, so it was left out. Enter the code in the app once it starts.' -ForegroundColor Yellow
    }
    if ($args.Count -gt 1) { Write-Host 'Only one room code is read, so the rest of what came after it was left out.' -ForegroundColor Yellow }
  }
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
  Write-Host "Installing Co-op Mode from $base"
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Co-op Mode needs Node.js, and it is not installed on this computer. Get the LTS version from https://nodejs.org, then run this again.' -ForegroundColor Yellow
    return
  }
  $major = 0
  try { $major = [int](node -p "process.versions.node.split('.')[0]") } catch { }
  if ($major -lt 18) {
    Write-Host "Co-op Mode needs Node.js 18 or newer, and this computer has $(node -v). Get the LTS version from https://nodejs.org, then run this again." -ForegroundColor Yellow
    return
  }
  # The app keeps its files in the folder Node calls home, which is USERPROFILE. PowerShell's $HOME can be a
  # network drive on some work computers, and the download is put beside where the app will live.
  $userDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  $dir = Join-Path (Join-Path $userDir '${DATA_FOLDER}') 'app'
  $file = Join-Path $dir '${NAMES.app}'
  # While only the folder of an install from before the rename is there, the download goes into it, and the
  # app's install step moves that folder here before it installs anything.
  $old = Join-Path $userDir '${OLD_DATA_FOLDER}'
  if ((-not (Test-Path -LiteralPath (Join-Path $userDir '${DATA_FOLDER}'))) -and (Test-Path -LiteralPath $old -PathType Container)) {
    $dir = Join-Path $old 'app'
    $file = Join-Path $dir '${OLD_APP_FILE}'
  }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Invoke-WebRequest -UseBasicParsing -Uri "$base/app/${NAMES.app}" -OutFile "$file.download"
  Copy-Item -Force "$file.download" $file
  Remove-Item -Force "$file.download"
  $installArgs = @($file, 'install', '--relay', $base)
  if ($room) { $installArgs += @('--room', $room) }
  if ($env:CO_OP_MODE_NO_START -or $env:${OLD_ENV_PREFIX}NO_START) { $installArgs += '--no-start' }
  if ($env:CO_OP_MODE_NO_SHORTCUT -or $env:${OLD_ENV_PREFIX}NO_SHORTCUT) { $installArgs += '--no-shortcut' }
  node @installArgs
} @args
`;
}

/**
 * The installer for macOS and Linux. As on Windows, a room's code comes from the command line:
 *   curl -fsSL <relay>/install.sh | sh -s -- <code>
 * and `room` is only for the old form of the address, install.sh?room=<code>. CO_OP_MODE_NO_START and
 * CO_OP_MODE_NO_SHORTCUT, and the folder of an install from before the rename, work as they do there.
 */
export function unixInstaller(base: string, room: string): string {
  return `#!/bin/sh
# Installs Co-op Mode on macOS and Linux. Run it in a terminal:
#   curl -fsSL ${base}/install.sh | sh
# or, to open a room straight away, with the room's code at the end:
#   curl -fsSL ${base}/install.sh | sh -s -- k7m2-x9qd-4hwn
set -eu
base='${base}'
# Written in here only by the old form of the address, install.sh?room=<code>.
room='${room}'
if [ "$#" -gt 0 ]; then
  # Only a room code is passed on to the app: letters and digits, with spaces and dashes ignored, 8 or 12 of them.
  plain=''
  if [ "$(printf '%s' "$1" | LC_ALL=C tr -cd 'A-Za-z0-9 -')" = "$1" ]; then
    plain=$(printf '%s' "$1" | LC_ALL=C tr -d ' -' | LC_ALL=C tr 'A-Z' 'a-z')
  fi
  case \${#plain} in
    8|12) room=$(printf '%s\\n' "$plain" | sed 's/..../&-/g; s/-$//') ;;
    *) echo 'What came after the install command is not a room code, so it was left out. Enter the code in the app once it starts.' >&2 ;;
  esac
  if [ "$#" -gt 1 ]; then
    echo 'Only one room code is read, so the rest of what came after it was left out.' >&2
  fi
fi
echo "Installing Co-op Mode from $base"
if ! command -v node >/dev/null 2>&1; then
  echo 'Co-op Mode needs Node.js, and it is not installed on this computer. Get the LTS version from https://nodejs.org, then run this again.' >&2
  exit 1
fi
major=$(node -p "process.versions.node.split('.')[0]")
if [ "$major" -lt 18 ]; then
  echo "Co-op Mode needs Node.js 18 or newer, and this computer has $(node -v). Get the LTS version from https://nodejs.org, then run this again." >&2
  exit 1
fi
dir="$HOME/${DATA_FOLDER}/app"
file="$dir/${NAMES.app}"
# While only the folder of an install from before the rename is there, the download goes into it, and the
# app's install step moves that folder here before it installs anything.
if [ ! -e "$HOME/${DATA_FOLDER}" ] && [ -d "$HOME/${OLD_DATA_FOLDER}" ]; then
  dir="$HOME/${OLD_DATA_FOLDER}/app"
  file="$dir/${OLD_APP_FILE}"
fi
mkdir -p "$dir"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$base/app/${NAMES.app}" -o "$file.download"
elif command -v wget >/dev/null 2>&1; then
  wget -q "$base/app/${NAMES.app}" -O "$file.download"
else
  echo 'Neither curl nor wget is installed, so the app could not be downloaded.' >&2
  exit 1
fi
mv "$file.download" "$file"
also=''
if [ -n "\${CO_OP_MODE_NO_START-}\${${OLD_ENV_PREFIX}NO_START-}" ]; then also="$also --no-start"; fi
if [ -n "\${CO_OP_MODE_NO_SHORTCUT-}\${${OLD_ENV_PREFIX}NO_SHORTCUT-}" ]; then also="$also --no-shortcut"; fi
if [ -n "$room" ]; then
  exec node "$file" install --relay "$base" --room "$room" $also
else
  exec node "$file" install --relay "$base" $also
fi
`;
}

const STYLE = `
:root { color-scheme: light dark; --table: #1f3b33; --table-glow: #27493f; --paper: #f7f8f4; --field: #fff; --rule: #dfe4dc; --ink: #18231e;
  --ink-soft: #55625b; --ink-hover: #2b3a33; --on-ink: #fff; --focus: #f2b705; --focus-core: var(--ink);
  --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif;
  --sans: 'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif;
  --mono: 'Cascadia Code', 'Cascadia Mono', Consolas, ui-monospace, Menlo, monospace; }
@media (prefers-color-scheme: dark) { :root { --table: #0d211b; --table-glow: #132d25; --paper: #24221e; --field: #1b1a17; --rule: #3c3832;
  --ink: #ebe4d3; --ink-soft: #ada592; --ink-hover: #faf5e9; --on-ink: #1b1a17; --focus: #f2b705; --focus-core: transparent; } }
* { box-sizing: border-box; }
html { min-height: 100%; background: var(--table) radial-gradient(90rem 44rem at 50% 0%, var(--table-glow) 0%, var(--table) 100%) no-repeat; }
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
.line code { flex: 1; min-width: 0; padding: 0.6rem 0.75rem; border: 1px solid var(--rule); border-radius: 3px; background: var(--field); font: 0.86rem/1.5 var(--mono); overflow-wrap: anywhere; user-select: all; }
button { flex: none; padding: 0 0.9rem; border: 0; border-radius: 3px; background: var(--ink); color: var(--on-ink); font: 600 0.9rem var(--sans); cursor: pointer; }
button:hover { background: var(--ink-hover); }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; box-shadow: 0 0 0 2px var(--focus-core); }
/* The logo at the top of the sheet: the receipt on its square of felt, and the name in the sheet's ink. */
.logo { display: flex; align-items: center; gap: 0.75rem; }
.logo svg { display: block; flex: none; }
.logo-mark { width: 3rem; height: 3rem; }
.logo-name { width: auto; height: 2rem; }
.top-logo { margin-bottom: 1.4rem; }
.top-logo .logo { gap: 0.6rem; }
.top-logo .logo-mark { width: 2.25rem; height: 2.25rem; }
.top-logo .logo-name { height: 1.45rem; }
@media (max-width: 520px) { main { padding: 1.5rem 1.2rem 1.7rem; } .line { flex-direction: column; } button { padding: 0.55rem 0.9rem; } }
`;

// The pages allow one script, this one, by its hash. It copies a command when its button is pressed.
//
// On the invitation page it also fills in the room. The code is the part of the address after "#", which a
// browser never sends, so the relay serves the same page for every room and the code is in no request and no
// access log. It is tidied as the app and the relay tidy a code, checked against the same shape, and only
// ever written in as text: never into the title, an address or anything else that could send it out.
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
const invitation = document.getElementById('invitation');
const roomShape = new RegExp(${JSON.stringify(ROOM.source)});
function roomFromAddress() {
  let raw = '';
  try {
    raw = decodeURIComponent(location.hash.slice(1));
  } catch (err) {
    return '';
  }
  const code = (raw.toLowerCase().replace(/[^a-z0-9]/g, '').match(/.{1,4}/g) || []).join('-');
  return roomShape.test(code) ? code : '';
}
function showRoom() {
  const code = roomFromAddress();
  const heading = document.getElementById('invited');
  heading.textContent = code ? 'You are invited to room ' : 'You are invited to a room on ${PRODUCT}';
  if (code) {
    const shown = document.createElement('span');
    shown.className = 'code';
    shown.textContent = code;
    heading.append(shown);
  }
  document.getElementById('room').textContent = code;
  document.getElementById('with-code').hidden = !code;
  document.getElementById('incomplete').hidden = Boolean(code);
  for (const command of document.querySelectorAll('code[data-room-form]')) {
    command.textContent = code ? command.dataset.roomForm.replace('{room}', code) : command.dataset.plain;
  }
  for (const part of document.querySelectorAll('[data-with-room]')) part.hidden = !code;
}
if (invitation) {
  showRoom();
  window.addEventListener('hashchange', showRoom);
}
`;

const hashOf = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
/**
 * The pages' policy. The one style and the one script by their hashes, and one picture: the tab's icon, by its
 * whole address on this relay. The logo in the page is drawn in the page itself, so it needs nothing more.
 */
const pagePolicy = (base: string): string =>
  `default-src 'none'; style-src ${hashOf(STYLE)}; script-src ${hashOf(SCRIPT)}; img-src ${base}/favicon.svg; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/**
 * The tab's icon is a drawing with a little style of its own, which picks the plainer drawing at the smallest
 * sizes. Opened on its own it is a page, so it gets a policy that allows that style, by its hash, and nothing else.
 */
export const FAVICON_POLICY = `default-src 'none'; style-src ${hashOf(/<style>([\s\S]*?)<\/style>/.exec(FAVICON_SVG)![1]!)}`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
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

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const copyLine = (id: string, text: string, label = 'Copy', more = ''): string =>
  `<div class="line"><code id="${id}"${more}>${escapeHtml(text)}</code><button type="button" data-copy="${id}">${label}</button></div>`;

/** The commands a page shows. With a room, its code is an argument on the person's own command line, never part of an address. */
export const installCommand = {
  windows: (base: string, room = ''): string =>
    room ? `& ([scriptblock]::Create((irm '${base}/install.ps1'))) '${room}'` : `irm '${base}/install.ps1' | iex`,
  unix: (base: string, room = ''): string => (room ? `curl -fsSL '${base}/install.sh' | sh -s -- ${room}` : `curl -fsSL '${base}/install.sh' | sh`),
};

/**
 * A command as a line with a Copy button. On the invitation page the line also carries the form with a room,
 * with "{room}" where the code goes, for the page's script to fill in from the part of the address after "#".
 */
function commandLine(id: 'windows' | 'unix', base: string, forInvitation: boolean): string {
  const plain = installCommand[id](base);
  const more = forInvitation ? ` data-plain="${escapeHtml(plain)}" data-room-form="${escapeHtml(installCommand[id](base, '{room}'))}"` : '';
  return copyLine(id, plain, 'Copy', more);
}

/** The two commands that install the app, for a page. On the invitation page they take the room's code once the page knows it. */
function installSteps(base: string, forInvitation: boolean): string {
  // PowerShell reads "&" in a bare address as its own, so the address is quoted there.
  return `<p class="soft">You need <a href="https://nodejs.org">Node.js</a> 18 or newer, and Claude Code, signed in.</p>
<h3>On Windows, open PowerShell and paste this</h3>
${commandLine('windows', base, forInvitation)}
<h3>On a Mac or Linux, open Terminal and paste this</h3>
${commandLine('unix', base, forInvitation)}
<p class="soft">It downloads one file into <span class="code">${DATA_FOLDER}/app</span> in your home folder, remembers this relay, makes a ${PRODUCT} shortcut on your Desktop (on Linux, in the applications menu), and starts the app${
    forInvitation ? '<span data-with-room hidden> with the room code filled in</span>' : ''
  }. After that, start it from the shortcut. When this relay has a newer build, the app says so and asks before it takes it.</p>`;
}

function landingPage(base: string, hasApp: boolean): string {
  return page(
    PRODUCT,
    `<h1>${lockupHtml('paper', 'logo', 48, 32)}</h1>
<p class="lede">Shared rooms for Claude Code. Everyone in a room is in one conversation with Claude, and each message runs on its sender's own Claude Code, so each person pays for what they send.</p>
<h2>Get the app</h2>
${hasApp ? installSteps(base, false) : '<p>This relay was started from source, so it has no build of the app to hand out.</p>'}
<h2>Already have it?</h2>
<p>Start ${PRODUCT} from its shortcut. To join someone's room, enter the code they gave you.</p>`,
  );
}

/**
 * The page an invitation opens, the same for every room: the room's code is after the "#" in the address, and
 * the page's script fills it in. Without the script the page still says where the code is, and how to install.
 */
function invitePage(base: string, hasApp: boolean): string {
  return page(
    `An invitation to ${PRODUCT}`,
    `<div id="invitation">
<div class="top-logo">${lockupHtml('paper', 'logo', 36, 23)}</div>
<h1 id="invited">You are invited to a room on ${PRODUCT}</h1>
<p class="lede">It is a shared room for Claude Code. Everyone in it is in one conversation with Claude, and each message runs on its sender's own Claude Code, so each person pays for what they send.</p>
<noscript><p>The room's code is the part of this page's address after the <span class="code">#</span>. If you already have ${PRODUCT}, start it and enter that code under "Someone gave you a code". If not, the commands below install the app, and you enter the code once it starts.</p></noscript>
<div id="incomplete" hidden>
<p>This invitation link is incomplete. The room's code should be at the end of it, after a <span class="code">#</span>. Ask whoever invited you for the whole link, or for the code itself.</p>
<p>You can install the app now and enter the code once it starts.</p>
</div>
<div id="with-code" hidden>
<h2>Already have ${PRODUCT}?</h2>
<p>Start it, and enter this code under "Someone gave you a code".</p>
${copyLine('room', '', 'Copy code')}
</div>
<h2>First time?</h2>
${hasApp ? installSteps(base, true) : '<p>This relay was started from source, so it has no build of the app to hand out. Ask whoever invited you for the app.</p>'}
</div>`,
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
    // The tab's icon, the same for everyone and for good, so a browser may keep it. It sets no cookie, as nothing here does.
    if (path === '/favicon.svg') return send(res, 200, 'image/svg+xml', FAVICON_SVG, { 'cache-control': 'public, max-age=86400', 'content-security-policy': FAVICON_POLICY }), true;
    if (path === '/app/version') {
      // Whether a room needs the password is said either way, since a relay started from source has rooms too.
      const makeRoomPassword = opts.makeRoomPassword === true;
      // Said only by a relay that can have a cloud service at all, so that the answer of one that cannot is as it was.
      const cloud = opts.cloudRooms ? { cloud: opts.cloudRooms() } : {};
      if (!offered) return send(res, 404, 'application/json', JSON.stringify({ error: 'This relay has no build of the app to hand out.', makeRoomPassword, ...cloud })), true;
      return send(res, 200, 'application/json', JSON.stringify({ ...offered, makeRoomPassword, ...cloud })), true;
    }
    // The same file under its old name too: an app that has not updated since the rename fetches it from there.
    if (path === `/app/${NAMES.app}` || path === `/app/${OLD_APP_FILE}`) {
      if (!app) return send(res, 404, 'text/plain', 'This relay has no build of the app to hand out.\n'), true;
      return send(res, 200, 'text/javascript; charset=utf-8', app, { 'content-disposition': `attachment; filename="${NAMES.app}"` }), true;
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
          // the relay sent it, and the tab's icon, by its whole address; nothing may be fetched from anywhere
          // else, whatever Claude wrote in a reply.
          'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src blob: ${base}/favicon.svg; connect-src 'self' ${base.replace(/^http/, 'ws')}; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'referrer-policy': 'no-referrer',
          'x-robots-tag': 'noindex, nofollow',
        }),
        true
      );
    }

    // The old form of an invitation, /join/<code>, from before the code moved after the "#". Links people
    // already sent still work: they are sent on to the new form, which the browser opens without the code.
    const invited = /^\/join\/([^/]{1,20})$/.exec(path);
    if (invited) {
      const room = normalizeRoomCode(decodeURIComponent(invited[1]!));
      if (!ROOM.test(room)) return false;
      return void res.writeHead(302, { location: `/join#${room}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end(), true;
    }
    if (path !== '/' && path !== '/join' && path !== '/install.ps1' && path !== '/install.sh') return false;
    const base = publicBase(req);
    if (!base) return send(res, 400, 'text/plain', 'This relay was reached under a name it cannot repeat safely.\n'), true;
    const html = { 'content-security-policy': pagePolicy(base), 'referrer-policy': 'no-referrer' };
    if (path === '/') return send(res, 200, 'text/html; charset=utf-8', landingPage(base, app !== null), html), true;
    if (path === '/join') return send(res, 200, 'text/html; charset=utf-8', invitePage(base, app !== null), html), true;
    // An installer, the same for everyone: a room's code comes from the person's command line. The query
    // install.sh?room=<code> is the old form, kept for commands people copied before; a room code that is not
    // one is left out, never written into the script.
    const asked = normalizeRoomCode(url.searchParams.get('room') ?? '');
    const room = ROOM.test(asked) ? asked : '';
    if (!app) return send(res, 404, 'text/plain', 'This relay has no build of the app to hand out.\n'), true;
    return send(res, 200, 'text/plain; charset=utf-8', path === '/install.ps1' ? windowsInstaller(base, room) : unixInstaller(base, room)), true;
  };
}
