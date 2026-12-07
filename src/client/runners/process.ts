import spawn from 'cross-spawn';

/**
 * How a program is started: as it is, or wrapped so that it starts somewhere else, as when Claude Code is started as
 * a room's own user on a machine that has one. `env` is the environment it is meant to have, and `cwd` its folder.
 */
export type Launch = (bin: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string }) => { bin: string; args: string[]; env?: NodeJS.ProcessEnv; cwd?: string };

/** Starts the program as it is. */
export const direct: Launch = (bin, args, opts) => ({ bin, args, ...opts });

/** Ends a program this app started, and on Windows everything it started in turn. */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    // Claude Code may sit behind a .cmd wrapper, so the whole process tree has to go.
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

/**
 * Runs a program to its end, with nothing on its input, and gives back what it printed on its standard output.
 * `env` is the whole environment it runs with; left out, it is this app's own. `launch` says how it is started.
 */
export function capture(bin: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv, launch: Launch = direct): Promise<{ started: boolean; code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (started: boolean, code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ started, code, stdout });
    };
    const started = launch(bin, args, { env });
    const child = spawn(started.bin, started.args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, ...(started.env ? { env: started.env } : {}), ...(started.cwd ? { cwd: started.cwd } : {}) });
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish(true, null);
    }, timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => (stdout += chunk));
    child.on('error', () => finish(false, null));
    child.on('close', (code) => finish(true, code));
  });
}
