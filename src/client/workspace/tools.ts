import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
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
export const TOOLS = ['run_command', 'read_file', 'write_file', 'edit_file'] as const;
export const QUALIFIED_TOOLS = TOOLS.map((name) => `mcp__${TOOL_SERVER}__${name}`);

export interface ToolTarget {
  docker: Docker;
  container: string;
}

/** A tool's answer to Claude. Failures are answers too: Claude reads them and adjusts. */
export interface ToolAnswer {
  text: string;
  failed?: boolean;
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
          .then((answer) => reply({ content: [{ type: 'text', text: answer.text }], isError: answer.failed === true }))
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
