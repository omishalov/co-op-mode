import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { composePrompt, setupNote } from '../src/client/attachments.ts';
import { SimulatedRunner } from '../src/client/runners/simulated.ts';
import type { TurnRunner } from '../src/client/runners/types.ts';
import { RoomSession, type SessionMessage } from '../src/client/session.ts';
import { runCommand, writeFile } from '../src/client/workspace/tools.ts';
import { WorkspaceHost } from '../src/client/workspace/workspace.ts';
import { startRelay } from '../src/relay/server.ts';
import { IMAGE, cleanUp, docker, git, remote, skip } from './fixtures/docker.ts';
import { BROWSER_IMAGE, DEFAULT_IMAGE, DEFAULT_SETTINGS, type RelayMessage, type RoomEvent, type RoomSettings, type TurnUsage } from '../src/protocol.ts';
import { RelayError, Room, type Conn } from '../src/relay/room.ts';
import { applyMessage, repositoryAt, repositoryMoved, settingsFor, viewFromSnapshot, type RoomView } from '../src/roomState.ts';
import { commits, settingsSaid } from '../src/ui/roomData.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';
import { roomBranch } from '../src/protocol.ts';

type FakeConn = Conn & { sent: RelayMessage[] };
const fakeConn = (): FakeConn => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
const usage: TurnUsage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1, webSearches: 0, webFetches: 0 };
const lastOf = <T extends RelayMessage['type']>(conn: FakeConn, type: T) => [...conn.sent].reverse().find((m) => m.type === type) as Extract<RelayMessage, { type: T }> | undefined;
const REV = (letter: string) => letter.repeat(40);
const A = 'https://github.com/oleg/autobattler';
const B = 'https://github.com/oleg/pocket-foundry';

function setup(settings: Partial<RoomSettings> = {}) {
  const room = new Room('test-room', { ...DEFAULT_SETTINGS, ...settings });
  const alice = fakeConn();
  const bob = fakeConn();
  const a = room.join('key-alice', 'Alice', alice);
  const b = room.join('key-bob', 'Bob', bob);
  /** Takes a whole turn for someone: asks, is granted, and commits a reply. */
  const turn = (memberId: string, conn: FakeConn, text: string, more: Record<string, unknown> = {}) => {
    room.handle(memberId, { type: 'turn.request', requestId: `r-${text}`, text });
    const grant = lastOf(conn, 'turn.granted')!;
    room.handle(memberId, { type: 'turn.commit', turnId: grant.turnId, text: `reply to ${text}`, transcript: `T(${text})`, sessionId: 's1', usage, model: null, mode: 'simulated', ...more });
    return grant;
  };
  const changes = () => room.snapshot().events.filter((e): e is Extract<RoomEvent, { type: 'settings' }> => e.type === 'settings');
  return { room, alice, bob, a, b, turn, changes };
}
const refusal = (fn: () => void): [string, string] | null => {
  try {
    fn();
  } catch (err) {
    return err instanceof RelayError ? [err.code, err.message] : ['thrown', String(err)];
  }
  return null;
};

/* ---------- the relay ---------- */

test('anyone in the room can change the model, the effort and web access, and everyone is told', () => {
  const { room, alice, bob, a, b, changes } = setup();
  room.handle(b, { type: 'settings.change', change: { model: 'claude-sonnet-5-5' } });
  assert.equal(room.snapshot().settings.model, 'claude-sonnet-5-5');
  assert.deepEqual(
    changes().map((e) => [e.memberId, e.before, e.after, 'workspaceRev' in e]),
    [[b, { model: DEFAULT_SETTINGS.model }, { model: 'claude-sonnet-5-5' }, false]],
    'the log says who changed what, from what, and nothing about a repository that did not change',
  );
  assert.equal(lastOf(alice, 'event')!.event.type, 'settings');
  assert.equal(lastOf(bob, 'event')!.event.type, 'settings');

  // Several at once are one entry. What is not named stays as it is.
  room.handle(a, { type: 'settings.change', change: { effort: 'high', web: false } });
  assert.deepEqual(room.snapshot().settings, { model: 'claude-sonnet-5-5', effort: 'high', web: false, workspace: null });
  assert.deepEqual([changes()[1]!.before, changes()[1]!.after], [{ effort: 'medium', web: true }, { effort: 'high', web: false }]);

  // Asking for what the room already has is not a change, and the log stays as it is.
  room.handle(a, { type: 'settings.change', change: { effort: 'high', model: 'claude-sonnet-5-5' } });
  room.handle(a, { type: 'settings.change', change: {} });
  assert.equal(changes().length, 2);

  // A setting that is not valid is refused, and nothing changes.
  assert.equal(refusal(() => room.handle(a, { type: 'settings.change', change: { effort: 'enormous' as never } }))?.[0], 'bad_settings');
  assert.equal(refusal(() => room.handle(a, { type: 'settings.change', change: { model: 'rm -rf /' } }))?.[0], 'bad_settings');
  assert.equal(refusal(() => room.handle(a, { type: 'settings.change', change: { workspace: { repo: 'https://oleg:hunter2@github.com/x/y', base: null, image: DEFAULT_IMAGE } } }))?.[0], 'bad_settings');
  assert.equal(room.snapshot().settings.effort, 'high');
  assert.equal(changes().length, 2);
});

test('the model can change while a turn runs, and counts from the next turn; the repository waits for the turn to end', () => {
  const { room, alice, a, b, changes } = setup({ workspace: { repo: A, base: null, image: DEFAULT_IMAGE } });
  room.handle(a, { type: 'turn.request', requestId: 'r1', text: 'a long job' });
  const grant = lastOf(alice, 'turn.granted')!;

  room.handle(b, { type: 'settings.change', change: { model: 'claude-haiku-5-5' } });
  assert.equal(room.snapshot().settings.model, 'claude-haiku-5-5');
  assert.equal(room.snapshot().turn?.turnId, grant.turnId, 'the turn that was running is still running');

  const moved = refusal(() => room.handle(b, { type: 'settings.change', change: { workspace: { repo: B, base: null, image: DEFAULT_IMAGE } } }));
  assert.equal(moved?.[0], 'turn_running');
  assert.match(moved![1], /once the turn that is running has finished/);
  assert.equal(refusal(() => room.handle(b, { type: 'settings.change', change: { workspace: null } }))?.[0], 'turn_running');
  // A change that names the repository along with something else is refused as a whole.
  assert.equal(refusal(() => room.handle(b, { type: 'settings.change', change: { effort: 'low', workspace: null } }))?.[0], 'turn_running');
  assert.equal(room.snapshot().settings.effort, 'medium');
  assert.equal(room.snapshot().settings.workspace?.repo, A);

  room.handle(a, { type: 'turn.commit', turnId: grant.turnId, text: 'done', transcript: 'T', sessionId: 's1', usage, model: null, mode: 'simulated', workspace: { rev: REV('a'), filesChanged: 1 } });
  room.handle(b, { type: 'settings.change', change: { workspace: { repo: B, base: null, image: DEFAULT_IMAGE } } });
  assert.equal(room.snapshot().settings.workspace?.repo, B);
  assert.equal(changes().length, 2);
});

test('a room that moves to another repository starts there from nothing, and picks up where it was when it comes back', () => {
  const { room, alice, bob, a, b, turn, changes } = setup({ workspace: { repo: A, base: 'dev', image: DEFAULT_IMAGE } });
  turn(a, alice, 'first', { workspace: { rev: REV('a'), filesChanged: 2 } });
  assert.equal(room.snapshot().workspaceRev, REV('a'));

  // To another repository: no commit of the room's there yet.
  room.handle(b, { type: 'settings.change', change: { workspace: { repo: B, base: null, image: DEFAULT_IMAGE } } });
  assert.equal(room.snapshot().workspaceRev, null);
  assert.deepEqual([changes()[0]!.before.workspace?.repo, changes()[0]!.after.workspace?.repo, changes()[0]!.workspaceRev], [A, B, null]);
  const inB = turn(b, bob, 'second', { workspace: { rev: REV('b'), filesChanged: 1 } });
  assert.equal(inB.workspaceRev, null, 'the first turn in the new repository starts from its base branch');
  assert.equal(room.snapshot().workspaceRev, REV('b'));

  // The conversation is the same one throughout.
  assert.equal(room.snapshot().transcriptRev, 2);
  assert.equal(room.snapshot().sessionId, 's1');

  // No repository at all: the room only talks.
  room.handle(a, { type: 'settings.change', change: { workspace: null } });
  assert.deepEqual([room.snapshot().settings.workspace, room.snapshot().workspaceRev, changes()[1]!.workspaceRev], [null, null, null]);
  assert.equal(refusal(() => room.handle(a, { type: 'turn.request', requestId: 'p1', text: '', pushed: true }))?.[0], 'empty', 'there is nothing to bring commits into');

  // Back to the first one. Its branch is where the room left it, and so is the branch it started from.
  room.handle(a, { type: 'settings.change', change: { workspace: { repo: A, base: null, image: DEFAULT_IMAGE } } });
  assert.equal(room.snapshot().workspaceRev, REV('a'));
  assert.deepEqual(room.snapshot().settings.workspace, { repo: A, base: 'dev', image: DEFAULT_IMAGE });
  assert.equal(changes()[2]!.workspaceRev, REV('a'));
  assert.equal(turn(a, alice, 'third').workspaceRev, REV('a'));

  // And the second one is remembered too.
  room.handle(a, { type: 'settings.change', change: { workspace: { repo: B, base: null, image: DEFAULT_IMAGE } } });
  assert.equal(room.snapshot().workspaceRev, REV('b'));

  // All of it survives the relay being restarted.
  const again = Room.fromJSON(JSON.parse(JSON.stringify(room.toJSON())));
  const carol = fakeConn();
  const c = again.join('key-alice', 'Alice', carol);
  assert.equal(again.snapshot().settings.workspace?.repo, B);
  again.handle(c, { type: 'settings.change', change: { workspace: { repo: A, base: null, image: DEFAULT_IMAGE } } });
  assert.equal(again.snapshot().workspaceRev, REV('a'));
  assert.equal(again.snapshot().settings.workspace?.base, 'dev');
});

test('the branch a room started from cannot be changed once it has a branch of its own there, but the container image can', () => {
  const { room, alice, a, turn, changes } = setup({ workspace: { repo: A, base: null, image: DEFAULT_IMAGE } });

  // Before the first commit nothing is fixed yet.
  room.handle(a, { type: 'settings.change', change: { workspace: { repo: A, base: 'dev', image: DEFAULT_IMAGE } } });
  assert.equal(room.snapshot().settings.workspace?.base, 'dev');
  turn(a, alice, 'first', { workspace: { rev: REV('a'), filesChanged: 1 } });

  const other = refusal(() => room.handle(a, { type: 'settings.change', change: { workspace: { repo: A, base: 'main', image: DEFAULT_IMAGE } } }));
  assert.equal(other?.[0], 'bad_settings');
  assert.match(other![1], /already has a branch of its own in that repository, started from dev, and carries on from it/);

  // Giving Claude a browser means another image. The files are the same ones, at the same commit.
  room.handle(a, { type: 'settings.change', change: { workspace: { repo: A, base: null, image: BROWSER_IMAGE } } });
  assert.deepEqual(room.snapshot().settings.workspace, { repo: A, base: 'dev', image: BROWSER_IMAGE });
  assert.equal(room.snapshot().workspaceRev, REV('a'));
  assert.equal(changes().at(-1)!.workspaceRev, REV('a'));

  // The same holds for a repository the room has left: coming back with another branch named is refused.
  room.handle(a, { type: 'settings.change', change: { workspace: null } });
  assert.equal(refusal(() => room.handle(a, { type: 'settings.change', change: { workspace: { repo: A, base: 'main', image: DEFAULT_IMAGE } } }))?.[0], 'bad_settings');
  assert.equal(room.snapshot().settings.workspace, null);
});

/* ---------- each person's copy of the room ---------- */

test("everyone's copy of the room follows a change, and a turn under way keeps the settings it started with", () => {
  const { room, bob, a, b } = setup({ workspace: { repo: A, base: null, image: DEFAULT_IMAGE } });
  const view = viewFromSnapshot(lastOf(bob, 'welcome')!.room);
  const started = view.settings;
  room.handle(a, { type: 'settings.change', change: { model: 'claude-fable-5-2', effort: 'max' } });
  room.handle(a, { type: 'settings.change', change: { workspace: { repo: B, base: null, image: DEFAULT_IMAGE } } });
  for (const msg of bob.sent) applyMessage(view, msg);
  assert.deepEqual(view.settings, room.snapshot().settings);
  assert.equal(view.workspaceRev, null);
  assert.equal(started.model, DEFAULT_SETTINGS.model, 'the object a running turn holds is not altered under it');

  // Someone who joins afterwards gets the room as it is now.
  const late = fakeConn();
  room.join('key-carol', 'Carol', late);
  assert.deepEqual(viewFromSnapshot(lastOf(late, 'welcome')!.room).settings, room.snapshot().settings);
  void b;
});

let seq = 0;
const ev = (event: Record<string, unknown>): RoomEvent => ({ seq: ++seq, ts: seq, ...event }) as RoomEvent;
const place = (repo: string | null) => (repo ? { repo, base: null, image: DEFAULT_IMAGE } : null);

test('the log can say which repository the room was in at any point, and whether it ever moved', () => {
  seq = 0;
  const events = [
    ev({ type: 'reply', turnId: 't1', memberId: 'a', text: '', workspace: { rev: REV('1'), filesChanged: 1 } }), // 1
    ev({ type: 'settings', memberId: 'a', before: { model: 'x' }, after: { model: 'y' } }), // 2
    ev({ type: 'settings', memberId: 'a', before: { workspace: place(A) }, after: { workspace: place(B) }, workspaceRev: null }), // 3
    ev({ type: 'reply', turnId: 't2', memberId: 'a', text: '', workspace: { rev: REV('2'), filesChanged: 1 } }), // 4
    ev({ type: 'settings', memberId: 'a', before: { workspace: place(B) }, after: { workspace: null }, workspaceRev: null }), // 5
    ev({ type: 'reply', turnId: 't3', memberId: 'a', text: '' }), // 6
    ev({ type: 'settings', memberId: 'a', before: { workspace: null }, after: { workspace: place(A) }, workspaceRev: REV('1') }), // 7
    ev({ type: 'reply', turnId: 't4', memberId: 'a', text: '', workspace: { rev: REV('3'), filesChanged: 1 } }), // 8
  ];
  const at = repositoryAt({ events, settings: { ...DEFAULT_SETTINGS, workspace: place(A) } });
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(at), [A, A, A, B, B, null, null, A]);
  assert.equal(repositoryMoved(events), true);
  assert.equal(repositoryMoved(events.slice(0, 2)), false, 'a change of model is not a move');
  // A room that never moved was always where it is.
  assert.deepEqual([1, 2].map(repositoryAt({ events: events.slice(0, 2), settings: { ...DEFAULT_SETTINGS, workspace: place(A) } })), [A, A]);
});

test('Claude is told of changes to web access and the repository since it last answered, and not of the model', () => {
  seq = 0;
  const events = [
    ev({ type: 'settings', memberId: 'a', before: { web: true }, after: { web: false } }), // 1
    ev({ type: 'prompt', turnId: 't1', memberId: 'a', text: 'first' }), // 2
    ev({ type: 'reply', turnId: 't1', memberId: 'a', text: 'one' }), // 3
    ev({ type: 'settings', memberId: 'b', before: { model: 'x', effort: 'low' }, after: { model: 'y', effort: 'high' } }), // 4
    ev({ type: 'settings', memberId: 'b', before: { workspace: null }, after: { workspace: place(A) }, workspaceRev: null }), // 5
    ev({ type: 'prompt', turnId: 't2', memberId: 'b', text: 'second' }), // 6
    ev({ type: 'turn_failed', turnId: 't2', memberId: 'b', reason: 'x' }), // 7
    ev({ type: 'settings', memberId: 'a', before: { web: false }, after: { web: true } }), // 8
    ev({ type: 'prompt', turnId: 't3', memberId: 'a', text: 'third' }), // 9
  ];
  assert.deepEqual(settingsFor(events, 2).map((e) => e.seq), [1]);
  assert.deepEqual(settingsFor(events, 6).map((e) => e.seq), [5], 'the model and the effort are not passed on');
  assert.deepEqual(settingsFor(events, 9).map((e) => e.seq), [5, 8], 'a turn that failed told Claude nothing, so its note is given again');
});

/* ---------- what Claude and the people are told ---------- */

test('Claude is told in plain words what a change of setup means for it', () => {
  assert.match(setupNote({ before: { web: true }, after: { web: false } }, 'Hunter')!, /^\[Hunter\] turned web access off\. You can no longer search the web/);
  assert.match(setupNote({ before: { web: false }, after: { web: true } }, 'Hunter')!, /turned web access on\. You can now search/);
  assert.equal(setupNote({ before: { model: 'x', effort: 'low' }, after: { model: 'y', effort: 'high' } }, 'Hunter'), null, 'the model is no business of the conversation');
  assert.match(setupNote({ before: { workspace: null }, after: { workspace: place(A) } }, 'Oleg')!, new RegExp(`gave the room a shared repository: ${A}\\. It is checked out at /workspace`));
  assert.match(setupNote({ before: { workspace: place(A) }, after: { workspace: null } }, 'Oleg')!, new RegExp(`took the room's shared repository away\\. There is no /workspace any more.*still in ${A}`));
  const moved = setupNote({ before: { workspace: place(A) }, after: { workspace: place(B) } }, 'Oleg')!;
  assert.match(moved, new RegExp(`moved the room to another repository: ${B}, in place of ${A}`));
  assert.match(moved, /was in the other repository, and none of it is here/);
  const image = setupNote({ before: { workspace: place(A) }, after: { workspace: { ...place(A)!, image: BROWSER_IMAGE } } }, 'Oleg')!;
  assert.match(image, /The repository at \/workspace is the same one, at the same commit, but the container is new/);

  // It reaches Claude ahead of everything else that comes with a message.
  const { text } = composePrompt('Hunter', 'carry on', [], true, { setup: [moved], chat: [{ speaker: 'Oleg', text: 'switched us over' }] });
  assert.ok(text.startsWith(`<room-settings>\n${moved}\n</room-settings>\n\n<room-chat>`));
  assert.ok(text.endsWith('[Hunter]: carry on'));
  assert.ok(!composePrompt('Hunter', 'carry on', [], true, { setup: [] }).text.includes('room-settings'));
});

const talkView = (events: RoomEvent[], repo: string | null): RoomView => ({
  id: 'k7m2-x9qd',
  settings: { ...DEFAULT_SETTINGS, workspace: place(repo) },
  members: [{ id: 'a', name: 'Oleg', online: true }, { id: 'b', name: '<b>Hunter</b>', online: true }],
  events,
  turn: null,
  queue: [],
  transcriptRev: 0,
  workspaceRev: null,
  tasks: [], host: null,
});

test('the log says what changed, and the Changes tool lists only the commits of the repository the room is in', () => {
  const said = (before: Partial<RoomSettings>, after: Partial<RoomSettings>, workspaceRev?: string | null) => settingsSaid({ before, after, ...(workspaceRev !== undefined ? { workspaceRev } : {}) });
  assert.deepEqual(said({ model: 'claude-opus-5-5', effort: 'medium' }, { model: 'claude-sonnet-5-5', effort: 'high' }).did, ['changed the model from Opus 5.5 to Sonnet 5.5', 'changed the effort from medium to high']);
  assert.deepEqual(said({ web: true }, { web: false }), { did: ['turned web access off'], after: '' });
  assert.deepEqual(said({ workspace: null }, { workspace: place(A) }, null).did, ['gave the room a shared repository, autobattler']);
  assert.deepEqual(said({ workspace: null }, { workspace: { ...place(A)!, image: BROWSER_IMAGE } }, null).did, ['gave the room a shared repository, autobattler, with a browser for Claude']);
  const move = said({ workspace: place(A) }, { workspace: place(B) }, REV('b'));
  assert.deepEqual(move.did, ['moved the room to pocket-foundry, from autobattler']);
  assert.match(move.after, /^The room has worked there before, and carries on from its own branch\. Each person's container is made for it/);
  assert.doesNotMatch(said({ workspace: place(A) }, { workspace: place(B) }, null).after, /worked there before/);
  assert.match(said({ workspace: place(A) }, { workspace: null }, null).did[0]!, /took away the shared repository, autobattler/);
  assert.deepEqual(said({ workspace: place(A) }, { workspace: { ...place(A)!, image: BROWSER_IMAGE } }, REV('a')).did, ['gave Claude a browser for testing the project']);
  assert.deepEqual(said({ workspace: { ...place(A)!, image: BROWSER_IMAGE } }, { workspace: place(A) }, REV('a')).did, ["took away Claude's browser"]);
  assert.deepEqual(said({ workspace: place(A) }, { workspace: { ...place(A)!, base: 'dev' } }, null).did, ['changed the branch the room starts from to dev']);

  seq = 0;
  const reply = (turnId: string, rev: string) => ev({ type: 'reply', turnId, memberId: 'a', text: '', usage, model: null, mode: 'simulated', workspace: { rev, filesChanged: 1 } });
  const events = [
    reply('t1', REV('1')),
    ev({ type: 'settings', memberId: 'a', before: { workspace: place(A) }, after: { workspace: place(B) }, workspaceRev: null }),
    reply('t2', REV('2')),
    ev({ type: 'settings', memberId: 'a', before: { workspace: place(B) }, after: { workspace: place(A) }, workspaceRev: REV('1') }),
    reply('t3', REV('3')),
  ];
  assert.deepEqual(commits(talkView(events, A)).map((c) => c.rev), [REV('3'), REV('1')], 'back in the first repository, its earlier commits count again');
  assert.deepEqual(commits(talkView(events.slice(0, 3), B)).map((c) => c.rev), [REV('2')]);
  assert.deepEqual(commits(talkView(events.slice(0, 2), B)), [], 'a room that has just moved has changed nothing there yet');
});

test('the Settings tool shows what the room has, offers a model it does not know by name, and never treats an address as markup', () => {
  const view = talkView([ev({ type: 'settings', memberId: 'b', before: { effort: 'low' }, after: { effort: 'medium' } })], 'https://github.com/acme/"><img src=x onerror=alert(1)>');
  view.settings = { ...view.settings, model: 'claude-next-9', web: false };
  const ctx = (more: Partial<ToolContext> = {}): ToolContext => ({
    view, me: 'a', preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
    setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0, ...more,
  });
  const tool = toolById('settings')!;
  assert.equal(tool.badge(ctx()), 'claude-next-9');
  assert.equal(tool.count(ctx()), 1, 'each change counts, so the rail can mark the tool when someone else made one');
  const closed = tool.body(ctx());
  assert.match(closed, /<option value="claude-next-9" selected>claude-next-9<\/option>/);
  assert.match(closed, /<option value="medium" selected>/);
  assert.match(closed, /id="set-web" data-setting="web" \/>/, 'web access is off, so the box is not ticked');
  assert.ok(!closed.includes('<img'), 'the address is text');
  assert.ok(!closed.includes('repo-form'));

  const asking = tool.body(ctx({ setup: { repoAsk: true, note: 'That branch name is not valid.' }, workspaceProblem: 'Docker is not running.' }));
  assert.match(asking, /id="repo-form"/);
  assert.match(asking, /That branch name is not valid\./);
  assert.match(asking, /This computer cannot run such a room yet\. Docker is not running\./);
  assert.match(asking, />Change repository<\/button>/);
  assert.match(asking, /Or carry on without a shared repository/);
  assert.ok(!asking.includes('<img'));

  // While a reply is under way the repository stays put, and the tool says so.
  view.turn = { turnId: 't', memberId: 'b', startedAt: 0, partial: '', activity: null };
  const busy = tool.body(ctx({ setup: { repoAsk: true, note: null } }));
  assert.match(busy, /can be changed once the reply under way has finished/);
  assert.match(busy, /<button class="primary" disabled>/);
  assert.doesNotMatch(busy, /id="set-model"[^>]*disabled/, 'the model can still be changed');

  // A room that only talks is offered a repository, not a change of one.
  const none = toolById('settings')!.body({ ...ctx({ setup: { repoAsk: true, note: null } }), view: { ...talkView([], null) } });
  assert.match(none, />Add repository<\/button>/);
  assert.ok(!none.includes('carry on without'));
});

/* ---------- two computers, through a relay ---------- */

interface Seat {
  session: RoomSession;
  messages: SessionMessage[];
  dataDir: string;
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seat(relayUrl: string, name: string, target: { create: true; settings?: Partial<RoomSettings> } | { join: string }, runner?: (dataDir: string) => TurnRunner): Seat {
  const dataDir = mkdtempSync(join(tmpdir(), `mp-${name}-`));
  const messages: SessionMessage[] = [];
  const session = new RoomSession({
    relayUrl,
    name,
    memberKey: `${name}-secret-key-0123456789`,
    target,
    runner: runner ? runner(dataDir) : new SimulatedRunner({ dataDir, wordDelayMs: 1 }),
    client: 'test',
    onMessage: (m) => messages.push(m),
  });
  return { session, messages, dataDir };
}
const replies = (s: Seat) => s.session.view!.events.filter((e): e is Extract<RoomEvent, { type: 'reply' }> => e.type === 'reply');

test("a change one person makes is what the other person's next message runs with", async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // Alice's replies come slowly enough for something to happen while one is under way.
  const alice = seat(url, 'Alice', { create: true }, (dataDir) => new SimulatedRunner({ dataDir, wordDelayMs: 25 }));
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! });
  await bob.session.start();
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });

  // Bob changes the model and the effort while Alice's reply is being written. Her turn finishes the way it started.
  alice.session.sendPrompt('a first question');
  await until(() => alice.session.busy && (alice.session.view!.turn?.partial.length ?? 0) > 0, "Alice's reply to start");
  bob.session.changeSettings({ model: 'claude-haiku-5-5', effort: 'low' });
  await until(() => alice.session.view!.settings.model === 'claude-haiku-5-5', 'the change to reach Alice');
  assert.ok(alice.session.busy, 'the change came while her turn was running');
  await until(() => replies(bob).length === 1, "Alice's reply", 20_000);
  assert.match(replies(bob)[0]!.text, new RegExp(`would use ${DEFAULT_SETTINGS.model} at ${DEFAULT_SETTINGS.effort} effort, with web access`));

  // The next message, whoever sends it, runs with what the room has now.
  alice.session.sendPrompt('a second question');
  await until(() => replies(bob).length === 2, "Alice's second reply", 20_000);
  assert.match(replies(bob)[1]!.text, /would use claude-haiku-5-5 at low effort, with web access/);
  assert.doesNotMatch(replies(bob)[1]!.text, /told of .* to the room's setup/, 'a change of model is not passed on to Claude');

  // Web access is, once.
  alice.session.changeSettings({ web: false });
  await until(() => bob.session.view!.settings.web === false, 'web access to be turned off for Bob');
  bob.session.sendPrompt('a third question');
  await until(() => replies(alice).length === 3, "Bob's reply");
  assert.match(replies(alice)[2]!.text, /would use claude-haiku-5-5 at low effort, without web access\. It was told of a change to the room's setup\./);
  bob.session.sendPrompt('a fourth question');
  await until(() => replies(alice).length === 4, "Bob's second reply");
  assert.doesNotMatch(replies(alice)[3]!.text, /told of/);

  // A change the relay turns down comes back to the person who asked, and to nobody else.
  bob.session.changeSettings({ effort: 'enormous' as never });
  await until(() => bob.messages.some((m) => m.type === 'local.error' && /effort level is not valid/.test(m.message)), 'Bob to be told');
  assert.ok(!alice.messages.some((m) => m.type === 'local.error'));
  assert.deepEqual(alice.session.view!.events, bob.session.view!.events, 'both people have the same log, changes included');
  assert.deepEqual(relay.rooms.get(room.id)!.snapshot().settings, { model: 'claude-haiku-5-5', effort: 'low', web: false, workspace: null });
});

/* ---------- with a real Docker engine and real git ---------- */

const created: string[] = [];
test.after(() => cleanUp(created));
const quiet = () => {};

/** A second repository, with files of its own, so it cannot be mistaken for the first. */
function otherRemote(): string {
  const bare = remote(false);
  const work = mkdtempSync(join(tmpdir(), 'mp-seed-'));
  git(work, 'init', '-q');
  writeFileSync(join(work, 'README.md'), '# Another project\n');
  writeFileSync(join(work, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(work, 'other.txt'), 'only in the second repository\n');
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'Start of another');
  git(work, 'push', '-q', bare, 'HEAD:refs/heads/main');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  return bare;
}

test("a computer clears out the old repository's files before it works in the new one", { skip }, async () => {
  const first = remote();
  const second = otherRemote();
  const room = `s${process.pid}-1`;
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-seat-'));
  const host = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
  const inFirst = { repo: `file://${first}`, base: null, image: IMAGE };
  const inSecond = { repo: `file://${second}`, base: null, image: IMAGE };
  const note = join(dataDir, 'rooms', room, 'workspace.json');
  const bare = join(dataDir, 'rooms', room, 'repo.git');

  const workspace = host.for(room, inFirst);
  created.push(workspace.container);
  const target = { docker, container: workspace.container };
  const start = await workspace.prepare(null, quiet);
  await writeFile(target, 'src/hello.txt', 'hello\n');
  await runCommand(target, 'mkdir -p node_modules/x && echo ignored > node_modules/x/index.js');
  const made = await workspace.finish(start, 'Alice: add a greeting', 'Alice');
  assert.deepEqual(JSON.parse(readFileSync(note, 'utf8')), { repo: inFirst.repo, image: IMAGE }, 'the computer notes which repository its copy holds');

  // The room moves. The same seat, pointed at the other repository.
  assert.equal(host.for(room, inSecond, true), workspace);
  const said: string[] = [];
  const there = await workspace.prepare(null, (a) => said.push(a));
  assert.equal(there, git(second, 'rev-parse', 'main'), 'it starts from the new repository');
  assert.ok(said.includes('Clearing out what this room worked on before'));
  assert.equal((await runCommand(target, 'cat other.txt; ls')).text, 'only in the second repository\nREADME.md\nother.txt', 'nothing of the old project is left, ignored files included');
  assert.equal((await runCommand(target, 'git rev-list --all --count')).text, '1', "the old repository's history is not in the container either");
  assert.equal((await host.for(room, inSecond, true).changes(there!)).files.length > 0, true);
  await writeFile(target, 'notes.md', 'in the second\n');
  const second1 = await workspace.finish(there, 'Alice: a note', 'Alice');
  assert.equal(git(second, 'rev-parse', roomBranch(room)), second1.rev, "the commit went to the room's branch in the new repository");
  assert.equal(git(first, 'rev-parse', roomBranch(room)), made.rev, 'and the old repository is as the room left it');
  assert.deepEqual(JSON.parse(readFileSync(note, 'utf8')), { repo: inSecond.repo, image: IMAGE });

  // And back: the files are the ones the room left there, fetched again.
  host.for(room, inFirst, true);
  assert.equal(await workspace.prepare(made.rev, quiet), made.rev);
  assert.equal((await runCommand(target, 'cat src/hello.txt; ls node_modules 2>&1 | head -1')).text, "hello\nls: cannot access 'node_modules': No such file or directory");

  // Another image for the same repository: a new container, and this computer's copy of the repository is kept.
  const alias = `mp-settings-test:${process.pid}`;
  await docker.must(['tag', IMAGE, alias], 'tagging the test image');
  try {
    writeFileSync(join(bare, 'kept-by-test'), '');
    await runCommand(target, 'mkdir -p node_modules && touch node_modules/stale /tmp/outside');
    host.for(room, { ...inFirst, image: alias }, true);
    assert.equal(await workspace.prepare(made.rev, quiet), made.rev);
    assert.equal((await runCommand(target, 'cat src/hello.txt; ls node_modules /tmp/outside 2>/dev/null | wc -l')).text, 'hello\n0', 'a new container, with the same commit in it');
    assert.ok(existsSync(join(bare, 'kept-by-test')), 'nothing had to be fetched again');
    // The same again is nothing to do.
    const again: string[] = [];
    await workspace.prepare(made.rev, (a) => again.push(a));
    assert.ok(!again.includes('Clearing out what this room worked on before'));
  } finally {
    await docker.cli(['rm', '-f', workspace.container]);
    await docker.cli(['rmi', alias]);
  }
});

test('a copy made before notes were kept is trusted only in a room that never moved', { skip }, async () => {
  const first = remote();
  const room = `s${process.pid}-2`;
  const dataDir = mkdtempSync(join(tmpdir(), 'mp-seat-'));
  const settings = { repo: `file://${first}`, base: null, image: IMAGE };
  const note = join(dataDir, 'rooms', room, 'workspace.json');
  const fresh = () => new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });

  const before = fresh().for(room, settings);
  created.push(before.container);
  const target = { docker, container: before.container };
  const base = await before.prepare(null, quiet);
  await writeFile(target, 'src/hello.txt', 'hello\n');
  const start = (await before.finish(base, 'Alice: add a greeting', 'Alice')).rev;
  await runCommand(target, 'mkdir -p node_modules && touch node_modules/mine');

  // As an older build left it: a container and files, and no note of what they are.
  rmSync(note);
  const said: string[] = [];
  await fresh().for(room, settings, false).prepare(start, (a) => said.push(a));
  assert.ok(!said.includes('Clearing out what this room worked on before'));
  assert.equal((await runCommand(target, 'ls node_modules')).text, 'mine', 'the room never moved, so what is here is its repository');
  assert.ok(existsSync(note), 'and now there is a note');

  // The same, in a room that moved while this computer was away: what is here could be the other repository.
  rmSync(note);
  await fresh().for(room, settings, true).prepare(start, (a) => said.push(a));
  assert.ok(said.includes('Clearing out what this room worked on before'));
  assert.equal((await runCommand(target, 'cat src/hello.txt; ls node_modules 2>/dev/null | wc -l')).text, 'hello\n0', 'the files are fetched again, and nothing else is left');
});

test('a room that only talked is given a repository, moves to another, and comes back', { skip }, async (t) => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const first = remote();
  const second = otherRemote();
  const inFirst = { repo: `file://${first}`, base: null, image: IMAGE };
  const inSecond = { repo: `file://${second}`, base: null, image: IMAGE };
  const hosts: WorkspaceHost[] = [];
  const withWorkspace = (dataDir: string) => {
    const workspaces = new WorkspaceHost({ dataDir, docker, blockLocalNetwork: false });
    hosts.push(workspaces);
    return new SimulatedRunner({ dataDir, wordDelayMs: 1, workspaces });
  };
  const alice = seat(url, 'Alice', { create: true }, withWorkspace);
  const room = await alice.session.start();
  const bob = seat(url, 'Bob', { join: room.code! }, withWorkspace);
  await bob.session.start();
  for (const host of hosts) created.push(host.for(room.id, inFirst, false, room.branch).container);
  t.after(async () => {
    alice.session.close();
    bob.session.close();
    await relay.close();
  });
  const branch = roomBranch(room);

  alice.session.sendPrompt('what should we build?');
  await until(() => replies(bob).length === 1, 'the first reply');
  assert.equal(replies(bob)[0]!.workspace, undefined, 'a room that only talks changes no files');

  // Bob gives the room a repository. Alice's next message works in it, and Claude is told it has one now.
  bob.session.changeSettings({ workspace: inFirst });
  await until(() => alice.session.view!.settings.workspace?.repo === inFirst.repo, 'the repository to reach Alice');
  alice.session.sendPrompt('start the notes');
  await until(() => replies(bob).length === 2, "Alice's reply in the repository", 90_000);
  const one = replies(bob)[1]!;
  assert.equal(git(first, 'rev-parse', branch), one.workspace!.rev);
  assert.match(one.text, /told of a change to the room's setup/);
  assert.equal(git(first, 'show', `${branch}:co-op-mode-notes.md`), '- Alice: start the notes');

  // On to the second repository. Bob's computer has never had a container for this room.
  alice.session.changeSettings({ workspace: inSecond });
  await until(() => bob.session.view!.settings.workspace?.repo === inSecond.repo && bob.session.view!.workspaceRev === null, 'the move to reach Bob');
  bob.session.sendPrompt('notes for the other project');
  await until(() => replies(alice).length === 3, "Bob's reply in the second repository", 90_000);
  const two = replies(alice)[2]!;
  assert.equal(git(second, 'rev-parse', branch), two.workspace!.rev);
  assert.equal(git(second, 'show', `${branch}:co-op-mode-notes.md`), '- Bob: notes for the other project', 'the notes of the first project did not come along');
  assert.equal(git(second, 'show', `${branch}:other.txt`), 'only in the second repository');
  assert.equal(git(first, 'rev-parse', branch), one.workspace!.rev, 'the first repository is as the room left it');
  assert.deepEqual(commits(alice.session.view!).map((c) => c.rev), [two.workspace!.rev], 'only the commits of the repository the room is in are listed');

  // Alice's computer had a container for the first repository. Her turn in the second one starts clean.
  alice.session.sendPrompt('and mine');
  await until(() => replies(bob).length === 4, "Alice's reply in the second repository", 90_000);
  assert.ok(alice.messages.some((m) => m.type === 'turn.activity' && m.text === 'Clearing out what this room worked on before'));
  assert.equal(git(second, 'show', `${branch}:co-op-mode-notes.md`), '- Bob: notes for the other project\n- Alice: and mine');

  // Back to the first. The room carries on from its own branch there.
  bob.session.changeSettings({ workspace: inFirst });
  await until(() => alice.session.view!.workspaceRev === one.workspace!.rev, 'the room to be back where it left the first repository');
  bob.session.sendPrompt('more notes');
  await until(() => replies(alice).length === 5, "Bob's reply back in the first repository", 90_000);
  assert.equal(git(first, 'show', `${branch}:co-op-mode-notes.md`), '- Alice: start the notes\n- Bob: more notes');
  assert.equal(commits(bob.session.view!).length, 2);
  assert.match(replies(alice)[4]!.text, /told of a change to the room's setup/, 'only the move back is news: the move away was passed on with the message after it');

  // And without one again: the conversation carries on, and no files change.
  alice.session.changeSettings({ workspace: null });
  await until(() => bob.session.view!.settings.workspace === null, 'the repository to be taken away');
  bob.session.sendPrompt('just talking now');
  await until(() => replies(alice).length === 6, 'a reply with no repository');
  assert.equal(replies(alice)[5]!.workspace, undefined);
  assert.match(replies(alice)[5]!.text, /turn 6 in the room/, 'it was one conversation throughout');
});

test("a room still finds its files after its branch was merged and deleted, and the next turn puts the branch back", { skip }, async () => {
  const bare = remote();
  // What GitHub allows by default: a commit that is still part of the repository can be asked for by its own name.
  git(bare, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
  const room = `s${process.pid}-3`;
  const settings = { repo: `file://${bare}`, base: null, image: IMAGE };
  const seatAt = () => new WorkspaceHost({ dataDir: mkdtempSync(join(tmpdir(), 'mp-seat-')), docker, blockLocalNetwork: false }).for(room, settings);
  const alice = seatAt();
  created.push(alice.container);
  const start = await alice.prepare(null, quiet);
  await writeFile({ docker, container: alice.container }, 'src/hello.txt', 'hello\n');
  const made = await alice.finish(start, 'Alice: add a greeting', 'Alice');

  // Merged into main, and the room's branch deleted, as the button on a merged pull request does.
  git(bare, 'update-ref', 'refs/heads/main', made.rev!);
  git(bare, 'update-ref', '-d', `refs/heads/${roomBranch(room)}`);

  // A computer that has nothing of the room yet, as after the room moved away and came back.
  const bob = seatAt();
  created.push(bob.container);
  assert.equal(await bob.prepare(made.rev, quiet), made.rev);
  await writeFile({ docker, container: bob.container }, 'src/more.txt', 'more\n');
  const next = await bob.finish(made.rev, 'Bob: more', 'Bob');
  assert.equal(git(bare, 'rev-parse', roomBranch(room)), next.rev, 'the branch is back, one commit on from where it was');

  // A commit the repository has really lost is said plainly.
  const gone = 'd'.repeat(40);
  await assert.rejects(seatAt().changes(gone), new RegExp(`no longer has it, on the ${roomBranch('')}s\\d+-3 branch or anywhere else`));
});
