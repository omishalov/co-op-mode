import assert from 'node:assert/strict';
import test from 'node:test';
import { ROOM_DIR_TOKEN, encodeProjectDir, lastCostTotal, toLocal, toPortable } from '../src/client/runners/transcript.ts';
import { OLD_ROOM_DIR_TOKEN } from '../src/compat.ts';
import { DEFAULT_SETTINGS, modelLabel, normalizeRelayUrl, normalizeRoomCode, parseSettings } from '../src/protocol.ts';

const line = (o: unknown) => JSON.stringify(o);

test('a transcript loses the local path on upload and gains the new machine\'s path on download', () => {
  const aliceDir = '/home/alice/.co-op-mode/rooms/abcd-efgh/work';
  const bobDir = 'C:\\Users\\bob\\.co-op-mode\\rooms\\abcd-efgh\\work';
  const original = [
    line({ type: 'user', cwd: aliceDir, message: { role: 'user', content: '[Alice]: hi' } }),
    line({ type: 'attachment', cwd: aliceDir, attachment: { type: 'environment', snapshot: { workingDirectory: aliceDir } }, rendered: [{ content: `Primary working directory: ${aliceDir}\n` }] }),
    '',
  ].join('\n');

  const portable = toPortable(original, aliceDir);
  assert.ok(!portable.includes('alice'), 'no trace of the username is left');
  assert.equal((portable.match(new RegExp(ROOM_DIR_TOKEN.replace(/[{}]/g, '\\$&'), 'g')) ?? []).length, 4);

  const onBob = toLocal(portable, bobDir).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(onBob[0].cwd, bobDir);
  assert.equal(onBob[1].attachment.snapshot.workingDirectory, bobDir);
  assert.equal(onBob[1].rendered[0].content, `Primary working directory: ${bobDir}\n`);

  assert.equal(toPortable(toLocal(portable, bobDir), bobDir), portable, 'the round trip is stable');
});

test('a stored conversation with the placeholder from before the rename, or the one written now, gets this computer\'s folder', () => {
  assert.equal(ROOM_DIR_TOKEN, '{{CO_OP_MODE_ROOM_DIR}}', 'what is written now');
  const bobDir = '/home/bob/.co-op-mode/rooms/abcd-efgh/work';
  for (const token of [OLD_ROOM_DIR_TOKEN, ROOM_DIR_TOKEN]) {
    const stored = [line({ type: 'user', cwd: token, message: { role: 'user', content: `[Alice]: look in ${token}/src` } }), ''].join('\n');
    const onBob = JSON.parse(toLocal(stored, bobDir).split('\n')[0]!);
    assert.equal(onBob.cwd, bobDir, token);
    assert.equal(onBob.message.content, `[Alice]: look in ${bobDir}/src`, token);
    // Shared again, it carries the placeholder written now, whichever it came with.
    assert.equal(toPortable(stored, bobDir), [line({ type: 'user', cwd: ROOM_DIR_TOKEN, message: { role: 'user', content: `[Alice]: look in ${ROOM_DIR_TOKEN}/src` } }), ''].join('\n'), token);
  }
});

test('Windows paths are recognised with either slash and either drive-letter case', () => {
  const dir = 'C:\\Users\\pat\\.co-op-mode\\rooms\\r\\work';
  const jsonl = line({ a: dir, b: 'C:/Users/pat/.co-op-mode/rooms/r/work/file.txt', c: 'c:\\Users\\pat\\.co-op-mode\\rooms\\r\\work' });
  const portable = JSON.parse(toPortable(jsonl, dir));
  assert.deepEqual(portable, { a: ROOM_DIR_TOKEN, b: `${ROOM_DIR_TOKEN}/file.txt`, c: ROOM_DIR_TOKEN });
});

test('signed thinking blocks are never rewritten', () => {
  const dir = '/home/alice/room';
  const thinking = { type: 'thinking', thinking: `I am in ${dir}`, signature: 'sig' };
  const jsonl = line({ type: 'assistant', cwd: dir, message: { content: [thinking, { type: 'text', text: `You are in ${dir}` }] } });
  const out = JSON.parse(toPortable(jsonl, dir));
  assert.deepEqual(out.message.content[0], thinking);
  assert.equal(out.message.content[1].text, `You are in ${ROOM_DIR_TOKEN}`);
  assert.equal(out.cwd, ROOM_DIR_TOKEN);
});

test('lines that are not JSON pass through untouched', () => {
  assert.equal(toPortable('not json\n', '/x'), 'not json\n');
});

test('the running cost total is read from the last cost line', () => {
  const jsonl = [line({ type: 'cost-state', totalCostUSD: 0.01 }), line({ type: 'user' }), line({ type: 'cost-state', totalCostUSD: 0.034 }), ''].join('\n');
  assert.equal(lastCostTotal(jsonl), 0.034);
  assert.equal(lastCostTotal(line({ type: 'user' })), 0);
});

test('session folders are named the way Claude Code names them', () => {
  assert.equal(encodeProjectDir('/tmp/mp-exp/work'), '-tmp-mp-exp-work');
  assert.equal(encodeProjectDir('C:\\Users\\pat\\.co-op-mode\\rooms\\ab12-cd34\\work'), 'C--Users-pat--co-op-mode-rooms-ab12-cd34-work');
});

test('room codes and relay addresses are forgiving about how they are typed', () => {
  assert.equal(normalizeRoomCode(' K7M2 x9qd '), 'k7m2-x9qd');
  assert.equal(normalizeRoomCode('k7m2-x9qd'), 'k7m2-x9qd');
  assert.equal(normalizeRoomCode('K7M2 X9QD4hwn'), 'k7m2-x9qd-4hwn', 'a twelve-character code is three groups of four');
  assert.equal(normalizeRelayUrl('192.168.1.20:8787'), 'ws://192.168.1.20:8787/ws');
  assert.equal(normalizeRelayUrl('https://relay.example.com'), 'wss://relay.example.com/ws');
  assert.equal(normalizeRelayUrl('ws://localhost:8787/ws'), 'ws://localhost:8787/ws');
});

test('personal instructions are blanked before a session is shared', () => {
  const entry = {
    type: 'attachment',
    uuid: 'u1',
    parentUuid: 'u0',
    attachment: { type: 'instructions', files: [{ path: '/home/alice/.claude/CLAUDE.md', type: 'User', content: 'PRIVATE RULES' }] },
    rendered: [{ content: '<system-reminder>Contents of /home/alice/.claude/CLAUDE.md: PRIVATE RULES</system-reminder>' }],
  };
  const other = { type: 'user', message: { role: 'user', content: 'what do "instructions" mean here?' } };
  const out = toPortable([line(entry), line(other), ''].join('\n'), '/home/alice/room');
  assert.ok(!out.includes('PRIVATE RULES') && !out.includes('alice'));
  const [first, second] = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(first.uuid, 'u1');
  assert.equal(first.parentUuid, 'u0', 'the entry stays in place so the session chain is intact');
  assert.deepEqual(first.attachment.files, []);
  assert.deepEqual(second, other, 'an ordinary message that mentions the word is untouched');
});

test('room settings default to Opus 5.5 at medium effort with web access, and reject nonsense', () => {
  assert.deepEqual(DEFAULT_SETTINGS, { model: 'claude-opus-5-5', effort: 'medium', web: true, workspace: null });
  assert.deepEqual(parseSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(parseSettings({ model: 'claude-sonnet-5-5' }), { model: 'claude-sonnet-5-5', effort: 'medium', web: true, workspace: null });
  assert.deepEqual(parseSettings({ model: 'claude-fable-5-2', effort: 'max', web: false }), { model: 'claude-fable-5-2', effort: 'max', web: false, workspace: null });
  assert.throws(() => parseSettings({ web: 'yes' }), /web access setting is not valid/);
  assert.throws(() => parseSettings({ effort: 'extreme' }), /effort level is not valid/);
  assert.throws(() => parseSettings({ model: 'opus --dangerously-skip-permissions' }), /model name is not valid/);
  assert.throws(() => parseSettings({ model: 42 }), /model name is not valid/);
  assert.equal(modelLabel('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelLabel('some-future-model'), 'some-future-model');
});

test('the folder Claude Code keeps a pasted picture in is not shared, only the file name', () => {
  const roomDir = '/home/alice/.co-op-mode/rooms/abcd-efgh/work';
  const said = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Alice]: I typed [Image: source: /not/a/meta/line.png] myself' }] }, cwd: roomDir };
  const note = (path: string) => ({ type: 'user', isMeta: true, turnCompanion: true, message: { role: 'user', content: [{ type: 'text', text: `[Image: source: ${path}]` }] }, cwd: roomDir });
  const local = [said, note('/tmp/claude-1000/-home-alice--co-op-mode-rooms-abcd-efgh-work/5f2c/images/1.png'), note('C:\\Users\\alice\\AppData\\Local\\Temp\\claude\\C--Users-alice\\5f2c\\images\\2.png')]
    .map((entry) => JSON.stringify(entry))
    .join('\n');

  const shared = toPortable(local, roomDir);
  const lines = shared.split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[1].message.content[0].text, '[Image: source: 1.png]');
  assert.equal(lines[2].message.content[0].text, '[Image: source: 2.png]');
  assert.ok(!/alice|AppData|claude-1000/.test(shared.split('\n').slice(1).join('\n')), 'nothing of the sender\'s folders is left');
  assert.equal(lines[0].message.content[0].text, said.message.content[0]!.text, 'what a person typed is not touched');
  assert.equal(toPortable(shared, roomDir), shared, 'sharing it again changes nothing');
});
