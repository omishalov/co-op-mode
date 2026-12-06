import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { OLD_APP_FILE, OLD_DATA_FOLDER } from './compat.ts';
import { DATA_FOLDER, NAMES, OLD_NAMES, desktopCmd, desktopExec, installApp, repointScript, runPowershell, samePath } from './install.ts';

/*
  Moving an install from before the rename (OLD_DATA_FOLDER in compat.ts) to where installs go now, ~/.co-op-mode.

  It happens only when the app starts from where such an install put it (after "Update and restart" in the
  old app, or from its old shortcut), or when the installer runs. A run from anywhere else never moves, copies
  or deletes anything.

  The folder is renamed as a whole, so the settings, with the seats in rooms, and every room's folder come along
  untouched. Then the app file gets its new name, new launchers and shortcuts are made with the installer's own
  code, and the old ones are removed: only files this app made, at the places it made them, and a shortcut only
  once it is checked to start the old launcher. The old app file goes last, so while it is there the move is not
  finished, and the next start finishes it.

  If the folder cannot be renamed, as on Windows while a program is working in it, nothing is changed: the app
  carries on from the old folder and tries again at its next start.
*/

/** A file in a moved folder that says where the folder was, so each room keeps its container. See workspace.ts. */
export const MOVED_FROM_FILE = 'moved-from';

export interface MoveOptions {
  home: string;
  platform?: NodeJS.Platform;
  /** Whether to make shortcuts for the moved install. The installer passes what it was asked. */
  shortcuts?: boolean;
  node?: string;
  powershell?: (script: string) => string;
  /** Renames the folder. Replaced in tests, to see what happens when Windows refuses. */
  rename?: (from: string, to: string) => void;
}

export type MoveResult =
  /** There is no install from before the rename, or one that was moved is finished. */
  | { state: 'none' }
  /** Both folders are there. The new one is used, and the old one is left exactly as it is. */
  | { state: 'both'; old: string; fresh: string }
  /** Moved now, or a move that was not finished is finished now. `appFile` is where the app is now, when it is installed. */
  | { state: 'moved'; old: string; fresh: string; appFile: string | null; notes: string[] }
  /** The folder could not be moved. Nothing was changed, and the old folder is used as before. `line` says so. */
  | { state: 'failed'; old: string; fresh: string; line: string };

const oldFolder = (home: string): string => join(home, OLD_DATA_FOLDER);
const newFolder = (home: string): string => join(home, DATA_FOLDER);

/** Whether this file is the app of an install from before the rename, where that install put it. */
export function isOldInstall(self: string, home: string, platform: NodeJS.Platform = process.platform): boolean {
  return samePath(self, join(oldFolder(home), 'app', OLD_APP_FILE), platform);
}

/** Whether this file is the installed app in the new folder, under either name: the old one is there only while a move is not finished. */
export function isNewInstall(self: string, home: string, platform: NodeJS.Platform = process.platform): boolean {
  const app = join(newFolder(home), 'app');
  return samePath(self, join(app, NAMES.app), platform) || samePath(self, join(app, OLD_APP_FILE), platform);
}

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const inside = (path: string, folder: string, platform: NodeJS.Platform): boolean => {
  const rel = relative(platform === 'win32' ? folder.toLowerCase() : folder, platform === 'win32' ? path.toLowerCase() : path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** Moves the install from before the rename, if there is one and nothing is in its way. Safe to run any number of times. */
export function moveInstall(opts: MoveOptions): MoveResult {
  const platform = opts.platform ?? process.platform;
  const old = oldFolder(opts.home);
  const fresh = newFolder(opts.home);
  if (existsSync(fresh)) {
    if (existsSync(join(fresh, 'app', OLD_APP_FILE))) return finishMove(opts);
    return isFolder(old) ? { state: 'both', old, fresh } : { state: 'none' };
  }
  if (!isFolder(old)) return { state: 'none' };

  // Windows will not rename a folder that a program is working in, this one included.
  try {
    if (inside(resolve(process.cwd()), old, platform)) process.chdir(opts.home);
  } catch {
    // Then the rename says so below.
  }
  try {
    (opts.rename ?? renameSync)(old, fresh);
  } catch (err) {
    if (platform === 'win32') {
      // Its shortcuts start it in its own folder, which would stop every later try. They are told to start it in
      // the home folder instead. If that fails too, nothing is lost: the shortcuts still start it as before.
      try {
        (opts.powershell ?? runPowershell)(repointScript(join(old, 'app', OLD_NAMES.windowsLauncher), opts.home));
      } catch {
        // Tried again at the next start.
      }
    }
    const why = (err as NodeJS.ErrnoException).code === 'EPERM' || (err as NodeJS.ErrnoException).code === 'EBUSY' ? 'something is using it' : String((err as Error).message ?? err).split('\n')[0];
    return {
      state: 'failed',
      old,
      fresh,
      line: `Co-op Mode could not move its folder from ${old} to ${fresh} yet (${why}). It carries on from ${old} as before, and tries again the next time it starts.`,
    };
  }
  try {
    writeFileSync(join(fresh, MOVED_FROM_FILE), `${old}\n`);
  } catch {
    // Rooms with a shared repository then make their containers again, from their last commit.
  }
  return finishMove(opts);
}

/**
 * The rest of a move, once the folder has its new name. Each step is safe to repeat. The old app file is
 * removed last: until then, the next start comes back here.
 */
function finishMove(opts: MoveOptions): MoveResult {
  const platform = opts.platform ?? process.platform;
  const home = opts.home;
  const old = oldFolder(home);
  const fresh = newFolder(home);
  const app = join(fresh, 'app');
  const oldApp = join(app, OLD_APP_FILE);
  const newApp = join(app, NAMES.app);
  // Where the old install's launcher and app file were, which is what its shortcuts start.
  const wasLauncher = join(old, 'app', platform === 'win32' ? OLD_NAMES.windowsLauncher : OLD_NAMES.unixLauncher);
  const wasApp = join(old, 'app', OLD_APP_FILE);
  const notes: string[] = [];
  try {
    // Copied, not renamed, so that the old file stays as the mark of a move that is not finished.
    if (existsSync(oldApp) && !existsSync(newApp)) copyFileSync(oldApp, newApp);
    if (existsSync(newApp)) {
      const done = installApp({ dataDir: fresh, self: newApp, relay: null, shortcuts: opts.shortcuts, platform, home, node: opts.node, powershell: opts.powershell, replaces: wasLauncher });
      notes.push(...done.notes);
    }
    // The old shortcuts, each only if it is the one the old install made.
    const made: [string, string][] = [
      [join(home, 'Desktop', OLD_NAMES.windowsDesktop), desktopCmd(wasLauncher)],
      [join(home, 'Desktop', OLD_NAMES.mac), `'${wasApp.replace(/'/g, `'\\''`)}'`],
      // As the menu entry spells it, which is not always the path as it stands.
      [join(home, '.local', 'share', 'applications', OLD_NAMES.linux), `Exec=${desktopExec(wasLauncher)}`],
    ];
    for (const [file, mark] of made) if (holds(file, mark)) rmSync(file, { force: true });
    // The old launchers in the app folder.
    for (const name of [OLD_NAMES.windowsLauncher, OLD_NAMES.unixLauncher]) rmSync(join(app, name), { force: true });
    // The build kept from before the last update, under the new name; and what an interrupted download or update left.
    const previous = `${oldApp}.previous`;
    if (existsSync(previous)) {
      if (existsSync(`${newApp}.previous`)) rmSync(previous, { force: true });
      else renameSync(previous, `${newApp}.previous`);
    }
    for (const left of [`${oldApp}.new`, `${oldApp}.download`]) rmSync(left, { force: true });
    rmSync(oldApp, { force: true });
  } catch (err) {
    notes.push(`Co-op Mode moved its folder to ${fresh}, but could not finish tidying up (${String((err as Error).message ?? err).split('\n')[0]}). It tries again the next time it starts.`);
  }
  const appFile = existsSync(newApp) ? newApp : existsSync(oldApp) ? oldApp : null;
  return { state: 'moved', old, fresh, appFile, notes };
}

/** Whether a file is there and has this in it. */
function holds(file: string, mark: string): boolean {
  try {
    return readFileSync(file, 'utf8').includes(mark);
  } catch {
    return false;
  }
}
