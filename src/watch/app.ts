import { markHtml } from '../brand.ts';
import { pointedLabel } from '../pointed.ts';
import { BROWSER_IMAGE, PROTOCOL_VERSION, PROVIDER_NAMES, assistantName, modelLabel, providerOf, type Attachment, type RelayMessage, type RoomEvent } from '../protocol.ts';
import { applyMessage, memberName, repositoryAt, roomNow, viewFromSnapshot, type RoomView } from '../roomState.ts';
import { describeTaskChanges, parseTaskChanges } from '../tasks.ts';
import { escapeHtml as esc, renderMarkdown, visualBlocks } from '../ui/markdown.ts';
import { helpersDone, liveProgress, tickClocks } from '../ui/progress.ts';
import { lineUpHtml, markFolds, movedSaid, takenSaid, waitsForHost } from '../ui/queue.ts';
import { CLOUD_HOST, cloudHostEventSaid, cloudNow, cloudTag, hostNamed } from '../ui/cloud.ts';
import { steerHtml, steersOf, withSteers, type SteerEvent } from '../ui/steer.ts';
import { repoName, settingsSaid } from '../ui/roomData.ts';
import { chooseTheme, onThemeChange, otherTheme, themeButtonHtml, themeShown } from '../ui/theme.ts';
import { KEYS, readKept } from '../ui/kept.ts';

/** What the room calls the one who answers: Claude, or Codex in a room on OpenAI. */
const ai = (): string => (state.view ? assistantName(state.view.settings) : 'Claude');

/*
  The page a watch link opens: a room, read-only, made for a phone held in one hand. It is served by the
  relay and shows what the relay sends everyone in the room: the conversation with Claude as it is written,
  the room chat, and the task list. There is nothing on it to send with.
*/

const app = document.getElementById('app')!;
/** The key is what follows the "#" in the link. A browser does not send that part anywhere. */
const key = location.hash.slice(1);
const SEAT_COLORS = 6;

type Pane = 'talk' | 'chat' | 'tasks';
const state = {
  view: null as RoomView | null,
  /** 'ended' is a link that will never work again; 'lost' is a connection that is being tried again. */
  link: 'opening' as 'opening' | 'live' | 'lost' | 'ended',
  /** Why the page is not showing a room: what to call it, and the relay's own words. */
  ended: { title: '', more: '' },
  pane: 'talk' as Pane,
  /** The newest chat message the person has had in front of them. */
  chatSeen: 0,
  watching: 0,
  /** What the relay gave this page to ask for visuals with. */
  visuals: '',
  /** Set while the relay has asked this network to wait, because of too many wrong guesses: its own words. */
  waiting: '',
  /** The waiting messages whose whole text the person opened. */
  lineUpOpen: new Set<string>(),
};

/** What the page is headed with when the relay turns it away, by the relay's reason. */
const ENDINGS: Record<string, string> = {
  no_watch: 'This watch link does not open a room',
  watch_ended: 'This watch link was cancelled',
  watch_full: 'This room has all the watchers it can take',
  version: 'This page is out of date',
};

/** Loads the page again, unless that was done in the last minute. True when it is being loaded. */
function reloadOnce(): boolean {
  try {
    const last = Number(readKept(sessionStorage, KEYS.watchReloaded) ?? 0);
    if (Date.now() - last < 60_000) return false;
    sessionStorage.setItem(KEYS.watchReloaded, String(Date.now()));
  } catch {
    return false;
  }
  location.reload();
  return true;
}

let socket: WebSocket | null = null;
/** Pictures in the conversation, fetched over the same connection and kept for as long as the page is open. */
const pictures = new Map<string, string>();
const asked = new Set<string>();
let liveFrame = 0;
/** The newest event already drawn in the conversation, so older ones are not drawn again. */
let drawnSeq = -1;

function connect(): void {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  socket.onopen = () => socket?.send(JSON.stringify({ type: 'watch', v: PROTOCOL_VERSION, key }));
  socket.onmessage = (event) => onMessage(JSON.parse(String(event.data)) as RelayMessage);
  socket.onclose = () => {
    if (state.link === 'ended') return;
    state.link = 'lost';
    renderBar();
    // Asked to wait, the page tries again a minute later rather than every few seconds.
    setTimeout(connect, state.waiting ? 60_000 : 3000);
  };
}

function onMessage(msg: RelayMessage): void {
  switch (msg.type) {
    case 'welcome':
      state.waiting = '';
      state.view = viewFromSnapshot(msg.room);
      state.watching = msg.room.watch?.watching ?? 0;
      state.visuals = msg.room.watch?.visuals ?? '';
      state.link = 'live';
      asked.clear();
      document.getElementById('past')?.remove();
      // Chat from before the page was opened is not counted as new.
      if (!state.chatSeen) state.chatSeen = state.view.events.filter((e) => e.type === 'chat').at(-1)?.seq ?? 0;
      return render();
    case 'error':
      // A relay that has moved on to a newer build serves a newer page. Loading it again gets that page,
      // once: if that did not help, the person is told instead.
      if (msg.code === 'version' && reloadOnce()) return;
      // Too many wrong guesses from this network. The link may be fine, so the page says so and tries again later.
      if (msg.code === 'slow_down') {
        state.waiting = msg.message;
        return render();
      }
      // A link that was cancelled, or was never one, is not tried again. Anything else may pass.
      if (msg.code in ENDINGS) {
        state.link = 'ended';
        state.ended = { title: ENDINGS[msg.code]!, more: msg.message };
        socket?.close();
        render();
      }
      return;
    case 'file': {
      const bytes = Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0));
      pictures.set(msg.fileId, URL.createObjectURL(new Blob([bytes])));
      return showPictures();
    }
    case 'turn.delta':
    case 'turn.activity':
    case 'turn.progress':
      if (!state.view) return;
      applyMessage(state.view, msg);
      if (!liveFrame) liveFrame = requestAnimationFrame(renderLive);
      return;
    case 'watch.state':
      state.watching = msg.watching;
      return renderBar();
    default:
      if (!state.view) return;
      applyMessage(state.view, msg);
      return render();
  }
}

/* ---------- helpers ---------- */

const seat = (memberId: string): number => {
  const index = state.view?.members.findIndex((m) => m.id === memberId) ?? -1;
  return (index < 0 ? 0 : index) % SEAT_COLORS;
};
const nameOf = (memberId: string): string => (state.view ? memberName(state.view, memberId) : 'Someone');
const clock = (ts: number): string => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const listed = (parts: string[]): string => (parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
const fileSize = (bytes: number) => (bytes < 1000 ? `${bytes} bytes` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`);
const nearBottom = (): boolean => innerHeight + scrollY >= document.documentElement.scrollHeight - 140;

function attachedHtml(files: Attachment[]): string {
  return `<ul class="attached">${files
    .map((f) => (f.kind === 'image' ? `<li><img data-file="${esc(f.id)}" alt="${esc(f.name)}" /></li>` : `<li class="file">${esc(f.name)} <span>${fileSize(f.size)}</span></li>`))
    .join('')}</ul>`;
}

/** Puts the pictures that have arrived into the page, and asks for the ones that have not been asked for. */
function showPictures(): void {
  for (const img of app.querySelectorAll<HTMLImageElement>('img[data-file]')) {
    const id = img.dataset.file!;
    const url = pictures.get(id);
    if (url) {
      if (img.src !== url) img.src = url;
    } else if (!asked.has(id) && socket?.readyState === WebSocket.OPEN) {
      asked.add(id);
      socket.send(JSON.stringify({ type: 'file.get', fileId: id }));
    }
  }
}

const visualHtml = (seq: number, index: number): string =>
  `<figure class="visual"><iframe src="/watch-visual/${encodeURIComponent(state.visuals)}/${seq}/${index}" sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy" title="Visual from ${ai()}"></iframe></figure>`;

function taskNote(block: string): string {
  const said = describeTaskChanges(parseTaskChanges(block));
  return said ? `<p class="note">${ai()} changed the task list: ${said}.</p>` : '';
}

function eventHtml(event: RoomEvent): string {
  const view = state.view!;
  switch (event.type) {
    case 'joined':
      return `<p class="aside">${esc(event.name)} joined.</p>`;
    case 'prompt': {
      if (event.pushed) return '';
      if (event.fresh) return `<p class="aside">${esc(nameOf(event.memberId))} ${event.fresh === 'empty' ? 'started the conversation afresh' : 'compacted the conversation'}.</p>`;
      return `<article class="said seat-${seat(event.memberId)}">
        <h2><span class="chip"></span>${esc(nameOf(event.memberId))}<time>${clock(event.ts)}</time></h2>
        ${event.text ? `<div class="plain">${esc(event.text)}</div>` : ''}
        ${
          event.pointed?.length
            ? `<ul class="pointed-at">${event.pointed
                .map((p) => {
                  const { what, says, page } = pointedLabel(p);
                  return `<li>Pointed at <code>${esc(what)}</code>${says ? ` ${esc(p.canvas ? says : `“${says}”`)}` : ''} on ${esc(page)}</li>`;
                })
                .join('')}</ul>`
            : ''
        }
        ${event.attachments?.length ? attachedHtml(event.attachments) : ''}
      </article>`;
    }
    case 'reply': {
      const who = esc(nameOf(event.memberId));
      if (event.pushed) {
        return `<article class="reply own seat-${seat(event.memberId)}">
          <h2><span class="chip"></span>${event.sync ? `The room's branch, caught up by ${who}` : `${who}'s own changes to the files`}</h2>
          <div class="md">${renderMarkdown(event.text)}</div>
        </article>`;
      }
      const repo = repositoryAt(view)(event.seq);
      return `<article class="reply seat-${seat(event.memberId)}${event.fresh ? ' afresh' : ''}">
        <h2><span class="chip"></span>${event.fresh ? 'The note the conversation continues from' : event.host ? `${ai()}, on ${esc(hostNamed(view, event.host, nameOf(event.host)))}, for ${who}` : `${ai()}, on ${who}'s account`}<time>${clock(event.ts)}</time></h2>
        <div class="md">${withSteers(
          event.text,
          steersOf(view.events, event.turnId),
          (piece, from) => renderMarkdown(piece, { visual: (_code, index) => visualHtml(event.seq, index + visualBlocks(event.text.slice(0, from)).length), tasks: taskNote }),
          steerShown,
        )}</div>
        ${event.attachments?.length ? attachedHtml(event.attachments) : ''}
        ${helpersDone(event.helpers, `helped-${event.seq}`)}
        ${event.workspace && repo ? `<p class="note">Changed ${event.workspace.filesChanged} ${event.workspace.filesChanged === 1 ? 'file' : 'files'} in ${esc(repoName(repo))}, commit ${esc(event.workspace.rev.slice(0, 7))}.</p>` : ''}
        ${event.model ? `<p class="note">Answered by ${esc(event.model)}.</p>` : ''}
      </article>`;
    }
    case 'turn_failed':
      return `${steersOf(view.events, event.turnId).map(steerShown).join('')}<p class="aside failed">${esc(nameOf(event.memberId))}'s turn did not finish. ${esc(event.reason)}</p>`;
    case 'steer':
      // Shown inside the reply, where it came in, or with the failure of a turn that did not finish.
      return '';
    case 'settings': {
      const said = settingsSaid(event);
      return said.did.length ? `<p class="aside">${esc(nameOf(event.memberId))} ${esc(listed(said.did))}.</p>` : '';
    }
    case 'watch':
      return `<p class="aside">${esc(nameOf(event.memberId))} ${event.on ? 'made a watch link for this room' : 'cancelled the watch link'}.</p>`;
    case 'removed':
      return `<p class="aside">${esc(nameOf(event.by))} removed ${esc(nameOf(event.memberId))} from the room.</p>`;
    case 'code':
      // Someone watching is never told the code itself, only that it changed.
      return `<p class="aside">${esc(nameOf(event.memberId))} changed the room's code.</p>`;
    case 'moved':
      return `<p class="aside">${esc(movedSaid(event, nameOf, null))}</p>`;
    case 'taken':
      return `<p class="aside">${esc(takenSaid(event, nameOf, null, PROVIDER_NAMES[providerOf(view.settings)].program))}</p>`;
    case 'owner':
      return `<p class="aside">${
        event.taken
          ? `${esc(nameOf(event.memberId))} became the room's owner${event.from ? `, as ${esc(nameOf(event.from))} had not been there for seven days` : ''}.`
          : `${esc(nameOf(event.from ?? ''))} handed the room over. ${esc(nameOf(event.memberId))} is now its owner.`
      }</p>`;
    case 'host':
      // A room hosted in the cloud is said as the room's page says it.
      if (event.cloud) return `<p class="aside">${esc(cloudHostEventSaid(event, nameOf, null, ai()))}</p>`;
      return `<p class="aside">${
        event.on
          ? `${esc(nameOf(event.memberId))} is the room's host${event.limitUsd ? `, spending at most $${event.limitUsd.toFixed(2)} in any 24 hours` : ''}. Every message to ${ai()} runs there, on its API key.`
          : `${esc(nameOf(event.memberId))} is no longer the room's host. Each message to ${ai()} runs on its sender's own computer and account.`
      }</p>`;
    default:
      return '';
  }
}

function liveHtml(): string {
  const turn = state.view?.turn;
  if (!turn) return '';
  const asked = state.view!.events.find((e) => e.type === 'prompt' && e.turnId === turn.turnId);
  const quiet = asked?.type === 'prompt' && (asked.pushed || asked.fresh === 'empty');
  const who = esc(nameOf(turn.memberId));
  if (quiet) return `<p class="aside" id="live">${esc(turn.activity ?? `${nameOf(turn.memberId)} is changing the room's files`)}<span class="pulse"></span><span class="took" data-since="${turn.startedAt}"></span></p>`;
  return `<article class="reply live seat-${seat(turn.memberId)}" id="live">
    <h2><span class="chip"></span>${turn.runnerId ? `${ai()} is replying to ${who}, on ${esc(hostNamed(state.view!, turn.runnerId, nameOf(turn.runnerId)))}` : `${ai()} is replying on ${who}'s account`}<span class="pulse"></span><span class="took" data-since="${turn.startedAt}"></span></h2>
    <div class="md" id="live-body">${(liveText = liveMarkdown(turn.partial, turn.turnId))}</div>
    <div class="progress" id="live-progress">${(liveWork = liveProgress(turn, roomNow(state.view!), `${nameOf(turn.memberId)}'s`, ai()))}</div>
  </article>`;
}

/** The reply being written, as far as it has come. Its visuals are shown when it is finished. */
const liveMarkdown = (partial: string, turnId: string): string =>
  withSteers(partial, steersOf(state.view?.events ?? [], turnId), (piece) => renderMarkdown(piece, { visual: () => '<p class="note">A visual will appear here when the reply is finished.</p>', tasks: taskNote }), steerShown);
/** Words someone added to their own turn while Claude worked. Someone watching is never "you". */
const steerShown = (steer: SteerEvent): string => steerHtml(steer, nameOf, null, seat);
/** What was last drawn of the reply in progress: its text, and what stands under it. Neither is drawn again unless it changed. */
let liveText = '';
let liveWork = '';

/* ---------- drawing ---------- */

function renderBar(): void {
  const view = state.view;
  const bar = document.getElementById('bar');
  if (!view || !bar) return;
  const chats = view.events.filter((e) => e.type === 'chat');
  const unread = state.pane === 'chat' ? 0 : chats.filter((e) => e.seq > state.chatSeen).length;
  const open = view.tasks.filter((t) => !t.done).length;
  const repo = view.settings.workspace;
  const tab = (pane: Pane, label: string, count: number) =>
    `<button type="button" data-pane="${pane}" aria-pressed="${state.pane === pane}">${label}${count ? `<span class="count">${count}</span>` : ''}</button>`;
  bar.innerHTML = `
    <div class="top">
      <div class="top-start">${markHtml('watch-mark', 20, 'title')}<h1>${esc(repo ? repoName(repo.repo) : 'Chat room')}</h1></div>
      <div class="top-end">
        <p class="state ${state.link}"${state.waiting ? ` title="${esc(state.waiting)}"` : ''}>${state.link === 'live' ? 'Watching' : state.waiting ? 'Waiting to reconnect' : 'Reconnecting'}</p>
        ${themeButtonHtml(themeShown())}
      </div>
    </div>
    <ul class="seats">${view.members
      .filter((m) => !m.gone)
      .map((m) => {
        const inLine = view.queue.findIndex((q) => q.memberId === m.id);
        // A message sent from a browser in a room with no host does not go next: it waits for one, as the room's page says.
        const turn = view.turn?.memberId === m.id ? 'has the turn' : inLine >= 0 && waitsForHost(view, m.id) ? 'waiting for a host' : inLine === 0 ? 'goes next' : inLine > 0 ? 'waiting' : '';
        // The room's machine in the cloud is its host, and asleep, not away, when it is not there: as the room's page tags it.
        const cloud = view.host?.cloud === true && view.host.memberId === m.id;
        const there = cloud ? (cloudTag(view) ?? '') : m.online ? '' : 'away';
        const tags = [view.ownerId === m.id ? 'owner' : '', view.host?.memberId === m.id ? (cloud ? CLOUD_HOST : 'host') : '', m.browser ? 'in a browser' : '', turn, there].filter(Boolean);
        return `<li class="seat-${seat(m.id)}${m.online ? '' : ' away'}"><span class="chip"></span>${esc(m.name)}${tags.length ? `<span class="tag">${tags.join(', ')}</span>` : ''}</li>`;
      })
      .join('')}</ul>
    <p class="about">${providerOf(view.settings) === 'openai' ? 'OpenAI ' : ''}${esc(modelLabel(view.settings.model))}, ${esc(view.settings.effort)} effort${view.settings.web ? ', web access' : ''}${view.settings.agents === 'workflows' ? ', subagents and workflows' : view.settings.agents === 'subagents' ? ', subagents' : ''}${repo?.image === BROWSER_IMAGE ? ', with a browser' : ''}${repo?.access === 'app' ? ', through the GitHub App' : ''}${
      state.watching > 1 ? `, ${state.watching} watching` : ''
    }</p>
    <nav class="tabs" aria-label="What to look at">${tab('talk', ai(), 0)}${tab('chat', 'Room chat', unread)}${tab('tasks', 'Tasks', open)}</nav>`;
}

function renderPane(): void {
  const view = state.view;
  const pane = document.getElementById('pane');
  if (!view || !pane) return;
  const follow = nearBottom();
  if (state.pane === 'talk') {
    // What is already on the page stays as it is, so a visual someone is looking at does not start over
    // each time something happens in the room.
    let past = document.getElementById('past');
    if (!past) {
      pane.innerHTML = '<div id="past"></div><div id="now"></div>';
      past = document.getElementById('past')!;
      drawnSeq = -1;
    }
    const shown = view.events.filter((e) => e.type !== 'chat');
    const fresh = shown.filter((e) => e.seq > drawnSeq);
    if (fresh.length) {
      past.insertAdjacentHTML('beforeend', fresh.map(eventHtml).join(''));
      drawnSeq = fresh.at(-1)!.seq;
    }
    const empty = shown.every((e) => e.type === 'joined') && !view.turn;
    const now = document.getElementById('now')!;
    const opened = [...now.querySelectorAll('details[id][open]')].map((d) => d.id);
    // The messages waiting their turn come after the one being answered, in the order they will run.
    const line = lineUpHtml(view.queue, { me: null, name: nameOf, seat, opened: state.lineUpOpen, ai: ai(), waits: (entry) => waitsForHost(view, entry.memberId), cloud: cloudNow(view) });
    now.innerHTML = `${liveHtml()}${empty && !line ? `<p class="empty">Nothing has been said to ${ai()} yet.</p>` : ''}${line}`;
    for (const id of opened) document.getElementById(id)?.setAttribute('open', '');
    markFolds(now);
    tickClocks(pane, roomNow(view));
  } else if (state.pane === 'chat') {
    const said = view.events.filter((e): e is Extract<RoomEvent, { type: 'chat' }> => e.type === 'chat');
    pane.innerHTML = said.length
      ? said.map((c) => `<article class="said seat-${seat(c.memberId)}"><h2><span class="chip"></span>${esc(nameOf(c.memberId))}<time>${clock(c.ts)}</time></h2><div class="plain">${esc(c.text)}</div></article>`).join('')
      : `<p class="empty">Nobody has written in the room chat. It is where the people talk to each other without calling ${ai()}.</p>`;
    if (said.length) state.chatSeen = said.at(-1)!.seq;
  } else {
    const row = (t: RoomView['tasks'][number]) =>
      `<li class="${t.done ? 'done' : ''}"><span class="box" aria-hidden="true"></span><span><span class="sr">${t.done ? 'Finished: ' : 'Not finished: '}</span>${esc(t.text)}<span class="by">${t.byClaude ? ai() : esc(nameOf(t.by))}</span></span></li>`;
    pane.innerHTML = view.tasks.length
      ? `<ul class="tasks">${view.tasks.filter((t) => !t.done).map(row).join('')}${view.tasks.filter((t) => t.done).map(row).join('')}</ul>`
      : '<p class="empty">Nothing is on the task list.</p>';
  }
  showPictures();
  if (follow) scrollTo(0, document.documentElement.scrollHeight);
}

/** Only the reply being written is touched while it arrives, so the rest of the page keeps still under a reading thumb. */
function renderLive(): void {
  liveFrame = 0;
  const turn = state.view?.turn;
  const body = document.getElementById('live-body');
  if (!turn || state.pane !== 'talk') return;
  if (!body) return renderPane();
  const follow = nearBottom();
  const text = liveMarkdown(turn.partial, turn.turnId);
  if (text !== liveText) body.innerHTML = liveText = text;
  const work = liveProgress(turn, roomNow(state.view!), `${nameOf(turn.memberId)}'s`, ai());
  const under = document.getElementById('live-progress');
  if (under && work !== liveWork) {
    // A helper someone opened to read stays open.
    const opened = [...under.querySelectorAll('details[id][open]')].map((d) => d.id);
    under.innerHTML = liveWork = work;
    for (const id of opened) document.getElementById(id)?.setAttribute('open', '');
  }
  tickClocks(document, roomNow(state.view!));
  if (follow) scrollTo(0, document.documentElement.scrollHeight);
}

// The times on a running turn count up, and the line that says nothing is arriving comes and goes with the clock.
setInterval(() => {
  if (!state.view || state.pane !== 'talk') return;
  if (state.view.turn && document.getElementById('live-body')) renderLive();
  else if (state.view.turn || state.view.queue.length) tickClocks(document, roomNow(state.view));
}, 1000);
addEventListener('resize', () => markFolds(document));

function render(): void {
  if (state.link === 'ended') {
    app.innerHTML = `<div class="gone"><h1>${esc(state.ended.title)}</h1><p>${esc(state.ended.more)}</p></div>`;
    return;
  }
  if (state.waiting && !state.view) {
    app.innerHTML = `<div class="gone"><h1>The relay asked this page to wait</h1><p>${esc(state.waiting)} This page tries again by itself.</p></div>`;
    return;
  }
  if (!state.view) return;
  if (!document.getElementById('bar')) {
    app.innerHTML = `<header class="bar" id="bar"></header><main class="pane" id="pane"></main>
      <footer class="foot">You are watching this room and cannot send anything. To take part, ask someone in it for the room's invitation.</footer>`;
    scrollTo(0, document.documentElement.scrollHeight);
  }
  renderBar();
  renderPane();
}

app.addEventListener('click', (e) => {
  // Opening a long waiting message, or folding it again, is the one thing on the page besides the tabs that does anything.
  const fold = (e.target as HTMLElement).closest<HTMLElement>('[data-action="line-up-fold"]');
  if (fold) {
    const id = fold.dataset.request ?? '';
    if (!state.lineUpOpen.delete(id)) state.lineUpOpen.add(id);
    renderPane();
    return document.querySelector<HTMLElement>(`[data-action="line-up-fold"][data-request="${CSS.escape(id)}"]`)?.focus();
  }
  // Light or dark, for this browser only.
  if ((e.target as HTMLElement).closest('[data-action="theme"]')) {
    chooseTheme(otherTheme(themeShown()));
    return document.querySelector<HTMLElement>('#bar [data-action="theme"]')?.focus();
  }
  const pane = (e.target as HTMLElement).closest<HTMLElement>('[data-pane]')?.dataset.pane as Pane | undefined;
  if (!pane || pane === state.pane) return;
  state.pane = pane;
  render();
  scrollTo(0, document.documentElement.scrollHeight);
});

// A picture, tapped, opens over the page at the size of the screen. Tapping it again, or the dark around it, puts it away.
const lightbox = document.createElement('dialog');
lightbox.className = 'lightbox';
lightbox.setAttribute('aria-label', 'Picture');
lightbox.innerHTML = '<img alt="" /><button type="button">Close</button>';
document.body.append(lightbox);
lightbox.addEventListener('click', () => lightbox.close());
app.addEventListener('click', (e) => {
  const img = (e.target as HTMLElement).closest<HTMLImageElement>('img[data-file]');
  if (!img?.src) return;
  const shown = lightbox.querySelector('img')!;
  shown.src = img.src;
  shown.alt = img.alt;
  lightbox.showModal();
});

// A visual says how tall its content is, and its frame is made to fit.
addEventListener('message', (e) => {
  const data = e.data as { coopModeVisual?: boolean; height?: unknown } | null;
  if (!data?.coopModeVisual || typeof data.height !== 'number') return;
  for (const frame of document.querySelectorAll<HTMLIFrameElement>('.visual iframe')) {
    if (frame.contentWindow === e.source) frame.style.height = `${Math.min(900, Math.max(40, Math.ceil(data.height)))}px`;
  }
});

// The quick button shows which it is on, whichever way that changed.
onThemeChange(() => renderBar());

// A different link opened in the same tab is a different room.
addEventListener('hashchange', () => location.reload());

if (/^[a-z0-9]{24}$/.test(key)) connect();
else {
  state.link = 'ended';
  state.ended = { title: ENDINGS.no_watch!, more: 'The address is not a whole watch link. Ask someone in the room to copy it again.' };
  render();
}
