import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { LIMITS, safeFileName } from '../../protocol.ts';
import { DIRECT, classify, type LocalFile } from '../attachments.ts';
import { Docker, lastLines } from './docker.ts';

/**
 * The tools Claude gets in a workspace room. Each one runs inside the room's container, through
 * `docker exec`. Claude Code itself stays on the host with no file or command tools of its own,
 * so its login never enters the container and nothing Claude does here can touch the host.
 *
 * Claude Code reaches these tools by starting this program as a tool server (the Model Context
 * Protocol over stdin and stdout).
 */
export const TOOL_SERVER = 'room';
export const TOOLS = ['run_command', 'read_file', 'write_file', 'edit_file', 'view_image', 'share_file'] as const;
export const QUALIFIED_TOOLS = TOOLS.map((name) => `mcp__${TOOL_SERVER}__${name}`);

export interface ToolTarget {
  docker: Docker;
  container: string;
  /** A folder on this computer where files Claude shares with the room are left for the app to pick up. */
  outbox?: string;
}

/** A tool's answer to Claude. Failures are answers too: Claude reads them and adjusts. */
export interface ToolAnswer {
  text: string;
  failed?: boolean;
  /** A picture for Claude to look at, in place of the text. */
  image?: { data: string; mimeType: string };
}

const MAX_OUTPUT = 30_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const fail = (text: string): ToolAnswer => ({ text, failed: true });

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  const head = text.slice(0, 20_000);
  const tail = text.slice(-10_000);
  return `${head}\n\n[... ${text.length - 30_000} characters left out ...]\n\n${tail}`;
}

export async function runCommand(target: ToolTarget, command: string, timeoutSeconds = 120): Promise<ToolAnswer> {
  if (!command.trim()) return fail('The command is empty.');
  const seconds = Math.min(600, Math.max(1, Math.round(timeoutSeconds) || 120));
  // The command travels as one argument to bash inside the container. `timeout` ends it there if it hangs.
  const result = await target.docker.exec(target.container, ['timeout', '-k', '5', String(seconds), 'bash', '-c', `exec 2>&1\n${command}`], {
    timeoutMs: (seconds + 20) * 1000,
    maxBytes: 4 * 1024 * 1024,
  });
  let text = clip(result.stdout + (result.stdout && result.stderr ? '\n' : '') + result.stderr).trimEnd();
  if (result.code === 124 || result.code === null) text += `\n[stopped after ${seconds} seconds]`;
  else if (result.code !== 0) text += `\n[exit code ${result.code}]`;
  return { text: text.trim() || '[no output]', failed: result.code !== 0 };
}

async function loadFile(target: ToolTarget, path: string): Promise<{ content: string } | { problem: string }> {
  if (!path) return { problem: 'The path is empty.' };
  const result = await target.docker.exec(target.container, ['cat', '--', path], { timeoutMs: 60_000, maxBytes: MAX_FILE_BYTES + 1 });
  if (result.code !== 0) return { problem: lastLines(result.stderr) || `Could not read ${path}.` };
  if (result.truncated) return { problem: `${path} is larger than 2 MB. Use run_command with head, tail or grep to look at part of it.` };
  if (result.stdout.includes('\u0000')) return { problem: `${path} is not a text file.` };
  return { content: result.stdout };
}

export async function readFile(target: ToolTarget, path: string, offset = 1, limit = 2000): Promise<ToolAnswer> {
  const file = await loadFile(target, path);
  if ('problem' in file) return fail(file.problem);
  const lines = file.content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const first = Math.max(1, Math.floor(offset) || 1);
  const count = Math.min(5000, Math.max(1, Math.floor(limit) || 2000));
  const shown = lines.slice(first - 1, first - 1 + count);
  if (!lines.length) return { text: '[the file is empty]' };
  if (!shown.length) return fail(`${path} has ${lines.length} lines; line ${first} is past the end.`);
  const numbered = shown.map((line, i) => `${String(first + i).padStart(6)}\t${line.length > 2000 ? `${line.slice(0, 2000)} [line cut]` : line}`).join('\n');
  const partial = shown.length < lines.length ? `[lines ${first}-${first + shown.length - 1} of ${lines.length}]\n` : '';
  return { text: clip(partial + numbered) };
}

export async function writeFile(target: ToolTarget, path: string, content: string): Promise<ToolAnswer> {
  if (!path) return fail('The path is empty.');
  // The path is handed to the shell as a positional argument, never pasted into the script.
  const result = await target.docker.exec(target.container, ['sh', '-c', 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', 'sh', path], {
    input: content,
    timeoutMs: 60_000,
  });
  if (result.code !== 0) return fail(lastLines(result.stderr) || `Could not write ${path}.`);
  return { text: `Wrote ${path} (${content.split('\n').length} lines).` };
}

export async function editFile(target: ToolTarget, path: string, oldString: string, newString: string, replaceAll = false): Promise<ToolAnswer> {
  if (!oldString) return fail('old_string is empty. To create a file, use write_file.');
  if (oldString === newString) return fail('old_string and new_string are the same.');
  const file = await loadFile(target, path);
  if ('problem' in file) return fail(file.problem);
  const found = file.content.split(oldString).length - 1;
  if (found === 0) return fail(`old_string was not found in ${path}. It must match the file exactly, including spaces and line breaks.`);
  if (found > 1 && !replaceAll) {
    return fail(`old_string appears ${found} times in ${path}. Include more of the surrounding text so it matches once, or set replace_all.`);
  }
  const updated = replaceAll ? file.content.split(oldString).join(newString) : file.content.replace(oldString, () => newString);
  const written = await writeFile(target, path, updated);
  return written.failed ? written : { text: `Edited ${path} (${found} ${found === 1 ? 'replacement' : 'replacements'}).` };
}

/** Copies one file out of the container to this computer. Null with a reason when it cannot be taken. */
async function takeOut(target: ToolTarget, path: string, limit: number, to: string): Promise<{ problem: string } | { size: number; name: string }> {
  if (!path) return { problem: 'Give the path of a file.' };
  const full = posix.resolve('/workspace', path);
  const sized = await target.docker.exec(target.container, ['sh', '-c', '[ -f "$1" ] && wc -c < "$1"', 'sh', full]);
  if (sized.code !== 0) return { problem: `There is no file at ${full}.` };
  const size = Number(sized.stdout.trim());
  if (size === 0) return { problem: `${full} is empty.` };
  if (size > limit) return { problem: `${full} is ${(size / 1_000_000).toFixed(1)} MB. The limit here is ${(limit / 1_000_000).toFixed(1)} MB.` };
  const copied = await target.docker.cli(['cp', '-L', `${target.container}:${full}`, to], { timeoutMs: 120_000 });
  if (copied.code !== 0) return { problem: `Could not copy ${full} out of the container: ${lastLines(copied.stderr)}` };
  return { size: statSync(to).size, name: posix.basename(full) };
}

/** Shows Claude a picture from the container, such as a screenshot or a chart it has just made. */
export async function viewImage(target: ToolTarget, path: string): Promise<ToolAnswer> {
  if (!target.outbox) return fail('Pictures cannot be viewed in this session.');
  mkdirSync(target.outbox, { recursive: true });
  const copy = join(target.outbox, `view-${randomUUID()}`);
  try {
    const taken = await takeOut(target, path, DIRECT.imageBytes, copy);
    if ('problem' in taken) return fail(`${taken.problem}${/limit/.test(taken.problem) ? ' Make a smaller copy first, about 1500 pixels on its long side.' : ''}`);
    const bytes = readFileSync(copy);
    const what = classify(bytes);
    if (what.kind !== 'image') return fail(`${path} is not a PNG, JPEG, GIF or WebP picture.`);
    return { text: '', image: { data: bytes.toString('base64'), mimeType: what.mediaType! } };
  } finally {
    rmSync(copy, { force: true });
  }
}

/** Hands a file from the container to the room. It is shown with Claude's reply once the turn ends. */
export async function shareFile(target: ToolTarget, path: string): Promise<ToolAnswer> {
  if (!target.outbox) return fail('Files cannot be shared in this session.');
  mkdirSync(target.outbox, { recursive: true });
  const id = randomUUID();
  const copy = join(target.outbox, id);
  const taken = await takeOut(target, path, LIMITS.fileBytes, copy);
  if ('problem' in taken) return fail(taken.problem);
  // The note is written last. The app only picks up files that have one, so a half-copied file is never shared.
  writeFileSync(`${copy}.json`, JSON.stringify({ id, name: safeFileName(taken.name), size: taken.size }));
  return { text: `${taken.name} (${Math.max(1, Math.round(taken.size / 1000))} KB) will be shown to the room with your reply.` };
}

/** The files the tool server left for the room during a turn. Only those with a note are complete. */
export function collectShared(outbox: string): LocalFile[] {
  if (!existsSync(outbox)) return [];
  const files: LocalFile[] = [];
  for (const name of readdirSync(outbox).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const note = JSON.parse(readFileSync(join(outbox, name), 'utf8')) as { id: string; name: string };
      const file = join(outbox, note.id);
      const bytes = readFileSync(file);
      const what = classify(bytes);
      files.push({ id: note.id, name: note.name, kind: what.kind, mediaType: what.mediaType, size: bytes.length, file });
    } catch {
      // A note without its file. Leave it out.
    }
  }
  return files;
}

const text = (description: string) => ({ type: 'string', description });

const DEFINITIONS = [
  {
    name: 'run_command',
    description:
      "Run a shell command with bash in the room's workspace, which is a Linux container. The working directory is /workspace, the room's shared git repository. " +
      'Output and errors come back together; anything past 30,000 characters is cut. The command is stopped after timeout_seconds (default 120, at most 600), ' +
      'so start servers and other long-running programs in the background with nohup and &.',
    inputSchema: {
      type: 'object',
      properties: { command: text('The command line to run.'), timeout_seconds: { type: 'number', description: 'Seconds to allow. Default 120, at most 600.' } },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file in the workspace. Paths are relative to /workspace. Lines come back numbered; use offset and limit to read part of a long file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: text('File to read.'),
        offset: { type: 'number', description: 'First line to return, counting from 1.' },
        limit: { type: 'number', description: 'How many lines to return. Default 2000.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create a file in the workspace, or replace its whole content. Missing folders are created. To change part of an existing file, use edit_file.',
    inputSchema: { type: 'object', properties: { path: text('File to write.'), content: text('The full content of the file.') }, required: ['path', 'content'] },
  },
  {
    name: 'edit_file',
    description: 'Replace one exact piece of text in a workspace file. old_string must match the file exactly and appear only once, unless replace_all is true.',
    inputSchema: {
      type: 'object',
      properties: {
        path: text('File to edit.'),
        old_string: text('The text to replace, exactly as it appears in the file.'),
        new_string: text('The text to put in its place.'),
        replace_all: { type: 'boolean', description: 'Replace every occurrence. Default false.' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'view_image',
    description:
      'Look at a picture in the container: a PNG, JPEG, GIF or WebP file up to 3.5 MB, such as a screenshot or a chart you have just made. The picture is shown to you, not to the room.',
    inputSchema: { type: 'object', properties: { path: text('The picture to look at. A relative path is taken from /workspace.') }, required: ['path'] },
  },
  {
    name: 'share_file',
    description:
      'Hand a file from the container to the people in the room. It appears with your reply when your turn ends: pictures are displayed, other files can be saved. Up to 10 MB a file and 10 files a turn. ' +
      'Use it for things people should see or keep that are not part of the repository, such as a screenshot, a chart or an exported document.',
    inputSchema: { type: 'object', properties: { path: text('The file to share. A relative path is taken from /workspace.') }, required: ['path'] },
  },
];

async function call(target: ToolTarget, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const str = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
  const num = (key: string) => (typeof args[key] === 'number' ? (args[key] as number) : undefined);
  switch (name) {
    case 'run_command':
      return runCommand(target, str('command'), num('timeout_seconds'));
    case 'read_file':
      return readFile(target, str('path'), num('offset'), num('limit'));
    case 'write_file':
      return writeFile(target, str('path'), str('content'));
    case 'edit_file':
      return editFile(target, str('path'), str('old_string'), str('new_string'), args.replace_all === true);
    case 'view_image':
      return viewImage(target, str('path'));
    case 'share_file':
      return shareFile(target, str('path'));
    default:
      return fail(`There is no tool called ${name}.`);
  }
}

/** Answers Model Context Protocol requests, one JSON message per line, until the input closes. */
export function serveTools(target: ToolTarget, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const send = (message: unknown) => output.write(`${JSON.stringify(message)}\n`);
  const lines = createInterface({ input, crlfDelay: Infinity });
  // A call that is still running when the input closes must get its answer out before we finish.
  const running = new Set<Promise<unknown>>();
  lines.on('line', (line) => {
    let msg: { id?: unknown; method?: string; params?: Record<string, any> };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const reply = (result: unknown) => send({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.id === undefined || msg.id === null) return; // notifications need no answer
    switch (msg.method) {
      case 'initialize':
        reply({
          protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'multiplayer-room', version: '1' },
        });
        return;
      case 'ping':
        reply({});
        return;
      case 'tools/list':
        reply({ tools: DEFINITIONS });
        return;
      case 'tools/call': {
        const work = call(target, String(msg.params?.name ?? ''), (msg.params?.arguments ?? {}) as Record<string, unknown>)
          .catch((err: Error): ToolAnswer => fail(`The tool could not run: ${err.message}`))
          .then((answer) => reply({ content: [answer.image ? { type: 'image', ...answer.image } : { type: 'text', text: answer.text }], isError: answer.failed === true }))
          .finally(() => running.delete(work));
        running.add(work);
        return;
      }
      default:
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method ${msg.method}` } });
    }
  });
  return new Promise((resolve) => lines.on('close', () => void Promise.allSettled([...running]).then(() => resolve())));
}
