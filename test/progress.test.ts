import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileCache } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { absorbProgress, finishedHelpers, mergeProgress, reportProgress } from '../src/progress.ts';
import { DEFAULT_SETTINGS, LIMITS, type ActiveTurn, type RelayMessage, type RoomSettings, type TurnHelper, type TurnStep, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { applyMessage, viewFromSnapshot } from '../src/roomState.ts';
import { QUIET_MS, SILENT_MS, helpersDone, liveProgress, took } from '../src/ui/progress.ts';

const newTurn = (over: Partial<ActiveTurn> = {}): ActiveTurn => ({ turnId: 't', memberId: 'a', startedAt: 1000, partial: '', activity: null, ...over });

/* ---------- keeping the list ---------- */

test('a step begins once and ends once, and what makes no sense is left out', () => {
  const turn = newTurn();
  assert.deepEqual(reportProgress(turn, { step: { id: 's1', label: '  Running   npm test ' } }, 2000), { step: { id: 's1', label: 'Running npm test', at: 2000 } });
  // Said again, it is the same step.
  reportProgress(turn, { step: { id: 's1', label: 'Something else' } }, 2500);
  assert.equal(turn.steps!.length, 1);
  assert.equal(turn.steps![0]!.label, 'Running npm test');
  assert.equal(reportProgress(turn, { step: { id: 's1', done: true } }, 5000).step!.done, 5000);
  // It ended when it was first said to have ended.
  assert.equal(reportProgress(turn, { step: { id: 's1', done: true, failed: true } }, 9000).step!.done, 5000);
  assert.ok(!('failed' in turn.steps![0]!));
  const failed = reportProgress(turn, { step: { id: 's2', label: 'Running make', done: true, failed: true } }, 6000).step!;
  assert.deepEqual([failed.at, failed.done, failed.failed], [6000, 6000, true]);
  assert.equal(turn.lastAt, 6000);

  // The end of a step nobody heard begin, a step with no name, and things that are not steps at all.
  for (const report of [{ step: { id: 'never', done: true } }, { step: { id: 's3' } }, { step: { id: '', label: 'x' } }, { step: 'nonsense' }, { step: { id: 's4', label: 7 } }, {}] as never[]) {
    assert.deepEqual(reportProgress(turn, report, 7000), {});
  }
  assert.equal(turn.steps!.length, 2);
  assert.equal(turn.lastAt, 6000, 'and they do not count as a sign of life');
  assert.equal(reportProgress(turn, { step: { id: 's5', label: 'x'.repeat(5000) } }, 7000).step!.label.length, LIMITS.activityChars);
});

test('a helper is started, takes steps that are kept with it, and reports back', () => {
  const turn = newTurn();
  const started = reportProgress(turn, { helper: { id: 'h1', kind: 'subagent', name: 'check the tests' } }, 2000).helper!;
  assert.deepEqual(started, { id: 'h1', kind: 'subagent', name: 'check the tests', at: 2000, steps: 0 });
  const first = reportProgress(turn, { step: { id: 'h1-1', label: 'Running npm test', helper: 'h1' } }, 2500);
  assert.equal(first.step!.helper, 'h1');
  assert.deepEqual([first.helper!.steps, first.helper!.did], [1, ['Running npm test']]);
  for (let i = 2; i <= 11; i++) {
    reportProgress(turn, { step: { id: `h1-${i - 1}`, done: true } }, 2500 + i);
    reportProgress(turn, { step: { id: `h1-${i}`, label: `Reading file ${i}`, helper: 'h1' } }, 2500 + i);
  }
  const helper = turn.helpers![0]!;
  assert.equal(helper.steps, 11);
  assert.equal(helper.did!.length, LIMITS.helperSteps, 'only its last few steps are kept by name');
  assert.equal(helper.did!.at(-1), 'Reading file 11');

  // A step said to be a helper's, by a helper nobody started, is taken as Claude's own.
  assert.ok(!('helper' in reportProgress(turn, { step: { id: 'stray', label: 'Reading notes', helper: 'nobody' } }, 3000).step!));

  // It reports back: it is done, its words are cut to a length, and the step it was on is over with it.
  const done = reportProgress(turn, { helper: { id: 'h1', done: true, report: 'r'.repeat(5000) } }, 4000).helper!;
  assert.deepEqual([done.done, done.report!.length, 'failed' in done], [4000, LIMITS.helperReportChars, false]);
  assert.equal(turn.steps!.find((s) => s.id === 'h1-11')!.done, 4000);
  // One that answered and then carried on is not done after all.
  assert.equal(reportProgress(turn, { helper: { id: 'h1', done: false } }, 4500).helper!.done, undefined);
  assert.deepEqual(reportProgress(turn, { helper: { id: 'h1', done: true, failed: true } }, 5000).helper!.failed, true);

  const flow = reportProgress(turn, { helper: { id: 'h2', kind: 'workflow', name: '' } }, 5000).helper!;
  assert.deepEqual([flow.kind, flow.name], ['workflow', 'a part of the work']);
  // A turn can only fill the room's memory so far.
  for (let i = 0; i < 40; i++) reportProgress(turn, { helper: { id: `more-${i}`, name: 'more' } }, 6000);
  assert.equal(turn.helpers!.length, LIMITS.turnHelpers);
});

test('a long turn keeps its newest steps and whatever is still going, and counts the rest', () => {
  const turn = newTurn();
  reportProgress(turn, { step: { id: 'long', label: 'Running the whole suite' } }, 1000);
  for (let i = 0; i < LIMITS.turnSteps + 10; i++) reportProgress(turn, { step: { id: `s${i}`, label: `Reading file ${i}`, done: true } }, 2000 + i);
  assert.equal(turn.steps!.length, LIMITS.turnSteps);
  assert.equal(turn.earlier, 11);
  assert.equal(turn.steps![0]!.id, 'long', 'the one still going is not let go of');
  assert.equal(turn.steps!.at(-1)!.id, `s${LIMITS.turnSteps + 9}`);
});

test('two accounts of one turn, one a moment behind the other, are put together', () => {
  const step = (id: string, done?: number): TurnStep => ({ id, label: id, at: 1, ...(done ? { done } : {}) });
  const helper = (id: string, more: Partial<TurnHelper> = {}): TurnHelper => ({ id, kind: 'subagent', name: id, at: 1, steps: 0, ...more });
  // Mine is ahead: a step theirs has not heard of, and an ending theirs has not heard of.
  const merged = mergeProgress(
    newTurn({ steps: [step('s1', 5), step('s2', 6), step('s3')], helpers: [helper('h1', { done: 9, report: 'found it', steps: 3, did: ['a', 'b', 'c'] }), helper('h2')], lastAt: 9 }),
    newTurn({ steps: [step('s1', 5), step('s2')], helpers: [helper('h1', { steps: 2, did: ['a', 'b'] })], lastAt: 7 }),
  );
  assert.deepEqual(merged.steps!.map((s) => [s.id, s.done]), [['s1', 5], ['s2', 6], ['s3', undefined]]);
  assert.deepEqual(merged.helpers!.map((h) => [h.id, h.done, h.steps, h.report]), [['h1', 9, 3, 'found it'], ['h2', undefined, 0, undefined]]);
  assert.equal(merged.lastAt, 9);
  // Theirs is ahead, and has let go of old steps that mine still lists: those do not come back.
  const trimmed = mergeProgress(newTurn({ steps: [step('s1', 5), step('s2', 6), step('s3')] }), newTurn({ steps: [step('s3', 8), step('s4')], earlier: 2 }));
  assert.deepEqual(trimmed.steps!.map((s) => [s.id, s.done]), [['s3', 8], ['s4', undefined]]);
  assert.equal(trimmed.earlier, 2);
  assert.deepEqual(mergeProgress(newTurn(), newTurn()), {});

  // Which is what happens when the relay describes the turn afresh to the app that is taking it.
  const view = viewFromSnapshot({ id: 'r', protocol: 11, createdAt: 0, settings: DEFAULT_SETTINGS, members: [], events: [], turn: newTurn({ partial: 'Hello th', steps: [step('s1', 5)] }), queue: [], transcriptRev: 0, sessionId: null, workspaceRev: null, tasks: [], now: Date.now() + 60_000 });
  assert.ok(Math.abs(view.clockAhead! - 60_000) < 1000, "the relay's clock is a minute ahead of this one");
  applyMessage(view, { type: 'turn.state', turn: newTurn({ partial: 'Hello', steps: [step('s1')] }), queue: [] });
  assert.deepEqual([view.turn!.partial, view.turn!.steps![0]!.done], ['Hello th', 5]);
  // For everyone else, the relay's word is simply taken.
  applyMessage(view, { type: 'turn.progress', turnId: 't', step: step('s2'), helper: helper('h1'), earlier: 4 });
  assert.deepEqual([view.turn!.steps!.map((s) => s.id), view.turn!.helpers!.length, view.turn!.earlier], [['s1', 's2'], 1, 4]);
  assert.ok(Math.abs(view.turn!.lastAt! - (Date.now() + 60_000)) < 1000, 'and counts as a sign of life, by the relay clock');
  applyMessage(view, { type: 'turn.progress', turnId: 'another turn', step: step('s9') });
  assert.equal(view.turn!.steps!.length, 2);
  const absorbed = newTurn({ steps: [{ id: 'x', label: 'x', at: 1, helper: 'h' }] });
  absorbProgress(absorbed, { helper: helper('h', { done: 7 }) }, 8);
  assert.equal(absorbed.steps![0]!.done, 7, 'a helper that is done is not in the middle of a step');
});

/* ---------- the relay ---------- */

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const all = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => conn.sent.filter((m) => m.type === type) as Extract<RelayMessage, { type: T }>[];
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };

test('the relay stamps what a turn is doing with its own clock, tells the room, and keeps it for whoever comes later', () => {
  let clock = 50_000;
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, () => clock, () => {}, new MemoryFileStore());
  const [alice, bob] = [fakeConn(), fakeConn()];
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', bob);
  assert.equal(room.snapshot().now, 50_000, 'a snapshot says what time the relay makes it');
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'go', attachments: [] });
  const turnId = all(alice, 'turn.granted')[0]!.turnId;

  clock = 51_000;
  room.handle(a, { type: 'turn.progress', turnId, step: { id: 's1', label: 'Running npm test' } });
  assert.deepEqual(all(bob, 'turn.progress').at(-1), { type: 'turn.progress', turnId, step: { id: 's1', label: 'Running npm test', at: 51_000 } });
  assert.equal(all(alice, 'turn.progress').length, 0, 'the app that said it is not told it back');
  clock = 53_000;
  room.handle(a, { type: 'turn.progress', turnId, step: { id: 's1', done: true }, helper: { id: 'h1', kind: 'subagent', name: 'the docs' } });
  const both = all(bob, 'turn.progress').at(-1)!;
  assert.deepEqual([both.step!.done, both.helper!.at, both.helper!.name], [53_000, 53_000, 'the docs']);
  room.handle(a, { type: 'turn.progress', turnId, step: { id: 'h1-1', label: 'Searching the web for "docs"', helper: 'h1' } });

  // Nobody else can speak for the turn, nor for a turn that is not the one running; and nonsense tells the room nothing.
  const before = all(bob, 'turn.progress').length;
  room.handle(b, { type: 'turn.progress', turnId, step: { id: 'fake', label: 'Deleting everything' } });
  room.handle(a, { type: 'turn.progress', turnId: 'not-the-turn', step: { id: 'fake', label: 'x' } });
  room.handle(a, { type: 'turn.progress', turnId, step: { id: 'unheard', done: true } });
  room.handle(a, { type: 'turn.progress', turnId } as never);
  assert.equal(all(bob, 'turn.progress').length, before);

  // Someone who arrives part-way gets it all, with the time to count from.
  clock = 60_000;
  const carol = fakeConn();
  room.join('key-carol', 'Carol', carol);
  const snap = all(carol, 'welcome')[0]!.room;
  assert.deepEqual(snap.turn!.steps!.map((s) => [s.id, s.at, s.done]), [['s1', 51_000, 53_000], ['h1-1', 53_000, undefined]]);
  assert.deepEqual([snap.turn!.helpers![0]!.steps, snap.turn!.lastAt, snap.now], [1, 53_000, 60_000]);
  // And so does everyone when the relay describes the turn again, as when someone else gets in line.
  room.handle(b, { type: 'turn.request', requestId: 'r2', text: 'me next', attachments: [] });
  assert.equal(all(alice, 'turn.state').at(-1)!.turn!.steps!.length, 2);

  // Text arriving is a sign of life too.
  clock = 61_000;
  room.handle(a, { type: 'turn.delta', turnId, text: 'Here' });
  assert.equal(room.snapshot().turn!.lastAt, 61_000);

  // When the reply is saved, what the helpers did stays with it. One that never said it finished is closed then.
  clock = 70_000;
  room.handle(a, { type: 'turn.commit', turnId, text: 'Here is what we found.', transcript: '{}', sessionId: 'claude-session-1', usage, model: null, mode: 'simulated' });
  const reply = room.snapshot().events.find((e) => e.type === 'reply')!;
  assert.ok(reply.type === 'reply');
  assert.deepEqual(reply.helpers, [{ id: 'h1', kind: 'subagent', name: 'the docs', at: 53_000, steps: 1, did: ['Searching the web for "docs"'], done: 70_000 }]);
  // A relay that restarts still has it.
  const restored = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  assert.deepEqual(restored.snapshot().events.find((e) => e.type === 'reply'), reply);
  // The next turn starts with nothing, and a reply without helpers says nothing of them.
  const next = all(bob, 'turn.granted')[0]!.turnId;
  assert.deepEqual([room.snapshot().turn!.steps, room.snapshot().turn!.helpers], [undefined, undefined]);
  room.handle(b, { type: 'turn.commit', turnId: next, text: 'Done.', transcript: '{}', sessionId: 'claude-session-1', usage, model: null, mode: 'simulated', append: { baseRev: 1, text: '{}' } } as never);
  const second = room.snapshot().events.filter((e) => e.type === 'reply').at(-1)!;
  assert.ok(second.type === 'reply' && !('helpers' in second));
});

/* ---------- from one app to another ---------- */

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
function seat(relayUrl: string, name: string, target: { create: true; settings?: Partial<RoomSettings> } | { join: string }) {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const messages: SessionMessage[] = [];
  const session = new RoomSession({ files: new FileCache(dataDir), relayUrl, name, memberKey: `${name}-secret-key-0123456789`, target, runner: new SimulatedRunner({ dataDir, wordDelayMs: 1 }), client: 'test', onMessage: (m) => messages.push(m) });
  return { session, messages };
}
const progress = (messages: SessionMessage[]) => messages.filter((m): m is Extract<SessionMessage, { type: 'turn.progress' }> => m.type === 'turn.progress');

test('everyone sees the same steps and helpers as a turn runs, and the helpers stay with the reply', async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const alice = seat(url, 'Alice', { create: true, settings: { agents: 'subagents' } });
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  alice.session.sendPrompt('please search, and use a subagent for each half');
  await until(() => bob.session.view!.events.some((e) => e.type === 'reply'), 'the reply');
  // Reduce each account to what happened in what order, leaving out the times.
  const story = (messages: SessionMessage[]) =>
    progress(messages).map((m) => [m.step ? `${m.step.helper ? 'helper step' : 'step'} ${m.step.label}${m.step.done ? ' (done)' : ''}` : '', m.helper ? `helper ${m.helper.name}: ${m.helper.done ? 'done' : m.helper.steps ? 'working' : 'started'}` : ''].filter(Boolean).join(' + '));
  const seen = story(bob.messages);
  // Things said one after another: saying the next ends the one before, and so does a helper starting.
  assert.deepEqual(seen.slice(0, 6), [
    'step Searching the web for "please search, and use a subagent for each half"',
    'step Searching the web for "please search, and use a subagent for each half" (done)',
    'step Reading example.com',
    'step Reading example.com (done)',
    'helper part 1 of the work: started',
    'helper part 2 of the work: started',
  ]);
  // The two helpers work side by side from there, so only the order within each is fixed.
  const of = (n: number) => seen.slice(6).filter((line) => line.includes(`part ${n} of the work`));
  assert.deepEqual(of(1), [
    'helper step Searching the web for "an example" + helper part 1 of the work: working',
    'helper step Reading what it found + helper part 1 of the work: working',
    'helper part 1 of the work: done',
  ]);
  assert.equal(of(2).at(-1), 'helper part 2 of the work: done');
  assert.equal(seen.filter((line) => /^helper step .*\(done\)$/.test(line)).length, 5, 'each of their five steps is seen to end');
  assert.deepEqual(story(alice.messages), story(bob.messages), 'the person whose turn it is reads the same account on their own page');

  for (const who of [alice, bob]) {
    const reply = who.session.view!.events.find((e) => e.type === 'reply')!;
    assert.ok(reply.type === 'reply');
    assert.deepEqual(reply.helpers!.map((h) => [h.name, h.kind, h.steps, h.did, typeof h.done, /^Simulated report/.test(h.report!)]), [
      ['part 1 of the work', 'subagent', 2, ['Searching the web for "an example"', 'Reading what it found'], 'number', true],
      ['part 2 of the work', 'subagent', 3, ['Searching the web for "an example"', 'Reading what it found', 'Checking it against the question'], 'number', true],
    ]);
    assert.equal(who.session.view!.turn, null);
  }
});

/* ---------- how it is drawn ---------- */

/** The words of a piece of the page, as someone reading it would have them. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

test('lengths of time are said shortly', () => {
  assert.deepEqual([0, 999, 1000, 59_999, 60_000, 185_000, 3_600_000, 3_785_000, -5].map(took), ['0s', '0s', '1s', '59s', '1m 0s', '3m 5s', '1h 0m', '1h 3m', '0s']);
});

test('under a reply in progress: the steps with their times, and a line for when nothing is arriving', () => {
  // Nothing yet, and no time gone: nothing to say.
  assert.equal(liveProgress(newTurn(), 1000 + QUIET_MS - 1, "Ana's"), '');
  // A while with nothing at all: Claude is reading. The time counts from the last sign of life.
  const reading = liveProgress(newTurn(), 1000 + QUIET_MS, "Ana's");
  assert.equal(text(reading), 'Reading the conversation so far');
  assert.match(reading, /class="idle".*data-since="1000"/s);
  // Words have arrived and then stopped: Claude is thinking.
  assert.equal(text(liveProgress(newTurn({ partial: 'So', lastAt: 5000 }), 5000 + QUIET_MS, "Ana's")), 'Thinking');
  assert.equal(liveProgress(newTurn({ partial: 'So', lastAt: 5000 }), 5000 + QUIET_MS - 1, "Ana's"), '', 'while words are arriving there is nothing to add');

  const steps: TurnStep[] = [
    { id: 'a', label: 'Reading <b>src/app.ts</b>', at: 2000, done: 2400 },
    { id: 'b', label: 'Running npm test', at: 2400, done: 14_400 },
    { id: 'c', label: 'Running make', at: 14_400, done: 15_400, failed: true },
    { id: 'd', label: 'Running npm run build', at: 15_400 },
  ];
  const html = liveProgress(newTurn({ steps, lastAt: 15_400 }), 60_000, "Ana's");
  assert.ok(html.includes('Reading &lt;b&gt;src/app.ts&lt;/b&gt;'), 'a label is words, never markup');
  assert.deepEqual([...html.matchAll(/data-state="(\w+)"/g)].map((m) => m[1]), ['done', 'done', 'failed', 'going']);
  assert.match(html, /Running npm test<\/span><span class="took">12s<\/span>/);
  assert.match(html, /Reading [^<]*<\/span><span class="took"><\/span>/, 'a step that took no time to speak of shows none');
  assert.match(html, /Running make <span class="step-note">did not work<\/span>/);
  assert.match(html, /Running npm run build<\/span><span class="took" data-since="15400"><\/span>/, 'a step still going counts up from when it began');
  assert.ok(!html.includes('class="idle"'), 'and says for itself that Claude is busy');
  assert.ok(!html.includes('class="silent"'));

  // Only the last few are in view. The rest are folded away above them, with those the room has let go of counted in.
  const many = Array.from({ length: 12 }, (_, i): TurnStep => ({ id: `s${i}`, label: `Reading file ${i}`, at: 2000 + i, done: 2001 + i }));
  const long = liveProgress(newTurn({ steps: many, earlier: 30, lastAt: 2012, partial: 'x' }), 2100, "Ana's");
  assert.match(long, /<details class="earlier" id="live-earlier"><summary>37 earlier steps<\/summary>/);
  assert.match(long, /30 steps before these are no longer listed/);
  const [folded, shown] = long.split('</details>');
  assert.deepEqual([(folded!.match(/class="step"/g) ?? []).length, (shown!.match(/class="step"/g) ?? []).length], [7, 5]);
  assert.ok(shown!.includes('Reading file 11') && !shown!.includes('Reading file 6<'));

  // Three minutes of nothing: the page says the turn is alive, and how it knows. With a step going, too.
  const silent = liveProgress(newTurn({ steps: [steps[3]!], lastAt: 15_400 }), 15_400 + SILENT_MS, "Ana's");
  assert.match(text(silent), /Nothing new has come from Claude for a while\. The turn is still alive: Ana's app is answering the room/);
  assert.ok(!liveProgress(newTurn({ steps: [steps[3]!], lastAt: 15_400 }), 15_400 + SILENT_MS - 1, "Ana's").includes('class="silent"'));
  assert.ok(liveProgress(newTurn({ partial: 'x', lastAt: 5000 }), 5000 + SILENT_MS, "<i>Ana's</i>").includes('&lt;i&gt;Ana'));
});

test('the helpers of a turn: started, working, done or stopped, with what each did and reported', () => {
  const helpers: TurnHelper[] = [
    { id: 'h1', kind: 'subagent', name: 'check the <tests>', at: 2000, steps: 0 },
    { id: 'h2', kind: 'subagent', name: 'find the docs', at: 2000, steps: 12, did: ['Reading a.md', 'Reading b.md'] },
    { id: 'h3', kind: 'workflow', name: 'sweep', at: 2000, steps: 3, did: ['Reading x', 'Reading y', 'Reading z'], done: 36_000, report: 'All <b>clear</b>.\nNothing to change.' },
    { id: 'h4', kind: 'subagent', name: 'try the build', at: 2000, steps: 1, did: ['Running make'], done: 4000, failed: true },
  ];
  const steps: TurnStep[] = [{ id: 'x', label: 'Searching the web for "docs"', at: 9000, helper: 'h2' }];
  const html = liveProgress(newTurn({ helpers, steps, lastAt: 9000 }), 9000 + QUIET_MS, "your");
  assert.match(html, /<h3 class="helpers-head">4 helpers, 2 still at work<\/h3>/);
  assert.deepEqual([...html.matchAll(/<details class="helper" data-state="(\w+)" id="([\w-]+)">/g)].map((m) => [m[1], m[2]]), [['started', 'live-helper-0'], ['working', 'live-helper-1'], ['done', 'live-helper-2'], ['failed', 'live-helper-3']]);
  const line = (i: number) => text(html.split('<details class="helper"')[i + 1]!.split('</summary>')[0]!.replace(/^[^>]*>/, ''));
  assert.equal(line(0), 'check the <tests> Subagent Started');
  assert.ok(html.includes('check the &lt;tests&gt;') && !html.includes('<tests>'), 'a name is words, never markup');
  assert.equal(line(1), 'find the docs Subagent Searching the web for "docs"', 'one at work shows the step it is on');
  assert.equal(line(2), 'sweep Workflow Done after 34s, 3 steps');
  assert.equal(line(3), 'try the build Subagent Stopped after 2s, 1 step');
  // Those at work count up from when they started; the others say how long they took.
  assert.equal((html.match(/data-since="2000"/g) ?? []).length, 2);
  // Opened, a helper shows its last steps, how many came before, and its report as words.
  const second = html.split('<details class="helper"')[2]!;
  assert.match(text(second), /10 earlier steps Reading a\.md Reading b\.md$/);
  const third = html.split('<details class="helper"')[3]!;
  assert.ok(third.includes('What it reported to Claude') && third.includes('All &lt;b&gt;clear&lt;/b&gt;.\nNothing to change.'));
  assert.match(text(html.split('<details class="helper"')[1]!), /It has not taken a step yet\.$/);
  assert.match(text(html.split('<details class="helper"')[4]!.split('<p class="idle"')[0]!), /It reported nothing in words\.$/);
  // With nothing arriving and helpers at work, that is what Claude is waiting for.
  assert.match(text(html), /Waiting for the helpers$/);
  assert.match(liveProgress(newTurn({ helpers: [helpers[0]!] }), 2000, 'your'), /1 helper, at work/);
  assert.match(liveProgress(newTurn({ helpers: [helpers[0]!, helpers[1]!] }), 2000, 'your'), /2 helpers, all at work/);
  assert.match(liveProgress(newTurn({ helpers: [helpers[2]!] }), 2000, 'your'), /1 helper, finished/);
  assert.match(liveProgress(newTurn({ helpers: [helpers[2]!, helpers[3]!] }), 2000, 'your'), /2 helpers, all finished/);

  // Under a finished reply they are folded away, each closed off.
  assert.equal(helpersDone(undefined, 'helped-4'), '');
  assert.equal(helpersDone([], 'helped-4'), '');
  const kept = helpersDone(finishedHelpers(newTurn({ helpers }), 40_000), 'helped-4');
  assert.match(kept, /<details class="helped" id="helped-4"><summary>4 helpers worked on this, 1 without finishing<\/summary>/);
  assert.deepEqual([...kept.matchAll(/data-state="(\w+)" id="([\w-]+)"/g)].map((m) => [m[1], m[2]]), [['done', 'helped-4-0'], ['done', 'helped-4-1'], ['done', 'helped-4-2'], ['failed', 'helped-4-3']]);
  assert.ok(!kept.includes('data-since'), 'nothing under a finished reply is still counting');
  assert.match(helpersDone([helpers[2]!], 'helped-9'), /<summary>1 helper worked on this<\/summary>/);
  assert.equal(finishedHelpers(newTurn(), 1), undefined);
});
