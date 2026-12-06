// Builds one self-contained file, dist/co-op-mode.cjs, that needs only Node to run.
// The browser UI is bundled first and embedded as strings so the file can be copied anywhere.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// Which build this is: the commit it is made from, and when that commit was made. An app compares its own
// stamp with its relay's to tell whether the relay has a later build to offer. A build made from files that
// are not committed is stamped with the time it was made, so it never looks older than the commit under it.
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};
// A host that builds from a checkout it has just made, such as Render, says which commit that is.
const hosted = process.env.RENDER_GIT_COMMIT || '';
const head = hosted || git('rev-parse', 'HEAD');
const changed = !hosted && git('status', '--porcelain', '--untracked-files=no') !== '';
const committed = Number(git('log', '-1', '--format=%ct', ...(head ? [head] : [])));
const stamp = {
  commit: head ? `${head}${changed ? '+changes' : ''}` : 'unknown',
  time: committed && !changed ? committed : Math.floor(Date.now() / 1000),
};

const ui = await build({
  entryPoints: [join(root, 'src/ui/main.ts')],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true,
  write: false,
  metafile: true,
});

// How a running turn is drawn is the same on the room's page and on the watch page, so both get these rules.
// So are the line of messages waiting their turn, and the words a person adds to their own turn while it runs.
const sharedCss = ['progress.css', 'queue.css', 'steer.css'].map((name) => readFileSync(join(root, 'src/ui', name), 'utf8')).join('\n');

const assets = {
  'index.html': readFileSync(join(root, 'src/ui/index.html'), 'utf8'),
  'app.css': `${readFileSync(join(root, 'src/ui/app.css'), 'utf8')}\n${sharedCss}`,
  'app.js': ui.outputFiles[0].text,
};

// The page a watch link opens. The relay serves it, so it is built into the same file.
const watch = await build({
  entryPoints: [join(root, 'src/watch/main.ts')],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true,
  write: false,
  metafile: true,
});
const watchAssets = {
  html: readFileSync(join(root, 'src/watch/index.html'), 'utf8'),
  css: `${readFileSync(join(root, 'src/watch/app.css'), 'utf8')}\n${sharedCss}`,
  js: watch.outputFiles[0].text,
};

// The page that seats someone in a room from a browser, with nothing installed. It is the room's own page, with a seat
// that runs in the browser in place of the app, so it has the room page's styles. The relay serves it, so it is built in.
const seat = await build({
  entryPoints: [join(root, 'src/web/main.ts')],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true,
  write: false,
  metafile: true,
});
const seatAssets = {
  html: readFileSync(join(root, 'src/web/index.html'), 'utf8'),
  css: assets['app.css'],
  js: seat.outputFiles[0].text,
};

mkdirSync(join(root, 'dist'), { recursive: true });

const app = await build({
  entryPoints: [join(root, 'src/cli.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  outfile: join(root, 'dist/co-op-mode.cjs'),
  // What went into the file, so THIRD-PARTY-NOTICES.md can be checked against it. See test/notices.test.ts.
  metafile: true,
  external: ['bufferutil', 'utf-8-validate'],
  banner: { js: '#!/usr/bin/env node' },
  define: {
    __UI_ASSETS__: JSON.stringify(assets),
    __WATCH_ASSETS__: JSON.stringify(watchAssets),
    __SEAT_ASSETS__: JSON.stringify(seatAssets),
    __VERSION__: JSON.stringify(pkg.version),
    __BUILD__: JSON.stringify(stamp),
  },
  logLevel: 'info',
});

// The packages bundled into the file, the pages inside it included, with their versions.
const bundled = new Map();
for (const input of [ui, watch, seat, app].flatMap((made) => Object.keys(made.metafile.inputs))) {
  const found = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (!found) continue;
  const { name, version } = JSON.parse(readFileSync(join(root, 'node_modules', found[1], 'package.json'), 'utf8'));
  bundled.set(name, version);
}
writeFileSync(join(root, 'dist/bundled.json'), `${JSON.stringify([...bundled].sort().map(([name, version]) => ({ name, version })), null, 2)}\n`);

// The same file under the name it had before the rename. The live relay's host starts dist/multiplayer.cjs, and
// keeps doing so until its start command is changed to dist/co-op-mode.cjs. Byte for byte the same file.
copyFileSync(join(root, 'dist/co-op-mode.cjs'), join(root, 'dist/multiplayer.cjs'));
