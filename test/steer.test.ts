import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeRunner } from '../src/client/runners/claudeCode.ts';
import type { TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { DEFAULT_SETTINGS, LIMITS, type RelayMessage, type RoomEvent, type TurnUsage } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn } from '../src/relay/room.ts';
import { startRelay } from '../src/relay/server.ts';
import { canSteer, steerDraft, steerHtml, steerPlace, steersOf, withSteers, type SteerEvent } from '../src/ui/steer.ts';
import { talkNews } from '../src/ui/talkFold.ts';

/* ---------- the relay ---------- */

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const all = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => conn.sent.filter((m) => m.type === type) as Extract<RelayMessage, { type: T }>[];
const events = <T extends RoomEvent['type']>(room: Room, type: T) => room.snapshot().events.filter((e) => e.type === type) as Extract<RoomEvent, { type: T }>[];
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };

function threeInARoom(settings = { ...DEFAULT_SETTINGS }) {
  const room = new Room('k7m2-x9qd', settings, () => 1_000_000, () => {}, new MemoryFileStore());
  const [ada, sam, boat] = [fakeConn(), fakeConn(), fakeConn()];
  const a = room.join('key-ada', 'Ada', ada);
  const s = room.join('key-sam', 'Sam', sam);
  const h = room.join('key-boat', 'Boat', boat);
  const steer = (memberId: string, text: string, steerId = `s-${Math.random()}`, turnId = room.snapshot().turn?.turnId ?? 'none') => room.handle(memberId, { type: 'turn.steer', turnId, steerId, text });
  return { room, ada, sam, boat, a, s, h, steer };
}
const refusals = (conn: FakeConn) => all(conn, 'steer.refused').map((m): [string, string] => [m.text, m.reason]);

test('only the person whose turn is running can steer it, and only while it runs', () => {
  const { room, ada, sam, a, s, steer } = threeInARoom();
  steer(a, 'nothing running');
  assert.match(refusals(ada)[0]![1], /already finished, so there was nothing to add to/);
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  steer(s, 'from Sam');
  assert.deepEqual(refusals(sam), [['from Sam', 'Only the person whose turn is running can add to it.']]);
  steer(a, 'wrong turn', 's-x', 'not-this-one');
  assert.match(refusals(ada).at(-1)![1], /already finished/);
  steer(a, '   ');
  assert.match(refusals(ada).at(-1)![1], /nothing in it/);
  steer(a, 'x'.repeat(LIMITS.steerChars + 1));
  assert.match(refusals(ada).at(-1)![1], /at most 4,000 characters/);
  assert.equal(events(room, 'steer').length, 0, 'nothing refused is written in the log');
  assert.throws(() => room.handle(a, { type: 'turn.steer', turnId: room.snapshot().turn!.turnId, steerId: '', text: 'x' }), (err) => err instanceof RelayError && err.code === 'bad_request');
});

test('a steer goes to the asker\'s own app, and is written in the log, where it came in, only once Claude has it', () => {
  const { room, ada, a, steer } = threeInARoom();
  room.handle(a, { type: 'watch.set', on: true });
  const phone = fakeConn();
  room.addWatcher(phone);
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  const turnId = room.snapshot().turn!.turnId;
  room.handle(a, { type: 'turn.delta', turnId, text: 'First part.' });
  steer(a, 'keep it short', 'st1');
  assert.deepEqual(all(ada, 'turn.steer'), [{ type: 'turn.steer', turnId, steerId: 'st1', text: 'keep it short', by: a }]);
  assert.equal(events(room, 'steer').length, 0, 'not yet: Claude does not have it yet');
  room.handle(a, { type: 'turn.steered', turnId, steerId: 'st1', ok: true });
  const [event] = events(room, 'steer');
  assert.deepEqual([event!.turnId, event!.memberId, event!.text, event!.at], [turnId, a, 'keep it short', 'First part.'.length]);
  assert.ok(phone.sent.some((m) => m.type === 'event' && m.event.type === 'steer'), 'someone watching reads it too');
  // An answer for the same steer again changes nothing.
  room.handle(a, { type: 'turn.steered', turnId, steerId: 'st1', ok: true });
  assert.equal(events(room, 'steer').length, 1);
});

test('with a host, the steer goes to the host; only the host answers for it; a steer Claude could not take comes back with why', () => {
  const { room, sam, boat, s, h, steer } = threeInARoom();
  room.handle(h, { type: 'host.set', on: true });
  room.handle(s, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  const turnId = room.snapshot().turn!.turnId;
  steer(s, 'on the host', 'st1');
  assert.equal(all(boat, 'turn.steer')[0]!.by, s, 'the host is asked, and told whose words they are');
  assert.equal(all(sam, 'turn.steer').length, 0, "Sam's own app is not running the turn");
  room.handle(s, { type: 'turn.steered', turnId, steerId: 'st1', ok: true });
  assert.equal(events(room, 'steer').length, 0, 'only the computer running the turn can say Claude has the words');
  room.handle(h, { type: 'turn.steered', turnId, steerId: 'st1', ok: true });
  assert.equal(events(room, 'steer')[0]!.memberId, s);

  steer(s, 'refused one', 'st2');
  room.handle(h, { type: 'turn.steered', turnId, steerId: 'st2', ok: false, reason: 'Claude Code is too old. Update it with "claude update".' });
  assert.deepEqual(refusals(sam), [['refused one', 'Claude Code is too old. Update it with "claude update".']]);
  assert.equal(events(room, 'steer').length, 1);

  // A steer still on its way when the turn ends is refused, with the words.
  steer(s, 'too late', 'st3');
  room.handle(h, { type: 'turn.commit', turnId, text: 'Done.', transcript: '{}', sessionId: 's1', usage, model: null, mode: 'simulated' });
  assert.deepEqual(refusals(sam).at(-1), ['too late', 'The turn finished before Claude could take it in. Send it as a message instead.']);
  room.handle(h, { type: 'turn.steered', turnId, steerId: 'st3', ok: true });
  assert.equal(events(room, 'steer').length, 1, 'an answer that comes after the end is not written');
});

test('a turn takes so many steers, and none when it does not ask Claude anything', () => {
  const { room, ada, a, steer } = threeInARoom();
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'hello' });
  const turnId = room.snapshot().turn!.turnId;
  for (let i = 0; i < LIMITS.steersPerTurn; i++) {
    steer(a, `steer ${i}`, `st${i}`);
    if (i % 2) room.handle(a, { type: 'turn.steered', turnId, steerId: `st${i}`, ok: true });
  }
  assert.equal(refusals(ada).length, 0, 'taken and still on their way, they count alike');
  steer(a, 'one too many');
  assert.match(refusals(ada)[0]![1], /One turn can take 10 steers/);

  // Starting afresh from one's own note asks Claude nothing.
  room.handle(a, { type: 'turn.fail', turnId, reason: 'x' });
  room.handle(a, { type: 'turn.request', requestId: 'r2', text: 'our note', fresh: 'empty' });
  steer(a, 'more');
  assert.match(refusals(ada).at(-1)![1], /does not ask Claude anything/);
});

/* ---------- through the relay, with the stand-in for Claude Code ---------- */

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
chmodSync(fake, 0o755);

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Every computer in a test uses the stand-in, sharing one folder for its sessions, as the runner restores the room's session into it each turn. */
function claude(root: string, auth?: string): ClaudeCodeRunner {
  process.env.FAKE_CLAUDE_PROJECTS = join(root, 'claude-projects');
  process.env.FAKE_CLAUDE_MODE = 'ok';
  delete process.env.FAKE_CLAUDE_DELAY_MS;
  delete process.env.FAKE_CLAUDE_NO_UUIDS;
  delete process.env.FAKE_CLAUDE_TEXT_ONLY;
  if (auth) process.env.FAKE_CLAUDE_AUTH = auth;
  else delete process.env.FAKE_CLAUDE_AUTH;
  return new ClaudeCodeRunner({ dataDir: mkdtempSync(join(root, 'data-')), claudePath: fake });
}

function person(url: string, name: string, target: { create: true } | { join: string }, runner: TurnRunner, host?: { limitUsd: number | null }) {
  const messages: SessionMessage[] = [];
  const session = new RoomSession({ relayUrl: url, name, memberKey: `${name}-secret-key-0123456789`, target, runner, client: 'test', onMessage: (m) => messages.push(m), ...(host ? { host } : {}) });
  return { session, messages };
}
const said = (p: ReturnType<typeof person>, type: RoomEvent['type']) => p.session.view!.events.filter((e) => e.type === type);
const dropped = (p: ReturnType<typeof person>) => p.messages.filter((m): m is Extract<SessionMessage, { type: 'local.dropped' }> => m.type === 'local.dropped' && m.steer === true);

/**
 * Steers once the turn can take it. The runner opens its way in a moment after the turn starts, and until then the
 * relay answers "not started yet", which a person would see and try again after.
 */
async function steerWhenReady(p: ReturnType<typeof person>, text: string): Promise<void> {
  const before = said(p, 'steer').length;
  for (let i = 0; i < 100; i++) {
    const refused = dropped(p).length;
    p.session.steer(text);
    await until(() => said(p, 'steer').length > before || dropped(p).length > refused, 'an answer to the steer');
    if (said(p, 'steer').length > before) return;
    if (!/not started on your turn yet/.test(dropped(p).at(-1)!.reason)) throw new Error(`refused: ${dropped(p).at(-1)!.reason}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the turn never took the steer');
}

test('through the relay: a steered turn end to end, then a session replayed elsewhere is told what was added', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mp-steer-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const ada = person(url, 'Ada', { create: true }, claude(root));
  const room = await ada.session.start();
  const sam = person(url, 'Sam', { join: room.code! }, claude(root));
  await sam.session.start();
  t.after(async () => {
    ada.session.close();
    sam.session.close();
    await relay.close();
  });

  ada.session.sendPrompt('wait for a steer, then answer');
  await until(() => ada.session.view!.turn?.memberId === ada.session.memberId, "Ada's turn");
  // Sam's app does not let him steer someone else's turn; the words come straight back.
  sam.session.steer('from Sam');
  await until(() => dropped(sam).length === 1, 'Sam to be told');
  assert.match(dropped(sam)[0]!.reason, /only while your own is running/);
  await steerWhenReady(ada, 'keep it short');
  await until(() => said(sam, 'reply').length === 1, 'the reply');
  const steerSeen = said(sam, 'steer')[0] as SteerEvent;
  assert.deepEqual([steerSeen.memberId, steerSeen.text], [ada.session.memberId, 'keep it short'], 'Sam reads what Ada added');
  const reply = said(sam, 'reply')[0]!;
  assert.match(reply.type === 'reply' ? reply.text : '', /took in: \[Ada\] \(added while you were working\): keep it short$/, 'and Claude took it in, in the same reply');
  assert.ok(steerSeen.seq < reply.seq, 'the steer stands before the reply in the log');

  // A steer after the turn: Ada's own app sends nothing, and the words come back to her.
  ada.session.steer('after the end');
  await until(() => dropped(ada).some((m) => m.text === 'after the end'), 'Ada to get her words back');

  // Sam's computer cannot resume the session, so the conversation is replayed into a fresh one, steer and all.
  process.env.FAKE_CLAUDE_MODE = 'noresume';
  sam.session.sendPrompt('next');
  await until(() => said(ada, 'reply').length === 2, "Sam's reply");
  const replayed = said(ada, 'reply')[1]!;
  assert.equal(replayed.type === 'reply' && replayed.mode, 'replay');
  assert.match(replayed.type === 'reply' ? replayed.text : '', /\[Ada\]: wait for a steer, then answer\n\n\[Ada\] \(added while you were working\): keep it short\n\n\[Claude\]: /);
});

test('through the relay: with a host, the asker steers the turn running on the host; a steer the host cannot take comes back to the box', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mp-steer-host-'));
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const boatRunner = claude(root, 'api_key');
  const boat = person(url, 'Boat', { create: true }, boatRunner, { limitUsd: null });
  const room = await boat.session.start();
  const sam = person(url, 'Sam', { join: room.code! }, claude(root, 'api_key'));
  await sam.session.start();
  t.after(async () => {
    boat.session.close();
    sam.session.close();
    delete process.env.FAKE_CLAUDE_AUTH;
    delete process.env.FAKE_CLAUDE_DELAY_MS;
    await relay.close();
  });
  await until(() => sam.session.view!.host?.memberId === boat.session.memberId && !sam.session.view!.host?.away, 'the host');

  sam.session.sendPrompt('wait for a steer');
  await until(() => sam.session.view!.turn?.memberId === sam.session.memberId, "Sam's turn on the host");
  assert.equal(sam.session.view!.turn!.runnerId, boat.session.memberId);
  await steerWhenReady(sam, 'on the host');
  await until(() => said(sam, 'reply').length === 1, 'the reply');
  const reply = said(sam, 'reply')[0]!;
  assert.match(reply.type === 'reply' ? reply.text : '', /took in: \[Sam\] \(added while you were working\): on the host$/);
  assert.equal(reply.type === 'reply' && reply.host, boat.session.memberId);

  // The host's Claude Code is one that takes no stream-json input: the words go back to Sam, saying why.
  const probe = await (boatRunner as unknown as { probe(): Promise<{ flags: { inputFormat: boolean } }> }).probe();
  probe.flags.inputFormat = false;
  process.env.FAKE_CLAUDE_DELAY_MS = '3000';
  sam.session.sendPrompt('a slow one, as text');
  await until(() => said(sam, 'prompt').length === 2 && sam.session.view!.turn?.memberId === sam.session.memberId, 'the second turn');
  // Until the host has begun, it says so; after that, it says why it cannot take the words.
  for (let i = 0; i < 100 && !dropped(sam).some((m) => /too old/.test(m.reason)); i++) {
    const before = dropped(sam).length;
    sam.session.steer('not this time');
    await until(() => dropped(sam).length > before, 'an answer');
    await new Promise((r) => setTimeout(r, 50));
  }
  const back = dropped(sam).find((m) => /too old/.test(m.reason))!;
  assert.equal(back.text, 'not this time');
  assert.match(back.reason, /too old to take words added to a running turn\. Update it with "claude update"/);
  assert.equal(said(sam, 'steer').length, 1, 'the room never read of the steer Claude did not get');
  await until(() => said(sam, 'reply').length === 2, 'the second reply');
});

/* ---------- what the page offers, and how it shows a steer ---------- */

test('the page offers Send as steer and /steer only while the person\'s own turn asking Claude something runs', () => {
  const prompt = (over: object = {}): RoomEvent => ({ type: 'prompt', seq: 1, ts: 0, turnId: 't1', memberId: 'me', text: 'hi', ...over }) as RoomEvent;
  const turn = (memberId: string) => ({ turnId: 't1', memberId, startedAt: 0, partial: '', activity: null });
  assert.equal(canSteer({ turn: turn('me'), events: [prompt()] }, 'me'), true);
  assert.equal(canSteer({ turn: turn('other'), events: [prompt({ memberId: 'other' })] }, 'me'), false, "not someone else's");
  assert.equal(canSteer({ turn: null, events: [prompt()] }, 'me'), false, 'not when nothing runs');
  assert.equal(canSteer({ turn: turn('me'), events: [prompt({ fresh: 'summary' })] }, 'me'), false, 'not the writing of a note');
  assert.equal(canSteer({ turn: turn('me'), events: [prompt({ pushed: true })] }, 'me'), false, 'not commits being brought in');
  assert.equal(canSteer({ turn: turn('me'), events: [prompt()] }, null), false, 'never someone watching');

  assert.equal(steerDraft('/steer keep it short'), 'keep it short');
  assert.equal(steerDraft('/STEER  two\nlines '), 'two\nlines');
  assert.equal(steerDraft('/steer'), '');
  assert.equal(steerDraft('keep it short'), null, 'plain words are a message');
  assert.equal(steerDraft('/steering wheel'), null);
});

test('a steer is shown inside the reply where it came in, after the paragraph being written, and never inside code', () => {
  assert.equal(steerPlace('One.\n\nTwo.', 2), 5, 'after the paragraph it came in');
  assert.equal(steerPlace('One.\n\nTwo.', 7), 10, 'the paragraph has not ended: at the end');
  assert.equal(steerPlace('A\n\n```\nx\n\ny\n```\n\nB', 3), 16, 'not on the blank line inside the code');
  const steer = (at: number, text = 'shorter'): SteerEvent => ({ type: 'steer', seq: 2, ts: 0, turnId: 't1', memberId: 'me', text, at });
  const pieces: [string, number][] = [];
  const html = withSteers('One.\n\nTwo.', [steer(1)], (piece, from) => (pieces.push([piece, from]), `[${piece.trim()}]`), (s) => `<${s.text}>`);
  assert.equal(html, '[One.]<shorter>[Two.]');
  assert.deepEqual(pieces.map(([, from]) => from), [0, 5], 'each piece knows where it starts, so a visual in it keeps its number');
  assert.equal(withSteers('', [steer(0)], (p) => p, (s) => `<${s.text}>`), '<shorter>', 'words added before anything was written');
  const shown = steerHtml(steer(0, 'a <b>'), () => 'Ada', 'me', () => 2);
  assert.match(shown, /class="steer-said seat-2"/);
  assert.match(shown, /You added, while Claude was working:/);
  assert.match(shown, /a &lt;b&gt;/);
  assert.match(steerHtml(steer(0), () => 'Ada', null, () => 0), /Ada added, while Claude was working:/, 'someone watching reads the name');
  assert.deepEqual(steersOf([steer(0), { ...steer(1), turnId: 't2' }], 't1').length, 1);
  // A folded conversation marks its strip for a steer, as for any news.
  assert.equal(talkNews({ type: 'event', event: steer(0) }, 'other', 't1'), 'mark');
});
