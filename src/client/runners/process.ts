import spawn from 'cross-spawn';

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
 * `env` is the whole environment it runs with; left out, it is this app's own.
 */
export function capture(bin: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ started: boolean; code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (started: boolean, code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ started, code, stdout });
    };
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, ...(env ? { env } : {}) });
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
