// Small programs the app places in a room's container. They are written in plain Node with nothing to
// install, so they work in any image that has Node.

/** Where the project is expected to answer inside the container. Docker publishes this port to the person's own computer. */
export const PREVIEW_PORT = 3000;

/** The file in the repository that says how to start the project, when serving its files as they are is not enough. */
export const PREVIEW_FILE = '.multiplayer/preview.json';

/** `mp-serve [folder]`: serves a folder of static files on the preview port. Nothing is cached, so a reload shows the latest files. */
export const SERVE_SCRIPT = `#!/usr/bin/env node
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.resolve(process.argv[2] || '.');
const port = Number(process.env.PORT || ${PREVIEW_PORT});
const types = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', wasm: 'application/wasm', woff: 'font/woff',
  woff2: 'font/woff2', ttf: 'font/ttf', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm' };
http.createServer((req, res) => {
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
  let file = path.join(root, rel);
  if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  if (rel.split('/').includes('.git')) { res.writeHead(404).end(); return; }
  fs.stat(file, (err, stat) => {
    if (!err && stat.isDirectory()) file = path.join(file, 'index.html');
    fs.readFile(file, (failed, data) => {
      if (failed) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('Nothing at ' + rel + '. The preview serves the files in the repository as they are, so it needs an index.html here.');
        return;
      }
      res.writeHead(200, { 'content-type': types[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    });
  });
}).listen(port, '0.0.0.0', () => console.log('Serving ' + root + ' on port ' + port));
`;

/** `mp-shot <address> [file.png]`: opens a page in the container's browser, saves a screenshot, and prints any errors the page reported. */
export const SHOT_SCRIPT = `#!/usr/bin/env node
const { execSync } = require('child_process');
function load() {
  try { return require('playwright'); } catch {}
  try { return require(execSync('npm root -g', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() + '/playwright'); } catch {}
  console.error('Playwright is not installed in this container, so there is no browser to use.');
  process.exit(1);
}
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf('--' + name); if (i < 0) return fallback; const v = args[i + 1]; args.splice(i, 2); return v; };
const width = Number(flag('width', 1280)), height = Number(flag('height', 800)), wait = Number(flag('wait', 500));
const full = args.includes('--full'); if (full) args.splice(args.indexOf('--full'), 1);
const [address, out = 'screenshot.png'] = args;
if (!address) { console.error('Usage: mp-shot <address> [file.png] [--width 1280] [--height 800] [--full] [--wait 500]'); process.exit(1); }
(async () => {
  const browser = await load().chromium.launch({ executablePath: process.env.MP_CHROME || undefined });
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  const response = await page.goto(address, { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(wait);
  await page.screenshot({ path: out, fullPage: full });
  console.log('Saved ' + out + ' (' + width + 'x' + height + (full ? ', whole page' : '') + '). The page answered ' + (response ? response.status() : 'nothing') + ' and its title is "' + (await page.title()) + '".');
  console.log(errors.length ? 'Errors the page reported:\\n' + errors.slice(0, 10).join('\\n') : 'The page reported no errors.');
  await browser.close();
})().catch((e) => { console.error(String(e && e.message || e)); process.exit(1); });
`;
