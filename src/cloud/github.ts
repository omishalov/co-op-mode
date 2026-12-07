import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { githubFullName, type GitHubRepo } from '../protocol.ts';

/*
  The cloud service's side of the Co-op Mode GitHub App: what it asks GitHub, and with what.

  - As the app, with a JSON Web Token signed by the app's private key (RS256, made here with node:crypto): whether the app
    is installed on a repository (GET /repos/{owner}/{repo}/installation), and installation access tokens, each made for
    one repository only and with only the permission needed, contents read for fetching and contents write for pushing
    (POST /app/installations/{id}/access_tokens). They last an hour; one is kept and used for at most 40 minutes.
  - As a person, once, with the user token GitHub gives for the code it sends back after they sign in (the web flow,
    POST /login/oauth/access_token): who they are, and whether they can push to the repository (GET /repos/{owner}/{repo},
    permissions.push). The token is used for that and dropped; it is never written down.

  GitHub's own pages and its git are at `webUrl`, its API at `apiUrl`, so that the tests can stand in for both.
  Tokens are never logged, and nothing here assumes their length: GitHub has said that their format changes.
*/

export interface GitHubAppSettings {
  /** The app's ID, shown on its page on GitHub. Not a secret. Named on the status page. */
  appId: string | null;
  /** The app's client ID. Not a secret. The web flow names the app by it, and the app's tokens say they are from it. */
  clientId: string;
  /** The app's name in its address, github.com/apps/<slug>. Not a secret. */
  slug: string;
  /** The app's private key, PEM. The most valuable secret the service holds after the model key. */
  privateKey: string;
  /** The app's client secret, for turning a person's sign-in into their user token. */
  clientSecret: string;
  /** GitHub's API, https://api.github.com unless a test says otherwise. */
  apiUrl: string;
  /** GitHub itself, https://github.com unless a test says otherwise: its sign-in, its install pages and its git. */
  webUrl: string;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What GitHub says of a person and a repository, with their own user token. */
export interface UserAccess {
  login: string;
  /** Whether they can see the repository at all, and whether they can push to it. */
  sees: boolean;
  push: boolean;
  /** The repository's name as GitHub writes it, "owner/name", when they can see it. */
  fullName: string | null;
}

/** An installation token is used for at most this long. GitHub's last an hour. */
const TOKEN_USE_MS = 40 * 60_000;

export class GitHubApp {
  private key: KeyObject;
  private tokens = new Map<string, { token: string; until: number } | Promise<string>>();

  constructor(
    readonly settings: GitHubAppSettings,
    private now: () => number = Date.now,
  ) {
    // Read once, so that a key that is not a private key is said when the service starts, not at the first push.
    try {
      this.key = createPrivateKey(settings.privateKey);
    } catch (err) {
      throw new Error(`The GitHub App's private key could not be read: ${(err as Error).message.split('\n')[0]}. It is the .pem file GitHub gave when the key was made.`);
    }
    if (this.key.asymmetricKeyType !== 'rsa') throw new Error("The GitHub App's private key is not an RSA key. It is the .pem file GitHub gave when the key was made.");
  }

  /** Where someone installs the app. With `state`, GitHub brings them back to the app's callback with it. */
  installUrl(state?: string): string {
    return `${this.settings.webUrl}/apps/${encodeURIComponent(this.settings.slug)}/installations/new${state ? `?state=${encodeURIComponent(state)}` : ''}`;
  }

  /** Where someone signs in with GitHub for the app, by the web flow. */
  authorizeUrl(state: string, redirectUri: string): string {
    const query = new URLSearchParams({ client_id: this.settings.clientId, redirect_uri: redirectUri, state });
    return `${this.settings.webUrl}/login/oauth/authorize?${query}`;
  }

  /** A JSON Web Token that says it is the app, for ten minutes less a minute, dated a minute back against clocks that differ. */
  jwt(): string {
    const seconds = Math.floor(this.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: seconds - 60, exp: seconds + 540, iss: this.settings.clientId })}`;
    return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), this.key).toString('base64url')}`;
  }

  private async api(path: string, init: { method?: string; auth: string; body?: unknown }): Promise<{ status: number; json: Record<string, unknown> }> {
    let answer: Response;
    try {
      answer = await fetch(`${this.settings.apiUrl}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'co-op-mode-cloud',
          authorization: init.auth,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new GitHubError(502, `GitHub could not be reached (${(err as Error).message}).`);
    }
    let json: Record<string, unknown> = {};
    try {
      json = (await answer.json()) as Record<string, unknown>;
    } catch {
      /* no body, or not JSON */
    }
    return { status: answer.status, json };
  }

  /** The installation of the app that reaches this repository, or null when the app is not installed on it. */
  async installationFor(repo: GitHubRepo): Promise<number | null> {
    const said = await this.api(`/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/installation`, { auth: `Bearer ${this.jwt()}` });
    if (said.status === 404) return null;
    if (said.status !== 200 || typeof said.json.id !== 'number') throw new GitHubError(said.status, `GitHub would not say whether the app is installed on ${githubFullName(repo)} (${said.status}${said.json.message ? `: ${String(said.json.message)}` : ''}).`);
    return said.json.id;
  }

  /**
   * An installation token for one repository, to read its contents or, with `write`, to push to it. The same one is
   * handed out again until it has been in use for TOKEN_USE_MS, well before GitHub's hour is up.
   */
  async token(installationId: number, repo: GitHubRepo, write: boolean): Promise<string> {
    const key = `${installationId}:${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}:${write ? 'write' : 'read'}`;
    const held = this.tokens.get(key);
    if (held instanceof Promise) return held;
    if (held && held.until > this.now()) return held.token;
    const asking = (async () => {
      const said = await this.api(`/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        auth: `Bearer ${this.jwt()}`,
        body: { repositories: [repo.name], permissions: { contents: write ? 'write' : 'read' } },
      });
      const token = said.json.token;
      if (said.status !== 201 || typeof token !== 'string' || !token) {
        throw new GitHubError(said.status, `GitHub would not give the app access to ${githubFullName(repo)} (${said.status}${said.json.message ? `: ${String(said.json.message)}` : ''}).`);
      }
      const expires = Date.parse(String(said.json.expires_at ?? ''));
      // Never past GitHub's own end for it, less a margin, whatever the clocks say.
      const until = Math.min(this.now() + TOKEN_USE_MS, Number.isFinite(expires) ? expires - 10 * 60_000 : this.now() + TOKEN_USE_MS);
      this.tokens.set(key, { token, until });
      return token;
    })();
    this.tokens.set(key, asking);
    try {
      return await asking;
    } catch (err) {
      this.tokens.delete(key);
      throw err;
    }
  }

  /** Forgets the tokens for an installation, as when GitHub has refused one: the next request makes a new one. */
  forget(installationId: number): void {
    for (const key of [...this.tokens.keys()]) if (key.startsWith(`${installationId}:`)) this.tokens.delete(key);
  }

  /** The user token for the code GitHub sent back after someone signed in. Used once, by the caller, then revoked. */
  async userToken(code: string, redirectUri: string): Promise<string> {
    let answer: Response;
    try {
      answer = await fetch(`${this.settings.webUrl}/login/oauth/access_token`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'co-op-mode-cloud' },
        body: JSON.stringify({ client_id: this.settings.clientId, client_secret: this.settings.clientSecret, code, redirect_uri: redirectUri }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new GitHubError(502, `GitHub could not be reached (${(err as Error).message}).`);
    }
    const said = (await answer.json().catch(() => ({}))) as { access_token?: unknown; error?: unknown; error_description?: unknown };
    if (!answer.ok || typeof said.access_token !== 'string' || !said.access_token) {
      throw new GitHubError(answer.status, `GitHub did not accept the sign-in${said.error_description ? `: ${String(said.error_description)}` : said.error ? ` (${String(said.error)})` : ''}.`);
    }
    return said.access_token;
  }

  /**
   * Asks GitHub to forget a person's user token once it has served (DELETE /applications/{client_id}/token), so it is
   * no use to anyone who might come across it later. Best effort: if GitHub cannot be reached, the token still expires.
   */
  async revoke(userToken: string): Promise<void> {
    const basic = Buffer.from(`${this.settings.clientId}:${this.settings.clientSecret}`).toString('base64');
    try {
      await this.api(`/applications/${encodeURIComponent(this.settings.clientId)}/token`, { method: 'DELETE', auth: `Basic ${basic}`, body: { access_token: userToken } });
    } catch {
      /* best effort */
    }
  }

  /** Who a user token is, and whether they can see and push to the repository, as GitHub says with that token. */
  async userAccess(userToken: string, repo: GitHubRepo): Promise<UserAccess> {
    const me = await this.api('/user', { auth: `Bearer ${userToken}` });
    if (me.status !== 200 || typeof me.json.login !== 'string') throw new GitHubError(me.status, 'GitHub would not say who signed in.');
    const login = me.json.login;
    const seen = await this.api(`/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`, { auth: `Bearer ${userToken}` });
    if (seen.status === 404 || seen.status === 403) return { login, sees: false, push: false, fullName: null };
    if (seen.status !== 200) throw new GitHubError(seen.status, `GitHub would not say what ${login} can do in ${githubFullName(repo)} (${seen.status}).`);
    const permissions = (seen.json.permissions ?? {}) as { push?: unknown };
    const fullName = typeof seen.json.full_name === 'string' ? seen.json.full_name : githubFullName(repo);
    return { login, sees: true, push: permissions.push === true, fullName };
  }
}
