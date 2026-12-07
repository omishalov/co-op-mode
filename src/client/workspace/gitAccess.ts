import { appRepository, githubFullName, type WorkspaceSettings } from '../../protocol.ts';
import type { RoomUser } from './roomUser.ts';

/*
  How git on this computer reaches a room's repository when the room's settings say it goes through the Co-op Mode
  GitHub App: at the cloud service's git proxy, with a credential that git is handed for one command at a time.

  - On someone's own computer, the credential is the pass the relay gives a member of the room, which lasts minutes.
    git gets it from a credential helper written into that one command's options, which reads it from that one command's
    environment. Every credential helper of the person's own is set aside for the command (an empty helper clears the
    list), so git never asks them, never offers them the pass to keep, and never shows a prompt. Nothing is written into
    the person's git settings, and the pass is never on a command line.
  - On a room's machine in the cloud, the credential is the room's token, which only the room's own user can read. The
    host's git asks for it through the launcher, as that user, each time it needs it; the launcher answers only for the
    cloud service's own address. The token is never in the host's environment or files.

  Only an address of the git proxy's own shape, for this room and this repository, is used, so that whoever runs the
  relay cannot point a person's git, and so their own sign-ins, anywhere else.
*/

/** What a network command of git's takes, to reach the room's repository. */
export interface GitRoute {
  /** The repository's address for git: the repository itself, or the git proxy's address for it. */
  url: string;
  /** git's own options for this one command, before the command's name. Nothing secret. */
  config: string[];
  /** More of the command's environment. The pass, when there is one. */
  env: Record<string, string>;
  /** Variables to leave out of the command's environment, such as a program that would ask for a password on screen. */
  drop?: string[];
}

/** Gives the route to a room's repository through the GitHub App, or throws with a sentence saying why there is none. */
export type GitRouter = (roomId: string, settings: WorkspaceSettings) => Promise<GitRoute>;

/** The options every command through the git proxy runs with: none of the person's own credential helpers, no redirects. */
const BASE = ['-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'credential.useHttpPath=false'];

/** The variable a command through the git proxy finds its pass in. */
export const PASS_VARIABLE = 'CO_OP_MODE_GIT_PASS';

/**
 * The credential helper that hands git the pass from its own environment: "get" is answered, "store" and "erase" are
 * not. Run by git through its own shell, which Git for Windows has too.
 */
const PASS_HELPER = `!f() { test "$1" = get || exit 0; echo username=co-op-mode; echo "password=$${PASS_VARIABLE}"; }; f`;

/** Variables that could make git ask for a password on screen, which the commands through the proxy never want. */
const ASKERS = ['GIT_ASKPASS', 'SSH_ASKPASS'];

/**
 * Whether `url` is the git proxy's address for this room's repository, as the relay gave it: https (or http to this
 * computer, for a test), ending in /git/<room id>/<owner>/<name>.git for the room's own repository.
 */
export function proxyAddressFits(url: string, roomId: string, settings: WorkspaceSettings): boolean {
  const repo = appRepository(settings);
  if (!repo) return false;
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    return false;
  }
  const local = address.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname);
  if (address.protocol !== 'https:' && !local) return false;
  if (address.username || address.password || address.search || address.hash) return false;
  const tail = `/git/${roomId}/${githubFullName(repo)}.git`.toLowerCase();
  return address.pathname.toLowerCase().endsWith(tail);
}

/** The route for someone's own computer: the git proxy, with the pass the relay gave this member. */
export function passRoute(url: string, pass: string): GitRoute {
  return { url, config: [...BASE, '-c', `credential.helper=${PASS_HELPER}`], env: { [PASS_VARIABLE]: pass }, drop: ASKERS };
}

/** Puts a word in single quotes for git's shell, where a credential helper that starts with "!" runs. */
const quoted = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/**
 * The route for a room's machine in the cloud: the git proxy, at the address the machine's setup gave the host, with the
 * room's token, which git asks the launcher for, as the room's own user.
 */
export function launcherRoute(proxy: string, roomId: string, settings: WorkspaceSettings, room: RoomUser): GitRoute {
  const repo = appRepository(settings);
  if (!repo) throw new Error("This room's repository does not go through the Co-op Mode GitHub App.");
  const helper = `!${quoted(room.opts.sudo ?? 'sudo')} -n -u ${quoted(room.name)} -- ${quoted(room.opts.launcher)} --git-credential`;
  return { url: `${proxy.replace(/\/+$/, '')}/${roomId}/${githubFullName(repo)}.git`, config: [...BASE, '-c', `credential.helper=${helper}`], env: {}, drop: ASKERS };
}
