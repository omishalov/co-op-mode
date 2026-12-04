// Shared by the tests that use a real Docker engine and real git. Those tests are skipped where Docker or
// the test image is missing. They use the app's default image if it has already been downloaded;
// set MP_TEST_IMAGE to use any other local image that has bash, coreutils and git.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Docker } from '../../src/client/workspace/docker.ts';
import { DEFAULT_IMAGE } from '../../src/protocol.ts';

export const IMAGE = process.env.MP_TEST_IMAGE ?? DEFAULT_IMAGE;
export const docker = new Docker();
const ready = (await docker.status()).ok && (await docker.hasImage(IMAGE));
export const skip: false | string = ready ? false : 'needs Docker and the test image';

export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** A bare repository on disk that stands in for the shared one on GitHub. */
export function remote(seed = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'mp-remote-'));
  git(dir, 'init', '-q', '--bare', 'shared.git');
  const bare = join(dir, 'shared.git');
  if (seed) {
    const work = mkdtempSync(join(tmpdir(), 'mp-seed-'));
    git(work, 'init', '-q');
    writeFileSync(join(work, 'README.md'), '# Shared project\n');
    writeFileSync(join(work, '.gitignore'), 'node_modules/\n');
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'Start');
    git(work, 'push', '-q', bare, 'HEAD:refs/heads/main');
    git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  }
  return bare;
}

/** Removes the containers and volumes a test made. */
export async function cleanUp(containers: string[]): Promise<void> {
  for (const container of containers) {
    await docker.cli(['rm', '-f', container]);
    await docker.cli(['volume', 'rm', '-f', `${container}-files`]);
  }
}
