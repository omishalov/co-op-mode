import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { normalizeRelayUrl } from './protocol.ts';

/*
  "multiplayer install": puts the app where it will live, remembers which relay to use, and makes
  something to double-click. After it, starting the app takes no terminal and no relay address.

  Nothing here needs more than the person's own account: it writes under their home folder only.
*/

export interface InstallOptions {
  /** Where the app keeps its settings. The app itself goes into the folder "app" inside it. */
  dataDir: string;
  /** The app's own file, as it is running now. */
  self: string;
  /** The relay to remember, as the person or the install script gave it. Null leaves what is remembered alone. */
  relay: string | null;
  /** Whether to make shortcuts. Without them only the launcher inside the app folder is made. */
  shortcuts?: boolean;
  platform?: NodeJS.Platform;
  home?: string;
  /** The Node that is running this, used on macOS and Linux where a double-click may not find "node" by name. */
  node?: string;
  /** Runs a PowerShell script on Windows and returns what it printed. Replaced in tests. */
  powershell?: (script: string) => string;
}

export interface Installed {
  appFile: string;
  /** The small program that starts the app. A shortcut points at it. */
  launcher: string;
  /** The things made for the person to click, by their full paths. */
  shortcuts: string[];
  /** The relay the app will use from now on, or null when none is remembered and it starts its own. */
  relay: string | null;
  /** Anything that did not go as planned, in words for the person. */
  notes: string[];
}

const configFile = (dataDir: string): string => join(dataDir, 'config.json');

function readConfig(dataDir: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(configFile(dataDir), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The relay this computer was told to use when the app was installed, or null. */
export function rememberedRelay(dataDir: string): string | null {
  const relay = readConfig(dataDir).relay;
  return typeof relay === 'string' && relay ? relay : null;
}

/** Writes down which relay to use from now on. The rest of the settings are left as they are. */
export function rememberRelay(dataDir: string, relay: string): string {
  const url = normalizeRelayUrl(relay);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(configFile(dataDir), JSON.stringify({ ...readConfig(dataDir), relay: url }, null, 2));
  return url;
}

/** What a double-click runs on Windows. It sits beside the app, so it finds it wherever the folder is. */
export function windowsLauncher(): string {
  return [
    '@echo off',
    'title Co-op Mode',
    'node "%~dp0multiplayer.cjs" %*',
    'if errorlevel 1 (',
    '  echo.',
    '  echo Co-op Mode stopped with a problem. The lines above say what it was.',
    '  pause',
    ')',
    '',
  ].join('\r\n');
}

const shQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** What a double-click runs on macOS and Linux. */
export function unixLauncher(node: string, appFile: string): string {
  return `#!/bin/sh
# Starts Co-op Mode. Made by "multiplayer install".
NODE=${shQuote(node)}
[ -x "$NODE" ] || NODE=node
exec "$NODE" ${shQuote(appFile)} "$@"
`;
}

/** A menu entry for Linux desktops. */
export function desktopEntry(launcher: string): string {
  return `[Desktop Entry]
Type=Application
Name=Multiplayer
Comment=Co-op Mode: shared rooms for Claude Code
Exec="${launcher.replace(/(["\`$\\])/g, '\\$1')}"
Terminal=true
Categories=Development;
`;
}

const psQuote = (text: string): string => `'${text.replace(/'/g, "''")}'`;

/** Makes a shortcut on the Desktop and one in the Start menu, and prints the path of each one made. */
export function shortcutScript(launcher: string): string {
  return `$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
foreach ($place in @('Desktop', 'Programs')) {
  $dir = [Environment]::GetFolderPath($place)
  if (-not $dir -or -not (Test-Path $dir)) { continue }
  $link = Join-Path $dir 'Multiplayer.lnk'
  $shortcut = $shell.CreateShortcut($link)
  $shortcut.TargetPath = ${psQuote(launcher)}
  $shortcut.WorkingDirectory = ${psQuote(dirname(launcher))}
  $shortcut.Description = 'Co-op Mode: shared rooms for Claude Code'
  $shortcut.Save()
  Write-Output $link
}
`;
}

function runPowershell(script: string): string {
  // The script goes into a file of its own, so no path in it can be read as part of a command line, and
  // anyone who wants to see what was run can read it. The byte order mark makes PowerShell read it as UTF-8.
  const file = join(tmpdir(), `multiplayer-shortcut-${process.pid}.ps1`);
  writeFileSync(file, `\uFEFF${script}`);
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    rmSync(file, { force: true });
  }
}

export function installApp(opts: InstallOptions): Installed {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const node = opts.node ?? process.execPath;
  const appDir = join(resolve(opts.dataDir), 'app');
  const appFile = join(appDir, 'multiplayer.cjs');
  const notes: string[] = [];
  const shortcuts: string[] = [];

  mkdirSync(appDir, { recursive: true });
  // Run from somewhere else, as from a downloaded copy, the app is put where it will stay and be updated.
  const same = platform === 'win32' ? resolve(opts.self).toLowerCase() === appFile.toLowerCase() : resolve(opts.self) === appFile;
  if (!same) copyFileSync(opts.self, appFile);

  const relay = opts.relay ? rememberRelay(opts.dataDir, opts.relay) : rememberedRelay(opts.dataDir);

  let launcher: string;
  if (platform === 'win32') {
    launcher = join(appDir, 'Multiplayer.cmd');
    writeFileSync(launcher, windowsLauncher());
    if (opts.shortcuts !== false) {
      try {
        const made = (opts.powershell ?? runPowershell)(shortcutScript(launcher));
        shortcuts.push(...made.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
        if (!shortcuts.length) throw new Error('no folder to put one in was found');
      } catch (err) {
        // Without PowerShell there is still the plain way: a file on the Desktop that starts the launcher.
        const desktop = join(home, 'Desktop');
        if (existsSync(desktop)) {
          const file = join(desktop, 'Multiplayer.cmd');
          writeFileSync(file, `@echo off\r\ncall "${launcher}" %*\r\n`);
          shortcuts.push(file);
        } else {
          notes.push(`A shortcut could not be made (${firstLine(err)}). Start Co-op Mode by opening ${launcher}.`);
        }
      }
    }
    return { appFile, launcher, shortcuts, relay, notes };
  }

  launcher = join(appDir, 'multiplayer');
  writeFileSync(launcher, unixLauncher(node, appFile));
  chmodSync(launcher, 0o755);
  if (opts.shortcuts === false) return { appFile, launcher, shortcuts, relay, notes };
  try {
    if (platform === 'darwin') {
      // A ".command" file opens in Terminal when it is double-clicked.
      const desktop = join(home, 'Desktop');
      if (!existsSync(desktop)) throw new Error('there is no Desktop folder');
      const file = join(desktop, 'Multiplayer.command');
      writeFileSync(file, unixLauncher(node, appFile));
      chmodSync(file, 0o755);
      shortcuts.push(file);
    } else {
      const menu = join(home, '.local', 'share', 'applications');
      mkdirSync(menu, { recursive: true });
      const file = join(menu, 'multiplayer.desktop');
      writeFileSync(file, desktopEntry(launcher));
      shortcuts.push(file);
    }
  } catch (err) {
    notes.push(`A shortcut could not be made (${firstLine(err)}). Start Co-op Mode by running ${launcher}.`);
  }
  return { appFile, launcher, shortcuts, relay, notes };
}

const firstLine = (err: unknown): string => String((err as Error)?.message ?? err).split('\n')[0]!.slice(0, 200);

/** What the person is told once the app is installed. */
export function installedSummary(done: Installed, platform: NodeJS.Platform = process.platform): string[] {
  const lines = [`Co-op Mode is installed in ${dirname(done.appFile)}.`];
  lines.push(done.relay ? `It will use the relay at ${done.relay}.` : 'No relay is remembered, so it starts one of its own on this computer.');
  const desktop = done.shortcuts.find((s) => /[\\/]Desktop[\\/]/i.test(s));
  if (desktop) lines.push(`To start it from now on, double-click the Multiplayer shortcut on your Desktop${platform === 'win32' && done.shortcuts.length > 1 ? ', or find it in the Start menu' : ''}.`);
  else if (done.shortcuts.length && platform === 'linux') lines.push(`To start it from now on, pick Multiplayer in your applications menu, or run ${done.launcher}`);
  else if (done.shortcuts.length) lines.push(`To start it from now on, open ${done.shortcuts[0]}`);
  else if (!done.notes.length) lines.push(`To start it from now on, run ${done.launcher}`);
  lines.push(...done.notes);
  return lines;
}
