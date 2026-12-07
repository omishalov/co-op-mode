import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { githubFullName, githubRepoFrom, type GitHubRepo } from '../protocol.ts';
import { readTicket, type Ticket } from '../passes.ts';
import { GitHubError, type GitHubApp } from './github.ts';

/*
  Connecting a repository to a room through the Co-op Mode GitHub App: the pages a person goes through on the cloud
  service, in a window of their own, and what is checked on the way.

  Installing the app on a repository says only that the app may reach it. It does not say who may use it through Co-op
  Mode. So whoever gives a room a repository this way signs in with GitHub first, and the service checks, with that
  person's own user token, that they can push to the repository, and, as the app, that the app is installed there.

    1. The room's page asks the relay for a ticket (github.start) and opens GET /github/start?ticket=..., which says what
       connecting means and asks to go on. It goes on by a form, so that a link someone else sent cannot connect anything
       by being opened.
    2. POST /github/start takes the ticket, once. A sign-in begins: a random `state`, which GitHub sends back, and a
       random cookie, kept in this browser only, so that the sign-in can be finished only in the browser that began it.
       Then to GitHub's sign-in (the web flow).
    3. GitHub sends the person to GET /github/callback with a code and the state. The code becomes the person's user
       token. If the app is not installed on the repository, the person goes to the app's install page, with the same
       state, and GitHub brings them back here once it is installed, with a new code. The token says who they are and
       whether they can push to the repository; then it is dropped, never written down.
    4. The grant, room to repository with the app's installation and the GitHub account, is kept here and sent to the
       relay over the link, which records on the room's settings that the repository goes through the app, and who
       connected it. The page says how it went.

  Nothing here is a GitHub credential that leaves the service.
*/

export interface Grant {
  roomId: string;
  memberId: string;
  repo: string;
  base: string | null;
  image: string;
  installationId: number;
  login: string;
}

export interface SignInOptions {
  app: GitHubApp;
  /** This service's own address, which GitHub sends people back to. */
  publicUrl: string;
  /** The secret shared with the relay, which tickets are signed with. */
  secret: string;
  /** Keeps the grant and has the relay record it. Resolves with null once recorded, or a sentence saying why it was not. */
  grant(grant: Grant): Promise<string | null>;
  /** Counts a wrong guess at a ticket or a sign-in from this request's address, or says how long it has to wait. */
  guess(req: IncomingMessage, wrong: boolean): number;
  now?: () => number;
  log?: (line: string) => void;
}

/** One sign-in under way, from the ticket to the grant. */
interface Flow {
  ticket: Ticket;
  repo: GitHubRepo;
  /** What GitHub sends back. */
  state: string;
  /** The hash of what this browser holds in its cookie. */
  cookie: Buffer;
  /** Whether the person was sent to install the app already. */
  installAsked: boolean;
  until: number;
}

const COOKIE = 'coop_github';
const FLOW_MS = 20 * 60_000;
const MAX_FLOWS = 500;

const STYLE = `
:root { color-scheme: light dark; --table: #1f3b33; --paper: #f7f8f4; --rule: #dfe4dc; --ink: #18231e; --soft: #55625b; --good: #1f6b45; --warn: #9a3412; --button: #1f6b45; --on-button: #ffffff;
  --sans: 'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif;
  --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif; --mono: 'Cascadia Mono', Consolas, ui-monospace, Menlo, monospace; }
@media (prefers-color-scheme: dark) { :root { --table: #0d211b; --paper: #24221e; --rule: #3c3832; --ink: #ebe4d3; --soft: #ada592; --good: #7fd1a4; --warn: #f0a37a; --button: #7fd1a4; --on-button: #0d211b; } }
* { box-sizing: border-box; }
html { background: var(--table); }
body { margin: 0; padding: 2.5rem 1rem; color: var(--ink); font: 16px/1.5 var(--sans); }
main { max-width: 34rem; margin: 0 auto; padding: 1.8rem 2rem 2rem; background: var(--paper); border-radius: 3px; box-shadow: 0 14px 30px rgba(0,0,0,.22); }
@media (max-width: 600px) { body { padding: 1.2rem .7rem; } main { padding: 1.3rem 1.1rem 1.5rem; } }
.kicker { margin: 0 0 .4rem; color: var(--soft); font-size: .82rem; letter-spacing: .06em; text-transform: uppercase; }
h1 { margin: 0 0 .6rem; font: 400 1.7rem/1.2 var(--serif); }
p { margin: .7rem 0 0; }
ul { margin: .7rem 0 0; padding-left: 1.2rem; }
li { margin: .3rem 0; }
code { font: .9rem var(--mono); overflow-wrap: anywhere; }
.soft { color: var(--soft); font-size: .92rem; }
.good { color: var(--good); }
.warn { color: var(--warn); }
form { margin: 1.4rem 0 0; }
.go { display: inline-block; margin-top: 1.4rem; padding: .65rem 1.2rem; border: 0; border-radius: 6px; background: var(--button); color: var(--on-button); font: 600 1rem var(--sans); text-decoration: none; cursor: pointer; }
.go:focus-visible { outline: 3px solid var(--warn); outline-offset: 2px; }
form .go { margin-top: 0; }
`;
const hashOf = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
/**
 * No script, the one style by its hash, and nothing may frame these pages. Forms go only to this service, and on from
 * it only to GitHub, where the one form here sends the person: browsers hold a form's redirect to the same rule.
 */
export const signInPolicy = (github: string): string =>
  `default-src 'none'; style-src ${hashOf(STYLE)}; img-src 'self'; base-uri 'none'; form-action 'self' ${new URL(github).origin}; frame-ancestors 'none'`;

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A page of the sign-in, in the room's look, with no script. `body` is HTML made here, with every value escaped. */
export function signInPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${esc(title)} · Co-op Mode</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="kicker">Co-op Mode · GitHub</p>
<h1>${esc(title)}</h1>
${body}
</main>
</body>
</html>
`;
}

function sendPage(res: ServerResponse, status: number, html: string, extra: Record<string, string | string[]>, policy: string): void {
  res
    .writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': policy,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'x-robots-tag': 'noindex, nofollow',
      ...extra,
    })
    .end(html);
}

/** The cookies a request carries, by name. */
function cookies(req: IncomingMessage): Map<string, string> {
  const found = new Map<string, string>();
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) found.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return found;
}

const BACK = 'Go back to the room and start again: in Settings, under Shared repository, choose <strong>Through the Co-op Mode GitHub App</strong>.';
const CLOSE = 'You can close this window and go back to the room.';

/** Reads a small form body, url-encoded. Null when it is not one, or too long. */
function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8192) {
        resolve(null);
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(parts).toString('utf8'))));
    req.on('error', () => resolve(null));
  });
}

/**
 * The sign-in's pages, under /github. Returns a function that answers a request for one of them, and says whether it
 * did. `close` forgets every sign-in under way.
 */
export function createSignIn(opts: SignInOptions): { handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean; flows(): number } {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const callback = `${opts.publicUrl.replace(/\/+$/, '')}/github/callback`;
  const policy = signInPolicy(opts.app.settings.webUrl);
  const send = (res: ServerResponse, status: number, html: string, extra: Record<string, string | string[]> = {}) => sendPage(res, status, html, extra, policy);
  const secure = opts.publicUrl.startsWith('https://');
  /** Sign-ins under way, by their state. */
  const flows = new Map<string, Flow>();
  /** Tickets already taken, until they would have run out anyway. */
  const used = new Map<string, number>();
  const tidy = () => {
    for (const [state, flow] of flows) if (flow.until <= now()) flows.delete(state);
    for (const [nonce, until] of used) if (until <= now()) used.delete(nonce);
  };

  const slowDown = (res: ServerResponse, wait: number) =>
    send(res, 429, signInPage('Wait a little', `<p>Too many links that open nothing came from your network just now. Try again in ${Math.ceil(wait / 60_000)} minute${wait > 60_000 ? 's' : ''}.</p>`), { 'retry-after': String(Math.ceil(wait / 1000)) });

  /** The ticket in a request, if the relay made it, it has not run out and it was not taken; or the page that says why not. */
  function ticketOf(req: IncomingMessage, res: ServerResponse, text: string): Ticket | null {
    const wait = opts.guess(req, false);
    if (wait) {
      slowDown(res, wait);
      return null;
    }
    const ticket = readTicket(opts.secret, text, now());
    if (!ticket || !githubRepoFrom(ticket.repo)) {
      opts.guess(req, true);
      send(res, 400, signInPage('This link has run out', `<p>A link to connect a repository lasts ten minutes, and works once. This one has run out, was used already, or was not copied whole.</p><p>${BACK}</p>`));
      return null;
    }
    if (used.has(ticket.nonce)) {
      send(res, 409, signInPage('This link was used already', `<p>A link to connect a repository works once.</p><p>${BACK}</p>`));
      return null;
    }
    return ticket;
  }

  function start(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const ticket = ticketOf(req, res, url.searchParams.get('ticket') ?? '');
    if (!ticket) return;
    const repo = githubRepoFrom(ticket.repo)!;
    send(
      res,
      200,
      signInPage(
        `Connect ${githubFullName(repo)}`,
        `<p>Someone in a Co-op Mode room asked to connect the repository <code>${esc(githubFullName(repo))}</code> to it, through the Co-op Mode GitHub App. Go on only if that was you, just now.</p>
        <ul>
          <li>You sign in with GitHub, and the app checks that your account can push to the repository. If the app is not installed on it yet, GitHub asks you to install it.</li>
          <li>Then everyone in the room can fetch the whole repository and push to the room's own branch, <code>${esc(ticket.branch)}</code>, through the app, with no access of their own. Nothing else in the repository can be pushed to.</li>
          <li>The room's Settings say that you connected it, by your GitHub name. Anyone in the room can take it away there.</li>
        </ul>
        <form method="post" action="/github/start">
          <input type="hidden" name="ticket" value="${esc(url.searchParams.get('ticket') ?? '')}" />
          <button class="go" type="submit">Continue to GitHub</button>
        </form>
        <p class="soft">Your GitHub sign-in is used once, to check, and is not kept.</p>`,
      ),
    );
  }

  async function begin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await readForm(req);
    const ticket = ticketOf(req, res, form?.get('ticket') ?? '');
    if (!ticket) return;
    tidy();
    if (flows.size >= MAX_FLOWS) return send(res, 503, signInPage('Too many at once', `<p>Too many people are connecting repositories right now. Try again in a few minutes.</p>`));
    used.set(ticket.nonce, ticket.expiresAt);
    const state = randomBytes(24).toString('base64url');
    const cookie = randomBytes(24).toString('base64url');
    flows.set(state, { ticket, repo: githubRepoFrom(ticket.repo)!, state, cookie: createHash('sha256').update(cookie).digest(), installAsked: false, until: now() + FLOW_MS });
    res
      .writeHead(303, {
        location: opts.app.authorizeUrl(state, callback),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': `${COOKIE}=${cookie}; Path=/github; HttpOnly; SameSite=Lax; Max-Age=${FLOW_MS / 1000}${secure ? '; Secure' : ''}`,
      })
      .end();
  }

  async function back(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const wait = opts.guess(req, false);
    if (wait) return slowDown(res, wait);
    tidy();
    const flow = flows.get(url.searchParams.get('state') ?? '');
    if (!flow) {
      opts.guess(req, true);
      return send(res, 400, signInPage('This sign-in has run out', `<p>It was not finished within twenty minutes, or it is not one this service started.</p><p>${BACK}</p>`));
    }
    const held = cookies(req).get(COOKIE) ?? '';
    if (!timingSafeEqual(createHash('sha256').update(held).digest(), flow.cookie)) {
      opts.guess(req, true);
      return send(res, 403, signInPage('Finish it where you began it', `<p>This sign-in was begun in another browser, or this browser kept no cookie for it, so it was not finished here. Nothing was connected.</p><p>${BACK}</p>`));
    }
    const done = (status: number, title: string, body: string) => {
      flows.delete(flow.state);
      send(res, status, signInPage(title, body), { 'set-cookie': `${COOKIE}=; Path=/github; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}` });
    };
    const named = esc(githubFullName(flow.repo));
    // What comes of a sign-in that was begun here is said with 200: it is an answer for the person, not a fault.
    if (url.searchParams.get('error')) return done(200, 'Nothing was connected', `<p>GitHub was not given permission, so <code>${named}</code> was not connected to the room.</p><p>${CLOSE}</p>`);
    const code = url.searchParams.get('code') ?? '';
    if (!code) return done(200, 'Nothing was connected', `<p>GitHub sent you back without a sign-in.</p><p>${BACK}</p>`);
    try {
      // The person's own token, for the checks below, and then given up.
      const userToken = await opts.app.userToken(code, callback);
      try {
        const installation = await opts.app.installationFor(flow.repo);
        if (installation === null) {
          if (!flow.installAsked) {
            // Installing is up to the person, on GitHub. GitHub brings them back here with the same state once it is done.
            flow.installAsked = true;
            flow.until = now() + FLOW_MS;
            return void res.writeHead(302, { location: opts.app.installUrl(flow.state), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
          }
          flow.until = now() + FLOW_MS;
          return send(
            res,
            200,
            signInPage(
              'The app is not on the repository',
              `<p>The Co-op Mode GitHub App is not installed on <code>${named}</code>, so it was not connected. On GitHub, install the app on the account that owns it and pick this repository, or all of them.</p>
              <a class="go" href="${esc(opts.app.installUrl(flow.state))}">Install the app on GitHub</a>
              <p class="soft">GitHub brings you back here once it is installed.</p>`,
            ),
          );
        }
        const access = await opts.app.userAccess(userToken, flow.repo);
        if (!access.sees) return done(200, 'Nothing was connected', `<p>Your GitHub account, <strong>${esc(access.login)}</strong>, cannot see <code>${named}</code>, so it was not connected. Sign in to GitHub as an account that can push to it, then start again.</p><p>${BACK}</p>`);
        if (!access.push) return done(200, 'Nothing was connected', `<p>Your GitHub account, <strong>${esc(access.login)}</strong>, can read <code>${named}</code> but cannot push to it, so it was not connected. Someone who can push to it has to connect it.</p><p>${CLOSE}</p>`);
        const repo = githubRepoFrom(access.fullName) ?? flow.repo;
        const refused = await opts.grant({ roomId: flow.ticket.roomId, memberId: flow.ticket.memberId, repo: githubFullName(repo), base: flow.ticket.base, image: flow.ticket.image, installationId: installation, login: access.login });
        if (refused) return done(200, 'Nothing was connected', `<p>${esc(refused)}</p><p>${CLOSE}</p>`);
        log(`github: ${access.login} connected ${githubFullName(repo)} to room ${flow.ticket.roomId}`);
        return done(
          200,
          'Connected',
          `<p class="good">The room's repository is now <code>${esc(githubFullName(repo))}</code>, through the Co-op Mode GitHub App, connected by <strong>${esc(access.login)}</strong>.</p>
          <p>Everyone in the room fetches it and pushes to the room's branch through the app, with no access of their own. The room's page already shows it.</p>
          <p>${CLOSE}</p>`,
        );
      } finally {
        // The person's token has done its job, whatever the outcome: GitHub is asked to forget it.
        void opts.app.revoke(userToken);
      }
    } catch (err) {
      const said = err instanceof GitHubError ? err.message : 'Something went wrong on the cloud service.';
      log(`github: a sign-in for room ${flow.ticket.roomId} failed: ${said}`);
      return done(502, 'Nothing was connected', `<p>${esc(said)}</p><p>${BACK}</p>`);
    }
  }

  return {
    flows: () => flows.size,
    handle(req, res, url) {
      if (url.pathname === '/github/start' && req.method === 'GET') return start(req, res, url), true;
      if (url.pathname === '/github/start' && req.method === 'POST') return void begin(req, res).catch(() => !res.headersSent && res.writeHead(500).end()), true;
      if (url.pathname === '/github/callback' && req.method === 'GET') return void back(req, res, url).catch(() => !res.headersSent && res.writeHead(500).end()), true;
      return false;
    },
  };
}
