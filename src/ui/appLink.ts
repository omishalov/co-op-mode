import type { UiCommand, UiMessage } from '../client/app.ts';
import type { CommitChanges } from '../client/workspace/changes.ts';
import type { PageLink } from './link.ts';

/**
 * The page as the app serves it on a person's own computer: a socket to that app, which holds the person's seat in the
 * room and runs their turns, and the app's own addresses for files, visuals and commits. Each needs the page's secret,
 * which the app put in the page's address; a visual needs a key of its own that opens visuals and nothing else.
 */
export function appLink(): PageLink {
  const token = new URLSearchParams(location.search).get('t') ?? '';
  const t = encodeURIComponent(token);
  let socket: WebSocket | null = null;
  /** What the app gave the page to ask for visuals with. */
  let visualKey = '';
  return {
    kind: 'app',
    connect(on) {
      const opened = new WebSocket(`ws://${location.host}/ui?t=${t}`);
      socket = opened;
      opened.onopen = () => on.open();
      opened.onmessage = (event) => {
        const msg = JSON.parse(String(event.data)) as UiMessage;
        if (msg.type === 'local.init') visualKey = msg.visualKey;
        on.message(msg);
      };
      opened.onclose = () => on.close();
    },
    get open() {
      return socket?.readyState === WebSocket.OPEN;
    },
    send(cmd: UiCommand) {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(cmd));
      return true;
    },
    fileUrl: (id) => `/file/${id}?t=${t}`,
    visualUrl: (seq, index) => `/visual/${seq}/${index}?k=${encodeURIComponent(visualKey)}`,
    async attach(file, name) {
      const sent = await fetch(`/upload?t=${t}&name=${encodeURIComponent(name)}`, { method: 'POST', body: file });
      const answer = (await sent.json()) as { id?: string; name?: string; kind?: string; error?: string };
      if (!sent.ok || !answer.id) throw new Error(answer.error ?? `${name} could not be attached.`);
      return { id: answer.id, name: answer.name ?? name, kind: answer.kind ?? 'other' };
    },
    async smaller(id, copy) {
      await fetch(`/upload?t=${t}&smaller=${id}`, { method: 'POST', body: copy });
    },
    async changes(rev) {
      const answer = await fetch(`/changes/${rev}?t=${t}`);
      const body = (await answer.json()) as CommitChanges & { error?: string };
      if (!answer.ok) throw new Error(body.error || 'The commit could not be read.');
      return body;
    },
  };
}
