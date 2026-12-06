import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { OLD_APP_FILE, OLD_DATA_FOLDER, OLD_LAUNCHER, OLD_SHORTCUT } from './compat.ts';
import { normalizeRelayUrl } from './protocol.ts';

/*
  "co-op-mode install": puts the app where it will live, remembers which relay to use, and makes
  something to double-click. After it, starting the app takes no terminal and no relay address.

  Nothing here needs more than the person's own account: it writes under their home folder only.
*/

/** The folder in the home folder where the app keeps its settings, its rooms and, in "app", itself. */
export const DATA_FOLDER = '.co-op-mode';

/** The names of the files an install puts in place. */
export interface InstallNames {
  /** The app itself, in the folder "app". */
  app: string;
  /** What starts it, beside it in "app", on Windows and on macOS and Linux. */
  windowsLauncher: string;
  unixLauncher: string;
  /** The shortcuts: on Windows, on the Desktop and in the Start menu, or a plain file on the Desktop; on a Mac, on the Desktop; on Linux, in the applications menu. */
  windowsLink: string;
  windowsDesktop: string;
  mac: string;
  linux: string;
}

export const NAMES: InstallNames = {
  app: 'co-op-mode.cjs',
  windowsLauncher: 'Co-op Mode.cmd',
  unixLauncher: 'co-op-mode',
  windowsLink: 'Co-op Mode.lnk',
  windowsDesktop: 'Co-op Mode.cmd',
  mac: 'Co-op Mode.command',
  linux: 'co-op-mode.desktop',
};

/** The names an install made before the rename has. Its folder is used where it is, with these names, until it moves. */
export const OLD_NAMES: InstallNames = {
  app: OLD_APP_FILE,
  windowsLauncher: OLD_LAUNCHER.windows,
  unixLauncher: OLD_LAUNCHER.unix,
  windowsLink: OLD_SHORTCUT.windowsLink,
  windowsDesktop: OLD_SHORTCUT.windowsDesktop,
  mac: OLD_SHORTCUT.mac,
  linux: OLD_SHORTCUT.linux,
};

/** Whether two paths name the same file. Windows does not tell capitals from small letters in a path. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
}

/**
 * Where the app keeps its settings when it is not told: ~/.co-op-mode when it is there; otherwise the folder an
 * install from before the rename made, used where it is, when that is there; otherwise ~/.co-op-mode.
 */
export function defaultDataDir(home: string = homedir()): string {
  const fresh = join(home, DATA_FOLDER);
  if (existsSync(fresh)) return fresh;
  const old = join(home, OLD_DATA_FOLDER);
  return existsSync(old) ? old : fresh;
}

/** The names of the files in a data folder: the old ones in the folder an install from before the rename made, the new ones anywhere else. */
export function namesFor(dataDir: string, home: string, platform: NodeJS.Platform = process.platform): InstallNames {
  return samePath(dataDir, join(home, OLD_DATA_FOLDER), platform) ? OLD_NAMES : NAMES;
}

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
  /**
   * On Windows, the launcher of an install that has just moved. A Start menu or Desktop shortcut that starts it is
   * removed when the new one is made in the same place.
   */
  replaces?: string | null;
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
export function windowsLauncher(app: string = NAMES.app): string {
  return [
    '@echo off',
    'title Co-op Mode',
    `node "%~dp0${app}" %*`,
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
# Starts Co-op Mode. Made by "co-op-mode install".
NODE=${shQuote(node)}
[ -x "$NODE" ] || NODE=node
exec "$NODE" ${shQuote(appFile)} "$@"
`;
}

/** The launcher as a Linux menu entry names it: in quotes, with the characters that mean something there escaped. */
export function desktopExec(launcher: string): string {
  return `"${launcher.replace(/(["\`$\\])/g, '\\$1')}"`;
}

/** A menu entry for Linux desktops. */
export function desktopEntry(launcher: string): string {
  return `[Desktop Entry]
Type=Application
Name=Co-op Mode
Comment=Shared rooms for Claude Code and Codex
Exec=${desktopExec(launcher)}
Terminal=true
Categories=Development;
`;
}

const psQuote = (text: string): string => `'${text.replace(/'/g, "''")}'`;

/**
 * Makes a shortcut on the Desktop and one in the Start menu, and prints the path of each one made. Each starts
 * in the home folder, so that no window holds the app's folder open. With `replaces`, a shortcut of the moved
 * install's own name in the same place is removed first, if it starts that launcher and nothing else; its path is
 * printed after "removed: ".
 */
export function shortcutScript(launcher: string, opts: { home: string; names?: InstallNames; replaces?: string | null }): string {
  const names = opts.names ?? NAMES;
  const replace = opts.replaces
    ? `  $was = Join-Path $dir ${psQuote(OLD_NAMES.windowsLink)}
  if ((Test-Path -LiteralPath $was) -and ($shell.CreateShortcut($was).TargetPath -eq ${psQuote(opts.replaces)})) {
    Remove-Item -LiteralPath $was -Force
    Write-Output "removed: $was"
  }
`
    : '';
  return `$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
foreach ($place in @('Desktop', 'Programs')) {
  $dir = [Environment]::GetFolderPath($place)
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { continue }
${replace}  $link = Join-Path $dir ${psQuote(names.windowsLink)}
  $shortcut = $shell.CreateShortcut($link)
  $shortcut.TargetPath = ${psQuote(launcher)}
  $shortcut.WorkingDirectory = ${psQuote(opts.home)}
  $shortcut.Description = 'Co-op Mode: shared rooms for Claude Code and Codex'
  $shortcut.Save()
  Write-Output $link
}
`;
}

/**
 * For an install from before the rename that could not move yet. Its shortcuts started it in its own folder,
 * and Windows will not move a folder a program is working in, so each one that starts its launcher is told to
 * start in the home folder instead. The next start can then move it. Prints the path of each one changed.
 */
export function repointScript(launcher: string, home: string): string {
  return `$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
foreach ($place in @('Desktop', 'Programs')) {
  $dir = [Environment]::GetFolderPath($place)
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { continue }
  $link = Join-Path $dir ${psQuote(OLD_NAMES.windowsLink)}
  if (-not (Test-Path -LiteralPath $link)) { continue }
  $shortcut = $shell.CreateShortcut($link)
  if ($shortcut.TargetPath -ne ${psQuote(launcher)} -or $shortcut.WorkingDirectory -eq ${psQuote(home)}) { continue }
  $shortcut.WorkingDirectory = ${psQuote(home)}
  $shortcut.Save()
  Write-Output $link
}
`;
}

export function runPowershell(script: string): string {
  // The script goes into a file of its own, so no path in it can be read as part of a command line, and
  // anyone who wants to see what was run can read it. The byte order mark makes PowerShell read it as UTF-8.
  const file = join(tmpdir(), `co-op-mode-shortcut-${process.pid}.ps1`);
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
  const names = namesFor(opts.dataDir, home, platform);
  const appDir = join(resolve(opts.dataDir), 'app');
  const appFile = join(appDir, names.app);
  const notes: string[] = [];
  const shortcuts: string[] = [];

  mkdirSync(appDir, { recursive: true });
  // Run from somewhere else, as from a downloaded copy, the app is put where it will stay and be updated.
  if (!samePath(opts.self, appFile, platform)) copyFileSync(opts.self, appFile);

  const relay = opts.relay ? rememberRelay(opts.dataDir, opts.relay) : rememberedRelay(opts.dataDir);

  let launcher: string;
  if (platform === 'win32') {
    launcher = join(appDir, names.windowsLauncher);
    // A launcher that is already right is left alone: Windows reads a running one line by line from its file.
    if (!sameText(launcher, windowsLauncher(names.app))) writeFileSync(launcher, windowsLauncher(names.app));
    if (opts.shortcuts !== false) {
      try {
        const said = (opts.powershell ?? runPowershell)(shortcutScript(launcher, { home, names, replaces: opts.replaces ?? null }));
        const lines = said.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        shortcuts.push(...lines.filter((line) => !line.startsWith('removed: ')));
        if (!shortcuts.length) throw new Error('no folder to put one in was found');
      } catch (err) {
        // Without PowerShell there is still the plain way: a file on the Desktop that starts the launcher.
        const desktop = join(home, 'Desktop');
        if (existsSync(desktop)) {
          const file = join(desktop, names.windowsDesktop);
          writeFileSync(file, desktopCmd(launcher));
          shortcuts.push(file);
        } else {
          notes.push(`A shortcut could not be made (${firstLine(err)}). Start Co-op Mode by opening ${launcher}.`);
        }
      }
    }
    return { appFile, launcher, shortcuts, relay, notes };
  }

  launcher = join(appDir, names.unixLauncher);
  writeFileSync(launcher, unixLauncher(node, appFile));
  chmodSync(launcher, 0o755);
  if (opts.shortcuts === false) return { appFile, launcher, shortcuts, relay, notes };
  try {
    if (platform === 'darwin') {
      // A ".command" file opens in Terminal when it is double-clicked.
      const desktop = join(home, 'Desktop');
      if (!existsSync(desktop)) throw new Error('there is no Desktop folder');
      const file = join(desktop, names.mac);
      writeFileSync(file, unixLauncher(node, appFile));
      chmodSync(file, 0o755);
      shortcuts.push(file);
    } else {
      const menu = join(home, '.local', 'share', 'applications');
      mkdirSync(menu, { recursive: true });
      const file = join(menu, names.linux);
      writeFileSync(file, desktopEntry(launcher));
      shortcuts.push(file);
    }
  } catch (err) {
    notes.push(`A shortcut could not be made (${firstLine(err)}). Start Co-op Mode by running ${launcher}.`);
  }
  return { appFile, launcher, shortcuts, relay, notes };
}

/** The plain shortcut on a Windows Desktop, for when PowerShell cannot make a real one. */
export const desktopCmd = (launcher: string): string => `@echo off\r\ncall "${launcher}" %*\r\n`;

function sameText(file: string, text: string): boolean {
  try {
    return readFileSync(file, 'utf8') === text;
  } catch {
    return false;
  }
}

const firstLine = (err: unknown): string => String((err as Error)?.message ?? err).split('\n')[0]!.slice(0, 200);

/** A path as a person can paste it into a terminal: in quotes when it has a space in it. */
const pasteable = (path: string): string => (/\s/.test(path) ? `"${path}"` : path);

/** What the person is told once the app is installed. */
export function installedSummary(done: Installed, platform: NodeJS.Platform = process.platform): string[] {
  const lines = [`Co-op Mode is installed in ${dirname(done.appFile)}.`];
  lines.push(done.relay ? `It will use the relay at ${done.relay}.` : 'No relay is remembered, so it starts one of its own on this computer.');
  const desktop = done.shortcuts.find((s) => /[\\/]Desktop[\\/]/i.test(s));
  if (desktop) lines.push(`To start it from now on, double-click the Co-op Mode shortcut on your Desktop${platform === 'win32' && done.shortcuts.length > 1 ? ', or find it in the Start menu' : ''}.`);
  else if (done.shortcuts.length && platform === 'linux') lines.push(`To start it from now on, pick Co-op Mode in your applications menu, or run ${pasteable(done.launcher)}`);
  else if (done.shortcuts.length) lines.push(`To start it from now on, open ${done.shortcuts[0]}`);
  else if (!done.notes.length) lines.push(`To start it from now on, run ${pasteable(done.launcher)}`);
  lines.push(...done.notes);
  // What a person needs besides the app depends on the room, so both are said.
  lines.push('To send in a Claude room you need Claude Code, signed in. In a room on OpenAI you need Codex, signed in. In a room with a host you need neither.');
  return lines;
}
