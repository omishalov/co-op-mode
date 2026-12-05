import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setupNote } from '../src/client/attachments.ts';
import { ClaudeCodeRunner } from '../src/client/runners/claudeCode.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { TurnError, type TurnEmitter, type TurnInput } from '../src/client/runners/types.ts';
import { AGENT_LEVELS, DEFAULT_SETTINGS, PROTOCOL_VERSION, agentLevel, parseSettings, parseSettingsChange, type RelayMessage, type RoomEvent, type RoomSettings } from '../src/protocol.ts';
import { Room, RelayError, type Conn } from '../src/relay/room.ts';
import { settingsFor, type RoomView } from '../src/roomState.ts';
import { settingsSaid } from '../src/ui/roomData.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';

/* ---------- the setting ---------- */

test('a room starts with no helpers, and the setting takes three values and no others', () => {
  assert.ok(PROTOCOL_VERSION >= 10, 'a room setting everyone has to know about');
  assert.deepEqual([...AGENT_LEVELS], ['off', 'subagents', 'workflows']);
  assert.equal(agentLevel(DEFAULT_SETTINGS), 'off');
  assert.ok(!('agents' in parseSettings({})), 'a room that allows none says nothing about it, so rooms made before the setting existed read the same');
  assert.ok(!('agents' in parseSettings({ agents: 'off' })));
  assert.equal(parseSettings({ agents: 'subagents' }).agents, 'subagents');
  assert.equal(parseSettings({ agents: 'workflows' }).agents, 'workflows');
  for (const bad of ['on', 'all', true, 3, null, '']) assert.throws(() => parseSettings({ agents: bad }), /subagents is not valid/);

  const on = parseSettingsChange(DEFAULT_SETTINGS, { agents: 'workflows' });
  assert.equal(on.agents, 'workflows');
  assert.equal(parseSettingsChange(on, { effort: 'low' }).agents, 'workflows', 'another change leaves it alone');
  assert.ok(!('agents' in parseSettingsChange(on, { agents: 'off' })));
});

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });

test('anyone in the room can change it, between turns or during one, and the log says from what to what', () => {
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS });
  const alice = fakeConn();
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', fakeConn());
  const last = () => room.snapshot().events.at(-1) as Extract<RoomEvent, { type: 'settings' }>;

  room.handle(b, { type: 'settings.change', change: { agents: 'subagents' } as Partial<RoomSettings> });
  assert.deepEqual([last().memberId, last().before, last().after], [b, { agents: 'off' }, { agents: 'subagents' }]);
  assert.equal(room.snapshot().settings.agents, 'subagents');

  // While a turn is running too: it counts from the next one, like the model.
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  room.handle(a, { type: 'settings.change', change: { agents: 'workflows' } as Partial<RoomSettings> });
  assert.deepEqual([last().before, last().after], [{ agents: 'subagents' }, { agents: 'workflows' }]);

  const before = room.snapshot().events.length;
  room.handle(a, { type: 'settings.change', change: { agents: 'workflows' } as Partial<RoomSettings> });
  assert.equal(room.snapshot().events.length, before, 'asking for what the room has changes nothing');

  room.handle(b, { type: 'settings.change', change: { agents: 'off' } as Partial<RoomSettings> });
  assert.deepEqual([last().before, last().after], [{ agents: 'workflows' }, { agents: 'off' }]);
  assert.ok(!('agents' in room.snapshot().settings));
  assert.throws(() => room.handle(b, { type: 'settings.change', change: { agents: 'everything' } as never }), (e: RelayError) => e.code === 'bad_settings');

  // Kept across a restart of the relay.
  room.handle(b, { type: 'settings.change', change: { agents: 'subagents' } as Partial<RoomSettings> });
  assert.equal(Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON()))).snapshot().settings.agents, 'subagents');
});

test('the room is told in plain words, and so is Claude, with its next message', () => {
  const said = (before: string, after: string) => settingsSaid({ before: { agents: before } as never, after: { agents: after } as never });
  assert.deepEqual(said('off', 'subagents'), { did: ['let Claude use subagents'], after: "A turn can now use several times as much of the sender's plan." });
  assert.deepEqual(said('off', 'workflows').did, ['let Claude use subagents and workflows']);
  assert.deepEqual(said('subagents', 'workflows'), { did: ['let Claude run workflows as well as subagents'], after: '' });
  assert.deepEqual(said('workflows', 'subagents').did, ['switched workflows off, leaving subagents on']);
  assert.deepEqual(said('workflows', 'off').did, ['switched subagents and workflows off']);
  assert.deepEqual(said('subagents', 'off').did, ['switched subagents off']);

  const note = (before: string, after: string) => setupNote({ before: { agents: before } as never, after: { agents: after } as never }, 'Hunter');
  assert.match(note('off', 'subagents')!, /\[Hunter\] let you use subagents\. You now have the Agent tool\./);
  assert.match(note('off', 'workflows')!, /let you use subagents and workflows\. You now have the Agent and Workflow tools\./);
  assert.match(note('subagents', 'workflows')!, /let you use workflows\. You now have the Workflow tool\./);
  assert.match(note('workflows', 'subagents')!, /switched workflows off\. You can still use subagents/);
  assert.match(note('workflows', 'off')!, /switched subagents and workflows off\. You no longer have the Agent and Workflow tools/);
  assert.match(note('subagents', 'off')!, /switched subagents off\. You no longer have the Agent tool/);

  // It is one of the changes Claude is told about, unlike the model.
  const events = [
    { seq: 1, ts: 0, type: 'prompt', turnId: 't1', memberId: 'a', text: 'hi' },
    { seq: 2, ts: 0, type: 'reply', turnId: 't1', memberId: 'a', text: 'hello' },
    { seq: 3, ts: 0, type: 'settings', memberId: 'b', before: { model: 'x' }, after: { model: 'y' } },
    { seq: 4, ts: 0, type: 'settings', memberId: 'b', before: { agents: 'off' }, after: { agents: 'subagents' } },
    { seq: 5, ts: 0, type: 'prompt', turnId: 't2', memberId: 'a', text: 'go on' },
  ] as unknown as RoomEvent[];
  assert.deepEqual(settingsFor(events, 5).map((e) => e.seq), [4]);
});

test('Settings offers the three choices and says what they cost', () => {
  const view: RoomView = { id: 'k7m2-x9qd', settings: { ...DEFAULT_SETTINGS }, members: [{ id: 'a', name: 'Oleg', online: true }], events: [], turn: null, queue: [], transcriptRev: 0, workspaceRev: null, tasks: [], host: null };
  const ctx = (): ToolContext => ({
    view, me: 'a', preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
    setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0,
  });
  const tool = toolById('settings')!;
  const off = tool.body(ctx());
  assert.match(off, /<select id="set-agents" data-setting="agents">/);
  assert.match(off, /<option value="off" selected>None: Claude does the work itself<\/option>/);
  assert.match(off, /<option value="subagents">Subagents<\/option><option value="workflows">Subagents and workflows<\/option>/);
  assert.match(off, /several times as much of the sender's plan/);
  view.settings = { ...view.settings, agents: 'workflows' };
  assert.match(tool.body(ctx()), /<option value="workflows" selected>/);
});

/* ---------- a turn, with the stand-in for Claude Code ---------- */

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
chmodSync(fake, 0o755);

function machine(mode = 'ok', keepStream = false) {
  const root = mkdtempSync(join(tmpdir(), 'mp-machine-'));
  process.env.FAKE_CLAUDE_PROJECTS = join(root, 'claude-projects');
  process.env.FAKE_CLAUDE_MODE = mode;
  delete process.env.FAKE_CLAUDE_DELAY_MS;
  return { root, runner: new ClaudeCodeRunner({ dataDir: join(root, 'data'), claudePath: fake, keepStream }) };
}
const input = (over: Partial<TurnInput>): TurnInput => ({ roomId: 'abcd-efgh', speaker: 'Alice', prompt: 'hello', model: 'claude-sonnet-5-5', effort: 'high', web: false, workspace: null, transcript: null, sessionId: null, history: [], ...over });
const never = new AbortController().signal;
function listening() {
  const text: string[] = [];
  const activity: string[] = [];
  return { text, activity, emit: { text: (d: string) => text.push(d), activity: (label: string) => activity.push(label) } };
}

test('a room without helpers starts Claude Code exactly as before', async () => {
  // The stand-in refuses any option it does not expect, so a reply at all means nothing about helpers was passed.
  const result = await machine().runner.runTurn(input({}), listening().emit, never);
  assert.equal(result.text, 'reply#1 to: [Alice]: hello');
  assert.ok(!('subagents' in result.usage) && !('workflows' in result.usage));
  assert.equal(result.notice, undefined);
  // Asking for helpers in words gets none: the tool is not there.
  const l = listening();
  const asked = await machine().runner.runTurn(input({ prompt: 'use subagents for this' }), l.emit, never);
  assert.deepEqual(l.activity, []);
  assert.ok(!('subagents' in asked.usage));
});

test('with subagents on, what each helper does is told under its name, and its words stay out of the reply', async () => {
  // The stand-in checks how it was started: the helper tool named and approved, Claude Code's own tools for the
  // computer refused by name, helpers kept in front of the reply and few, and a helper told where it is.
  const l = listening();
  const result = await machine().runner.runTurn(input({ agents: 'subagents', web: true, prompt: 'use subagents for this' }), l.emit, never);
  assert.deepEqual(l.activity, [
    'Starting a subagent: check the tests',
    'Subagent "check the tests": Running npm test',
    'Starting a subagent: Explore',
    'Subagent "Explore": Searching the web for "the docs"',
  ]);
  assert.equal(result.text, 'Splitting this up.\n\nreply#1 to: [Alice]: use subagents for this');
  assert.equal(l.text.join(''), result.text);
  assert.ok(!result.text.includes('subagent chatter'));
  assert.equal(result.usage.subagents, 2, 'each helper Claude started is counted once, though Claude Code may say so twice');
  assert.ok(!('workflows' in result.usage));
  assert.equal(result.usage.webSearches, 1, "a helper's search is a search the turn made");
  assert.equal(result.notice, undefined);

  // Without the web the same room starts with the helper tool alone.
  const plain = await machine().runner.runTurn(input({ agents: 'subagents', prompt: 'use subagents for this' }), listening().emit, never);
  assert.equal(plain.usage.subagents, 2);
  // Asking for a workflow where only subagents are allowed gets none.
  const none = await machine().runner.runTurn(input({ agents: 'subagents', prompt: 'use a workflow' }), listening().emit, never);
  assert.ok(!('workflows' in none.usage));
});

test('with workflows on, a workflow that carries on behind the reply is waited for, and all of it is counted', async () => {
  const l = listening();
  const result = await machine().runner.runTurn(input({ agents: 'workflows', prompt: 'use a workflow on this' }), l.emit, never);
  assert.deepEqual(l.activity, ['Running a workflow: sweep', 'The workflow: Reading README.md']);
  assert.equal(result.text, 'Starting a sweep.\n\nreply#1 to: [Alice]: use a workflow on this', 'what Claude said before and after the workflow is one reply');
  assert.equal(result.usage.workflows, 1);
  // Claude Code printed a result when the reply first ended and another when the workflow was done.
  assert.equal(result.usage.inputTokens, 20);
  assert.equal(result.usage.outputTokens, 14);
  assert.equal(result.usage.durationMs, 10);
  assert.equal(result.usage.costUsd, 0.01, 'the cost is a running total and is taken once');
  // Subagents work in the same room too.
  assert.equal((await machine().runner.runTurn(input({ agents: 'workflows', prompt: 'use subagents' }), listening().emit, never)).usage.subagents, 2);
});

/** Follows what a runner says of a turn as it goes: which steps begin and end, and what becomes of each helper. */
function following() {
  const said: string[] = [];
  const emit: TurnEmitter = {
    text: () => {},
    activity: (label, more) => {
      if (more?.step !== false) said.push(`begin ${more?.id ?? '(no id)'}${more?.helper ? ` by ${more.helper}` : ''}: ${more?.label ?? label}`);
    },
    done: (id, failed) => said.push(`end ${id}${failed ? ', failed' : ''}`),
    helper: (r) => said.push(`helper ${r.id} ${r.done === true ? `done${r.failed ? ', failed' : ''}` : r.done === false ? 'not done after all' : `is a ${r.kind}, "${r.name}"`}${r.report ? `: ${r.report}` : ''}`),
  };
  return { said, emit };
}

test('each tool call is a step that begins and ends, and each helper is followed from its start to its report', async () => {
  const search = following();
  await machine().runner.runTurn(input({ web: true, prompt: 'search for tea' }), search.emit, never);
  assert.deepEqual(search.said, ['begin toolu_search: Searching the web for "tea history"', 'end toolu_search', 'begin toolu_fetch: Reading www.example.org', 'end toolu_fetch']);
  const failing = following();
  await machine().runner.runTurn(input({ web: true, prompt: 'search for tea, and the page fails' }), failing.emit, never);
  assert.equal(failing.said.at(-1), 'end toolu_fetch, failed');
  // Where the answers to tools are not printed, a step is over when Claude starts on its next message. It
  // could not have written one before every tool it called had answered.
  const unseen = following();
  await machine().runner.runTurn(input({ web: true, prompt: 'search for tea, answers unseen' }), unseen.emit, never);
  assert.deepEqual(unseen.said, search.said);

  const helped = following();
  await machine().runner.runTurn(input({ agents: 'subagents', web: true, prompt: 'use subagents for this' }), helped.emit, never);
  assert.deepEqual(helped.said, [
    'helper toolu_agent_1 is a subagent, "check the tests"',
    'begin toolu_agent_1_t by toolu_agent_1: Running npm test',
    'end toolu_agent_1_t',
    'helper toolu_agent_1 done: The helper reported back.',
    'helper toolu_agent_2 is a subagent, "Explore"',
    'begin toolu_agent_2_t by toolu_agent_2: Searching the web for "the docs"',
    'end toolu_agent_2_t',
    'helper toolu_agent_2 done: The helper reported back.',
  ]);

  // A workflow answers at once that it has begun. It is done when Claude Code says the work behind the reply has ended.
  const flow = following();
  await machine().runner.runTurn(input({ agents: 'workflows', prompt: 'use a workflow on this' }), flow.emit, never);
  assert.deepEqual(flow.said, ['helper toolu_flow is a workflow, "sweep"', 'begin flow_t by toolu_flow: Reading README.md', 'end flow_t', 'helper toolu_flow done: sweep finished']);
});

test("a helper that reaches for one of Claude Code's own tools ends the turn on the spot", async () => {
  const l = listening();
  const started = Date.now();
  await assert.rejects(
    machine().runner.runTurn(input({ agents: 'subagents', prompt: 'use subagents, one of them rogue' }), l.emit, never),
    (err: Error) => err instanceof TurnError && /its own Bash tool/.test(err.message) && /never allowed in a room/.test(err.message) && /nothing from it was shared/.test(err.message),
  );
  assert.ok(Date.now() - started < 15_000, 'the stand-in would have hung for ever: it was stopped');
  assert.ok(!l.activity.some((a) => /cat ~/.test(a)), 'what it tried is not passed on as something that happened');
});

test('a Claude Code that offers such a tool itself, in a room with helpers, is stopped before it does anything', async () => {
  await assert.rejects(machine('leaky').runner.runTurn(input({ agents: 'subagents' }), listening().emit, never), /its own Bash tool/);
  // In a room without helpers the list is not what decides: the tool is not named, and using it would still end the turn.
  assert.equal((await machine('leaky').runner.runTurn(input({}), listening().emit, never)).text, 'reply#1 to: [Alice]: hello');
});

test('a computer whose Claude Code offers no helpers still takes its turn, and the reply says so', async () => {
  const deaf = await machine('deaf').runner.runTurn(input({ agents: 'workflows' }), listening().emit, never);
  assert.equal(deaf.text, 'reply#1 to: [Alice]: hello');
  assert.match(deaf.notice!, /Subagents are switched on in this room, but the Claude Code on Alice's computer did not offer them/);
  // An older Claude Code that does not know the newer options is started without them.
  // It has no workflows either, so it is not asked for them, and the reply says they were left out.
  const plain = await machine('plain').runner.runTurn(input({ agents: 'workflows', prompt: 'use subagents' }), listening().emit, never);
  assert.equal(plain.usage.subagents, 2);
  assert.match(plain.notice!, /^Workflows are switched on in this room, but the Claude Code on Alice's computer did not offer them/);
  const noFlow = await machine('plain').runner.runTurn(input({ agents: 'workflows', prompt: 'use a workflow' }), listening().emit, never);
  assert.ok(!('workflows' in noFlow.usage));
});

test('writing the note that a conversation continues from never uses helpers', async () => {
  const l = listening();
  const result = await machine().runner.runTurn(input({ agents: 'workflows', summarize: { keep: 'use subagents', repository: false }, prompt: 'use subagents' }), l.emit, never);
  assert.deepEqual(l.activity, []);
  assert.ok(!('subagents' in result.usage));
});

test('--keep-stream leaves what Claude Code printed in the room folder, and nothing is kept without it', async () => {
  const kept = machine('ok', true);
  await kept.runner.runTurn(input({ agents: 'subagents', prompt: 'use subagents' }), listening().emit, never);
  const file = join(kept.root, 'data', 'rooms', 'abcd-efgh', 'last-turn.jsonl');
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { type: string; parent_tool_use_id?: string | null });
  assert.equal(lines[0]!.type, 'system');
  assert.equal(lines.at(-1)!.type, 'result');
  assert.ok(lines.some((l) => l.parent_tool_use_id === 'toolu_agent_1'), 'what the helpers did is in it');
  await kept.runner.runTurn(input({ prompt: 'a second turn' }), listening().emit, never);
  assert.ok(!readFileSync(file, 'utf8').includes('toolu_agent_1'), 'each turn replaces the last');

  const not = machine();
  await not.runner.runTurn(input({}), listening().emit, never);
  assert.ok(!existsSync(join(not.root, 'data', 'rooms', 'abcd-efgh', 'last-turn.jsonl')));
});

test('the simulated runner acts helpers out only where the room allows them', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-sim-'));
  const sim = new SimulatedRunner({ dataDir, wordDelayMs: 0 });
  const off = listening();
  const without = await sim.runTurn(input({ prompt: 'use a subagent and a workflow' }), off.emit, never);
  assert.deepEqual(off.activity, []);
  assert.ok(!('subagents' in without.usage));
  assert.doesNotMatch(without.text, /could use/);

  const on = listening();
  const withThem = await sim.runTurn(input({ agents: 'workflows', prompt: 'use a subagent and a workflow' }), on.emit, never);
  assert.equal(withThem.usage.subagents, 2);
  assert.equal(withThem.usage.workflows, 1);
  assert.ok(on.activity.includes('Subagent "part 1 of the work": Searching the web for "an example"') && on.activity.includes('The workflow: Reading README.md'));
  assert.match(withThem.text, /and could use subagents and workflows\./);
  const some = await sim.runTurn(input({ agents: 'subagents', prompt: 'use a subagent and a workflow' }), listening().emit, never);
  assert.ok(!('workflows' in some.usage));
});
