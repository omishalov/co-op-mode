// Builds one self-contained file, dist/multiplayer.cjs, that needs only Node to run.
// The browser UI is bundled first and embedded as strings so the file can be copied anywhere.
import { build } from 'esbuild';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const ui = await build({
  entryPoints: [join(root, 'src/ui/app.ts')],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true,
  write: false,
});

const assets = {
  'index.html': readFileSync(join(root, 'src/ui/index.html'), 'utf8'),
  'app.css': readFileSync(join(root, 'src/ui/app.css'), 'utf8'),
  'app.js': ui.outputFiles[0].text,
};

mkdirSync(join(root, 'dist'), { recursive: true });

await build({
  entryPoints: [join(root, 'src/cli.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  outfile: join(root, 'dist/multiplayer.cjs'),
  external: ['bufferutil', 'utf-8-validate'],
  banner: { js: '#!/usr/bin/env node' },
  define: {
    __UI_ASSETS__: JSON.stringify(assets),
    __VERSION__: JSON.stringify(pkg.version),
  },
  logLevel: 'info',
});
