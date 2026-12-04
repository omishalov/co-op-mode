import type { UiCommand, UiMessage } from '../client/app.ts';
import { DEFAULT_IMAGE, DEFAULT_SETTINGS, EFFORTS, MODELS, TIMING, modelLabel, type RoomEvent, type TurnUsage } from '../protocol.ts';
import { applyMessage, memberName, viewFromSnapshot, type RoomView } from '../roomState.ts';
import { escapeHtml as esc, renderMarkdown } from './markdown.ts';

type Init = Extract<UiMessage, { type: 'local.init' }>;
type Status = 'connecting' | 'online' | 'offline';

const SEAT_COLORS = 6;
const LINK_LOST = 'This page lost contact with the multiplayer program on your computer. Check that it is still running.';

const app = document.getElementById('app')!;
const token = new URLSearchParams(location.search).get('t') ?? '';
const $ = <T extends HTMLElement>(selector: string) => app.querySelector<T>(selector);

const state = {
  init: null as Init | null,
  view: null as RoomView | null,
  me: null as string | null,
  status: 'connecting' as Status,
  pendingText: null as string | null,
  /** A one-off message for the person at this computer: an error, or why a message did not run. */
  note: null as string | null,
  linkLost: false,
  mounted: 'none' as 'none' | 'lobby' | 'room',
};

let socket: WebSocket | null = null;
let liveFrame = 0;

function send(cmd: UiCommand): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(cmd));
}

function connect(): void {
  socket = new WebSocket(`ws://${location.host}/ui?t=${encodeURIComponent(token)}`);
  socket.onopen = () => {
    state.linkLost = false;
    send({ type: 'ui.hello' });
  };
  socket.onmessage = (event) => onMessage(JSON.parse(String(event.data)) as UiMessage);
  socket.onclose = () => {
    state.linkLost = true;
    render();
    setTimeout(connect, 2000);
  };
}

function onMessage(msg: UiMessage): void {
  switch (msg.type) {
    case 'local.init':
      state.init = msg;
      state.view = msg.room ? viewFromSnapshot(msg.room.snapshot) : null;
      state.me = msg.room?.memberId ?? null;
      state.status = msg.room?.status ?? 'connecting';
      state.pendingText = msg.room?.pendingText ?? null;
      if (msg.room) state.note = null;
      render();
      return;
    case 'welcome':
      state.view = viewFromSnapshot(msg.room);
      state.me = msg.memberId;
      render();
      return;
    case 'local.left':
      state.view = null;
      state.me = null;
      state.pendingText = null;
      state.note = null;
      render();
      return;
    case 'local.status':
      state.status = msg.status;
      renderComposer();
      return;
    case 'local.pending': {
      state.pendingText = msg.text;
      state.note = null;
      const draft = $<HTMLTextAreaElement>('#draft');
      if (draft) draft.value = '';
      renderComposer();
      return;
    }
    case 'local.dropped': {
      state.pendingText = null;
      state.note = `Your message was not sent. ${msg.reason}`;
      const draft = $<HTMLTextAreaElement>('#draft');
      if (draft && !draft.value) draft.value = msg.text;
      renderComposer();
      return;
    }
    case 'local.error':
      state.note = msg.message;
      if (state.view) renderComposer();
      else render();
      return;
    case 'turn.delta':
    case 'turn.activity':
      if (!state.view) return;
      applyMessage(state.view, msg);
      if (!liveFrame) liveFrame = requestAnimationFrame(updateLive);
      return;
    case 'event':
      if (!state.view) return;
      applyMessage(state.view, msg);
      if (msg.event.type === 'prompt' && msg.event.memberId === state.me) state.pendingText = null;
      renderLog();
      renderTab();
      renderComposer();
      return;
    case 'members':
      if (!state.view) return;
      applyMessage(state.view, msg);
      renderSeats();
      renderLog();
      renderTab();
      return;
    case 'turn.state':
      if (!state.view) return;
      applyMessage(state.view, msg);
      renderLog();
      renderComposer();
      return;
    case 'turn.committed':
      if (state.view) applyMessage(state.view, msg);
      return;
    default:
      return;
  }
}

/* ---------- helpers ---------- */

const seat = (memberId: string): number => {
  const index = state.view?.members.findIndex((m) => m.id === memberId) ?? -1;
  return (index < 0 ? 0 : index) % SEAT_COLORS;
};
const nameOf = (memberId: string): string => (state.view ? memberName(state.view, memberId) : 'Someone');
const whose = (memberId: string): string => (memberId === state.me ? 'your' : `${nameOf(memberId)}'s`);

function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
const approx = (n: number): string => (n > 0 && n < 0.01 ? 'under $0.01' : `about $${n.toFixed(2)}`);
const readTokens = (u: TurnUsage): number => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
/** "2 web searches, 3 pages read. " or nothing. Older replies have no counts. */
function webLine(u: TurnUsage): string {
  const parts: string[] = [];
  if (u.webSearches) parts.push(`${u.webSearches} web ${u.webSearches === 1 ? 'search' : 'searches'}`);
  if (u.webFetches) parts.push(`${u.webFetches} ${u.webFetches === 1 ? 'page' : 'pages'} read`);
  return parts.length ? `${parts.join(', ')}. ` : '';
}
/** "project" from "https://github.com/you/project.git". */
function repoName(repo: string): string {
  return repo.replace(/[\/]+$/, '').replace(/\.git$/, '').split(/[\/:]/).pop() || repo;
}

/** A link to the commit on GitHub, when the room's repository is there. */
function commitLink(repo: string, rev: string): string {
  const short = rev.slice(0, 7);
  const github = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(repo);
  if (!github) return `commit ${short}`;
  return `commit <a href="https://github.com/${github[1]}/${github[2]}/commit/${rev}" target="_blank" rel="noopener noreferrer">${short}</a>`;
}

const clock = (ts: number): string => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/* ---------- lobby ---------- */

function mountLobby(): void {
  const init = state.init!;
  app.innerHTML = `
    <div class="lobby">
      <section class="slip">
        <h1>Multiplayer</h1>
        <p class="lede">Everyone in a room shares one Claude conversation. Each message runs on its sender's own Claude Code, so each person pays for what they send.</p>
        <p class="runner ${init.runner.ready ? 'ok' : 'bad'}">${esc(init.runner.summary)}</p>
        ${init.runner.problems.map((p) => `<p class="problem">${esc(p)}</p>`).join('')}
        ${init.runner.workspace.ready ? '' : `<p class="aside-note">Rooms with a shared repository cannot run on this computer yet. ${esc(init.runner.workspace.problems.join(' '))}</p>`}
        <label class="field">Your name
          <input id="name" maxlength="40" autocomplete="nickname" value="${esc(init.name)}" />
        </label>
        <div class="choices">
          <form id="create">
            <h2>New room</h2>
            <p>You get a code to pass to the others. Every message in the room, yours and theirs, uses the model and effort you pick here.</p>
            <div class="pair">
              <label class="field">Model
                <select id="model">
                  ${MODELS.map((m) => `<option value="${m.id}"${m.id === DEFAULT_SETTINGS.model ? ' selected' : ''}>${m.label}</option>`).join('')}
                </select>
              </label>
              <label class="field">Effort
                <select id="effort">
                  ${EFFORTS.map((e) => `<option value="${e}"${e === DEFAULT_SETTINGS.effort ? ' selected' : ''}>${e}</option>`).join('')}
                </select>
              </label>
              <label class="check"><input type="checkbox" id="web"${DEFAULT_SETTINGS.web ? ' checked' : ''} /> Let Claude search and read the web</label>
              <details class="more">
                <summary>Work in a shared repository</summary>
                <p class="hint">Claude can then read, edit and run the project's files, and each turn ends as a commit on a branch made for this room. Everyone in the room needs Docker, git, and permission to push to the repository.</p>
                <label class="field">Repository address
                  <input id="repo" placeholder="https://github.com/you/project" autocomplete="off" spellcheck="false" />
                </label>
                <label class="field">Start from branch <span class="optional">optional</span>
                  <input id="base" placeholder="the default branch" autocomplete="off" spellcheck="false" />
                </label>
                <label class="field">Container image <span class="optional">optional</span>
                  <input id="image" placeholder="${DEFAULT_IMAGE}" autocomplete="off" spellcheck="false" />
                </label>
              </details>
            </div>
            <button class="primary">Start a room</button>
          </form>
          <form id="join">
            <h2>Someone gave you a code</h2>
            <label class="field">Room code
              <input id="code" placeholder="k7m2-x9qd" autocomplete="off" spellcheck="false" />
            </label>
            <button class="primary">Join room</button>
          </form>
        </div>
        <p class="note" id="lobby-note" role="alert"></p>
        <p class="fine">Relay: ${esc(init.relayUrl)}</p>
      </section>
    </div>`;
  state.mounted = 'lobby';

  const name = () => $<HTMLInputElement>('#name')!.value.trim();
  const needName = (): boolean => {
    if (name()) return false;
    state.note = 'Enter your name first.';
    updateLobby();
    $<HTMLInputElement>('#name')!.focus();
    return true;
  };
  $<HTMLFormElement>('#create')!.addEventListener('submit', (e) => {
    e.preventDefault();
    if (needName()) return;
    state.note = null;
    send({
      type: 'ui.create',
      name: name(),
      model: $<HTMLSelectElement>('#model')!.value,
      effort: $<HTMLSelectElement>('#effort')!.value,
      web: $<HTMLInputElement>('#web')!.checked,
      repo: $<HTMLInputElement>('#repo')!.value.trim(),
      base: $<HTMLInputElement>('#base')!.value.trim(),
      image: $<HTMLInputElement>('#image')!.value.trim(),
    });
  });
  $<HTMLFormElement>('#join')!.addEventListener('submit', (e) => {
    e.preventDefault();
    if (needName()) return;
    const code = $<HTMLInputElement>('#code')!.value.trim();
    if (!code) {
      state.note = 'Enter the room code you were given.';
      updateLobby();
      return;
    }
    state.note = null;
    send({ type: 'ui.join', code, name: name() });
  });
}

function updateLobby(): void {
  const note = $('#lobby-note');
  if (note) note.textContent = state.linkLost ? LINK_LOST : (state.note ?? '');
}

/* ---------- room ---------- */

function mountRoom(): void {
  app.innerHTML = `
    <div class="room">
      <header class="top" id="top"></header>
      <main class="sheet">
        <div class="log" id="log" role="log" aria-live="polite" aria-label="Conversation"></div>
        <form class="composer" id="composer">
          <p class="status" id="status"></p>
          <div class="entry">
            <label class="sr" for="draft">Message</label>
            <textarea id="draft" rows="2" placeholder="Write to the room"></textarea>
            <button class="primary" id="send">Send</button>
          </div>
        </form>
      </main>
      <aside class="tab" id="tab" aria-label="The tab"></aside>
    </div>`;
  state.mounted = 'room';

  const draft = $<HTMLTextAreaElement>('#draft')!;
  const submit = () => {
    const text = draft.value.trim();
    if (!text || $<HTMLButtonElement>('#send')!.disabled) return;
    state.note = null;
    send({ type: 'ui.send', text });
  };
  $<HTMLFormElement>('#composer')!.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  draft.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
  draft.focus();
}

function renderSeats(): void {
  const view = state.view!;
  $('#top')!.innerHTML = `
    <div class="where">
      <span>Room</span>
      <strong class="code">${esc(view.id)}</strong>
      <button type="button" class="quiet" data-action="copy">Copy code</button>
      <span class="locked" title="Every message in this room uses this model and effort, whoever sends it">${esc(modelLabel(view.settings.model))}, ${esc(view.settings.effort)} effort, ${view.settings.web ? 'web access' : 'no web access'}${view.settings.workspace ? `, working in ${esc(repoName(view.settings.workspace.repo))}` : ''}</span>
    </div>
    <ul class="seats">
      ${view.members
        .map(
          (m) => `<li class="seat seat-${seat(m.id)}${m.online ? '' : ' away'}">
            <span class="chip" aria-hidden="true"></span>${esc(m.name)}${m.id === state.me ? ' <span class="tag">you</span>' : ''}${m.online ? '' : ' <span class="tag">away</span>'}
          </li>`,
        )
        .join('')}
    </ul>
    <button type="button" class="quiet" data-action="leave">Leave</button>`;
}

function eventHtml(event: RoomEvent): string {
  switch (event.type) {
    case 'joined':
      return `<p class="aside">${esc(event.name)} joined.</p>`;
    case 'prompt':
      return `<article class="said seat-${seat(event.memberId)}" title="${clock(event.ts)}">
        <h2 class="who">${esc(nameOf(event.memberId))}</h2>
        <div class="plain">${esc(event.text)}</div>
      </article>`;
    case 'reply': {
      const u = event.usage;
      const cost =
        event.mode === 'simulated'
          ? `${webLine(u)}Simulated reply. No model was called.`
          : `${event.model ? `Answered by ${esc(event.model)}. ` : ''}${webLine(u)}${tokens(readTokens(u))} tokens read, ${tokens(u.outputTokens)} written${u.costUsd === null ? '' : `, ${approx(u.costUsd)} at API rates`}`;
      return `<article class="reply seat-${seat(event.memberId)}" title="${clock(event.ts)}">
        <h2 class="who">Claude, on ${esc(whose(event.memberId))} account</h2>
        <div class="md">${renderMarkdown(event.text)}</div>
        ${
          event.workspace && state.view?.settings.workspace
            ? `<p class="cost">Changed ${event.workspace.filesChanged} ${event.workspace.filesChanged === 1 ? 'file' : 'files'}, ${commitLink(state.view.settings.workspace.repo, event.workspace.rev)}.</p>`
            : ''
        }
        <p class="cost">${cost}</p>
        ${event.notice ? `<p class="cost">${esc(event.notice)}</p>` : ''}
      </article>`;
    }
    case 'turn_failed':
      return `<p class="aside failed">${event.memberId === state.me ? 'Your' : `${esc(nameOf(event.memberId))}'s`} message got no reply. ${esc(event.reason)}</p>`;
  }
}

/** The line under a reply in progress: what Claude is doing when no text is arriving. */
function liveActivity(turn: { partial: string; activity: string | null }): string {
  if (turn.activity) return `${turn.activity}.`;
  return turn.partial ? '' : 'Reading the conversation so far.';
}

function liveHtml(): string {
  const turn = state.view!.turn;
  if (!turn) return '';
  return `<article class="reply live seat-${seat(turn.memberId)}" id="live">
    <h2 class="who">Claude is replying on ${esc(whose(turn.memberId))} account<span class="pulse" aria-hidden="true"></span></h2>
    <div class="md" id="live-body">${turn.partial ? renderMarkdown(turn.partial) : ''}</div>
    <p class="activity" id="live-activity">${esc(liveActivity(turn))}</p>
  </article>`;
}

function nearBottom(log: HTMLElement): boolean {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 120;
}

function renderLog(): void {
  const view = state.view!;
  const log = $('#log')!;
  const stick = nearBottom(log);
  const empty = view.events.every((e) => e.type === 'joined') && !view.turn;
  log.innerHTML =
    view.events.map(eventHtml).join('') +
    liveHtml() +
    (empty ? '<p class="empty">Nothing has been said yet. Pass the room code to the others, or send the first message.</p>' : '');
  if (stick) log.scrollTop = log.scrollHeight;
}

function updateLive(): void {
  liveFrame = 0;
  const turn = state.view?.turn;
  const body = $('#live-body');
  const log = $('#log');
  if (!turn || !body || !log) return;
  const stick = nearBottom(log);
  body.innerHTML = renderMarkdown(turn.partial);
  const activity = $('#live-activity');
  if (activity) activity.textContent = liveActivity(turn);
  if (stick) log.scrollTop = log.scrollHeight;
}

function renderTab(): void {
  const view = state.view!;
  const totals = new Map<string, { turns: number; tokens: number; cost: number; priced: boolean }>();
  let context = 0;
  for (const event of view.events) {
    if (event.type !== 'reply') continue;
    const row = totals.get(event.memberId) ?? { turns: 0, tokens: 0, cost: 0, priced: false };
    row.turns += 1;
    row.tokens += readTokens(event.usage) + event.usage.outputTokens;
    if (event.usage.costUsd !== null) {
      row.cost += event.usage.costUsd;
      row.priced = true;
    }
    totals.set(event.memberId, row);
    context = event.usage.contextTokens;
  }
  const most = Math.max(1, ...[...totals.values()].map((r) => r.tokens));
  const anyPriced = [...totals.values()].some((r) => r.priced);

  $('#tab')!.innerHTML = `
    <h2>The tab</h2>
    <p class="tab-lede">Each message is charged to the person who sent it.</p>
    <ul class="ledger">
      ${view.members
        .map((m) => {
          const row = totals.get(m.id);
          const detail = row
            ? `${row.turns} ${row.turns === 1 ? 'message' : 'messages'}, ${tokens(row.tokens)} tokens${row.priced ? `, ${approx(row.cost)}` : ''}`
            : 'Nothing sent yet';
          return `<li class="seat-${seat(m.id)}">
            <div class="line"><span class="chip" aria-hidden="true"></span><strong>${esc(m.name)}</strong></div>
            <div class="bar"><span class="share" data-share="${row ? row.tokens / most : 0}"></span></div>
            <div class="detail">${detail}</div>
          </li>`;
        })
        .join('')}
    </ul>
    ${
      context
        ? `<p class="context"><strong>${tokens(context)} tokens</strong> in the conversation so far. Whoever sends next re-reads all of it on their own account.</p>`
        : '<p class="context">The conversation is empty, so the first message costs very little.</p>'
    }
    ${anyPriced ? `<p class="fine">Dollar figures are Claude Code's own estimate at API prices. On a subscription, a turn counts against your plan's limits instead.</p>` : ''}`;
  // Widths are set from script because the page's content policy does not allow inline styles.
  for (const bar of app.querySelectorAll<HTMLElement>('.share')) {
    bar.style.width = `${Math.round(Number(bar.dataset.share) * 100)}%`;
  }
}

function renderComposer(): void {
  const view = state.view;
  const init = state.init;
  const status = $('#status');
  const sendButton = $<HTMLButtonElement>('#send');
  if (!view || !init || !status || !sendButton) return;

  const turn = view.turn;
  const mine = turn?.memberId === state.me;
  const waiting = state.pendingText !== null && !mine;
  let text = '';
  let action = '';
  let warn = false;

  if (state.linkLost) {
    text = LINK_LOST;
    warn = true;
  } else if (state.status !== 'online') {
    text = 'Reconnecting to the relay.';
    warn = true;
  } else if (!init.runner.ready) {
    text = init.runner.problems[0] ?? 'This computer cannot run turns yet.';
    warn = true;
  } else if (mine) {
    text = 'Claude is replying on your account.';
    action = '<button type="button" class="quiet" data-action="cancel">Stop</button>';
  } else if (waiting) {
    text = turn ? `Your message goes next, after ${nameOf(turn.memberId)}'s turn.` : 'Your message is about to run.';
    action = '<button type="button" class="quiet" data-action="cancel">Withdraw</button>';
  } else if (state.note) {
    text = state.note;
    warn = true;
  } else if (view.settings.workspace && !init.runner.workspace.ready) {
    text = `This room works in a shared repository. ${init.runner.workspace.problems[0] ?? 'This computer cannot run it yet.'}`;
    warn = true;
  } else if (turn) {
    const minutes = Math.floor((Date.now() - turn.startedAt) / 60_000);
    if (Date.now() - turn.startedAt >= TIMING.stopByOthersAfterMs) {
      text = `${nameOf(turn.memberId)}'s turn has been running for ${minutes} minutes.`;
      action = '<button type="button" class="quiet" data-action="stop-other">Stop it</button>';
    } else {
      text = `${nameOf(turn.memberId)} has the turn. Send now and your message goes next.`;
    }
  }

  status.className = `status${warn ? ' warn' : ''}`;
  status.innerHTML = text ? `<span>${esc(text)}</span>${action}` : '';
  sendButton.disabled = state.linkLost || state.status !== 'online' || !init.runner.ready || mine || waiting;
}

function render(): void {
  if (!state.init) {
    app.innerHTML = `<p class="boot">${state.linkLost ? LINK_LOST : 'Starting up.'}</p>`;
    state.mounted = 'none';
    return;
  }
  if (!state.view) {
    if (state.mounted !== 'lobby') mountLobby();
    updateLobby();
    return;
  }
  if (state.mounted !== 'room') mountRoom();
  renderSeats();
  renderLog();
  renderTab();
  renderComposer();
}

// One listener for every button that carries a data-action, so remounting a view never doubles it up.
app.addEventListener('click', (e) => {
  const action = (e.target as HTMLElement).closest<HTMLElement>('[data-action]')?.dataset.action;
  if (action === 'cancel') send({ type: 'ui.cancel' });
  else if (action === 'stop-other') send({ type: 'ui.stop' });
  else if (action === 'leave') send({ type: 'ui.leave' });
  else if (action === 'copy' && state.view) {
    const button = (e.target as HTMLElement).closest('button')!;
    void navigator.clipboard?.writeText(state.view.id).then(() => {
      button.textContent = 'Copied';
      setTimeout(() => (button.textContent = 'Copy code'), 1500);
    });
  }
});

// The "running for N minutes" line and its Stop button depend on the clock, not on a message arriving.
setInterval(() => {
  if (state.view?.turn) renderComposer();
}, 15_000);

render();
connect();
