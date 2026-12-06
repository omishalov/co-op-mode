/*
  Names from before the project was called Co-op Mode. Each one is still here because something made before
  the rename uses it: an install on someone's computer, a relay's host, a room's repository, a browser, or an
  app that has not updated yet. The reason is beside each one.

  No other file in the code may use the old name. test/brand.test.ts checks this, against a list of these
  lines and the few others that need it.
*/

/** The folder in the home folder where installs from before the rename keep their settings and seats, until they move. */
export const OLD_DATA_FOLDER = '.multiplayer';

/**
 * The app's file in those installs. An app that has not updated yet fetches its update from /app/<this name>,
 * and the relay's host starts dist/<this name>, so the relay serves it and the build writes it too.
 */
export const OLD_APP_FILE = 'multiplayer.cjs';

/** The launchers those installs made in their app folder. They are removed when the install moves. */
export const OLD_LAUNCHER = { windows: 'Multiplayer.cmd', unix: 'multiplayer' } as const;

/** The shortcuts those installs made. Each is removed when the install moves, once it is checked to start the old launcher. */
export const OLD_SHORTCUT = { windowsLink: 'Multiplayer.lnk', windowsDesktop: 'Multiplayer.cmd', mac: 'Multiplayer.command', linux: 'multiplayer.desktop' } as const;

/**
 * Settings read from the environment under this old prefix when the new name is not set: the relay's host,
 * which cannot be changed from here, sets them this way, and so did people before the rename. An app that has
 * not updated yet also passes the page's secret to the new build this way when it restarts as it.
 */
export const OLD_ENV_PREFIX = 'MULTIPLAYER_';

/** Choices a browser kept before the rename. Each is moved to its new name the first time it is read. */
export const OLD_STORAGE_PREFIX = 'multiplayer.';

/**
 * The start of the name of the branch of a room made before protocol 16. Such a room has no branch name on record,
 * and its commits are already on this branch, so it keeps it.
 */
export const OLD_ROOM_BRANCH_PREFIX = 'multiplayer/';

/**
 * Where a room's folder is, in a shared conversation stored on the relay before the rename. Such a conversation
 * is still read, so this is swapped back for the folder just as the new placeholder is.
 */
export const OLD_ROOM_DIR_TOKEN = '{{MULTIPLAYER_ROOM_DIR}}';

/** The label on containers made before the rename, so that "clean" still finds and removes them. */
export const OLD_CONTAINER_LABEL = 'multiplayer.room';

/** Where a project said how to start its preview before the rename. It is read when the new file is not there. */
export const OLD_PREVIEW_FILE = '.multiplayer/preview.json';

/** The cookie a browser may still hold from an earlier build. It is never passed on to the project. */
export const OLD_PREVIEW_COOKIE = '__multiplayer_preview';
