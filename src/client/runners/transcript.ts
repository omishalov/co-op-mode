/**
 * Helpers for moving a Claude Code session transcript between machines.
 *
 * A transcript records the folder it ran in, and that path contains the local username.
 * Before upload the path is swapped for ROOM_DIR_TOKEN, and after download the token is swapped
 * for this machine's own room folder, so every machine sees a transcript that looks local
 * and nobody's path leaves their computer.
 */
import { OLD_ROOM_DIR_TOKEN } from '../../compat.ts';

/** What stands for the room's folder in a shared transcript. Ones stored before the rename have OLD_ROOM_DIR_TOKEN, which is read the same way. */
export const ROOM_DIR_TOKEN = '{{CO_OP_MODE_ROOM_DIR}}';

/** Both placeholders, the one written now first. */
const TOKENS = [ROOM_DIR_TOKEN, OLD_ROOM_DIR_TOKEN];

/** Claude Code names a project's session folder after its working directory, with every non-alphanumeric as "-". */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // Thinking blocks are signed by the API; changing a byte would make the session unusable.
    if (obj.type === 'thinking' || obj.type === 'redacted_thinking') return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = mapStrings(v, fn);
    return out;
  }
  return value;
}

function rewriteLines(jsonl: string, fn: (s: string) => string): string {
  return jsonl
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line;
      try {
        return JSON.stringify(mapStrings(JSON.parse(line), fn));
      } catch {
        return line;
      }
    })
    .join('\n');
}

/** The same folder as Claude Code might write it: native, with forward slashes, with a lowercase drive letter. */
function pathVariants(dir: string): string[] {
  const forward = dir.replace(/\\/g, '/');
  const lowerDrive = (p: string) => (/^[A-Z]:/.test(p) ? p[0]!.toLowerCase() + p.slice(1) : p);
  return [...new Set([dir, forward, lowerDrive(dir), lowerDrive(forward)])].sort((a, b) => b.length - a.length);
}

const REMOVED = '<system-reminder>\nPersonal instructions were removed before this session was shared.\n</system-reminder>';

/**
 * Claude Code records a sender's CLAUDE.md files in the session as "instructions" attachments.
 * The runner starts Claude Code in safe mode so none are recorded, and this is the second line of
 * defence: if one turns up anyway, its text and file paths are blanked before the session leaves this computer.
 */
function scrubPersonalInstructions(jsonl: string): string {
  if (!jsonl.includes('"instructions"')) return jsonl;
  return jsonl
    .split('\n')
    .map((line) => {
      if (!line.includes('"instructions"')) return line;
      try {
        const entry = JSON.parse(line) as { type?: string; attachment?: { type?: string; files?: unknown }; rendered?: unknown };
        if (entry.type !== 'attachment' || entry.attachment?.type !== 'instructions') return line;
        entry.attachment.files = [];
        entry.rendered = [{ content: REMOVED }];
        return JSON.stringify(entry);
      } catch {
        return line;
      }
    })
    .join('\n');
}

/**
 * When a message carries a picture, Claude Code keeps a copy in the sender's temporary folder and notes
 * the full path in the session, as "[Image: source: C:\\Users\\name\\...\\1.png]". The folder is of no use
 * to anyone else and gives away the sender's account name, so only the file name is shared.
 */
function scrubImagePaths(jsonl: string): string {
  const MARK = '[Image: source: ';
  if (!jsonl.includes(MARK)) return jsonl;
  return jsonl
    .split('\n')
    .map((line) => {
      if (!line.includes(MARK)) return line;
      try {
        const entry = JSON.parse(line) as { type?: string; isMeta?: boolean; message?: { content?: unknown } };
        const content = entry.message?.content;
        if (entry.type !== 'user' || !entry.isMeta || !Array.isArray(content)) return line;
        let changed = false;
        for (const block of content as { type?: string; text?: unknown }[]) {
          if (block.type !== 'text' || typeof block.text !== 'string') continue;
          const cleaned = block.text.replace(/\[Image: source: [^\]\n]*?([^\\/\]\n]+)\]/g, '[Image: source: $1]');
          if (cleaned !== block.text) {
            block.text = cleaned;
            changed = true;
          }
        }
        return changed ? JSON.stringify(entry) : line;
      } catch {
        return line;
      }
    })
    .join('\n');
}

export function toPortable(jsonl: string, roomDir: string): string {
  const variants = pathVariants(roomDir);
  return rewriteLines(scrubImagePaths(scrubPersonalInstructions(jsonl)), (s) => {
    for (const v of variants) if (s.includes(v)) s = s.split(v).join(ROOM_DIR_TOKEN);
    // A transcript that already holds the old placeholder is written with the new one.
    if (s.includes(OLD_ROOM_DIR_TOKEN)) s = s.split(OLD_ROOM_DIR_TOKEN).join(ROOM_DIR_TOKEN);
    return s;
  });
}

export function toLocal(jsonl: string, roomDir: string): string {
  return rewriteLines(jsonl, (s) => {
    for (const token of TOKENS) if (s.includes(token)) s = s.split(token).join(roomDir);
    return s;
  });
}

/** Claude Code keeps a running cost total in the transcript; a resumed run reports that total plus its own spend. */
export function lastCostTotal(jsonl: string): number {
  const lines = jsonl.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"cost-state"')) continue;
    try {
      const parsed = JSON.parse(line) as { type?: string; totalCostUSD?: unknown };
      if (parsed.type === 'cost-state' && typeof parsed.totalCostUSD === 'number') return parsed.totalCostUSD;
    } catch {
      /* keep looking */
    }
  }
  return 0;
}
