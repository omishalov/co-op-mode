/*
  Light or dark. Each person picks for themselves, in their own browser: the page follows the computer's
  setting unless they choose light or dark, and the choice is kept in this browser alone. Nothing about it
  goes to the relay or to anyone else in the room.

  The stylesheets key on one attribute, data-theme on the page's root, which is set here before the page is
  first drawn: the room's page and the watch page load this first, in their <head>, and only then the rest.
*/

import { KEYS, readKept, type KeptStore } from './kept.ts';

/** What the person chose. "system" follows the computer's own setting, and is what everyone starts with. */
export type ThemeChoice = 'system' | 'light' | 'dark';
/** What the page is drawn in. */
export type Theme = 'light' | 'dark';

export const THEME_KEY = KEYS.theme;

/** The choices, in the order Settings shows them, with the words it shows. */
export const THEME_CHOICES: readonly { value: ThemeChoice; label: string }[] = [
  { value: 'system', label: 'Same as this computer' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** A stored value, read as a choice. Anything that is not light or dark, a missing value included, follows the computer. */
export const readChoice = (saved: string | null | undefined): ThemeChoice => (saved === 'light' || saved === 'dark' ? saved : 'system');

/** What a choice shows, given whether the computer is set to dark. */
export const resolveTheme = (choice: ThemeChoice, systemDark: boolean): Theme => (choice === 'system' ? (systemDark ? 'dark' : 'light') : choice);

/** What the quick button switches to: the other of the two, as a choice of its own. */
export const otherTheme = (shown: Theme): Theme => (shown === 'dark' ? 'light' : 'dark');

/** The part of a browser's storage this uses, so tests can pass their own. */
export type ThemeStore = KeptStore;

const browserStore = (): ThemeStore => localStorage;

export function loadChoice(store: () => ThemeStore = browserStore): ThemeChoice {
  try {
    // A choice kept under the name from before the rename is moved across here, before the page is first drawn.
    return readChoice(readKept(store(), THEME_KEY));
  } catch {
    // A browser that keeps nothing for this page follows the computer.
    return 'system';
  }
}

/** Keeps a choice. Following the computer is kept as nothing at all, so the default can never go stale. */
export function saveChoice(choice: ThemeChoice, store: () => ThemeStore = browserStore): void {
  try {
    if (choice === 'system') store().removeItem(THEME_KEY);
    else store().setItem(THEME_KEY, choice);
  } catch {
    // Not kept: the page still changes now, and goes back to following the computer next time.
  }
}

const DARK_QUERY = '(prefers-color-scheme: dark)';
const systemDark = (): boolean => typeof matchMedia === 'function' && matchMedia(DARK_QUERY).matches;

let choice: ThemeChoice = 'system';
const listeners = new Set<() => void>();
let started = false;

/** Draws the page in a theme: the attribute the stylesheets key on, and the colour a phone's browser gives its own bar. */
function show(theme: Theme): void {
  const root = document.documentElement;
  if (root.dataset.theme !== theme) root.dataset.theme = theme;
  const bar = document.querySelector('meta[name="theme-color"]');
  const felt = getComputedStyle(root).getPropertyValue('--table').trim();
  if (bar && felt) bar.setAttribute('content', felt);
}

const apply = (): void => {
  show(resolveTheme(choice, systemDark()));
  for (const listener of listeners) listener();
};

/**
 * Sets the page's theme from the kept choice and keeps it right afterwards: when the computer changes its
 * setting, and when the choice is changed in another tab of the same page. Run once, as early as can be.
 */
export function startTheme(): void {
  if (started) return;
  started = true;
  choice = loadChoice();
  show(resolveTheme(choice, systemDark()));
  if (typeof matchMedia === 'function') {
    matchMedia(DARK_QUERY).addEventListener('change', () => {
      if (choice === 'system') apply();
    });
  }
  addEventListener('storage', (e) => {
    if (e.key !== THEME_KEY && e.key !== null) return;
    choice = loadChoice();
    apply();
  });
}

export const themeChoice = (): ThemeChoice => choice;
export const themeShown = (): Theme => resolveTheme(choice, systemDark());

/** The person chose. The page changes at once, and the choice is kept for next time. */
export function chooseTheme(next: ThemeChoice): void {
  choice = next;
  saveChoice(next);
  apply();
}

/** Called whenever what the page shows may have changed, so a page can redraw its controls. */
export function onThemeChange(listener: () => void): void {
  listeners.add(listener);
}

/** The quick button's markup: one button that switches between light and dark, and says which it is on. */
export function themeButtonHtml(shown: Theme): string {
  const dark = shown === 'dark';
  // A moon to go dark, a sun to come back to light.
  const drawing = dark
    ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'
    : '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>';
  return `<button type="button" class="theme-flip" data-action="theme" aria-pressed="${dark}" aria-label="Dark colours" title="${
    dark ? 'Switch this page to light colours' : 'Switch this page to dark colours'
  }. Only this browser changes."><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${drawing}</svg></button>`;
}
