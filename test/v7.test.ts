import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHAT_GIVEN, FileCache, composePrompt } from '../src/client/attachments.ts';
import { ClaudeCodeRunner } from '../src/client/runners/claudeCode.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { TurnInput, TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { LIMITS, type RelayMessage, type RoomEvent, type Task, type TurnUsage } from '../src/protocol.ts';
import { RelayError, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { chatFor, chatGiven, freshStart, viewFromSnapshot } from '../src/roomState.ts';
import { describeTaskChanges, parseTaskChanges, renderTasks } from '../src/tasks.ts';
import { renderMarkdown, taskBlocks } from '../src/ui/markdown.ts';

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };
const lastOf = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => [...conn.sent].reverse().find((m) => m.type === type) as Extract<RelayMessage, { type: T }> | undefined;

function setup() {
  const room = new Room('test-room');
  const alice = fakeConn();
  const bob = fakeConn();
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', bob);
  /** Takes a whole turn for someone: asks, is granted, and commits a reply. */
  const turn = (memberId: string, conn: FakeConn, text: string, more: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => {
    room.handle(memberId, { type: 'turn.request', requestId: `r-${text}`, text, ...request });
    const grant = lastOf(conn, 'turn.granted')!;
    room.handle(memberId, { type: 'turn.commit', turnId: grant.turnId, text: `reply to ${text}`, transcript: `T(${text})`, sessionId: 's1', usage, model: null, mode: 'simulated', ...more });
    return grant;
  };
  return { room, alice, bob, a, b, turn };
}
const codeOf = (fn: () => void) => {
  try {
    fn();
  } catch (err) {
    return err instanceof RelayError ? err.code : String(err);
  }
  return null;
};

/* ---------- room chat ---------- */

test('chat goes to everyone in the room and never takes a turn', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'a long job' });
  // Bob can talk while Alice's turn is running, and so can Alice.
  room.handle(b, { type: 'chat.send', text: '  should units cost gold?  ' });
  room.handle(a, { type: 'chat.send', text: 'yes' });
  const said = room.snapshot().events.filter((e) => e.type === 'chat');
  assert.deepEqual(said.map((e) => [e.type === 'chat' && e.memberId, e.type === 'chat' && e.text]), [[b, 'should units cost gold?'], [a, 'yes']]);
  assert.equal(lastOf(alice, 'event')!.event.type, 'chat');
  assert.equal(lastOf(bob, 'event')!.event.type, 'chat');
  assert.equal(room.snapshot().turn?.memberId, a, 'the turn that was running is still running');
  assert.equal(room.snapshot().queue.length, 0);

  assert.equal(codeOf(() => room.handle(b, { type: 'chat.send', text: '   ' })), 'chat_empty');
  assert.equal(codeOf(() => room.handle(b, { type: 'chat.send', text: 'x'.repeat(LIMITS.chatChars + 1) })), 'chat_too_long');
  assert.equal(room.snapshot().events.filter((e) => e.type === 'chat').length, 2);
});

let seq = 0;
const ev = (event: Record<string, unknown>): RoomEvent => ({ seq: ++seq, ts: seq, ...event }) as RoomEvent;

test('Claude is given the chat since the last message it answered, and failed turns do not count', () => {
  seq = 0;
  const events = [
    ev({ type: 'chat', memberId: 'a', text: 'one' }), // 1
    ev({ type: 'prompt', turnId: 't1', memberId: 'a', text: 'first' }), // 2
    ev({ type: 'chat', memberId: 'b', text: 'two, said while Claude was replying' }), // 3
    ev({ type: 'reply', turnId: 't1', memberId: 'a', text: 'ok' }), // 4
    ev({ type: 'chat', memberId: 'b', text: 'three' }), // 5
    ev({ type: 'prompt', turnId: 't2', memberId: 'b', text: 'second' }), // 6
    ev({ type: 'turn_failed', turnId: 't2', memberId: 'b', reason: 'x' }), // 7
    ev({ type: 'chat', memberId: 'a', text: 'four' }), // 8
    ev({ type: 'prompt', turnId: 't3', memberId: 'a', text: 'third' }), // 9
  ];
  const texts = (promptSeq: number) => chatFor(events, promptSeq).map((c) => c.text);
  assert.deepEqual(texts(2), ['one']);
  assert.deepEqual(texts(6), ['two, said while Claude was replying', 'three'], 'what was said during a reply goes with the next message');
  assert.deepEqual(texts(9), ['two, said while Claude was replying', 'three', 'four'], 'a turn that failed left nothing with Claude, so its chat is given again');

  // The line in the chat pane: everything before the newest message Claude has, or is being given.
  assert.equal(chatGiven({ events: events.slice(0, 1), turn: null }), 0);
  assert.equal(chatGiven({ events: events.slice(0, 2), turn: { turnId: 't1', memberId: 'a', startedAt: 0, partial: '', activity: null } }), 2, 'a turn in progress has been given it');
  assert.equal(chatGiven({ events: events.slice(0, 8), turn: null }), 2, 'after a failed turn the line is back where it was');
  assert.equal(chatGiven({ events, turn: { turnId: 't3', memberId: 'a', startedAt: 0, partial: '', activity: null } }), 9);
});

test('chat and the task list are put in front of Claude ahead of the message, within limits', () => {
  const chat = [
    { speaker: 'Hunter', text: 'should units cost gold?' },
    { speaker: 'Dana', text: 'yes, 3 each' },
  ];
  const tasks = [
    { id: '1', text: 'Shop phase', done: true, by: 'Oleg' },
    { id: '2', text: 'Balance the slime', done: false, by: 'Dana' },
  ];
  assert.equal(
    composePrompt('Hunter', 'make the shop cost gold', [], false, { chat, tasks }).text,
    '<room-tasks>\n2. [ ] Balance the slime (added by Dana)\n1. [x] Shop phase (added by Oleg)\n</room-tasks>\n\n' +
      '<room-chat>\n[Hunter]: should units cost gold?\n[Dana]: yes, 3 each\n</room-chat>\n\n[Hunter]: make the shop cost gold',
  );
  assert.equal(composePrompt('Hunter', 'hello', [], false, {}).text, '[Hunter]: hello', 'with neither, the message is as it always was');
  assert.equal(composePrompt('Hunter', 'hello', [], false, { chat: [], tasks: [] }).text, '[Hunter]: hello');

  const lots = Array.from({ length: CHAT_GIVEN.messages + 40 }, (_, i) => ({ speaker: 'Dana', text: `message ${i}` }));
  const many = composePrompt('Hunter', 'hello', [], false, { chat: lots }).text;
  assert.match(many, /^<room-chat>\n\(40 earlier chat messages were left out\)\n\[Dana\]: message 40\n/);
  assert.match(many, new RegExp(`\\[Dana\\]: message ${lots.length - 1}\\n</room-chat>`), 'the newest chat is what is kept');
  const long = composePrompt('Hunter', 'hello', [], false, { chat: Array.from({ length: 10 }, (_, i) => ({ speaker: 'Dana', text: `${i}${'x'.repeat(5000)}` })) }).text;
  assert.ok(long.length < CHAT_GIVEN.chars + 500);
  assert.match(long, /earlier chat messages were left out/);
});

/* ---------- the task list ---------- */

test('people keep a shared task list, and everyone is told when it changes', () => {
  const { room, alice, bob, a, b } = setup();
  room.handle(a, { type: 'task', change: { op: 'add', text: '  Balance   the slime ' } });
  room.handle(b, { type: 'task', change: { op: 'add', text: 'Shop phase' } });
  room.handle(b, { type: 'task', change: { op: 'done', id: '1' } });
  room.handle(a, { type: 'task', change: { op: 'edit', id: '2', text: 'Shop phase, with gold' } });
  const list = (tasks: Task[]) => tasks.map((t) => [t.id, t.text, t.done, t.by]);
  assert.deepEqual(list(room.snapshot().tasks), [['1', 'Balance the slime', true, a], ['2', 'Shop phase, with gold', false, b]]);
  assert.deepEqual(list(lastOf(alice, 'tasks')!.tasks), list(room.snapshot().tasks));
  assert.deepEqual(list(lastOf(bob, 'tasks')!.tasks), list(room.snapshot().tasks));

  room.handle(a, { type: 'task', change: { op: 'reopen', id: '1' } });
  room.handle(a, { type: 'task', change: { op: 'remove', id: '2' } });
  room.handle(a, { type: 'task', change: { op: 'add', text: 'Third' } });
  assert.deepEqual(list(room.snapshot().tasks), [['1', 'Balance the slime', false, a], ['3', 'Third', false, a]], 'a number is never used twice');

  for (const change of [{ op: 'done', id: '99' }, { op: 'add', text: '   ' }, { op: 'edit', id: '1', text: '' }, { op: 'nonsense' }, null]) {
    assert.equal(codeOf(() => room.handle(a, { type: 'task', change: change as never })), 'bad_task', JSON.stringify(change));
  }
  assert.equal(room.snapshot().tasks.length, 2);

  // The list is part of what a room keeps across a relay restart, numbering included.
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  const carol = fakeConn();
  const c = restored.join('key-carol', 'Carol', carol);
  assert.deepEqual(list(lastOf(carol, 'welcome')!.room.tasks), list(room.snapshot().tasks));
  restored.handle(c, { type: 'task', change: { op: 'add', text: 'Fourth' } });
  assert.equal(restored.snapshot().tasks.at(-1)!.id, '4');
});

test("Claude's changes to the list arrive with its reply, and one that does not fit is skipped", () => {
  const { room, alice, a, b, turn } = setup();
  room.handle(b, { type: 'task', change: { op: 'add', text: 'Shop phase' } });
  turn(a, alice, 'build the shop', { tasks: [{ op: 'done', id: '1' }, { op: 'done', id: '42' }, { op: 'add', text: 'Make units cost gold' }, 'junk'] });
  assert.deepEqual(
    room.snapshot().tasks.map((t) => [t.id, t.text, t.done, t.by, t.byClaude ?? false]),
    [['1', 'Shop phase', true, b, false], ['2', 'Make units cost gold', false, a, true]],
  );
  assert.equal(room.snapshot().events.at(-1)!.type, 'reply', 'the reply stands whatever became of the list');

  for (let i = 0; i < LIMITS.tasks + 5; i++) {
    try {
      room.handle(a, { type: 'task', change: { op: 'add', text: `task ${i}` } });
    } catch {
      // Past the limit, adding is refused.
    }
  }
  assert.equal(room.snapshot().tasks.length, LIMITS.tasks);
});

test('Claude writes its changes as a "tasks" block, which the room sees as a line, not as code', () => {
  const reply = 'The shop is in.\n\n```tasks\nadd: Make units cost gold\n- done: #1\nreopen: 2\nedit: 3: Balance the slime and the knight\nremove: 4\ndone: soon\nsomething else\n```\n\nAnything more?';
  const changes = taskBlocks(reply).flatMap(parseTaskChanges);
  assert.deepEqual(changes, [
    { op: 'add', text: 'Make units cost gold' },
    { op: 'done', id: '1' },
    { op: 'reopen', id: '2' },
    { op: 'edit', id: '3', text: 'Balance the slime and the knight' },
    { op: 'remove', id: '4' },
  ]);
  assert.equal(describeTaskChanges(changes), 'added 1, finished 1, reopened 1, reworded 1, removed 1');
  assert.equal(describeTaskChanges([]), '');
  const html = renderMarkdown(reply, { tasks: (text) => `<p class="task-note">${describeTaskChanges(parseTaskChanges(text))}</p>` });
  assert.equal(html, '<p>The shop is in.</p><p class="task-note">added 1, finished 1, reopened 1, reworded 1, removed 1</p><p>Anything more?</p>');
  assert.match(renderMarkdown(reply), /<pre><code>add: Make units cost gold/, 'without the hook it is an ordinary code block');
  assert.deepEqual(taskBlocks('```js\nadd: not a task\n```'), []);
  assert.equal(renderTasks([{ id: '2', text: 'b', done: true, by: 'Dana' }, { id: '5', text: 'a', done: false, by: 'Claude' }]), '5. [ ] a (added by Claude)\n2. [x] b (added by Dana)');
});

/* ---------- starting afresh ---------- */

test('a fresh start drops the session and keeps the note, and the next turn begins a new session', () => {
  const { room, alice, bob, a, b, turn } = setup();
  turn(a, alice, 'one');
  turn(b, bob, 'two', { transcript: 'T(one)T(two)' });
  assert.equal(room.snapshot().sessionId, 's1');
  assert.equal(room.toJSON().transcript, 'T(one)T(two)');

  // The request needs no text of its own. Its reply is the note; whatever session came with it is not kept.
  room.handle(a, { type: 'turn.request', requestId: 'fresh', text: '', fresh: 'summary' });
  const grant = lastOf(alice, 'turn.granted')!;
  assert.equal(grant.sessionId, 's1', 'the turn that writes the note still reads the old session');
  const asked = room.snapshot().events.at(-1)!;
  assert.deepEqual([asked.type, asked.type === 'prompt' && asked.fresh], ['prompt', 'summary']);
  room.handle(a, { type: 'turn.commit', turnId: grant.turnId, text: 'Where things stand: the shop works.', transcript: 'ignored', sessionId: 's1', usage, model: 'm', mode: 'native' });
  const note = room.snapshot().events.at(-1)!;
  assert.deepEqual([note.type, note.type === 'reply' && note.fresh, note.type === 'reply' && note.text], ['reply', true, 'Where things stand: the shop works.']);
  assert.equal(room.toJSON().transcript, null);
  assert.equal(room.snapshot().sessionId, null);
  assert.equal(room.snapshot().transcriptRev, 3);
  assert.deepEqual(freshStart(room.snapshot().events), { seq: note.seq, note: 'Where things stand: the shop works.' });

  // Someone holding the old session is sent nothing of it, however little they say they are missing.
  room.handle(b, { type: 'transcript.get', have: { rev: 2, length: 12 } });
  assert.deepEqual(lastOf(bob, 'transcript'), { type: 'transcript', rev: 3, sessionId: null, content: null });

  const next = turn(b, bob, 'three', { transcript: 'T(three)', sessionId: 's2' });
  assert.deepEqual([next.sessionId, next.transcriptRev], [null, 3]);
  assert.equal(room.toJSON().transcript, 'T(three)');
  assert.equal(room.snapshot().sessionId, 's2');
  assert.equal(freshStart(room.snapshot().events)!.seq, note.seq, 'later replies do not move where the conversation started afresh');

  // A message with nothing in it is still refused unless it asks for a fresh start, and only the two kinds exist.
  assert.equal(codeOf(() => room.handle(a, { type: 'turn.request', requestId: 'x', text: '' })), 'empty');
  assert.equal(codeOf(() => room.handle(a, { type: 'turn.request', requestId: 'y', text: '', fresh: 'everything' as never })), 'empty');
  assert.equal(freshStart([]), null);
});

/* ---------- through real seats ---------- */

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
chmodSync(fake, 0o755);

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A runner that passes everything on, and keeps what it was asked. */
function watched(inner: TurnRunner): TurnRunner & { asked: TurnInput[] } {
  const asked: TurnInput[] = [];
  return { asked, info: () => inner.info(), runTurn: (input, emit, signal) => (asked.push(input), inner.runTurn(input, emit, signal)) };
}

async function twoSeats(t: { after(fn: () => unknown): void }) {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const make = (name: string, target: { create: true } | { join: string }) => {
    const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
    const messages: SessionMessage[] = [];
    const runner = watched(new SimulatedRunner({ dataDir, wordDelayMs: 1 }));
    const session = new RoomSession({ files: new FileCache(dataDir), relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m) });
    return { session, messages, runner };
  };
  const alice = make('Alice', { create: true });
  const room = await alice.session.start();
  const bob = make('Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });
  await until(() => alice.session.view!.members.length === 2, 'Alice to see Bob');
  const replies = (s: typeof alice) => s.session.view!.events.filter((e) => e.type === 'reply') as Extract<RoomEvent, { type: 'reply' }>[];
  return { relay, room, alice, bob, replies };
}

test('what people say in chat reaches the others at once, and Claude with the next message', async (t) => {
  const { alice, bob, replies } = await twoSeats(t);
  alice.session.sendChat('should units cost gold?');
  bob.session.sendChat('yes, 3 each');
  await until(() => alice.session.view!.events.filter((e) => e.type === 'chat').length === 2 && bob.session.view!.events.filter((e) => e.type === 'chat').length === 2, 'the chat to reach both');
  assert.equal(replies(alice).length, 0, 'nobody took a turn');
  assert.equal(alice.runner.asked.length + bob.runner.asked.length, 0, 'and no runner was called');

  bob.session.sendPrompt('make the shop cost gold, the way we said');
  await until(() => replies(alice).length === 1, "Bob's reply");
  assert.deepEqual(bob.runner.asked[0]!.chat, [{ speaker: 'Alice', text: 'should units cost gold?' }, { speaker: 'Bob', text: 'yes, 3 each' }]);
  assert.match(replies(alice)[0]!.text, /It came with 2 chat messages, the last from Bob\./);

  // Chat that Claude has been given is not given twice.
  alice.session.sendChat('thanks');
  await until(() => bob.session.view!.events.filter((e) => e.type === 'chat').length === 3, 'the third chat message');
  alice.session.sendPrompt('and now?');
  await until(() => replies(bob).length === 2, "Alice's reply");
  assert.deepEqual(alice.runner.asked[0]!.chat, [{ speaker: 'Alice', text: 'thanks' }]);

  // A chat message the relay refuses does not disturb a message to Claude that is waiting.
  bob.session.sendPrompt('a waiting message');
  bob.session.sendChat('x'.repeat(LIMITS.chatChars + 1));
  await until(() => bob.messages.some((m) => m.type === 'local.error' && /too long for the chat/.test(m.message)), 'the chat refusal');
  await until(() => replies(alice).length === 3, 'the waiting message to be answered all the same');
  assert.ok(!bob.messages.some((m) => m.type === 'local.dropped'));
});

test('the task list is shared, shown to Claude, and changed by it', async (t) => {
  const { alice, bob, replies } = await twoSeats(t);
  alice.session.changeTask({ op: 'add', text: 'Shop phase' });
  await until(() => bob.session.view!.tasks.length === 1, 'the task to reach Bob');
  assert.deepEqual(bob.session.view!.tasks.map((x) => [x.id, x.text, x.done]), [['1', 'Shop phase', false]]);

  // The stand-in for Claude adds a task and finishes the first open one when a message mentions tasks.
  bob.session.sendPrompt('build it and update the task list');
  await until(() => replies(alice).length === 1, "Bob's reply");
  assert.deepEqual(bob.runner.asked[0]!.tasks, [{ id: '1', text: 'Shop phase', done: false, by: 'Alice' }]);
  await until(() => alice.session.view!.tasks.length === 2, "Claude's changes");
  assert.deepEqual(
    alice.session.view!.tasks.map((x) => [x.id, x.text, x.done, x.byClaude ?? false]),
    [['1', 'Shop phase', true, false], ['2', 'Follow up on "build it and update the task list"', false, true]],
  );
  assert.equal(alice.session.view!.tasks[1]!.by, bob.session.memberId, 'a task Claude added is put down to the turn it was added in');

  bob.session.changeTask({ op: 'done', id: '77' });
  await until(() => bob.messages.some((m) => m.type === 'local.error' && /task list could not be changed/.test(m.message)), 'the refusal');
});

test('a conversation started afresh continues from the note, on a new session, for everyone', async (t) => {
  const { relay, room, alice, bob, replies } = await twoSeats(t);
  alice.session.sendPrompt('one');
  await until(() => replies(bob).length === 1, 'the first reply');
  bob.session.sendPrompt('two');
  await until(() => replies(alice).length === 2, 'the second reply');
  const before = relay.rooms.get(room.id)!.snapshot().sessionId;

  alice.session.startFresh('summary', 'the shop design');
  await until(() => replies(bob).length === 3, 'the note');
  const note = replies(bob)[2]!;
  assert.equal(note.fresh, true);
  assert.match(note.text, /Simulated note for starting afresh, asked for by Alice\. The conversation had 2 turns before this.* Asked to keep: the shop design/);
  assert.deepEqual(alice.runner.asked.at(-1)!.summarize, { keep: 'the shop design', repository: false });
  assert.equal(relay.rooms.get(room.id)!.toJSON().transcript, null);
  assert.ok(alice.messages.some((m) => m.type === 'local.pending' && m.fresh), 'the page is told this was not something typed to Claude');

  // Bob, who still has the old session on his computer, begins a new one that is handed the note.
  bob.session.sendPrompt('three');
  await until(() => replies(alice).length === 4, 'the first reply after');
  const asked = bob.runner.asked.at(-1)!;
  assert.deepEqual([asked.transcript, asked.sessionId, asked.history, asked.carried], [null, null, [], note.text]);
  assert.match(replies(alice)[3]!.text, /This is turn 1 in the room.*continues from a note of \d+ characters/);
  const after = relay.rooms.get(room.id)!.snapshot().sessionId;
  assert.ok(after && after !== before, 'the room has moved to a new session');

  // From then on the new session is resumed like any other, and holds the note itself.
  alice.session.sendPrompt('four');
  await until(() => replies(bob).length === 5, 'the second reply after');
  const resumed = alice.runner.asked.at(-1)!;
  assert.equal(resumed.sessionId, after);
  assert.equal(resumed.carried, null);
  assert.deepEqual(resumed.history.map((h) => h.prompt), ['three'], 'if it ever has to be replayed, only what came after the note is');
  assert.match(replies(bob)[4]!.text, /This is turn 2 in the room/);

  // Starting afresh without asking Claude: the person's own words are the note, and no runner is called.
  const calls = alice.runner.asked.length + bob.runner.asked.length;
  bob.session.startFresh('empty', 'We are building an autobattler. The shop costs gold.');
  await until(() => replies(alice).length === 6, 'the second fresh start');
  const own = replies(alice)[5]!;
  assert.deepEqual([own.fresh, own.text, own.model], [true, 'We are building an autobattler. The shop costs gold.', null]);
  assert.equal(alice.runner.asked.length + bob.runner.asked.length, calls);
  assert.equal(relay.rooms.get(room.id)!.toJSON().transcript, null);
  alice.session.sendPrompt('five');
  await until(() => replies(bob).length === 7, 'the reply after the second fresh start');
  assert.equal(alice.runner.asked.at(-1)!.carried, 'We are building an autobattler. The shop costs gold.');
  assert.deepEqual(viewFromSnapshot(relay.rooms.get(room.id)!.snapshot()).events.filter((e) => e.type === 'prompt').map((e) => e.type === 'prompt' && (e.fresh ?? null)), [null, null, 'summary', null, null, 'empty', null]);
});

/* ---------- what Claude Code itself is given ---------- */

function machine() {
  const root = mkdtempSync(join(tmpdir(), 'mp-machine-'));
  process.env.FAKE_CLAUDE_PROJECTS = join(root, 'claude-projects');
  process.env.FAKE_CLAUDE_MODE = 'ok';
  delete process.env.FAKE_CLAUDE_DELAY_MS;
  return new ClaudeCodeRunner({ dataDir: join(root, 'data'), claudePath: fake });
}
const input = (over: Partial<TurnInput>): TurnInput => ({ roomId: 'abcd-efgh', speaker: 'Alice', prompt: 'hello', model: 'claude-sonnet-5-5', effort: 'high', web: false, workspace: null, transcript: null, sessionId: null, history: [], ...over });
const never = new AbortController().signal;
const quiet = { text() {}, activity() {} };

test('Claude Code is handed the chat and tasks with a message, and a plain request for the note', async () => {
  const runner = machine();
  // The stand-in for Claude Code answers with what it was sent, so the reply shows the message as Claude would get it.
  const first = await runner.runTurn(
    input({ prompt: 'make it cost gold', chat: [{ speaker: 'Bob', text: 'gold, 3 each' }], tasks: [{ id: '1', text: 'Shop phase', done: false, by: 'Bob' }] }),
    quiet,
    never,
  );
  assert.equal(first.text, 'reply#1 to: <room-tasks>\n1. [ ] Shop phase (added by Bob)\n</room-tasks>\n\n<room-chat>\n[Bob]: gold, 3 each\n</room-chat>\n\n[Alice]: make it cost gold');

  const note = await runner.runTurn(input({ prompt: 'the gold prices', transcript: first.transcript, sessionId: first.sessionId, summarize: { keep: 'the gold prices', repository: true }, chat: [{ speaker: 'Bob', text: 'not passed on' }] }), quiet, never);
  assert.match(note.text, /^reply#2 to: \[Alice\] has asked to start this conversation afresh\./);
  assert.match(note.text, /The files in the repository stay as they are/);
  assert.match(note.text, /Alice asks that the note be sure to keep this: the gold prices$/);
  assert.ok(!/room-chat|not passed on/.test(note.text), 'the request for the note is only that');
  assert.equal(note.sessionId, first.sessionId, 'it is written in the session it sums up');
});

test('after a fresh start Claude Code begins a new session that opens with the note', async () => {
  const runner = machine();
  const next = await runner.runTurn(input({ speaker: 'Bob', prompt: 'carry on', carried: 'The shop costs gold: 3 per unit.' }), quiet, never);
  assert.equal(
    next.text,
    'reply#1 to: This shared multiplayer conversation is continuing in a fresh session. The conversation was started afresh, and this note was carried over from before:\n\n' +
      '<carried-over>\nThe shop costs gold: 3 per unit.\n</carried-over>\n\nReply to the message that follows.\n\n[Bob]: carry on',
  );
  // A conversation that has never been started afresh begins as it always did.
  assert.equal((await machine().runTurn(input({ prompt: 'hi', carried: null }), quiet, never)).text, 'reply#1 to: [Alice]: hi');
});
