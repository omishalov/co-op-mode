import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomEvent } from '../src/protocol.ts';
import { DEFAULT_NOTIFY, nudgeFor, wanted } from '../src/ui/notify.ts';

let seq = 0;
const ev = (event: Record<string, unknown>): RoomEvent => ({ seq: ++seq, ts: seq, ...event }) as RoomEvent;
const names: Record<string, string> = { a: 'Oleg', b: 'Hunter' };
const tell = (event: RoomEvent) => nudgeFor(event, 'a', (id) => names[id] ?? 'Someone');

test('a person is called back for replies, for their own message failing, and for room chat from others', () => {
  assert.deepEqual(tell(ev({ type: 'reply', turnId: 't', memberId: 'a', text: '**Done.** The shop now costs gold.' })), { title: 'Claude has replied to you', body: 'Done. The shop now costs gold.', mine: true });
  assert.deepEqual(tell(ev({ type: 'reply', turnId: 't', memberId: 'b', text: 'ok' })), { title: 'Claude has replied to Hunter', body: 'ok', mine: false });
  assert.equal(tell(ev({ type: 'turn_failed', turnId: 't', memberId: 'a', reason: 'Stopped after 30 minutes.' }))!.title, 'Your message got no reply');
  assert.equal(tell(ev({ type: 'turn_failed', turnId: 't', memberId: 'b', reason: 'x' })), null, "someone else's failure is theirs to hear about");
  assert.deepEqual(tell(ev({ type: 'chat', memberId: 'b', text: 'should units cost gold?' })), { title: 'Hunter in the room chat', body: 'should units cost gold?', mine: false });

  // Nothing a person did themselves is news to them, and neither is the room's housekeeping.
  assert.equal(tell(ev({ type: 'chat', memberId: 'a', text: 'yes' })), null);
  assert.equal(tell(ev({ type: 'prompt', turnId: 't', memberId: 'b', text: 'hello' })), null);
  assert.equal(tell(ev({ type: 'joined', memberId: 'b', name: 'Hunter' })), null);
  assert.equal(tell(ev({ type: 'settings', memberId: 'b', before: { web: true }, after: { web: false } })), null);
  assert.equal(tell(ev({ type: 'reply', turnId: 't', memberId: 'a', text: 'Brought in 2 commits', pushed: true })), null, 'their own commits, brought in by themselves');
  assert.equal(tell(ev({ type: 'reply', turnId: 't', memberId: 'b', text: 'Brought in 2 commits', pushed: true }))!.title, 'Hunter changed the files');
  assert.equal(tell(ev({ type: 'reply', turnId: 't', memberId: 'b', text: 'note', fresh: true }))!.title, 'Hunter started the conversation afresh');
});

test('what is shown of a reply is short, plain text', () => {
  const long = tell(ev({ type: 'reply', turnId: 't', memberId: 'a', text: `# Plan\n\n\`\`\`js\nconst secret = 1;\n\`\`\`\n\n${'word '.repeat(80)}` }))!;
  assert.ok(long.body.startsWith('Plan word word'), 'markup and code are left out');
  assert.ok(long.body.length <= 140 && long.body.endsWith('…'));
});

test("replies to other people can be switched off; one's own and the room chat cannot", () => {
  const mine = { title: '', body: '', mine: true };
  const theirs = { title: '', body: '', mine: false };
  assert.equal(DEFAULT_NOTIFY.others, true);
  assert.equal(wanted(theirs, { ...DEFAULT_NOTIFY, others: false }, false), false);
  assert.equal(wanted(theirs, { ...DEFAULT_NOTIFY, others: false }, true), true, 'chat is always from someone else, and always worth hearing');
  assert.equal(wanted(mine, { ...DEFAULT_NOTIFY, others: false }, false), true);
  assert.equal(wanted(theirs, DEFAULT_NOTIFY, false), true);
});
