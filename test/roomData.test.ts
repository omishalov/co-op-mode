import assert from 'node:assert/strict';
import test from 'node:test';
import type { Attachment, RoomEvent, TurnUsage } from '../src/protocol.ts';
import { DEFAULT_SETTINGS } from '../src/protocol.ts';
import type { RoomView } from '../src/roomState.ts';
import { matchCommands } from '../src/ui/commands.ts';
import { commits, githubPage, repoName, sharedFiles, tab, visuals } from '../src/ui/roomData.ts';
import { TOOLS, toolsFor } from '../src/ui/tools.ts';

const usage = (over: Partial<TurnUsage> = {}) =>
  ({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 120, costUsd: null, durationMs: 1000, ...over }) as TurnUsage;

let seq = 0;
const prompt = (memberId: string, turnId: string, text: string, attachments?: Attachment[]): RoomEvent => ({
  seq: seq++,
  ts: 1000 + seq,
  type: 'prompt',
  turnId,
  memberId,
  text,
  ...(attachments ? { attachments } : {}),
});
const reply = (memberId: string, turnId: string, text: string, more: Partial<Extract<RoomEvent, { type: 'reply' }>> = {}): RoomEvent => ({
  seq: seq++,
  ts: 1000 + seq,
  type: 'reply',
  turnId,
  memberId,
  text,
  usage: usage(),
  model: 'claude-opus-5-5',
  mode: 'simulated',
  ...more,
});

function room(events: RoomEvent[], repo: string | null = 'https://github.com/acme/autobattler.git'): RoomView {
  return {
    id: 'k7m2-x9qd',
    settings: { ...DEFAULT_SETTINGS, workspace: repo ? { repo, base: null, image: 'node:22-bookworm' } : null },
    members: [
      { id: 'a', name: 'Oleg', online: true },
      { id: 'b', name: 'Hunter', online: false },
    ],
    events,
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
  };
}

const REV1 = '1'.repeat(40);
const REV2 = '2'.repeat(40);
const picture = { id: '00000000-0000-4000-8000-000000000001', name: 'mockup.png', kind: 'image' as const, size: 2048 };
const notes = { id: '00000000-0000-4000-8000-000000000002', name: 'notes.md', kind: 'text' as const, size: 300 };

const VISUAL = '```visual\n<p>one</p>\n```';

const talk = (): RoomView =>
  room([
    { seq: seq++, ts: 1000, type: 'joined', memberId: 'a', name: 'Oleg' },
    prompt('a', 't1', 'Start the battle loop', [picture]),
    reply('a', 't1', `Done.\n\n${VISUAL}`, { workspace: { rev: REV1, filesChanged: 3 }, usage: usage({ costUsd: 0.31, contextTokens: 400 }) }),
    prompt('b', 't2', 'What does the loop do?'),
    reply('b', 't2', 'It trades hits.', { usage: usage({ contextTokens: 650 }) }),
    prompt('b', 't3', 'Add a shop phase'),
    reply('b', 't3', `Added.\n\n${VISUAL}\n\nand\n\n${VISUAL}`, { workspace: { rev: REV2, filesChanged: 1 }, attachments: [notes], usage: usage({ contextTokens: 900 }) }),
    prompt('a', 't4', 'One more'),
    { seq: seq++, ts: 2000, type: 'turn_failed', turnId: 't4', memberId: 'a', reason: 'Stopped.' },
  ]);

test('the Changes tool lists the turns that changed files, newest first, with what was asked', () => {
  const made = commits(talk());
  assert.deepEqual(
    made.map((c) => [c.rev, c.filesChanged, c.memberId, c.ask]),
    [
      [REV2, 1, 'b', 'Add a shop phase'],
      [REV1, 3, 'a', 'Start the battle loop'],
    ],
    'a reply that changed nothing, and a turn that failed, are not changes',
  );
  assert.deepEqual(commits(room([])), []);
});

test('the Files tool gathers what people attached and what Claude shared', () => {
  const files = sharedFiles(talk());
  assert.deepEqual(
    files.map((f) => [f.file.name, f.memberId, f.fromClaude]),
    [
      ['notes.md', 'b', true],
      ['mockup.png', 'a', false],
    ],
  );
});

test('the Visuals tool finds every visual, with the address the app serves it at', () => {
  const view = talk();
  const found = visuals(view);
  const replies = view.events.filter((e) => e.type === 'reply');
  assert.deepEqual(
    found.map((v) => [v.seq, v.index, v.memberId]),
    [
      [replies[0]!.seq, 0, 'a'],
      [replies[2]!.seq, 0, 'b'],
      [replies[2]!.seq, 1, 'b'],
    ],
  );
});

test('the tab adds up what each person has used, and prices only what came with a price', () => {
  const { rows, context, total } = tab(talk());
  assert.deepEqual(rows.get('a'), { turns: 1, tokens: 120, cost: 0.31, priced: true });
  assert.deepEqual(rows.get('b'), { turns: 2, tokens: 240, cost: 0, priced: false });
  assert.deepEqual(total, { turns: 3, tokens: 360, cost: 0.31, priced: true });
  assert.equal(context, 900, 'the length of the conversation is what the newest reply reported');
});

test('a repository on GitHub gets links, however its address is written', () => {
  for (const address of ['https://github.com/acme/autobattler', 'https://github.com/acme/autobattler.git', 'git@github.com:acme/autobattler.git', 'ssh://git@github.com/acme/autobattler']) {
    assert.equal(githubPage(address), 'https://github.com/acme/autobattler', address);
    assert.equal(repoName(address), 'autobattler', address);
  }
  assert.equal(githubPage('https://gitlab.com/acme/autobattler.git'), null);
  assert.equal(githubPage('https://github.com/acme/autobattler/issues'), null);
  assert.equal(repoName('file:///srv/git/shared.git'), 'shared');
});

test('a room that only talks has no tools that need a repository', () => {
  assert.deepEqual(toolsFor(room([], null)).map((t) => t.id), ['files', 'visuals', 'tab']);
  assert.deepEqual(toolsFor(room([])).map((t) => t.id), ['preview', 'changes', 'files', 'visuals', 'tab']);
  assert.equal(new Set(TOOLS.map((t) => t.id)).size, TOOLS.length, 'every tool has a name of its own, because the slash command is that name');
});

test('a tool draws itself from the room, and what people wrote is never markup', () => {
  const view = talk();
  view.members[1]!.name = '<b>Hunter</b>';
  view.events.push(prompt('b', 't5', '<img src=x onerror=alert(1)>'), reply('b', 't5', 'ok', { workspace: { rev: '3'.repeat(40), filesChanged: 2 } }));
  const ctx = { view, me: 'a', preview: { state: 'off' as const }, previewLoads: 0, visualPick: null, visualKey: 'key', onThisComputer: true, fileUrl: (id: string) => `/file/${id}`, seat: () => 0 };
  for (const tool of toolsFor(view)) {
    const html = tool.body(ctx) + tool.controls(ctx) + tool.badge(ctx);
    assert.ok(!/<img src=x|<b>Hunter/.test(html), `${tool.id} shows text as text`);
  }
  const changes = TOOLS.find((t) => t.id === 'changes')!;
  assert.match(changes.body(ctx), /https:\/\/github\.com\/acme\/autobattler\/commit\/3{40}/);
  assert.match(changes.controls(ctx), /https:\/\/github\.com\/acme\/autobattler\/tree\/multiplayer\/k7m2-x9qd/);
  assert.equal(changes.badge(ctx), '3');
  const shown = TOOLS.find((t) => t.id === 'visuals')!;
  const newest = visuals(view).at(-1)!;
  assert.match(shown.body(ctx), new RegExp(`src="/visual/${newest.seq}/${newest.index}\\?k=key" sandbox="allow-scripts"`), 'the newest visual, sealed as it is in the conversation');
  assert.match(shown.body({ ...ctx, visualPick: `${visuals(view)[0]!.seq}/0` }), new RegExp(`src="/visual/${visuals(view)[0]!.seq}/0\\?k=key"`));

  const preview = TOOLS.find((t) => t.id === 'preview')!;
  assert.match(preview.body(ctx), /data-action="preview-on"/);
  const running = { ...ctx, preview: { state: 'on' as const, address: 'http://127.0.0.1:32768/', rev: REV2 } };
  const frame = preview.body(running);
  assert.match(frame, /<iframe class="stage" src="http:\/\/127\.0\.0\.1:32768\/"/);
  assert.ok(!/allow-top-navigation/.test(frame), 'the project cannot take the page over');
  assert.notEqual(preview.body({ ...running, previewLoads: 1 }), frame, 'asking to reload makes the frame again');
  assert.notEqual(preview.body({ ...running, preview: { ...running.preview, rev: REV1 } }), frame, 'and so does a new commit');
  assert.equal(preview.badge(running), 'running');
  assert.ok(!/<iframe/.test(preview.body({ ...running, onThisComputer: false })), 'a phone on the network is not sent to an address only this computer has');
});

test('a draft is a command only while it is a slash and the start of a command name', () => {
  const commands = [
    { name: 'preview', about: '' },
    { name: 'files', about: '' },
    { name: 'tab', about: '' },
  ];
  const names = (draft: string) => matchCommands(draft, commands)?.map((c) => c.name) ?? null;
  assert.deepEqual(names('/'), ['preview', 'files', 'tab']);
  assert.deepEqual(names('/f'), ['files']);
  assert.deepEqual(names('/FILES'), ['files']);
  assert.deepEqual(names('/files'), ['files']);
  for (const message of ['', 'hello', ' /files', '/files please', '/etc/hosts looks wrong', '/zzz', 'see /files', '/files\n']) {
    assert.equal(names(message), null, JSON.stringify(message));
  }
});
