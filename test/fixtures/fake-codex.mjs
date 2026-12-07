#!/usr/bin/env node
// A stand-in for the codex program, used only by tests and by the screenshot scripts. It answers the way Codex 0.174.0
// does where the app relies on it, as read from Codex's source at rust-v0.174.0 and seen from Codex itself against a
// stand-in for OpenAI's API: `--version`, `exec --help`, `features list`, `login status` (on its error output),
// `logout`, and `exec --json` with its events, a rollout file under $CODEX_HOME/sessions, `exec resume <id>`, pictures
// given with --image, and the usage Codex records. It never reaches the network.
//
// FAKE_CODEX_AUTH: how it is signed in when no folder of its own says: "plan" (the default), "key" or "none".
// FAKE_CODEX_KEYED: a folder named by CODEX_HOME has a sign-in of its own, in fake-auth.json, signed out until
//   "login --with-api-key" (or a test) writes it.
// FAKE_CODEX_MODE: "old" is a Codex too old for shared rooms; "noresume" cannot find any session to resume.
// FAKE_CODEX_DELAY_MS: how long a turn thinks before it answers, for tests that stop one.
// FAKE_CODEX_SPAWNS: a file each start is written down in, with its folder and whether CODEX_API_KEY was set (never its
//   value), for tests that check where something ran and what could pay for it.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE ?? 'ok';
const home = process.env.CODEX_HOME ?? null;
const keyed = process.env.FAKE_CODEX_KEYED && home ? home : null;
const authFile = keyed ? join(keyed, 'fake-auth.json') : null;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (process.env.FAKE_CODEX_SPAWNS) appendFileSync(process.env.FAKE_CODEX_SPAWNS, JSON.stringify({ args: args.slice(0, 2), home, cwd: process.cwd(), resume: args.includes('resume'), envKey: !!process.env.CODEX_API_KEY }) + '\n');

/** How this stand-in is signed in: "key", "plan" or "none". */
function signedIn() {
  if (authFile) return existsSync(authFile) ? JSON.parse(readFileSync(authFile, 'utf8')).mode : 'none';
  return process.env.FAKE_CODEX_AUTH ?? 'plan';
}

const FEATURES = [
  'apps', 'browser_use', 'browser_use_external', 'code_mode_host', 'computer_use', 'goals', 'hooks', 'image_generation', 'in_app_browser', 'memories',
  'multi_agent', 'multi_agent_v2', 'plugins', 'remote_plugin', 'shell_snapshot', 'shell_tool', 'skill_mcp_dependency_install', 'tool_suggest', 'unified_exec', 'view_image', 'workspace_dependencies',
].filter((name) => mode !== 'old' || name !== 'shell_tool');

if (args[0] === '--version') {
  console.log('codex-cli 0.174.0');
  process.exit(0);
}
if (args[0] === 'exec' && args[1] === '--help') {
  const flags = ['--json', '--skip-git-repo-check', '-s, --sandbox <SANDBOX_MODE>', '-i, --image <FILE>...', '--ephemeral', '--ignore-rules'];
  if (mode !== 'old') flags.push('--ignore-user-config');
  console.log(`Run Codex non-interactively\n\nOptions:\n${flags.map((f) => `      ${f}`).join('\n')}`);
  process.exit(0);
}
if (args[0] === 'features' && args[1] === 'list') {
  for (const name of FEATURES) console.log(`${name.padEnd(41)}stable             true`);
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  // Codex says this on its error output, and shows part of the key. The app must keep none of it.
  const now = signedIn();
  if (now === 'key') {
    console.error('API key configured - sk-proj-***FAKE9');
    console.error('Authentication is checked when you send a request.');
    process.exit(0);
  }
  if (now === 'plan') {
    console.error('Logged in using ChatGPT');
    process.exit(0);
  }
  console.error('Not logged in');
  process.exit(1);
}
if (args[0] === 'login' && args.includes('--with-api-key')) {
  // As Codex: the key only from its input, never from a terminal. A test or a script pipes one in.
  if (!authFile) {
    console.error('fake-codex: signing in without a folder of its own');
    process.exit(2);
  }
  let key = '';
  for await (const chunk of process.stdin) key += chunk;
  if (!key.trim()) {
    console.error('No API key provided via stdin.');
    process.exit(1);
  }
  mkdirSync(keyed, { recursive: true });
  writeFileSync(authFile, JSON.stringify({ mode: 'key' }));
  console.error('Reading API key from stdin...');
  console.error('API key saved. Authentication is checked when you send a request.');
  process.exit(0);
}
if (args[0] === 'logout') {
  // Never the usual sign-in: a test that gets here without a folder of its own has found a fault.
  if (!authFile) {
    console.error('fake-codex: asked to sign out of the usual sign-in');
    process.exit(2);
  }
  rmSync(authFile, { force: true });
  console.error('Successfully logged out');
  process.exit(0);
}
if (args[0] !== 'exec') {
  console.error('fake-codex: unexpected command ' + JSON.stringify(args));
  process.exit(2);
}

/* ---------- codex exec ---------- */

const configs = [];
const disabled = [];
const images = [];
let model = null;
let sandbox = null;
let resumeId = null;
const positional = [];
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (a === '-c' || a === '--config') configs.push(args[++i]);
  else if (a === '--disable') disabled.push(args[++i]);
  else if (a === '-m' || a === '--model') model = args[++i];
  else if (a === '-s' || a === '--sandbox') sandbox = args[++i];
  else if (a.startsWith('--image=')) images.push(a.slice('--image='.length));
  else if (a === '-i' || a === '--image') images.push(args[++i]);
  else if (a === 'resume') resumeId = args[++i];
  else if (a.startsWith('-') && a !== '-') positional.push(a);
  else positional.push(a);
}
const config = Object.fromEntries(configs.map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
for (const name of disabled) {
  if (!FEATURES.includes(name)) {
    console.error(`Error: Unknown feature flag: ${name}`);
    process.exit(1);
  }
}
// What the app must always say, for a room where nothing reaches the computer or the person's own setup.
const flags = ['--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules'];
const wantedConfig = {
  approval_policy: '"never"',
  include_environment_context: 'false',
  'skills.include_instructions': 'false',
  'skills.bundled.enabled': 'false',
  'agents.enabled': 'false',
};
const wrong = [
  ...flags.filter((f) => !args.includes(f)),
  ...Object.entries(wantedConfig).filter(([k, v]) => config[k] !== v).map(([k]) => k),
  ...['shell_tool', 'unified_exec', 'view_image', 'apps', 'hooks', 'memories', 'plugins', 'computer_use'].filter((f) => !disabled.includes(f)).map((f) => `--disable ${f}`),
  ...(sandbox === 'read-only' ? [] : ['--sandbox read-only']),
  ...(config.web_search === '"live"' || config.web_search === '"disabled"' ? [] : ['web_search']),
  ...(/^"(low|medium|high|xhigh|max)"$/.test(config.model_reasoning_effort ?? '') ? [] : ['model_reasoning_effort']),
  ...(/^".*several people take turns.*"$/is.test(config.developer_instructions ?? '') ? [] : ['developer_instructions']),
  ...(model ? [] : ['--model']),
  ...(positional.at(-1) === '-' ? [] : ['the message on stdin']),
  ...(process.env.CODEX_SQLITE_HOME && existsSync(process.env.CODEX_SQLITE_HOME) ? [] : ['CODEX_SQLITE_HOME']),
];
if (wrong.length) {
  console.error('fake-codex: unexpected arguments: ' + wrong.join(', ') + ' ' + JSON.stringify(args));
  process.exit(2);
}
const webOn = config.web_search === '"live"';

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
// A "$name" or "@name" in the message would load a skill or a plugin installed on this computer. The app breaks them up.
if (/\$[A-Za-z0-9_:-]/.test(prompt) || /(^|[\s[(])@[A-Za-z0-9_]/.test(prompt)) {
  console.error('fake-codex: a mention reached Codex: ' + JSON.stringify(prompt.match(/[$@][A-Za-z0-9_:-]+/)?.[0]));
  process.exit(2);
}

const codexHome = home ?? join(process.env.HOME ?? '/', '.codex');
const sessions = join(codexHome, 'sessions');
function rollouts(dir, id, found = []) {
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) rollouts(path, id, found);
    else if (name.startsWith('rollout-') && name.includes(id) && name.endsWith('.jsonl')) found.push(path);
  }
  return found;
}

let file;
let id;
let previous = [];
if (resumeId) {
  const found = mode === 'noresume' ? [] : rollouts(sessions, resumeId);
  if (!found.length) {
    console.error(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${resumeId} (code -32600)\n\nStack backtrace:\n   0: <unknown>`);
    process.exit(1);
  }
  file = found.sort().at(-1);
  id = resumeId;
  previous = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // The session must have been made this computer's own: its working folder is this one.
  const meta = previous.find((l) => l.type === 'session_meta');
  if (meta?.payload?.cwd !== process.cwd()) {
    console.error(`Error: thread/resume: the session was not made local: its folder is ${meta?.payload?.cwd}`);
    process.exit(1);
  }
} else {
  id = randomUUID();
  const now = new Date();
  const two = (v) => String(v).padStart(2, '0');
  const dir = join(sessions, String(now.getUTCFullYear()), two(now.getUTCMonth() + 1), two(now.getUTCDate()));
  mkdirSync(dir, { recursive: true });
  file = join(dir, `rollout-${now.toISOString().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
}
const plan = signedIn() === 'plan';
const write = (entry) => appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n');
const cwd = process.cwd();
if (!resumeId) {
  write({ type: 'session_meta', payload: { account_scoped: true, ...(plan ? { creator_user_id: 'user-fake-person', creator_account_id: 'acct-fake-plan' } : {}), session_id: id, id, timestamp: new Date().toISOString(), cwd, runtime_workspace_roots: [cwd], originator: 'codex_exec', cli_version: '0.174.0', source: 'exec', model_provider: 'openai', base_instructions: { text: 'You are Codex.' }, history_mode: 'paginated' } });
}
write({ type: 'turn_context', payload: { cwd, model, effort: JSON.parse(config.model_reasoning_effort), approval_policy: 'never' } });
out({ type: 'thread.started', thread_id: id });
out({ type: 'turn.started' });

const turn = previous.filter((l) => l.type === 'response_item' && l.payload?.type === 'message' && l.payload.role === 'user' && !String(l.payload.content?.[0]?.text ?? '').startsWith('# AGENTS.md')).length + 1;
const status = signedIn();
if (status !== 'key' && status !== 'plan') {
  const said = 'unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-***FAKE9., url: https://api.openai.com/v1/responses';
  out({ type: 'error', message: said });
  out({ type: 'turn.failed', error: { message: said } });
  process.exit(1);
}

// The person's own AGENTS.md, which Codex reads from CODEX_HOME whatever it is told: as a message, and in the
// world_state record Codex 0.174.0 writes beside it (core/src/context/world_state/agents_md.rs).
const agents = join(codexHome, 'AGENTS.md');
if (existsSync(agents) && !previous.length) {
  write({ type: 'world_state', payload: { full: true, state: { agents_md: { text: readFileSync(agents, 'utf8') }, environments: null } } });
  write({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions\n\n<INSTRUCTIONS>\n${readFileSync(agents, 'utf8')}\n</INSTRUCTIONS>` }] } });
}
const seen = [];
const content = [];
images.forEach((path, i) => {
  const bytes = readFileSync(path);
  seen.push(`saw image ${i + 1} ${bytes.length} bytes`);
  content.push({ type: 'input_text', text: `<image name=[Image #${i + 1}] path="${path}">` }, { type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` }, { type: 'input_text', text: '</image>' });
});
content.push({ type: 'input_text', text: prompt });
write({ type: 'response_item', payload: { type: 'message', role: 'user', content } });

if (process.env.FAKE_CODEX_DELAY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CODEX_DELAY_MS)));

const newest = prompt.split('\n').at(-1) ?? '';
const replies = [];
let requests = 0;
const usageFor = () => {
  requests += 1;
  return { input_tokens: 1000 * turn + requests, cached_input_tokens: 200, cache_write_input_tokens: 50, output_tokens: 30, reasoning_output_tokens: 10, total_tokens: 1030 * turn + requests };
};
const records = [];
// FAKE_CODEX_STEP_MS: how long each search takes, so that a turn can be seen with its steps under way.
const step = () => new Promise((r) => setTimeout(r, Number(process.env.FAKE_CODEX_STEP_MS ?? 0)));
if (webOn && /search/i.test(newest)) {
  out({ type: 'item.started', item: { id: 'item_0', type: 'web_search', id: 'ws_1', query: '', action: { type: 'other' } } });
  await step();
  out({ type: 'item.completed', item: { id: 'item_0', type: 'web_search', id: 'ws_1', query: 'tea history', action: { type: 'search', query: 'tea history' } } });
  out({ type: 'item.started', item: { id: 'item_1', type: 'web_search', id: 'ws_2', query: '', action: { type: 'other' } } });
  await step();
  out({ type: 'item.completed', item: { id: 'item_1', type: 'web_search', id: 'ws_2', query: '', action: { type: 'open_page', url: 'https://www.example.org/tea' } } });
  replies.push('Let me look that up.');
  records.push(usageFor());
}
out({ type: 'item.completed', item: { id: 'item_r', type: 'reasoning', text: '**Thinking it over**' } });
const text = [`reply#${turn} to: ${prompt.split('\n')[0]}`, ...seen].join('\n');
replies.push(text);
records.push(usageFor());
for (const [i, reply] of replies.entries()) out({ type: 'item.completed', item: { id: `item_m${i}`, type: 'agent_message', text: reply } });
write({ type: 'response_item', payload: { type: 'reasoning', id: `rs_${turn}`, summary: [{ type: 'summary_text', text: '**Thinking it over**' }], encrypted_content: Buffer.from('encrypted reasoning, never touched').toString('base64') } });
write({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: replies.map((r) => ({ type: 'output_text', text: r })) } });

// The running total of the thread, from the last count the rollout had, as Codex seeds it on resume.
const before = [...previous].reverse().find((l) => l.type === 'event_msg' && l.payload?.type === 'token_count')?.payload?.info?.total_token_usage ?? { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
const total = { ...before };
for (const usage of records) {
  for (const key of Object.keys(total)) total[key] += usage[key] ?? 0;
  write({ type: 'token_usage_record', payload: { thread_id: id, model, usage } });
  write({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { ...total }, last_token_usage: usage },
      // A plan's limits and credits, which the app takes out before the session is shared.
      rate_limits: plan ? { limit_id: 'codex', primary: { used_percent: 12.5, window_minutes: 300 }, secondary: { used_percent: 3, window_minutes: 10080 }, credits: { balance: '41.20' }, plan_type: 'plus' } : { limit_id: 'codex', primary: null },
    },
  });
}
write({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: text } });
const { total_tokens: _t, ...summed } = total;
out({ type: 'turn.completed', usage: summed });
process.exit(0);
