import { appRepository, githubFullName, githubRepoFrom, type WorkspaceSettings } from '../protocol.ts';
import { escapeHtml as esc } from './markdown.ts';

/*
  How a room's repository is reached, said the same way on the start pages, in Settings, in the room and on the watch
  page: with everyone's own access, or through the Co-op Mode GitHub App. And the words for connecting one through the
  app, which opens GitHub's sign-in in a window of its own and comes back. Nothing here touches the page.
*/

/** The two ways, as the choices are named. */
export const ACCESS_OWN = 'Everyone pushes with their own access';
export const ACCESS_APP = 'Through the Co-op Mode GitHub App';

/** Why a room hosted in the cloud is given only the second. */
export const CLOUD_APP_NEEDED = "A room hosted in the cloud pushes only through the app: its machine holds nobody's git sign-in.";

/** A connection through GitHub under way, from this page: the window opened for it, and how far it has gone. */
export interface GitHubConnect {
  /** "owner/name", or what was typed, until the relay says. */
  repo: string;
  /** The page to open on the cloud service, once the relay has given it. */
  url: string | null;
  /** Why nothing was connected, when that is known here. */
  error: string | null;
  /** Whether the window for it could be opened by the page itself. Without one, the person opens it from a link. */
  opened: boolean;
}

/**
 * The choice between the two ways, for the start page (`access-…`) or Settings (`set-access-…`). In a room hosted in the
 * cloud the first is offered off, with the reason under the choice.
 */
export function accessChoiceHtml(prefix: 'access' | 'set-access', o: { app: boolean; cloud: boolean; browser: boolean }): string {
  const own = o.browser
    ? "Each person's git signs in by itself, so the room's host, and anyone who runs messages on their own computer, needs permission to push to it."
    : "Each person's git signs in by itself, as for any repository, so everyone who runs messages needs permission to push to it.";
  return `<fieldset class="access-pick" id="${prefix}-pick">
      <legend>How everyone reaches it</legend>
      <label class="access-choice"><input type="radio" name="${prefix}" id="${prefix}-own" value="own"${o.app || o.cloud ? '' : ' checked'}${o.cloud ? ' disabled' : ''} />
        <span><strong>${ACCESS_OWN}</strong><span class="hint">${own}</span></span></label>
      <label class="access-choice"><input type="radio" name="${prefix}" id="${prefix}-app" value="app"${o.app || o.cloud ? ' checked' : ''} />
        <span><strong>${ACCESS_APP}</strong><span class="hint">Someone who can push to it signs in with GitHub once, in a window of its own, and installs the app on it if it is not there yet. Then everyone in the room fetches it and pushes to the room's own branch through the app, with no access of their own. Repositories on GitHub only.</span></span></label>
      <p class="hint" id="${prefix}-why"${o.cloud ? '' : ' hidden'}>${o.cloud ? esc(CLOUD_APP_NEEDED) : ''}</p>
    </fieldset>`;
}

/** "6 December", for when a repository was connected. */
const dayOf = (at: number): string => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

/** One sentence on how the room's repository is reached, for Settings and the like. */
export function reachedSaid(workspace: WorkspaceSettings): string {
  const repo = appRepository(workspace);
  if (!repo) return `${ACCESS_OWN}: git on each computer signs in by itself.`;
  const who = workspace.grant ? `, connected on ${dayOf(workspace.grant.at)} by the GitHub account ${workspace.grant.login}` : '';
  return `${ACCESS_APP}${who}. Everyone in the room fetches it and pushes to the room's branch through the app, with no access of their own.`;
}

/** A few words for where there is little room, as at the top of the room: "through the GitHub App", or nothing. */
export const reachedShort = (workspace: WorkspaceSettings | null): string => (appRepository(workspace) ? 'through the GitHub App' : '');

/** "owner/name" for what was typed, when it names a repository on GitHub, and the typing as it is otherwise. */
export const repoShown = (typed: string): string => {
  const repo = githubRepoFrom(typed);
  return repo ? githubFullName(repo) : typed.trim();
};

/**
 * The strip at the top of the room while a repository is being connected through GitHub from this page: what to do in
 * the window that opened, or how to open it, or why nothing was connected.
 */
export function connectStripHtml(connect: GitHubConnect): string {
  const named = `<strong>${esc(connect.repo)}</strong>`;
  if (connect.error) {
    return `<div class="github-strip trouble" role="alert"><p>${named} was not connected through GitHub. ${esc(connect.error)}</p>
      <button type="button" class="quiet" data-action="github-done">Dismiss</button></div>`;
  }
  if (!connect.url) return `<div class="github-strip" role="status"><p>Asking the relay for the page that connects ${named} through GitHub…</p></div>`;
  return `<div class="github-strip" role="status">
      <p>${
        connect.opened
          ? `Connecting ${named} through GitHub, in the window that opened. Sign in there, and install the app on the repository if GitHub asks. This page changes by itself once it is connected.`
          : `To connect ${named} through GitHub, open GitHub in a new tab, sign in there, and install the app on the repository if GitHub asks. This page changes by itself once it is connected.`
      }</p>
      <span class="github-strip-actions">
        ${
          connect.opened
            ? '<button type="button" class="quiet" data-action="github-again">Start again</button>'
            : `<a class="primary" href="${esc(connect.url)}" target="_blank" rel="noopener noreferrer">Open GitHub</a>`
        }
        <button type="button" class="quiet" data-action="github-done">Stop waiting</button>
      </span></div>`;
}
