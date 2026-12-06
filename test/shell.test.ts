import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SETTINGS, type RoomEvent } from '../src/protocol.ts';
import type { RoomView } from '../src/roomState.ts';
import { ShellText } from '../src/client/workspace/shellText.ts';
import { pullRequestPage } from '../src/ui/roomData.ts';
import { OUTPUT_KEPT, appendOutput, endedLine, newShellState, recall, remember } from '../src/ui/shell.ts';
import { roomBranch } from '../src/protocol.ts';

const feedAll = (...pieces: (string | Buffer)[]) => {
  const text = new ShellText();
  return pieces.map((p) => text.feed(Buffer.isBuffer(p) ? p : Buffer.from(p))).join('') + text.end();
};

test('what a command prints is turned into plain text: colours and cursor moves are taken out', () => {
  assert.equal(feedAll('\x1b[32m✓\x1b[0m 12 passed\n\x1b[1;31mFAIL\x1b[m src/a.test.js\n'), '✓ 12 passed\nFAIL src/a.test.js\n');
  assert.equal(feedAll('\x1b]0;window title\x07ready\n\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\n'), 'ready\nlink\n');
  assert.equal(feedAll('\x1b[2K\x1b[1Gline\x1b[?25l\n\x1b(Bplain\x1b=\n'), 'line\nplain\n');
  assert.equal(feedAll('a\x00b\x07c\x08d\te\n'), 'abcd\te\n', 'stray control characters go, tabs and line ends stay');
  assert.equal(feedAll('10%\r50%\r100%\ndone\r\n'), '10%\r50%\r100%\ndone\r\n', 'carriage returns are left for the page to act on');
});

test('an instruction or a character cut in two between pieces of output is put back together', () => {
  assert.equal(feedAll('ok \x1b[3', '2mgreen\x1b', '[0m end\n'), 'ok green end\n');
  assert.equal(feedAll('title \x1b]0;still', ' the title\x07shown\n'), 'title shown\n');
  const tick = Buffer.from('✓ päivää\n');
  assert.equal(feedAll(tick.subarray(0, 1), tick.subarray(1, 2), tick.subarray(2, 6), tick.subarray(6)), '✓ päivää\n');
  assert.equal(feedAll('before \x1b[38;5;'), 'before ', 'one that never finishes is dropped, not shown as stray characters');
  assert.equal(feedAll('cost: 5\x1b'), 'cost: 5');
});

test('a line that redraws itself replaces what was on that line, even across pieces', () => {
  assert.equal(appendOutput('', 'one\ntwo\n'), 'one\ntwo\n');
  assert.equal(appendOutput('', 'a\r\nb\r\n'), 'a\nb\n');
  assert.equal(appendOutput('installing\n', '10%\r50%\r100%\n'), 'installing\n100%\n');
  let out = appendOutput('start\n', '10%\r');
  assert.equal(out, 'start\n10%\r', 'what follows a carriage return is not known yet');
  out = appendOutput(out, '60%');
  assert.equal(out, 'start\n60%');
  out = appendOutput(out, '\r100%\r');
  out = appendOutput(out, '\ndone\n');
  assert.equal(out, 'start\n100%\ndone\n', 'and a line feed after it just ends the line');
  assert.equal(appendOutput('abc', 'def\rX'), 'X');
});

test('very long output keeps its end', () => {
  const line = `${'x'.repeat(99)}\n`;
  let out = '';
  for (let i = 0; i < 50; i++) out = appendOutput(out, line.repeat(100));
  assert.ok(out.length <= OUTPUT_KEPT + 40);
  assert.ok(out.startsWith('[earlier output is not shown]\nxxx'));
  assert.ok(out.endsWith(line));
  assert.equal(appendOutput(out, 'last\n').endsWith(`${line}last\n`), true);
});

test('the line under a finished command says how it ended, and nothing when it ended well', () => {
  assert.equal(endedLine(0, undefined, 'all good\n'), '');
  assert.equal(endedLine(0, undefined, '  \n'), 'Finished, with nothing printed.');
  assert.equal(endedLine(1, undefined, 'boom'), 'Exit code 1.');
  assert.equal(endedLine(null, 'Stopped.', 'partial'), 'Stopped.');
  assert.equal(endedLine(null, undefined, ''), 'Ended.');
});

test('the arrow keys step through earlier commands and back to an empty box', () => {
  const state = newShellState();
  assert.equal(recall(state, 'older'), null, 'nothing to recall yet');
  for (const command of ['npm test', 'git status', 'git status', 'ls']) remember(state, command);
  assert.deepEqual(state.history, ['npm test', 'git status', 'ls'], 'the same command twice in a row is kept once');
  assert.equal(recall(state, 'newer'), null, 'down does nothing while typing something new');
  assert.equal(recall(state, 'older'), 'ls');
  assert.equal(recall(state, 'older'), 'git status');
  assert.equal(recall(state, 'older'), 'npm test');
  assert.equal(recall(state, 'older'), 'npm test', 'the oldest is the end of the line');
  assert.equal(recall(state, 'newer'), 'git status');
  assert.equal(recall(state, 'newer'), 'ls');
  assert.equal(recall(state, 'newer'), '', 'past the newest is an empty box');
  remember(state, 'pwd');
  assert.equal(recall(state, 'older'), 'pwd');
});

test('a pull request is offered once the room has a branch on GitHub', () => {
  const reply = (seq: number): RoomEvent => ({
    seq, ts: 1, type: 'reply', turnId: `t${seq}`, memberId: 'a', text: 'ok', model: null, mode: 'simulated', workspace: { rev: 'a'.repeat(40), filesChanged: 1 },
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2, costUsd: null, durationMs: 1 } as never,
  });
  const room = (repo: string | null, base: string | null, events: RoomEvent[]): RoomView => ({
    id: 'k7m2-x9qd', settings: { ...DEFAULT_SETTINGS, workspace: repo ? { repo, base, image: 'node:22-bookworm' } : null },
    members: [], events, turn: null, queue: [], transcriptRev: 0, workspaceRev: null, tasks: [], host: null,
  });
  assert.equal(pullRequestPage(room('https://github.com/acme/autobattler.git', null, [reply(1)])), `https://github.com/acme/autobattler/compare/${roomBranch('k7m2-x9qd')}?expand=1`, 'into the default branch when the room named none');
  assert.equal(pullRequestPage(room('git@github.com:acme/autobattler.git', 'release/2.0 beta', [reply(1)])), `https://github.com/acme/autobattler/compare/release/2.0%20beta...${roomBranch('k7m2-x9qd')}?expand=1`);
  assert.equal(pullRequestPage(room('https://github.com/acme/autobattler', 'main', [])), null, 'a room that has changed nothing has no branch to open one from');
  assert.equal(pullRequestPage(room('https://gitlab.com/acme/autobattler', 'main', [reply(1)])), null);
  assert.equal(pullRequestPage(room(null, null, [reply(1)])), null);
});
