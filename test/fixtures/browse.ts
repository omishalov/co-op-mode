// A browser, as far as the GitHub sign-in needs one: it keeps cookies by host, follows redirects one at a time so that
// a test can see each address, and sends forms. Nothing but fetch.

export interface Visit {
  url: string;
  status: number;
  text: string;
  location: string | null;
}

export class Browser {
  private jar = new Map<string, Map<string, string>>();
  /** Every address visited, in order, with what came back. */
  visits: Visit[] = [];

  /** The cookies this browser holds for a host. */
  cookies(host: string): Map<string, string> {
    return this.jar.get(host) ?? new Map();
  }

  /** Forgets every cookie, as another browser would have none. */
  forget(): void {
    this.jar.clear();
  }

  /** One request, without following a redirect. Cookies are sent and kept. */
  async go(url: string, init: { method?: string; form?: Record<string, string> } = {}): Promise<Visit> {
    const host = new URL(url).host;
    const held = this.jar.get(host);
    const headers: Record<string, string> = {};
    if (held?.size) headers.cookie = [...held].map(([name, value]) => `${name}=${value}`).join('; ');
    if (init.form) headers['content-type'] = 'application/x-www-form-urlencoded';
    const answer = await fetch(url, { method: init.method ?? (init.form ? 'POST' : 'GET'), headers, redirect: 'manual', ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}) });
    for (const line of answer.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const at = pair.indexOf('=');
      if (at < 0) continue;
      const jar = this.jar.get(host) ?? new Map<string, string>();
      const value = pair.slice(at + 1).trim();
      if (/max-age=0/i.test(line) || !value) jar.delete(pair.slice(0, at).trim());
      else jar.set(pair.slice(0, at).trim(), value);
      this.jar.set(host, jar);
    }
    const location = answer.headers.get('location');
    const visit = { url, status: answer.status, text: await answer.text(), location: location ? new URL(location, url).toString() : null };
    this.visits.push(visit);
    return visit;
  }

  /** Follows redirects from a request until a page comes back. */
  async follow(url: string, init: { method?: string; form?: Record<string, string> } = {}): Promise<Visit> {
    let visit = await this.go(url, init);
    for (let hops = 0; visit.location && hops < 10; hops++) visit = await this.go(visit.location);
    return visit;
  }

  /** The value of a form field on a page, by its name. */
  static field(text: string, name: string): string {
    return new RegExp(`name="${name}" value="([^"]*)"`).exec(text)?.[1]?.replace(/&quot;/g, '"').replace(/&amp;/g, '&') ?? '';
  }
}
