import assert from 'node:assert/strict';
import test from 'node:test';
import type { UiMessage } from '../src/client/app.ts';
import type { RoomView } from '../src/roomState.ts';
import { canFoldTalk, talkNews, talkShownFolded } from '../src/ui/talkFold.ts';
import { newChangesState, previewChanged, toolById, type ToolContext } from '../src/ui/tools.ts';

/* ---------- the preview's frame is loaded again only when the person asks ---------- */

const ADDRESS = 'http://127.0.0.1:50123/';
const REV1 = 'a'.repeat(40);
const REV2 = 'b'.repeat(40);

const ctx = (more: Partial<ToolContext> = {}): ToolContext => ({
  view: {} as RoomView, me: 'a', preview: { state: 'on', address: ADDRESS, rev: REV1 }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
  setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0, ...more,
});
const preview = toolById('preview')!;

test("the Preview's frame is drawn the same when only the commit changes, so a turn does not load it again", () => {
  const before = preview.body(ctx());
  assert.match(before, /<iframe class="stage" src="http:\/\/127\.0\.0\.1:50123\/"/);
  const after = preview.body(ctx({ preview: { state: 'on', address: ADDRESS, rev: REV2 } }));
  assert.equal(after, before, 'the page paints a part again only when its markup changes, and a new frame loads the project again');
  assert.ok(!before.includes(REV1), 'the commit is not part of the frame');
  assert.notEqual(preview.body(ctx({ previewLoads: 1 })), before, 'Reload makes a new frame');
  assert.notEqual(preview.body(ctx({ preview: { state: 'on', address: 'http://127.0.0.1:50999/', rev: REV1 } })), before, 'so does another address');
});

test('the Reload button is marked when the project changed since the frame was loaded, and not otherwise', () => {
  const marked = /data-action="preview-reload" data-changed/;
  // The frame was loaded at the commit the preview is at: nothing to say.
  const same = preview.controls(ctx({ previewShown: REV1 }));
  assert.doesNotMatch(same, marked);
  assert.match(same, />Reload<\/button>/);
  assert.match(same, /at commit aaaaaaa/);
  // A turn moved the project on.
  const moved = preview.controls(ctx({ preview: { state: 'on', address: ADDRESS, rev: REV2 }, previewShown: REV1 }));
  assert.match(moved, marked);
  assert.match(moved, /title="The project has changed since the preview was loaded\. Reload to see it\."/);
  assert.match(moved, /<span class="sr">, the project has changed<\/span>/);
  assert.match(moved, /at commit aaaaaaa/, 'the note says what the frame shows, which is the commit it was loaded at');
  assert.match(moved, /The project is now at commit bbbbbbb\./);
  // Reloaded: the page remembers the commit the new frame was loaded at, and the mark is gone.
  assert.doesNotMatch(preview.controls(ctx({ preview: { state: 'on', address: ADDRESS, rev: REV2 }, previewShown: REV2 })), marked);
  // With no frame there is nothing to compare, and a room with no commit yet that gets its first one has changed.
  assert.doesNotMatch(preview.controls(ctx({ previewShown: undefined })), marked);
  assert.match(preview.controls(ctx({ preview: { state: 'on', address: ADDRESS, rev: REV2 }, previewShown: null })), marked);
});

test('whether the project changed since the frame was loaded', () => {
  assert.equal(previewChanged({ state: 'on', rev: REV1 }, REV1), false);
  assert.equal(previewChanged({ state: 'on', rev: REV2 }, REV1), true);
  assert.equal(previewChanged({ state: 'on', rev: REV1 }, undefined), false, 'no frame');
  assert.equal(previewChanged({ state: 'on' }, null), false, 'no commit then, none now');
  assert.equal(previewChanged({ state: 'starting', rev: REV2 }, REV1), false, 'a preview that is not running shows no frame');
});

/* ---------- folding the conversation away ---------- */

test('the conversation can be folded only on a wide screen, beside an open tool', () => {
  assert.equal(canFoldTalk(1, false), true);
  assert.equal(canFoldTalk(2, false), true);
  assert.equal(canFoldTalk(0, false), false, 'with no tool open the page would be empty');
  assert.equal(canFoldTalk(1, true), false, 'a small screen has its tabs');
  assert.equal(talkShownFolded(true, 1, false), true);
  assert.equal(talkShownFolded(false, 1, false), false);
  assert.equal(talkShownFolded(true, 0, false), false);
  assert.equal(talkShownFolded(true, 1, true), false, 'the choice is kept, and ignored on a small screen');
});

test('what brings a folded conversation back, and what only marks its strip', () => {
  const at = (msg: unknown, turnBefore: string | null = null) => talkNews(msg as UiMessage, 'me', turnBefore);
  const base = { seq: 1, ts: 0 };
  // The person has to act: a message of theirs that failed, or was not sent and is back in the message box.
  assert.equal(at({ type: 'event', event: { ...base, type: 'turn_failed', turnId: 't', memberId: 'me', reason: 'x' } }), 'open');
  assert.equal(at({ type: 'local.dropped', text: 'hello', reason: 'Not connected.' }), 'open');
  assert.equal(at({ type: 'local.dropped', text: '', reason: 'x', pushed: true }), 'open');
  // Something to read when they choose.
  assert.equal(at({ type: 'event', event: { ...base, type: 'turn_failed', turnId: 't', memberId: 'other', reason: 'x' } }), 'mark');
  assert.equal(at({ type: 'event', event: { ...base, type: 'prompt', turnId: 't', memberId: 'other', text: 'hi' } }), 'mark');
  assert.equal(at({ type: 'event', event: { ...base, type: 'prompt', turnId: 't', memberId: 'me', text: 'hi' } }), 'mark', 'their own message starting: they sent it, and folded to watch');
  assert.equal(at({ type: 'event', event: { ...base, type: 'reply', turnId: 't', memberId: 'other', text: 'done' } }), 'mark');
  assert.equal(at({ type: 'local.error', message: 'Something did not work.' }), 'mark');
  assert.equal(at({ type: 'turn.state', turn: { turnId: 't2' }, queue: [] }, 't1'), 'mark', 'a turn started');
  assert.equal(at({ type: 'turn.state', turn: null, queue: [] }, 't1'), 'mark', 'a turn ended');
  // Nothing new in the conversation.
  assert.equal(at({ type: 'turn.state', turn: { turnId: 't1' }, queue: [] }, 't1'), null, 'the same turn, with a message gone from the line');
  // The line of waiting messages is above the message box, which a folded conversation hides.
  const line = (...ids: string[]) => ids.map((requestId) => ({ requestId, memberId: 'x', queuedAt: 0, text: '', plus: [] }));
  assert.equal(talkNews({ type: 'turn.state', turn: null, queue: line('r1', 'r2') } as UiMessage, 'me', null, ['r1']), 'mark', 'a message joined the line');
  assert.equal(talkNews({ type: 'turn.state', turn: null, queue: line('r2', 'r1') } as UiMessage, 'me', null, ['r1', 'r2']), null, 'the same messages, in another order or with a +1: the move itself is the news');
  assert.equal(at({ type: 'event', event: { ...base, type: 'moved', memberId: 'other', owner: 'me', place: 1, ahead: null } }), 'mark', 'someone moved a message');
  assert.equal(at({ type: 'event', event: { ...base, type: 'steer', turnId: 't', memberId: 'other', text: 'also this', at: 0 } }), 'mark', 'someone added to the running turn');
  assert.equal(at({ type: 'event', event: { ...base, type: 'chat', memberId: 'other', text: 'hi' } }), null, 'the room chat has its own mark');
  assert.equal(at({ type: 'turn.delta', turnId: 't', text: 'more' }), null);
  assert.equal(at({ type: 'local.preview', state: 'on', address: 'x', rev: 'y' }), null);
});
