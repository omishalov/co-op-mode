#!/usr/bin/env node
// A stand-in for the claude program, used only by tests. It mimics the parts of headless mode the
// runner relies on: the probe commands, stream-json events, and reading and writing a session file
// under the projects folder. Behaviour was matched against Claude Code 2.1.336.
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
  if (mode !== 'old') flags.push('--safe-mode');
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
// Web tools must be approved up front and private networks refused; with web off there must be no tools at all.
const webArgsOk = webOn
  ? listAfter('--allowedTools').join(',') === 'WebSearch,WebFetch' && listAfter('--disallowedTools').includes('WebFetch(domain:192.168.*.*)')
  : toolList === '' && !args.includes('--allowedTools');
if (!args.includes('-p') || !args.includes('--safe-mode') || !webArgsOk || valueOf('--output-format') !== 'stream-json') {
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

out({ type: 'system', subtype: 'init', model, cwd, tools: [], ...base });

if (mode === 'auth' || mode === 'badkey') {
  out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Authentication error' }] }, error: 'authentication_failed', ...base });
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Authentication error', total_cost_usd: 0, usage: {}, ...base });
  process.exit(1);
}

const turn = previous.filter((l) => l.type === 'user').length + 1;
const text = `reply#${turn} to: ${prompt}`;
const previousCost = [...previous].reverse().find((l) => l.type === 'cost-state')?.totalCostUSD ?? 0;
const total = previousCost + 0.01;
const usage = { input_tokens: 10 * turn, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, output_tokens: 7 };

mkdirSync(dir, { recursive: true });
for (const entry of [
  { type: 'user', message: { role: 'user', content: prompt }, cwd, sessionId },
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
} else {
  textBlock(text, 'msg_1');
}
out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: total, usage, duration_ms: 5, ...base });
