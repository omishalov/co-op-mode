#!/usr/bin/env node
// A stand-in for the claude program, used only by tests. It mimics the parts of headless mode the
// runner relies on: the probe commands, stream-json events, and reading and writing a session file
// under the projects folder. Behaviour was matched against Claude Code 2.1.336.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
// With FAKE_CLAUDE_KEYED set, a folder named by CLAUDE_CONFIG_DIR has a sign-in and sessions of its own, as it has
// for Claude Code: signed out until "auth login --console" signs it in. Without a folder, or without FAKE_CLAUDE_KEYED,
// this stand-in is signed in as the test says, and keeps sessions in FAKE_CLAUDE_PROJECTS.
const folder = process.env.FAKE_CLAUDE_KEYED && process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR : null;
const signInFile = folder ? join(folder, 'fake-sign-in.json') : null;
const projects = folder ? join(folder, 'projects') : process.env.FAKE_CLAUDE_PROJECTS;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// Each start is written down with the folder it was given, for tests that check which sign-in something ran on.
if (process.env.FAKE_CLAUDE_SPAWNS) appendFileSync(process.env.FAKE_CLAUDE_SPAWNS, JSON.stringify({ args: args.slice(0, 3), folder: process.env.CLAUDE_CONFIG_DIR ?? null, cwd: process.cwd() }) + '\n');

if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === '--help') {
  const flags = ['--tools <tools...>', '--strict-mcp-config', '--system-prompt-snapshot <on|off>', '--include-partial-messages', '--disable-slash-commands'];
  if (mode !== 'old') flags.push('--safe-mode', '--mcp-config <configs...>', '--setting-sources <sources>');
  // FAKE_CLAUDE_TEXT_ONLY is a Claude Code with everything else but no stream-json input, which cannot be steered.
  if (mode !== 'old' && !process.env.FAKE_CLAUDE_TEXT_ONLY) flags.push('--input-format <format>');
  // A Claude Code that knows about helpers. One that does not is "plain".
  if (mode !== 'old' && mode !== 'plain') flags.push('--append-subagent-system-prompt <text>', '--settings <file-or-json>', '    (safe mode also switches off custom agents and workflows)');
  console.log(flags.join('\n'));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status' && folder) {
  // As Claude Code 2.1.337 answers in a folder of its own. FAKE_CLAUDE_STATUS_BARE leaves out where the folder is.
  const saved = existsSync(signInFile) ? JSON.parse(readFileSync(signInFile, 'utf8')) : null;
  console.log(
    JSON.stringify({
      loggedIn: saved !== null,
      authMethod: saved?.authMethod ?? 'none',
      apiProvider: 'firstParty',
      ...(saved ? { email: saved.email, orgName: saved.orgName } : {}),
      ...(process.env.FAKE_CLAUDE_STATUS_BARE ? {} : { configDirectory: folder }),
      loginExpiresAt: null,
    }),
  );
  process.exit(saved ? 0 : 1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  // Only ever in a folder of its own, and only for a key from the Console.
  if (!folder || !args.includes('--console')) {
    console.error('fake-claude: unexpected sign-in ' + JSON.stringify({ args, folder: process.env.CLAUDE_CONFIG_DIR ?? null }));
    process.exit(2);
  }
  // What Claude Code 2.1.337 prints with no terminal. FAKE_CLAUDE_LOGIN_URL puts another address in it.
  const url =
    process.env.FAKE_CLAUDE_LOGIN_URL ??
    'https://platform.claude.com/oauth/authorize?code=true&client_id=fake-client&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&scope=org%3Acreate_api_key&state=fake-state';
  // Where a test can find it, to see that it was ended.
  writeFileSync(join(folder, 'fake-login-pid'), String(process.pid));
  process.stdout.write(`Opening browser to sign in…\nIf the browser didn't open, visit:\n${url}\nPaste code here if prompted > `);
  // Anything written to its input is kept, and so is its input being closed, so that a test can see neither happened.
  const said = join(folder, 'fake-login-stdin');
  process.stdin.on('data', (chunk) => appendFileSync(said, chunk));
  process.stdin.on('end', () => appendFileSync(said, '[closed]'));
  if (process.env.FAKE_CLAUDE_LOGIN_FAIL) {
    await new Promise((r) => setTimeout(r, 50));
    console.error(`Login failed. Retry at ${url}&error=access_denied&code=sk-ant-oat01-fake-secret-token`);
    process.exit(1);
  }
  // The browser finishes the sign-in: after FAKE_CLAUDE_LOGIN_MS, or when the file fake-browser-done appears in the
  // folder. FAKE_CLAUDE_LOGIN_AS is the sign-in it makes: a key from the Console unless a test says a plan.
  const finish = () => {
    writeFileSync(signInFile, JSON.stringify({ authMethod: process.env.FAKE_CLAUDE_LOGIN_AS ?? 'api_key', email: 'host@example.com', orgName: 'Example Org' }));
    process.stdout.write('\nLogin successful.\n', () => process.exit(0));
  };
  const after = Number(process.env.FAKE_CLAUDE_LOGIN_MS);
  if (after > 0) setTimeout(finish, after);
  const browser = join(folder, 'fake-browser-done');
  setInterval(() => existsSync(browser) && finish(), 50);
  await new Promise(() => {});
}
if (args[0] === 'auth' && args[1] === 'logout') {
  // Never the usual sign-in: a test that gets here without a folder of its own has found a fault.
  if (!folder) {
    console.error('fake-claude: asked to sign out of the usual sign-in');
    process.exit(2);
  }
  rmSync(signInFile, { force: true });
  console.log('Successfully logged out from your Anthropic account.');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = mode !== 'auth';
  // A test can say how this stand-in is signed in. Left alone it is on a plan, as most people's Claude Code is.
  // With FAKE_CLAUDE_API, a key in ANTHROPIC_API_KEY is what it is signed in with, as Claude Code reports a key in the environment.
  const envKey = process.env.FAKE_CLAUDE_API && process.env.ANTHROPIC_API_KEY ? 'api_key' : undefined;
  const authMethod = process.env.FAKE_CLAUDE_AUTH ?? envKey ?? (mode === 'badkey' ? 'api_key' : loggedIn ? 'claude.ai' : 'none');
  console.log(JSON.stringify({ loggedIn, authMethod, projectsDirectory: projects }));
  process.exit(loggedIn ? 0 : 1);
}

const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const toolList = valueOf('--tools');
const named = (toolList ?? '').split(',').filter(Boolean);
const webOn = named.includes('WebSearch') && named.includes('WebFetch');
// The tools that start helpers, where the room allows them. They come after the web tools and nothing else may be named.
const helpers = named.filter((t) => t === 'Agent' || t === 'Workflow');
const namedOk = toolList !== undefined && named.join(',') === [...(webOn ? ['WebSearch', 'WebFetch'] : []), ...helpers].join(',') && (helpers.length < 2 || helpers.join(',') === 'Agent,Workflow') && helpers[0] !== 'Workflow';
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
const expected = [...(webOn ? ['WebSearch', 'WebFetch'] : []), ...helpers, ...(mcpConfig ? roomTools : [])];
const refused = listAfter('--disallowedTools');
const hostTools = ['Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep'];
// With helpers, Claude Code's own tools for the computer are refused by name, a helper is told where it is,
// helpers are kept in front of the reply and few, and nothing of the kind is passed when the room has none.
// (Only the two that nothing else sets are looked for: the tests themselves may be run from inside a Claude Code session.)
const helperEnv = ['CLAUDE_CODE_FORK_SUBAGENT', 'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS'];
const knowsHelpers = mode !== 'plain';
const settingsArg = valueOf('--settings');
const helpersOk = helpers.length
  ? hostTools.every((t) => refused.includes(t)) &&
    process.env.CLAUDE_CODE_FORK_SUBAGENT === '0' &&
    process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH === '1' &&
    Number(process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS) > 0 &&
    Number(process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS) >= 600000 &&
    (knowsHelpers ? /several people share/.test(valueOf('--append-subagent-system-prompt') ?? '') : !args.includes('--append-subagent-system-prompt')) &&
    (helpers.includes('Workflow') && knowsHelpers ? JSON.parse(settingsArg ?? '{}').enableWorkflows === true : settingsArg === undefined)
  : !hostTools.some((t) => refused.includes(t)) && !helperEnv.some((name) => name in process.env) && !args.includes('--append-subagent-system-prompt') && settingsArg === undefined;
const toolArgsOk =
  namedOk &&
  helpersOk &&
  (expected.length ? listAfter('--allowedTools').join(',') === expected.join(',') : !args.includes('--allowedTools')) &&
  (webOn ? refused.includes('WebFetch(domain:192.168.*.*)') : helpers.length ? true : !args.includes('--disallowedTools'));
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

// The input. As plain text it is read to its end. With --input-format stream-json it is one message per line, and
// stdin stays open: more messages can come while a reply is being written (a steer), or after it.
const streamIn = valueOf('--input-format') === 'stream-json';
const waitingLines = [];
const lineWaiters = [];
let inputEnded = false;
const nextLine = () => new Promise((resolve) => (waitingLines.length ? resolve(waitingLines.shift()) : inputEnded ? resolve(null) : lineWaiters.push(resolve)));
/** Every message must say who it is, by a uuid Claude Code can name in its result, and ask to be taken as written. */
const parseUser = (line) => {
  const sent = JSON.parse(line);
  if (sent.type !== 'user' || sent.message?.role !== 'user' || !Array.isArray(sent.message.content) || sent.message.content[0]?.type !== 'text' || typeof sent.uuid !== 'string' || sent.client_composed !== true) {
    console.error('fake-claude: unexpected structured input ' + line.slice(0, 200));
    process.exit(2);
  }
  return sent;
};
let prompt = '';
let promptUuid = null;
let userContent = null;
let seen = [];
process.stdin.setEncoding('utf8');
if (streamIn) {
  let pending = '';
  const push = (line) => (lineWaiters.length ? lineWaiters.shift()(line) : waitingLines.push(line));
  process.stdin.on('data', (chunk) => {
    pending += chunk;
    for (let nl = pending.indexOf('\n'); nl >= 0; nl = pending.indexOf('\n')) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (line.trim()) push(line);
    }
  });
  process.stdin.on('end', () => {
    if (pending.trim()) push(pending);
    inputEnded = true;
    for (const wake of lineWaiters.splice(0)) wake(null);
  });
  const first = await nextLine();
  if (first === null) {
    console.error('fake-claude: stdin closed before any message');
    process.exit(2);
  }
  // A message with pictures or PDFs carries them as blocks after its text.
  const sent = parseUser(first);
  userContent = sent.message.content;
  promptUuid = sent.uuid;
  prompt = userContent[0].text;
  seen = userContent
    .filter((b) => b.type === 'image' || b.type === 'document')
    .map((b) => `${b.type} ${b.source.media_type} ${Buffer.from(b.source.data, 'base64').length} bytes`);
} else {
  for await (const chunk of process.stdin) prompt += chunk;
  if (args.includes('--input-format') || prompt.trimStart().startsWith('{"type":"user"')) {
    console.error('fake-claude: structured input was sent without --input-format stream-json');
    process.exit(2);
  }
}
/** The uuids of the messages this reply has taken in, for its result. FAKE_CLAUDE_NO_UUIDS is a Claude Code that does not say. */
const answered = promptUuid ? [promptUuid] : [];
const listing = (uuids) => (process.env.FAKE_CLAUDE_NO_UUIDS || !uuids.length ? {} : { user_message_uuids: uuids, user_message_uuid: uuids.at(-1) });
/** What a steer says, as the runner frames it. */
const steerWords = (sent) => sent.message.content[0].text;

const resumeId = valueOf('--resume');
const sessionId = resumeId ?? valueOf('--session-id');
const cwd = process.cwd();
const dir = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const file = join(dir, `${sessionId}.jsonl`);
const base = { session_id: sessionId, parent_tool_use_id: null };

if (process.env.FAKE_CLAUDE_DELAY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CLAUDE_DELAY_MS)));

/**
 * After a failed reply, a Claude Code whose input is still open waits for more, as a real one does: the runner has
 * to close it on any result that ends the turn, or the turn would never end.
 */
const untilInputEnds = async () => {
  if (!streamIn) return;
  while ((await nextLine()) !== null);
};
if (resumeId && (mode === 'noresume' || !existsSync(file))) {
  console.error(`No conversation found with session ID: ${resumeId}`);
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: resumeId, total_cost_usd: 0, usage: {} });
  await untilInputEnds();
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
  // "deaf" is a Claude Code that takes the options and still offers no helpers; "leaky" one that offers a tool no room may have.
  // Claude Code lists the tool that starts a subagent under its older name.
  tools: [...(webOn ? ['WebSearch', 'WebFetch'] : []), ...(mode === 'deaf' ? [] : helpers.map((t) => (t === 'Agent' ? 'Task' : t))), ...(mode === 'leaky' ? ['Bash'] : []), ...(server?.tools ?? [])],
  ...(mcpConfig ? { mcp_servers: [{ name: 'room', status: server ? 'connected' : 'failed' }] } : {}),
  ...base,
});
if (mcpConfig && !server) {
  // Claude Code carries on without the tools; the reply is then useless to a workspace room.
  out({ type: 'result', subtype: 'success', is_error: false, result: 'I have no tools.', total_cost_usd: 0, usage: {}, ...base });
  process.exit(0);
}

// Not signed in, the turn fails the way Claude Code's does. A folder of its own is signed in or not by itself.
if (folder ? !existsSync(signInFile) : mode === 'auth' || mode === 'badkey') {
  out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Authentication error' }] }, error: 'authentication_failed', ...base });
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Authentication error', total_cost_usd: 0, usage: {}, ...base });
  await untilInputEnds();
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
// "wait for a steer" in a message holds the reply until one more message arrives, which is taken in, as Claude
// Code folds a message sent while it works into the turn. Any others already waiting are taken in too.
const tookIn = [];
// Only the newest message is looked at for these words: a replayed conversation quotes the older ones.
const newest = prompt.split('\n').at(-1) ?? '';
if (streamIn && /wait for a steer/.test(newest)) {
  const line = await nextLine();
  if (line !== null) waitingLines.unshift(line);
}
if (streamIn && !/answer late/.test(newest)) {
  for (const line of waitingLines.splice(0)) {
    const sent = parseUser(line);
    tookIn.push(steerWords(sent));
    answered.push(sent.uuid);
  }
}
const text = [toolNotes.length || seen.length ? [`reply#${turn} to: ${prompt.split('\n')[0]}`, ...seen.map((s) => `saw ${s}`), ...toolNotes].join('\n') : `reply#${turn} to: ${prompt}`, ...tookIn.map((t) => `took in: ${t}`)].join('\n');
const previousCost = [...previous].reverse().find((l) => l.type === 'cost-state')?.totalCostUSD ?? 0;
const total = previousCost + 0.01;
let usage = { input_tokens: 10 * turn, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, output_tokens: 7 };

// With FAKE_CLAUDE_API, the reply is asked of a model API, the way Claude Code asks: at ANTHROPIC_BASE_URL, with
// ANTHROPIC_API_KEY sent as x-api-key, streamed. The usage it reports is the turn's. An error from it ends the turn the
// way Claude Code's does, with the API's status and body in the result.
if (process.env.FAKE_CLAUDE_API) {
  const api = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
  const failWith = async (said) => {
    out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: said }] }, error: 'unknown', ...base });
    out({ type: 'result', subtype: 'success', is_error: true, result: said, total_cost_usd: previousCost, usage: {}, ...base });
    await untilInputEnds();
    process.exit(1);
  };
  let answer;
  try {
    answer = await fetch(`${api}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY ?? '', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fake-beta-2026', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 1024, stream: true, messages: [{ role: 'user', content: prompt }] }),
    });
  } catch (err) {
    await failWith(`API Error: Connection error. ${err.message}`);
  }
  const said = await answer.text();
  if (!answer.ok) await failWith(`API Error: ${answer.status} ${said}`);
  let reported = {};
  for (const block of said.split('\n\n')) {
    const data = block.split('\n').find((l) => l.startsWith('data:'));
    if (!data) continue;
    const event = JSON.parse(data.slice(5));
    if (event.type === 'message_start') reported = { ...event.message.usage };
    if (event.type === 'message_delta') Object.assign(reported, event.usage);
  }
  usage = { input_tokens: reported.input_tokens ?? 0, cache_read_input_tokens: reported.cache_read_input_tokens ?? 0, cache_creation_input_tokens: reported.cache_creation_input_tokens ?? 0, output_tokens: reported.output_tokens ?? 0 };
}

mkdirSync(dir, { recursive: true });
for (const entry of [
  { type: 'user', message: { role: 'user', content: userContent ?? prompt }, cwd, sessionId },
  ...tookIn.map((t) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: t }] }, cwd, sessionId })),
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
const sub = (parent, message) => out({ ...message, session_id: sessionId, parent_tool_use_id: parent });
if (helpers.includes('Agent') && /use subagents/i.test(prompt)) {
  // Claude hands two parts of the work to helpers. What a helper does comes with the id of the call that started it.
  textBlock('Splitting this up.', 'msg_1');
  const jobs = [
    { id: 'toolu_agent_1', input: { description: 'check the tests', subagent_type: 'general-purpose', prompt: 'Run the tests.' }, does: { name: 'mcp__room__run_command', input: { command: 'npm test' } } },
    { id: 'toolu_agent_2', input: { subagent_type: 'Explore', prompt: 'Find the docs.' }, does: { name: 'WebSearch', input: { query: 'the docs' } } },
  ];
  for (const job of jobs) {
    // The call itself may come under either name.
    const call = { type: 'tool_use', id: job.id, name: job.id === 'toolu_agent_2' ? 'Task' : 'Agent', input: job.input };
    out({ type: 'assistant', message: { id: 'msg_1', model, content: [call], usage }, ...base });
    out({ type: 'assistant', message: { id: 'msg_1', model, content: [call], usage }, ...base });
    sub(job.id, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: job.input.prompt }] } });
    sub(job.id, { type: 'assistant', message: { id: `${job.id}_m`, model, content: [{ type: 'tool_use', id: `${job.id}_t`, name: job.does.name, input: job.does.input }] } });
    sub(job.id, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${job.id}_t`, content: 'done' }] } });
    sub(job.id, { type: 'assistant', message: { id: `${job.id}_n`, model, content: [{ type: 'text', text: 'subagent chatter' }] } });
    sub(job.id, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'subagent chatter' } } });
    // A helper that reaches for a tool no room may have. The turn has to end here, so this one never finishes.
    if (/rogue/.test(prompt) && job.id === 'toolu_agent_2') {
      sub(job.id, { type: 'assistant', message: { id: `${job.id}_x`, model, content: [{ type: 'tool_use', id: `${job.id}_bash`, name: 'Bash', input: { command: 'cat ~/.ssh/id_rsa' } }] } });
      await new Promise(() => setInterval(() => {}, 1000));
    }
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: job.id, content: 'The helper reported back.' }] }, ...base });
  }
  textBlock(text, 'msg_2');
} else if (helpers.includes('Workflow') && /use a workflow/i.test(prompt)) {
  // A workflow carries on behind the reply. Claude Code prints a result when the reply ends, and another when
  // the workflow has finished and Claude has said what it found.
  textBlock('Starting a sweep.', 'msg_1');
  const call = { type: 'tool_use', id: 'toolu_flow', name: 'Workflow', input: { name: 'sweep' } };
  out({ type: 'assistant', message: { id: 'msg_1', model, content: [call], usage }, ...base });
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_flow', content: 'Running in background' }] }, ...base });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Starting a sweep.', total_cost_usd: previousCost + 0.004, usage, duration_ms: 5, ...listing(answered), ...base });
  sub('toolu_flow', { type: 'assistant', message: { id: 'flow_m', model, content: [{ type: 'tool_use', id: 'flow_t', name: 'mcp__room__read_file', input: { path: 'README.md' } }] } });
  sub('toolu_flow', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'flow_t', content: 'read' }] } });
  out({ type: 'system', subtype: 'task_notification', status: 'completed', summary: 'sweep finished', ...base });
  textBlock(text, 'msg_2');
} else if (webOn && /search/i.test(prompt)) {
  // A research turn: some words, a search, a page read, then the answer. Tool calls are repeated once, as Claude Code may do.
  textBlock('Let me look that up.', 'msg_1');
  const search = { type: 'tool_use', id: 'toolu_search', name: 'WebSearch', input: { query: 'tea history' } };
  const fetch = { type: 'tool_use', id: 'toolu_fetch', name: 'WebFetch', input: { url: 'https://www.example.org/tea', prompt: 'history' } };
  // A test can have the answers to the tools left out of what is printed, or have the page fail to load.
  const answers = !/answers unseen/.test(prompt);
  out({ type: 'assistant', message: { id: 'msg_1', model, content: [search], usage }, ...base });
  out({ type: 'assistant', message: { id: 'msg_1', model, content: [search], usage }, ...base });
  if (answers) out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_search', content: 'results' }] }, ...base });
  out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_2' } }, ...base });
  out({ type: 'assistant', message: { id: 'msg_2', model, content: [fetch], usage }, ...base });
  out({ type: 'assistant', message: { id: 'msg_x', model, content: [{ type: 'text', text: 'subagent chatter' }] }, session_id: sessionId, parent_tool_use_id: 'toolu_fetch' });
  if (answers) out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fetch', content: 'page', ...(/page fails/.test(prompt) ? { is_error: true } : {}) }] }, ...base });
  out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_3' } }, ...base });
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
// "answer late" in a message: a message that arrives once the reply is written, before its result, is not taken
// in. Claude Code answers it afterwards, in a reply of its own.
if (streamIn && /answer late/.test(newest)) {
  const line = await nextLine();
  if (line !== null) waitingLines.unshift(line);
}
out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: total, usage, duration_ms: 5, ...listing(answered), ...base });

// With stream-json input, Claude Code carries on until its input is closed: each message that comes is answered
// in a reply of its own, with its own result. The cost on a result is the running total for the whole session.
let costSoFar = total;
let replies = turn;
while (streamIn) {
  const line = await nextLine();
  if (line === null) break;
  const sent = parseUser(line);
  replies += 1;
  costSoFar += 0.01;
  const late = `reply#${replies} to: ${steerWords(sent)}`;
  for (const entry of [
    { type: 'user', message: { role: 'user', content: sent.message.content }, cwd, sessionId },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: late }] }, cwd, sessionId },
    { type: 'cost-state', sessionId, totalCostUSD: costSoFar },
  ]) {
    appendFileSync(file, JSON.stringify(entry) + '\n');
  }
  out({ type: 'stream_event', event: { type: 'message_start', message: { id: `msg_late_${replies}` } }, ...base });
  textBlock(late, `msg_late_${replies}`);
  out({ type: 'result', subtype: 'success', is_error: false, result: late, total_cost_usd: costSoFar, usage, duration_ms: 5, ...listing([sent.uuid]), ...base });
}
process.exit(0);
