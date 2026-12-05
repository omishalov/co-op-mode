import type { RunResult } from './docker.ts';

/*
  What one commit changed, file by file, for the Changes tool. It is read with git from this computer's
  own copy of the room's repository, so it needs no container and nothing from the relay.
*/

export interface FileChange {
  path: string;
  /** The name the file had before, when the commit moved it. */
  from?: string;
  kind: 'added' | 'deleted' | 'changed' | 'moved';
  /** Lines added and removed. Null for a file that is not text. */
  added: number | null;
  removed: number | null;
  /** The changed lines as a unified diff, starting at the first "@@". Null when there are none to show. */
  patch: string | null;
  /** Why there is no patch: the file is not text, or its diff is too long to show. */
  without?: 'binary' | 'large';
}

export interface CommitChanges {
  rev: string;
  files: FileChange[];
  /** How many files the commit changed, which can be more than are listed. */
  total: number;
}

/** How much of a commit is read and passed to the page. A commit can be any size; the page cannot. */
export const CHANGE_LIMITS = {
  files: 300,
  /** Lines of diff shown for one file. */
  fileLines: 2000,
  /** Characters of diff for one file, which catches a file that is one enormous line. */
  fileChars: 200_000,
  /** Characters of diff for the whole commit. */
  commitChars: 1_500_000,
  /** How much of git's output is read at all. */
  readBytes: 6 * 1024 * 1024,
};

/** Runs git in the repository and returns what it printed. */
export type GitReader = (args: string[], maxBytes: number) => Promise<RunResult>;

/**
 * Reads what `rev` changed compared with the commit before it, or with `before` when that is given. The commits must already be in the repository.
 * File names and contents come from the room, so nothing here is passed to a shell or allowed to start a program:
 * diff drivers and text converters that a repository can ask for are switched off.
 */
export async function commitChanges(git: GitReader, rev: string, before?: string | null): Promise<CommitChanges> {
  if (!/^[0-9a-f]{40,64}$/.test(rev) || (before && !/^[0-9a-f]{40,64}$/.test(before))) throw new Error('That is not a commit.');
  const diff = ['-c', 'core.quotePath=false', 'diff-tree', '--root', '-r', '-M', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--no-color'];
  // With `before`, everything between the two commits is shown as one change: several commits a person brought in at once.
  if (before) diff.push(before);
  const counted = await git([...diff, '--numstat', '-z', rev], CHANGE_LIMITS.readBytes);
  if (counted.code !== 0) throw new Error(`Git could not read commit ${rev.slice(0, 7)}. ${counted.stderr.trim().split('\n').pop() ?? ''}`.trim());
  const counts = parseCounts(counted.stdout);
  const patched = await git([...diff, '-p', '--unified=3', rev], CHANGE_LIMITS.readBytes);
  if (patched.code !== 0) throw new Error(`Git could not read commit ${rev.slice(0, 7)}. ${patched.stderr.trim().split('\n').pop() ?? ''}`.trim());
  const sections = splitPatch(patched.stdout);
  // Output that was cut short ends in the middle of a file. That file's diff is not trusted.
  if (patched.truncated) sections.pop();

  let budget = CHANGE_LIMITS.commitChars;
  const files = counts.slice(0, CHANGE_LIMITS.files).map((count, index): FileChange => {
    const section = sections[index];
    const binary = count.added === null || section?.binary === true;
    const kind = count.from ? 'moved' : (section?.kind ?? 'changed');
    const file: FileChange = { path: count.path, kind, added: count.added, removed: count.removed, patch: null };
    if (count.from) file.from = count.from;
    if (binary) return { ...file, without: 'binary' };
    const body = section?.body ?? '';
    // A change with no lines in it, such as making a file executable, has nothing to show and nothing missing.
    if (!body && section) return file;
    const lines = body ? body.split('\n').length : 0;
    if (!section || lines > CHANGE_LIMITS.fileLines || body.length > CHANGE_LIMITS.fileChars || body.length > budget) return { ...file, without: 'large' };
    budget -= body.length;
    return { ...file, patch: body };
  });
  return { rev, files, total: counts.length };
}

interface Count {
  path: string;
  from?: string;
  added: number | null;
  removed: number | null;
}

/**
 * Reads `git diff-tree --numstat -z`. Each file is "added TAB removed TAB path NUL"; a moved file has an empty
 * path there and is followed by its old and new names, each ending in NUL. A file that is not text has "-" for both counts.
 */
export function parseCounts(text: string): Count[] {
  const parts = text.split('\0');
  const counts: Count[] = [];
  for (let i = 0; i < parts.length; i++) {
    const found = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]!);
    if (!found) continue;
    const added = found[1] === '-' ? null : Number(found[1]);
    const removed = found[2] === '-' ? null : Number(found[2]);
    if (found[3]) {
      counts.push({ path: found[3], added, removed });
    } else if (i + 2 < parts.length) {
      counts.push({ path: parts[i + 2]!, from: parts[i + 1]!, added, removed });
      i += 2;
    }
  }
  return counts;
}

interface Section {
  kind: 'added' | 'deleted' | 'changed';
  binary: boolean;
  /** From the first "@@" to the end of the file's diff, or empty when the file's lines did not change. */
  body: string;
}

/**
 * Cuts a patch into one piece per file. A file's piece starts at a line beginning "diff --git "; no line of
 * a file's content can begin that way, because every content line in a patch starts with a space, "+" or "-".
 */
export function splitPatch(text: string): Section[] {
  const sections: Section[] = [];
  const starts: number[] = text.startsWith('diff --git ') ? [0] : [];
  for (let at = text.indexOf('\ndiff --git '); at >= 0; at = text.indexOf('\ndiff --git ', at + 1)) starts.push(at + 1);
  starts.forEach((start, index) => {
    const piece = text.slice(start, starts[index + 1] ?? text.length);
    const hunk = piece.startsWith('@@') ? 0 : piece.indexOf('\n@@');
    const header = hunk < 0 ? piece : piece.slice(0, hunk);
    const body = hunk < 0 ? '' : piece.slice(hunk === 0 ? 0 : hunk + 1).replace(/\n$/, '');
    sections.push({
      kind: /^new file mode /m.test(header) ? 'added' : /^deleted file mode /m.test(header) ? 'deleted' : 'changed',
      binary: /^(Binary files .* differ|GIT binary patch)$/m.test(header),
      body,
    });
  });
  return sections;
}
