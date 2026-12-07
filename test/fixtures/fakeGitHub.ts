// A stand-in for GitHub, for the GitHub App's tests: the parts of its API and its web pages that the cloud service uses,
// and its git, served by git's own http-backend over bare repositories in a folder of the test's. Nothing here reaches the
// real GitHub. Read from GitHub's documentation, 6 December 2026:
//  - As the app: GET /repos/{owner}/{repo}/installation and POST /app/installations/{id}/access_tokens, with a JSON Web
//    Token signed RS256 by the app's private key, whose `iss` is the app's client ID or ID. The JWT is checked here
//    against the public half of a key pair the test made.
//  - As a person: the web flow (GET /login/oauth/authorize, then POST /login/oauth/access_token for the code), and
//    GET /user and GET /repos/{owner}/{repo} with the user token, `permissions.push` saying whether they can push.
//  - Installing the app: /apps/{slug}/installations/new, which sends the person back to the app's callback with a new
//    code, the installation's id, setup_action=install and the state it was given.
//  - git over HTTPS with an installation token, as x-access-token:<token> by HTTP Basic, for the repositories and with
//    the permission the token was made for.
// The sign-in and install pages are plain forms with no script, so that a test can go through them with fetch, and a
// person with a browser.
import { spawn } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

export interface FakeGitHubOptions {
  clientId: string;
  appId: string;
  slug: string;
  clientSecret: string;
  /** The app's callback, where people are sent after signing in and after installing. */
  callback: string;
  port?: number;
  /** The public half of the app's key. Made here, with the private half, when left out. */
  publicKey?: KeyObject;
}

export interface FakeGitHub {
  url: string;
  /** The API, as the cloud service is told it: the same server, under /api. */
  apiUrl: string;
  port: number;
  /** The app's private key, PEM in PKCS#1 form, as GitHub hands one out. */
  privateKey: string;
  root: string;
  /** Adds a repository, with one commit on main, and returns its bare folder. */
  addRepo(owner: string, name: string): string;
  /** Says what a person can do in a repository: 'push', 'read', or nothing. */
  grant(login: string, repo: string, can: 'push' | 'read'): void;
  /** Installs the app on an account, for these of its repositories. Returns the installation's id. */
  install(owner: string, names: string[]): number;
  uninstall(owner: string): void;
  /** Every installation token made, and every user token, so that a test can look for them where they must not be. */
  tokens: string[];
  userTokens: string[];
  /** Requests by kind, such as "POST access_tokens" or "GET info/refs". */
  calls: Record<string, number>;
  /** What each installation token was made for. */
  made: { repositories: string[]; permissions: Record<string, string> }[];
  /** The git requests, with the user name each signed in with. */
  gitRequests: { path: string; user: string; method: string }[];
  close(): Promise<void>;
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${title}</title>
<style>
:root { color-scheme: light dark; --bg: #f6f8fa; --card: #ffffff; --ink: #1f2328; --soft: #59636e; --edge: #d1d9e0; --go: #1f883d; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d1117; --card: #151b23; --ink: #f0f6fc; --soft: #9198a1; --edge: #3d444d; --go: #238636; } }
body { margin: 0; padding: 2.5rem 1rem; background: var(--bg); color: var(--ink); font: 15px/1.5 -apple-system, 'Segoe UI', system-ui, sans-serif; }
main { max-width: 26rem; margin: 0 auto; }
.stand-in { margin: 0 0 1rem; padding: .5rem .75rem; border: 1px dashed var(--soft); border-radius: 6px; color: var(--soft); font-size: .82rem; text-align: center; }
.mark { display: block; width: 48px; height: 48px; margin: 0 auto 1rem; border-radius: 50%; background: var(--ink); }
h1 { margin: 0 0 1rem; font-size: 1.5rem; font-weight: 400; text-align: center; }
.card { padding: 1.2rem; border: 1px solid var(--edge); border-radius: 6px; background: var(--card); }
label { display: block; margin: .6rem 0 .3rem; font-weight: 600; font-size: .9rem; }
input[type=text] { box-sizing: border-box; width: 100%; padding: .45rem .6rem; border: 1px solid var(--edge); border-radius: 6px; background: var(--bg); color: var(--ink); font: inherit; }
.repo { display: flex; gap: .5rem; align-items: center; margin: .4rem 0; font-weight: 400; }
button { width: 100%; margin-top: 1rem; padding: .55rem; border: 0; border-radius: 6px; background: var(--go); color: #fff; font: 600 .95rem inherit; cursor: pointer; }
p { margin: .5rem 0; } .soft { color: var(--soft); font-size: .88rem; } code { font-size: .88rem; }
</style></head><body><main><p class="stand-in">A stand-in for GitHub, for Co-op Mode's tests. Nothing here is the real GitHub.</p><span class="mark"></span>${body}</main></body></html>`;

export async function startFakeGitHub(opts: FakeGitHubOptions): Promise<FakeGitHub> {
  let privateKey = '';
  let publicKey = opts.publicKey;
  if (!publicKey) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    privateKey = pair.privateKey;
    publicKey = createPublicKey(pair.publicKey);
  }
  const root = mkdtempSync(join(tmpdir(), 'fake-github-'));
  const repos = new Set<string>();
  const people = new Map<string, Map<string, 'push' | 'read'>>();
  const installations = new Map<number, { owner: string; names: Set<string> }>();
  const tokens = new Map<string, { installation: number; repos: string[]; write: boolean; until: number }>();
  const users = new Map<string, string>();
  const codes = new Map<string, string>();
  const sessions = new Map<string, string>();
  const calls: Record<string, number> = {};
  const made: FakeGitHub['made'] = [];
  const gitRequests: FakeGitHub['gitRequests'] = [];
  const issued: string[] = [];
  const userIssued: string[] = [];
  let nextInstallation = 7000;
  const key = (owner: string, name: string) => `${owner.toLowerCase()}/${name.toLowerCase()}`;
  const count = (what: string) => (calls[what] = (calls[what] ?? 0) + 1);

  /** The app, if the request carries a JWT it signed, unexpired. */
  function appSigned(req: IncomingMessage): boolean {
    const jwt = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
    if (!jwt) return false;
    const [head = '', body = '', signature = ''] = jwt.split('.');
    try {
      const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8')) as { alg?: string };
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { iss?: unknown; exp?: number; iat?: number };
      if (header.alg !== 'RS256') return false;
      if (!verify('RSA-SHA256', Buffer.from(`${head}.${body}`), publicKey!, Buffer.from(signature, 'base64url'))) return false;
      const now = Date.now() / 1000;
      if (String(claims.iss) !== opts.clientId && String(claims.iss) !== opts.appId) return false;
      return typeof claims.exp === 'number' && claims.exp > now && claims.exp - (claims.iat ?? 0) <= 600 && (claims.iat ?? 0) <= now + 5;
    } catch {
      return false;
    }
  }
  const userOf = (req: IncomingMessage): string | null => {
    const token = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
    return token ? (users.get(token) ?? null) : null;
  };
  const cookieUser = (req: IncomingMessage): string | null => {
    const found = /(?:^|;\s*)gh_session=([^;]+)/.exec(String(req.headers.cookie ?? ''))?.[1];
    return found ? (sessions.get(found) ?? null) : null;
  };
  const json = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const html = (res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}) => void res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...extra }).end(text);
  const readBody = (req: IncomingMessage): Promise<Buffer> =>
    new Promise((resolve) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => resolve(Buffer.concat(parts)));
    });
  const newCode = (login: string) => {
    const code = randomBytes(10).toString('hex');
    codes.set(code, login);
    return code;
  };
  const installationFor = (owner: string, name: string): number | null => {
    for (const [id, inst] of installations) if (inst.owner.toLowerCase() === owner.toLowerCase() && inst.names.has(name.toLowerCase())) return id;
    return null;
  };

  /** git's smart HTTP, by git http-backend over the bare repositories, for an installation token that reaches the repository. */
  function serveGit(req: IncomingMessage, res: ServerResponse, owner: string, name: string, rest: string, query: string): void {
    count(`${req.method} ${rest.startsWith('info') ? 'info/refs' : rest}`);
    const basic = /^Basic\s+(\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
    const [user = '', token = ''] = basic ? Buffer.from(basic, 'base64').toString('utf8').split(':') : [];
    gitRequests.push({ path: `/${owner}/${name}.git/${rest}`, user, method: req.method ?? '' });
    const held = tokens.get(token);
    const service = rest === 'info/refs' ? new URLSearchParams(query).get('service') : rest;
    const allowed = user === 'x-access-token' && held && held.until > Date.now() && held.repos.includes(key(owner, name)) && installationFor(owner, name) === held.installation && (service !== 'git-receive-pack' || held.write);
    if (!repos.has(key(owner, name)) || !allowed) {
      req.resume();
      return void res.writeHead(basic ? 403 : 401, { 'content-type': 'text/plain', ...(basic ? {} : { 'www-authenticate': 'Basic realm="GitHub"' }) }).end('Repository not found or not allowed.\n');
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: `/${owner.toLowerCase()}/${name.toLowerCase()}.git/${rest}`,
      REQUEST_METHOD: req.method,
      QUERY_STRING: query.replace(/^\?/, ''),
      CONTENT_TYPE: String(req.headers['content-type'] ?? ''),
      REMOTE_USER: 'x-access-token',
      REMOTE_ADDR: '127.0.0.1',
      ...(req.headers['content-length'] ? { CONTENT_LENGTH: String(req.headers['content-length']) } : {}),
      ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}),
      ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
    };
    const backend = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    req.pipe(backend.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    backend.stdout.on('data', (chunk: Buffer) => {
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      started = true;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
        const at = line.indexOf(':');
        if (at < 0) continue;
        const name = line.slice(0, at).trim().toLowerCase();
        const value = line.slice(at + 1).trim();
        if (name === 'status') status = parseInt(value, 10) || 200;
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    backend.on('close', () => res.end());
    backend.on('error', () => res.writeHead(500).end());
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://github');
      const path = url.pathname;
      // ---- The API, under /api ----
      let found = /^\/api\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
      if (found && req.method === 'GET') {
        count('GET installation');
        if (!appSigned(req)) return json(res, 401, { message: 'A JSON web token could not be decoded' });
        const id = installationFor(found[1]!, found[2]!);
        return id === null ? json(res, 404, { message: 'Not Found' }) : json(res, 200, { id, account: { login: found[1] }, app_slug: opts.slug });
      }
      found = /^\/api\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
      if (found && req.method === 'POST') {
        count('POST access_tokens');
        if (!appSigned(req)) return json(res, 401, { message: 'A JSON web token could not be decoded' });
        const inst = installations.get(Number(found[1]));
        if (!inst) return json(res, 404, { message: 'Not Found' });
        const asked = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { repositories?: string[]; permissions?: Record<string, string> };
        const names = (asked.repositories ?? []).map((n) => n.toLowerCase());
        if (!names.length || names.some((n) => !inst.names.has(n))) return json(res, 422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' });
        // GitHub has said its tokens change shape; one here is longer than the ones before it, to be sure nothing counts on a length.
        const token = `ghs_${randomBytes(30).toString('base64url')}${'_'.repeat(Number(found[1]) % 3)}`;
        const write = asked.permissions?.contents === 'write';
        tokens.set(token, { installation: Number(found[1]), repos: names.map((n) => `${inst.owner.toLowerCase()}/${n}`), write, until: Date.now() + 3600_000 });
        issued.push(token);
        made.push({ repositories: asked.repositories ?? [], permissions: asked.permissions ?? {} });
        return json(res, 201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: asked.permissions ?? {}, repository_selection: 'selected' });
      }
      if (path === '/api/user' && req.method === 'GET') {
        count('GET user');
        const login = userOf(req);
        return login ? json(res, 200, { login, id: 1 }) : json(res, 401, { message: 'Bad credentials' });
      }
      found = /^\/api\/repos\/([^/]+)\/([^/]+)$/.exec(path);
      if (found && req.method === 'GET') {
        count('GET repo');
        const login = userOf(req);
        if (!login) return json(res, 401, { message: 'Bad credentials' });
        const can = people.get(login)?.get(key(found[1]!, found[2]!));
        // A user token reaches only what the app is installed on, as GitHub's does.
        if (!can || !repos.has(key(found[1]!, found[2]!)) || installationFor(found[1]!, found[2]!) === null) return json(res, 404, { message: 'Not Found' });
        return json(res, 200, { full_name: `${found[1]}/${found[2]}`, private: true, permissions: { admin: false, push: can === 'push', pull: true } });
      }
      // ---- The web flow ----
      if (path === '/login/oauth/authorize' && req.method === 'GET') {
        count('GET authorize');
        if (url.searchParams.get('client_id') !== opts.clientId) return html(res, 400, page('Bad request', '<h1>That app does not exist</h1>'));
        const hidden = ['client_id', 'redirect_uri', 'state'].map((n) => `<input type="hidden" name="${n}" value="${String(url.searchParams.get(n) ?? '').replace(/"/g, '&quot;')}" />`).join('');
        return html(
          res,
          200,
          page(
            'Sign in to GitHub',
            `<h1>Sign in to GitHub<br /><span class="soft">to continue to Co-op Mode</span></h1>
            <form class="card" method="post" action="/login/oauth/authorize">${hidden}
              <label for="login">Username</label><input type="text" id="login" name="login" value="${cookieUser(req) ?? ''}" autocomplete="username" />
              <p class="soft">Co-op Mode asks to know who you are, and to act for you on the repositories the app is installed on.</p>
              <button type="submit">Authorize Co-op Mode</button>
            </form>`,
          ),
        );
      }
      if (path === '/login/oauth/authorize' && req.method === 'POST') {
        const form = new URLSearchParams((await readBody(req)).toString('utf8'));
        const login = (form.get('login') ?? '').trim();
        if (!login || !people.has(login)) return html(res, 401, page('Sign in to GitHub', `<h1>No such account here</h1>`));
        const session = randomBytes(8).toString('hex');
        sessions.set(session, login);
        const back = new URL(form.get('redirect_uri') ?? opts.callback);
        back.searchParams.set('code', newCode(login));
        back.searchParams.set('state', form.get('state') ?? '');
        return void res.writeHead(302, { location: back.toString(), 'set-cookie': `gh_session=${session}; Path=/; HttpOnly; SameSite=Lax` }).end();
      }
      if (path === '/login/oauth/access_token' && req.method === 'POST') {
        count('POST access_token');
        const asked = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { client_id?: string; client_secret?: string; code?: string };
        if (asked.client_id !== opts.clientId || asked.client_secret !== opts.clientSecret) return json(res, 200, { error: 'incorrect_client_credentials', error_description: 'The client_id and/or client_secret passed are incorrect.' });
        const login = codes.get(String(asked.code ?? ''));
        if (!login) return json(res, 200, { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
        codes.delete(String(asked.code));
        const token = `ghu_${randomBytes(24).toString('base64url')}`;
        users.set(token, login);
        userIssued.push(token);
        return json(res, 200, { access_token: token, token_type: 'bearer', expires_in: 28800, refresh_token: `ghr_${randomBytes(24).toString('base64url')}`, scope: '' });
      }
      found = /^\/api\/applications\/([^/]+)\/token$/.exec(path);
      if (found && req.method === 'DELETE') {
        count('DELETE user token');
        const basic = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8');
        if (found[1] !== opts.clientId || basic !== `${opts.clientId}:${opts.clientSecret}`) return json(res, 401, { message: 'Requires authentication' });
        const asked = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { access_token?: string };
        if (!users.delete(String(asked.access_token ?? ''))) return json(res, 404, { message: 'Not Found' });
        return void res.writeHead(204).end();
      }
      // ---- Installing the app ----
      found = /^\/apps\/([^/]+)\/installations\/new$/.exec(path);
      if (found && found[1] === opts.slug && req.method === 'GET') {
        count('GET install');
        const login = cookieUser(req);
        const mine = [...(people.get(login ?? '')?.entries() ?? [])].filter(([, can]) => can === 'push').map(([repo]) => repo);
        return html(
          res,
          200,
          page(
            `Install ${opts.slug}`,
            `<h1>Install Co-op Mode</h1>
            <form class="card" method="post" action="/apps/${opts.slug}/installations/new">
              <input type="hidden" name="state" value="${String(url.searchParams.get('state') ?? '').replace(/"/g, '&quot;')}" />
              <p>for <strong>${login ?? 'nobody signed in'}</strong>, on these repositories:</p>
              ${mine.map((repo, i) => `<label class="repo"><input type="checkbox" name="repo" value="${repo}"${i === 0 ? ' checked' : ''} /> <code>${repo}</code></label>`).join('') || '<p class="soft">None you can push to.</p>'}
              <p class="soft">With permission to read and write code, and read metadata.</p>
              <button type="submit">Install</button>
            </form>`,
          ),
        );
      }
      if (found && found[1] === opts.slug && req.method === 'POST') {
        const form = new URLSearchParams((await readBody(req)).toString('utf8'));
        const login = cookieUser(req);
        if (!login) return html(res, 401, page('Sign in', '<h1>Sign in first</h1>'));
        let id = 0;
        for (const repo of form.getAll('repo')) {
          const [owner = '', name = ''] = repo.split('/');
          id = installation(owner, [name]);
        }
        const back = new URL(opts.callback);
        back.searchParams.set('code', newCode(login));
        back.searchParams.set('installation_id', String(id));
        back.searchParams.set('setup_action', 'install');
        back.searchParams.set('state', form.get('state') ?? '');
        return void res.writeHead(302, { location: back.toString() }).end();
      }
      if (path === '/favicon.ico') return void res.writeHead(204).end();
      // ---- git ----
      found = /^\/([^/]+)\/([^/]+?)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(path);
      if (found) return serveGit(req, res, found[1]!, found[2]!, found[3]!, url.search);
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found\n');
    })().catch((err: Error) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end(err.message);
    });
  });

  function installation(owner: string, names: string[]): number {
    for (const [id, inst] of installations) {
      if (inst.owner.toLowerCase() === owner.toLowerCase()) {
        for (const n of names) inst.names.add(n.toLowerCase());
        return id;
      }
    }
    const id = nextInstallation++;
    installations.set(id, { owner, names: new Set(names.map((n) => n.toLowerCase())) });
    return id;
  }

  const port = await new Promise<number>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    apiUrl: `${url}/api`,
    port,
    privateKey,
    root,
    tokens: issued,
    userTokens: userIssued,
    calls,
    made,
    gitRequests,
    addRepo(owner, name) {
      const dir = join(root, owner.toLowerCase());
      mkdirSync(dir, { recursive: true });
      const bare = join(dir, `${name.toLowerCase()}.git`);
      git(dir, 'init', '-q', '--bare', bare);
      const work = mkdtempSync(join(tmpdir(), 'fake-github-seed-'));
      git(work, 'init', '-q');
      writeFileSync(join(work, 'README.md'), `# ${name}\n`);
      git(work, 'add', '-A');
      git(work, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'Start');
      git(work, 'push', '-q', bare, 'HEAD:refs/heads/main');
      git(work, 'push', '-q', bare, 'HEAD:refs/heads/release');
      git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      repos.add(key(owner, name));
      return bare;
    },
    grant(login, repo, can) {
      if (!people.has(login)) people.set(login, new Map());
      if (repo) people.get(login)!.set(repo.toLowerCase(), can);
    },
    install: (owner, names) => installation(owner, names),
    uninstall(owner) {
      for (const [id, inst] of installations) if (inst.owner.toLowerCase() === owner.toLowerCase()) installations.delete(id);
    },
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
