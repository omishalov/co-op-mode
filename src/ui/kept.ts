import { OLD_STORAGE_PREFIX } from '../compat.ts';

/*
  What a page keeps in the browser: small choices, each under a name that starts "co-op-mode.". A browser
  may still hold one under the name it had before the rename. The first time it is read, it is moved to the
  new name and the old one is removed, so nobody's choice goes back to the default.
*/

export const STORAGE_PREFIX = 'co-op-mode.';

/** Every name a page keeps something under. Each reader goes through readKept, so an old value is moved across. */
export const KEYS = {
  /** Light, dark, or following the computer. */
  theme: `${STORAGE_PREFIX}theme`,
  /** Which nudges the person wants. */
  notify: `${STORAGE_PREFIX}notify`,
  /** The size the Preview lays the project out at. */
  previewSize: `${STORAGE_PREFIX}preview-size`,
  /** Whether the left side is folded down to a strip. */
  folded: `${STORAGE_PREFIX}folded`,
  /** Whether the conversation is folded down to a strip. */
  talkFolded: `${STORAGE_PREFIX}talk-folded`,
  /** Which tools were open in a room. */
  bench: (roomId: string): string => `${STORAGE_PREFIX}bench.${roomId}`,
  /** When the watch page last loaded itself again, in this tab. */
  watchReloaded: `${STORAGE_PREFIX}watch.reloaded`,
  /**
   * A seat in a browser: the name last given, and for each room this browser has a seat in, the key to that seat, the
   * room's code as last heard, and what the start page lists it with. Kept by the relay's page alone, in its own storage.
   */
  seats: `${STORAGE_PREFIX}seats`,
  /** When the seat's page last loaded itself again because the relay had moved on to a newer build, in this tab. */
  seatReloaded: `${STORAGE_PREFIX}seat.reloaded`,
};

/** The part of a browser's storage this uses, so tests can pass their own. */
export interface KeptStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The name a value had before the rename, or null for a name that had none. */
export const oldName = (key: string): string | null => (key.startsWith(STORAGE_PREFIX) ? `${OLD_STORAGE_PREFIX}${key.slice(STORAGE_PREFIX.length)}` : null);

/**
 * Reads a kept value. When there is none under its name but there is one under its old name, that one is
 * moved across first. Throws as the store does, so the caller decides what a browser that keeps nothing means.
 */
export function readKept(store: KeptStore, key: string): string | null {
  const value = store.getItem(key);
  if (value !== null) return value;
  const old = oldName(key);
  if (old === null) return null;
  const was = store.getItem(old);
  if (was === null) return null;
  store.setItem(key, was);
  store.removeItem(old);
  return was;
}
