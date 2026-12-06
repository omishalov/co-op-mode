import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, type RelayMessage, type RoomEvent } from '../src/protocol.ts';
import { MemoryFileStore, RelayError, Room, type Conn } from '../src/relay/room.ts';
import type { RoomView } from '../src/roomState.ts';
import { CLOUD_HOST, CLOUD_LINE_WAKING, cloudAwaySaid, cloudHostEventSaid, cloudNow, cloudTag, hostNamed, isCloudSeat } from '../src/ui/cloud.ts';
import { escapeHtml } from '../src/ui/markdown.ts';
import { lineUpHtml, waitsForHost } from '../src/ui/queue.ts';
import { newChangesState, toolById, type ToolContext } from '../src/ui/tools.ts';

/*
  Rooms hosted in the cloud together with the two other features of this version: a seat in a browser, with nothing
  installed, and rooms on OpenAI. What is said of a cloud room's machine is said in one place (src/ui/cloud.ts), for the
  room's page in the app and in a browser, and for the watch page.
*/

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A cloud room as a page holds it: Ada with the app, Sam in a browser, and the Cloud seat as its host. */
function cloudView(): RoomView {
  const on: RoomEvent = { seq: 2, ts: 0, type: 'host', memberId: 'c', on: true, limitUsd: 5, cloud: true };
  return {
    id: 'k7m2-x9qd',
    code: 'k7m2-x9qd-4hwn',
    settings: { ...DEFAULT_SETTINGS },
    members: [
      { id: 'c', name: 'Cloud', online: false },
      { id: 'a', name: 'Ada', online: true },
      { id: 's', name: 'Sam', online: true, browser: true },
    ],
    events: [{ seq: 1, ts: 0, type: 'joined', memberId: 'c', name: 'Cloud' }, on],
    turn: null,
    queue: [],
    transcriptRev: 0,
    workspaceRev: null,
    tasks: [],
    host: { memberId: 'c', limitUsd: 5, since: 0, cloud: true, away: true },
  };
}

const ctxFor = (view: RoomView, me: string, browser: boolean): ToolContext => ({
  view, me, preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'k', changes: newChangesState(), freshAsk: false,
  setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: !browser, fileUrl: (id) => `/file/${id}`, seat: () => 0, browser,
});

test("a cloud room's machine is asleep, waking up or awake, in the same words for the app, a browser and the watch page", () => {
  const view = cloudView();
  const name = (id: string) => view.members.find((m) => m.id === id)!.name;

  // Asleep is its usual state: away, with nothing waiting.
  assert.equal(cloudNow(view), 'asleep');
  assert.equal(cloudTag(view), 'asleep');
  assert.equal(cloudAwaySaid(view), 'It is asleep, and the next message wakes it.');
  // A message waiting is what wakes it.
  view.queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: 'hello', plus: [] }];
  assert.equal(cloudNow(view), 'waking');
  assert.equal(cloudTag(view), 'waking up');
  assert.match(cloudAwaySaid(view), /^It is waking up for the message waiting, in a few seconds, or a minute or so the first time/);
  // Awake: nothing to tag.
  view.host = { ...view.host!, away: undefined };
  delete view.host.away;
  assert.equal(cloudNow(view), 'awake');
  assert.equal(cloudTag(view), null);
  // Not a cloud room: nothing of this is said.
  assert.equal(cloudNow({ ...view, host: { memberId: 'a', limitUsd: 5, since: 0, away: true } }), null);

  // The Cloud seat is the room's machine in the cloud, also once the room has stopped being hosted there, so that its
  // replies still say where they ran.
  assert.equal(hostNamed(view, 'c', 'Cloud'), CLOUD_HOST);
  const ended: RoomView = { ...view, host: null };
  assert.ok(isCloudSeat(ended, 'c'));
  assert.equal(hostNamed(ended, 'c', 'Cloud'), "the room's machine in the cloud");
  assert.equal(hostNamed(ended, 'a', 'Ada'), "the room's host, Ada");

  // The log's lines, to someone in the room and to someone watching, who is never "you".
  const on = view.events[1] as Extract<RoomEvent, { type: 'host' }>;
  assert.equal(
    cloudHostEventSaid(on, name, 'a'),
    "This room is hosted in the cloud. Every message to Claude runs on the room's own machine there, whoever sends it, and is paid by whoever runs the relay, up to $5.00 in any 24 hours. The machine sleeps when the room is quiet, and a message wakes it.",
  );
  const off: Extract<RoomEvent, { type: 'host' }> = { seq: 3, ts: 0, type: 'host', memberId: 'c', on: false, by: 'a', cloud: true };
  assert.equal(cloudHostEventSaid(off, name, 'a'), "You stopped hosting the room in the cloud. Each message to Claude runs on its sender's own computer and account again.");
  assert.equal(cloudHostEventSaid(off, name, null), "Ada stopped hosting the room in the cloud. Each message to Claude runs on its sender's own computer and account again.");

  // The watch page and the room's page draw these from the same place.
  const watch = readFileSync(join(ROOT, 'src', 'watch', 'app.ts'), 'utf8');
  const page = readFileSync(join(ROOT, 'src', 'ui', 'app.ts'), 'utf8');
  for (const used of ['cloudHostEventSaid(event, nameOf, ', 'hostNamed(', 'cloudTag(view)', 'CLOUD_HOST', 'cloud: cloudNow(view)']) {
    assert.ok(watch.includes(used), `the watch page uses ${used}`);
    assert.ok(page.includes(used) || used === 'hostNamed(', `the room's page uses ${used}`);
  }
});

test('in a cloud room a message from a browser wakes the machine, and nobody is offered to send it from their own computer', () => {
  const view = cloudView();
  const name = (id: string) => view.members.find((m) => m.id === id)!.name;
  view.queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: 'hello from a phone', plus: [] }];
  // The room has a host, so a browser's message does not wait for one: it waits for the machine, which it wakes.
  assert.equal(waitsForHost(view, 's'), false);
  const forApp = lineUpHtml(view.queue, { me: 'a', name, seat: () => 0, opened: new Set(), waits: (e) => waitsForHost(view, e.memberId), take: (e) => waitsForHost(view, e.memberId), cloud: cloudNow(view) });
  assert.ok(forApp.includes(escapeHtml(CLOUD_LINE_WAKING)), 'the line says it is waking the machine');
  assert.ok(!forApp.includes('line-up-take') && !forApp.includes('Send it from my computer'), 'no take: the machine runs it');
  assert.ok(!forApp.includes('waits until the room has a host'));
  const forWatcher = lineUpHtml(view.queue, { me: null, name, seat: () => 0, opened: new Set(), waits: (e) => waitsForHost(view, e.memberId), cloud: cloudNow(view) });
  assert.ok(forWatcher.includes(escapeHtml(CLOUD_LINE_WAKING)), 'and so does the watch page');
  // Nothing waits: the line is not drawn, and there is nothing to wake.
  assert.equal(lineUpHtml([], { me: 'a', name, seat: () => 0, opened: new Set(), cloud: 'asleep' }), '');

  // The relay agrees: a cloud room runs its line in order, a browser's message too, and refuses a take there.
  const conn = (): Conn & { sent: RelayMessage[] } => ({ sent: [], send(msg) { this.sent.push(msg); }, close() {} });
  const room = new Room('k7m2-x9qd', { ...DEFAULT_SETTINGS }, Date.now, () => {}, new MemoryFileStore(), 'k7m2-x9qd-4hwn');
  room.makeCloud('c'.repeat(48), 5);
  const ada = room.join('key-ada', 'Ada', conn());
  const sam = room.join('key-sam', 'Sam', conn(), true);
  room.handle(sam, { type: 'turn.request', requestId: 'r-sam', text: 'from a phone' });
  const refused = (() => {
    try {
      room.handle(ada, { type: 'queue.take', requestId: 'r-sam' });
    } catch (err) {
      return err instanceof RelayError ? err.code : 'other';
    }
    return 'none';
  })();
  assert.equal(refused, 'take_hosted');
  assert.equal(room.cloudState()!.waiting, 1, "the browser's message is what the cloud service wakes the machine for");
  assert.equal(room.snapshot().queue[0]!.memberId, sam, 'and it is still its sender\'s');
});

test('Settings says where turns run in a cloud room the same way in the app and in a browser', () => {
  const view = cloudView();
  const settings = toolById('settings')!;
  const browser = settings.body(ctxFor(view, 's', true));
  assert.match(browser, /<strong>On the room's own machine in the cloud\.<\/strong> It is asleep, and the next message wakes it\./);
  assert.match(browser, /Every message to Claude runs there, whoever sends it, yours too, and is paid by whoever runs the relay, through its cloud service\./);
  assert.match(browser, /Nothing needs installing anywhere while the room is hosted in the cloud\./);
  assert.match(browser, /Your messages would then wait until someone hosts the room from the app\./);
  assert.ok(!browser.includes("the room's host, Cloud"), 'never "the room\'s host, Cloud"');
  assert.ok(!browser.includes('co-op-mode host --room'), 'nobody is told to host a room that has its machine');
  const app = settings.body(ctxFor(view, 'a', false));
  assert.match(app, /<strong>On the room's own machine in the cloud\.<\/strong> It is asleep, and the next message wakes it\./);
  assert.ok(app.includes('Stop hosting in the cloud') && browser.includes('Stop hosting in the cloud'));
  assert.ok(!app.includes('yours too') && !app.includes('seat in a browser'));
  view.queue = [{ requestId: 'r1', memberId: 's', queuedAt: 0, text: 'hello', plus: [] }];
  assert.match(settings.body(ctxFor(view, 's', true)), /It is waking up for the message waiting/);
});
