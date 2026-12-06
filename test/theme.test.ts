import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SETTINGS } from '../src/protocol.ts';
import type { RoomView } from '../src/roomState.ts';
import { THEME_KEY, loadChoice, otherTheme, readChoice, resolveTheme, saveChoice, themeButtonHtml, type ThemeStore } from '../src/ui/theme.ts';
import { newChangesState, themePickHtml, toolById, type ToolContext } from '../src/ui/tools.ts';

/* ---------- light or dark: what is kept, and what it shows ---------- */

const memory = (start: Record<string, string> = {}): ThemeStore & { kept: Record<string, string> } => {
  const kept = { ...start };
  return {
    kept,
    getItem: (key) => kept[key] ?? null,
    setItem: (key, value) => void (kept[key] = value),
    removeItem: (key) => void delete kept[key],
  };
};
const refusing: ThemeStore = {
  getItem: () => {
    throw new Error('storage is off');
  },
  setItem: () => {
    throw new Error('storage is off');
  },
  removeItem: () => {
    throw new Error('storage is off');
  },
};

test('a kept choice is light, dark, or else following the computer', () => {
  assert.equal(readChoice('light'), 'light');
  assert.equal(readChoice('dark'), 'dark');
  for (const other of [null, undefined, '', 'system', 'DARK', 'sepia', '{"dark":true}']) assert.equal(readChoice(other), 'system', `"${other}" follows the computer`);
});

test('the three choices resolve to what the page shows', () => {
  assert.equal(resolveTheme('system', false), 'light', 'following a light computer');
  assert.equal(resolveTheme('system', true), 'dark', 'following a dark computer');
  assert.equal(resolveTheme('light', true), 'light', 'light wins over a dark computer');
  assert.equal(resolveTheme('dark', false), 'dark', 'dark wins over a light computer');
  assert.equal(otherTheme('light'), 'dark');
  assert.equal(otherTheme('dark'), 'light');
});

test('the choice is kept in this browser, following the computer is kept as nothing, and a browser that keeps nothing is no trouble', () => {
  const store = memory();
  assert.equal(loadChoice(() => store), 'system', 'nobody has chosen yet');
  saveChoice('dark', () => store);
  assert.deepEqual(store.kept, { [THEME_KEY]: 'dark' });
  assert.equal(loadChoice(() => store), 'dark', 'kept for the next time the page opens');
  saveChoice('light', () => store);
  assert.equal(loadChoice(() => store), 'light');
  saveChoice('system', () => store);
  assert.deepEqual(store.kept, {}, 'going back to the computer leaves nothing behind');
  assert.equal(loadChoice(() => memory({ [THEME_KEY]: 'neon' })), 'system', 'a value it does not know follows the computer');

  assert.equal(loadChoice(() => refusing), 'system', 'storage that throws reads as following the computer');
  assert.doesNotThrow(() => saveChoice('dark', () => refusing));
  assert.equal(
    loadChoice(() => {
      throw new Error('no localStorage at all');
    }),
    'system',
  );
});

test('the quick button says what it does, to a screen reader as well, and shows whether dark is on', () => {
  const light = themeButtonHtml('light');
  assert.match(light, /^<button type="button" class="theme-flip" data-action="theme"/);
  assert.match(light, /aria-pressed="false"/);
  assert.match(light, /aria-label="Dark colours"/);
  assert.match(light, /title="Switch this page to dark colours\. Only this browser changes\."/);
  assert.match(light, /<svg[^>]*aria-hidden="true"/, 'the drawing is not read out');
  const dark = themeButtonHtml('dark');
  assert.match(dark, /aria-pressed="true"/);
  assert.match(dark, /aria-label="Dark colours"/, 'the name stays the same; pressed or not says the state');
  assert.match(dark, /title="Switch this page to light colours\./);
  assert.notEqual(light.match(/<svg.*<\/svg>/)![0], dark.match(/<svg.*<\/svg>/)![0], 'a moon one way, a sun the other');
});

test('Settings offers light or dark under "Just for you", as three radio buttons the arrow keys move along, with the kept choice picked', () => {
  const pick = themePickHtml('dark');
  assert.match(pick, /^<fieldset class="theme-pick">\s*<legend>Light or dark<\/legend>/);
  const radios = [...pick.matchAll(/<input type="radio" name="own-theme" id="own-theme-(\w+)" value="(\w+)"( checked)? \/><span>([^<]+)<\/span>/g)];
  assert.deepEqual(
    radios.map((r) => [r[1], r[2], Boolean(r[3]), r[4]]),
    [
      ['system', 'system', false, 'Same as this computer'],
      ['light', 'light', false, 'Light'],
      ['dark', 'dark', true, 'Dark'],
    ],
    'one group, by name, so the browser moves along it with the arrow keys; each has an id, so it keeps focus when Settings is drawn again',
  );
  assert.equal((themePickHtml().match(/ checked/g) ?? []).length, 1);
  assert.match(themePickHtml(), /value="system" checked/, 'following the computer is the default');

  const view: RoomView = {
    id: 'k7m2-x9qd', settings: DEFAULT_SETTINGS, members: [{ id: 'a', name: 'Ada', online: true }], events: [], turn: null, queue: [], transcriptRev: 0, workspaceRev: null, tasks: [], host: null,
  };
  const ctx = (more: Partial<ToolContext> = {}): ToolContext => ({
    view, me: 'a', preview: { state: 'off' }, previewLoads: 0, visualPick: null, visualKey: 'key', changes: newChangesState(), freshAsk: false,
    setup: { repoAsk: false, note: null }, workspaceProblem: null, shell: { running: false, used: false }, onThisComputer: true, fileUrl: (id) => `/file/${id}`, seat: () => 0, ...more,
  });
  const settings = toolById('settings')!;
  const body = settings.body(ctx({ theme: 'light' }));
  const own = body.slice(body.indexOf('Just for you'));
  assert.ok(body.indexOf('Just for you') > 0);
  assert.ok(own.includes(themePickHtml('light')), 'the control is in the part that is this person\'s alone');
  assert.match(own, /The button beside Leave switches between light and dark too\./);
  assert.match(settings.body(ctx()), /value="system" checked/, 'with nothing said, Settings shows the computer being followed');
});
