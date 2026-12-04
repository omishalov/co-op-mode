#!/usr/bin/env node
// A stand-in for the claude program, used only by tests. It mimics the parts of headless mode the
// runner relies on: the probe commands, stream-json events, and reading and writing a session file
// under the projects folder. Behaviour was matched against Claude Code 2.1.336.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
const projects = process.env.FAKE_CLAUDE_PROJECTS;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === '--help') {
  const flags = ['--tools <tools...>', '--strict-mcp-config', '--system-prompt-snapshot <on|off>', '--include-partial-messages', '--disable-slash-commands'];
  if (mode !== 'old') flags.push('--safe-mode', '--mcp-config <configs...>', '--setting-sources <sources>', '--input-format <format>');
  console.log(flags.join('\n'));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = mode !== 'auth';
  const authMethod = mode === 'badkey' ? 'api_key' : loggedIn ? 'claude.ai' : 'none';
  console.log(JSON.stringify({ loggedIn, authMethod, projectsDirectory: projects }));
  process.exit(loggedIn ? 0 : 1);
}

const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const toolList = valueOf('--tools');
const webOn = toolList === 'WebSearch,WebFetch';
const listAfter = (flag) => {
  const from = args.indexOf(flag) + 1;
  const to = args.findIndex((a, i) => i >= from && a.startsWith('--'));
  return from ? args.slice(from, to < 0 ? undefined : to) : [];
};
// A workspace room: tools come from an outside server named in a config file. Safe mode would refuse that
// server, so personal settings must be kept out the other way, by loading no settings files at all.
const mcpConfig = valueOf('--mcp-config');
const roomTools = ['run_command', 'read_file', 'write_file', 'edit_file', 'view_image', 'share_file'].map((t) => `mcp__room__${t}`);
const isolated = mcpConfig
  ? !args.includes('--safe-mode') && valueOf('--setting-sources') === '' && args.includes('--strict-mcp-config')
  : args.includes('--safe-mode') && !args.includes('--setting-sources');
// Every tool the room has must be approved up front and private networks refused; with nothing on there must be no tools at all.
const expected = [...(webOn ? ['WebSearch', 'WebFetch'] : []), ...(mcpConfig ? roomTools : [])];
const toolArgsOk =
  (webOn || toolList === '') &&
  (expected.length ? listAfter('--allowedTools').join(',') === expected.join(',') : !args.includes('--allowedTools')) &&
  (webOn ? listAfter('--disallowedTools').includes('WebFetch(domain:192.168.*.*)') : !args.includes('--disallowedTools'));
if (!args.includes('-p') || !isolated || !toolArgsOk || valueOf('--output-format') !== 'stream-json') {
  console.error('fake-claude: unexpected arguments ' + JSON.stringify(args));
  process.exit(2);
}

// The room's model and effort must arrive both as flags and, for effort, as the variable that outranks the flag.
const model = valueOf('--model');
if (!model || !valueOf('--effort') || process.env.CLAUDE_CODE_EFFORT_LEVEL !== valueOf('--effort')) {
  console.error('fake-claude: model or effort was not passed correctly ' + JSON.stringify(args));
  process.exit(2);
}

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

// A message with pictures or PDFs arrives as one JSON line whose content is a list of blocks, as Claude Code
// takes it with --input-format stream-json. Anything else must be plain text.
let userContent = null;
let seen = [];
if (valueOf('--input-format') === 'stream-json') {
  const sent = JSON.parse(prompt.trim());
  if (sent.type !== 'user' || sent.message?.role !== 'user' || !Array.isArray(sent.message.content) || sent.message.content[0]?.type !== 'text') {
    console.error('fake-claude: unexpected structured input');
    process.exit(2);
  }
  userContent = sent.message.content;
  prompt = userContent[0].text;
  seen = userContent
    .filter((b) => b.type === 'image' || b.type === 'document')
    .map((b) => `${b.type} ${b.source.media_type} ${Buffer.from(b.source.data, 'base64').length} bytes`);
} else if (args.includes('--input-format') || prompt.trimStart().startsWith('{"type":"user"')) {
  console.error('fake-claude: structured input was sent without --input-format stream-json');
  process.exit(2);
}

const resumeId = valueOf('--resume');
const sessionId = resumeId ?? valueOf('--session-id');
const cwd = process.cwd();
const dir = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const file = join(dir, `${sessionId}.jsonl`);
const base = { session_id: sessionId, parent_tool_use_id: null };

if (process.env.FAKE_CLAUDE_DELAY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CLAUDE_DELAY_MS)));

if (resumeId && (mode === 'noresume' || !existsSync(file))) {
  console.error(`No conversation found with session ID: ${resumeId}`);
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: resumeId, total_cost_usd: 0, usage: {} });
  process.exit(1);
}

const previous = resumeId ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const foreign = previous.find((l) => l.cwd && l.cwd !== cwd);
if (foreign) {
  out({ type: 'result', subtype: 'success', is_error: true, result: `transcript was not localised: ${foreign.cwd}`, ...base });
  process.exit(1);
}

// Connect to the room's tool server the way Claude Code does: start the command from the config file and
// speak JSON-RPC with it, one message per line.
let server = null;
if (mcpConfig) {
  const spec = JSON.parse(readFileSync(mcpConfig, 'utf8')).mcpServers.room;
  const child = spawn(spec.command, spec.args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let buffered = '';
  let nextId = 1;
  let dead = false;
  const fail = () => {
    dead = true;
    for (const reject of waiting.values()) reject.reject(new Error('tool server exited'));
  };
  child.on('error', fail);
  child.on('exit', fail);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.resolve(msg);
      waiting.delete(msg.id);
    }
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      if (dead) return reject(new Error('tool server exited'));
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '9.9.9' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const listed = await call('tools/list', {});
    server = { call, close: () => child.stdin.end(), tools: listed.result.tools.map((t) => `mcp__room__${t.name}`) };
  } catch {
    server = null;
  }
}

out({
  type: 'system',
  subtype: 'init',
  model,
  cwd,
  tools: server?.tools ?? [],
  ...(mcpConfig ? { mcp_servers: [{ name: 'room', status: server ? 'connected' : 'failed' }] } : {}),
  ...base,
});
if (mcpConfig && !server) {
  // Claude Code carries on without the tools; the reply is then useless to a workspace room.
  out({ type: 'result', subtype: 'success', is_error: false, result: 'I have no tools.', total_cost_usd: 0, usage: {}, ...base });
  process.exit(0);
}

if (mode === 'auth' || mode === 'badkey') {
  out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Authentication error' }] }, error: 'authentication_failed', ...base });
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Authentication error', total_cost_usd: 0, usage: {}, ...base });
  process.exit(1);
}

const turn = previous.filter((l) => l.type === 'user').length + 1;

// Tests script the tool calls a turn makes with prompt lines of the form: tool:<name> <json arguments>
const toolEvents = [];
const toolNotes = [];
if (server) {
  let n = 0;
  for (const line of prompt.split('\n')) {
    const scripted = /^tool:(\w+) (.+)$/.exec(line.trim());
    if (!scripted) continue;
    const id = `toolu_room_${++n}`;
    const input = JSON.parse(scripted[2]);
    const answer = await server.call('tools/call', { name: scripted[1], arguments: input });
    const first = answer.result?.content?.[0];
    // A picture comes back as content of its own. Say what arrived, the way the text of a tool result is repeated.
    const said = first?.type === 'image' ? `image ${first.mimeType} ${Buffer.from(first.data, 'base64').length} bytes` : (first?.text ?? JSON.stringify(answer.error));
    toolEvents.push({ id, name: `mcp__room__${scripted[1]}`, input, said });
    toolNotes.push(`${scripted[1]}${answer.result?.isError ? ' failed' : ''}: ${said}`);
  }
  server.close();
}
const text = toolNotes.length || seen.length ? [`reply#${turn} to: ${prompt.split('\n')[0]}`, ...seen.map((s) => `saw ${s}`), ...toolNotes].join('\n') : `reply#${turn} to: ${prompt}`;
const previousCost = [...previous].reverse().find((l) => l.type === 'cost-state')?.totalCostUSD ?? 0;
const total = previousCost + 0.01;
const usage = { input_tokens: 10 * turn, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, output_tokens: 7 };

mkdirSync(dir, { recursive: true });
for (const entry of [
  { type: 'user', message: { role: 'user', content: userContent ?? prompt }, cwd, sessionId },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, cwd, sessionId },
  { type: 'cost-state', sessionId, totalCostUSD: total },
]) {
  appendFileSync(file, JSON.stringify(entry) + '\n');
}

const textBlock = (words, messageId) => {
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, ...base });
  const half = Math.ceil(words.length / 2);
  for (const piece of [words.slice(0, half), words.slice(half)]) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } }, ...base });
  }
  out({ type: 'assistant', message: { id: messageId, model, content: [{ type: 'text', text: words }], usage }, ...base });
};
if (webOn && /search/i.test(prompt)) {
  // A research turn: some words, a search, a page read, then the answer. Tool calls are repeated once, as Claude Code may do.
  textBlock('Let me look that up.', 'msg_1');
  const search = { type: 'tool_use', id: 'toolu_search', name: 'WebSearch', input: { query: 'tea history' } };
  const fetch = { type: 'tool_use', id: 'toolu_fetch', name: 'WebFetch', input: { url: 'https://www.example.org/tea', prompt: 'history' } };
  out({ type: 'assistant', message: { id: 'msg_1', model, content: [search], usage }, ...base });
  out({ type: 'assistant', message: { id: 'msg_1', model, content: [search], usage }, ...base });
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_search', content: 'results' }] }, ...base });
  out({ type: 'assistant', message: { id: 'msg_2', model, content: [fetch], usage }, ...base });
  out({ type: 'assistant', message: { id: 'msg_x', model, content: [{ type: 'text', text: 'subagent chatter' }] }, session_id: sessionId, parent_tool_use_id: 'toolu_fetch' });
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fetch', content: 'page' }] }, ...base });
  textBlock(text, 'msg_3');
} else if (toolEvents.length) {
  textBlock('Working on it.', 'msg_1');
  for (const call of toolEvents) {
    out({ type: 'assistant', message: { id: 'msg_1', model, content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input }], usage }, ...base });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: call.said }] }, ...base });
  }
  // A turn that never finishes, for tests that stop one part-way through.
  if (/then hang/.test(prompt)) await new Promise(() => setInterval(() => {}, 1000));
  textBlock(text, 'msg_2');
} else {
  textBlock(text, 'msg_1');
}
out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: total, usage, duration_ms: 5, ...base });
