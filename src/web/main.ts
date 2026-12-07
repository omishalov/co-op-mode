import { githubOffered } from '../protocol.ts';
import { KEYS, readKept } from '../ui/kept.ts';
import { useLink } from '../ui/link.ts';
import { startTheme } from '../ui/theme.ts';
import { BrowserSeat, codeFromHash, type SeatSocket } from './seat.ts';

/*
  Where the page starts when the relay serves it to someone with nothing installed. It is the room's own page, with a
  seat that runs in this browser in place of the app on a computer: see seat.ts. Its script is loaded in the page's
  <head>, so the theme is set before anything is drawn; the rest waits for the page's body.
*/
startTheme();

/** The browser's own storage for this page, or null when it keeps nothing, as in some private windows. */
function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Loads the page again, unless that was done in the last minute: the relay has moved on, and serves a newer page. */
function reloadOnce(): boolean {
  try {
    const last = Number(readKept(sessionStorage, KEYS.seatReloaded) ?? 0);
    if (Date.now() - last < 60_000) return false;
    sessionStorage.setItem(KEYS.seatReloaded, String(Date.now()));
  } catch {
    return false;
  }
  location.reload();
  return true;
}

/**
 * Files in the room come over the seat's connection, not from an address of their own, so that no key to anything is
 * ever in an address the relay, a proxy or the browser's history is asked for. A picture is fetched when it is drawn,
 * and a file that is only saved, when its link is pressed; the page draws both without an address until then.
 */
function fillFiles(seat: BrowserSeat): void {
  const fill = (img: HTMLImageElement): void => {
    const id = img.dataset.file;
    if (!id || img.getAttribute('src')) return;
    void seat.show(id).then(
      (url) => {
        img.src = url;
        const around = img.closest<HTMLAnchorElement>('a[data-file]');
        if (around && !around.getAttribute('href')) around.href = url;
      },
      () => {
        img.alt = `${img.alt} (could not be fetched)`;
        img.dataset.missing = 'true';
      },
    );
  };
  const look = (root: ParentNode): void => {
    for (const img of root.querySelectorAll<HTMLImageElement>('img[data-file]:not([src])')) fill(img);
  };
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node instanceof HTMLImageElement && node.matches('img[data-file]')) fill(node);
        look(node);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  look(document);
  // A link to a file that has not come yet: fetch it first, then do what the press was for, saving or opening.
  document.addEventListener(
    'click',
    (e) => {
      const link = (e.target as Element | null)?.closest?.<HTMLAnchorElement>('a[data-file]');
      if (!link || link.getAttribute('href') || !link.dataset.file) return;
      e.preventDefault();
      e.stopPropagation();
      void seat.show(link.dataset.file).then((url) => {
        link.href = url;
        link.click();
      });
    },
    true,
  );
}

/**
 * What the relay says about making rooms there: whether it needs its password, and whether a room can be hosted in the
 * cloud now. Asked once for both, when the start page asks.
 */
let saying: { at: number; said: Promise<{ makeRoomPassword?: unknown; cloud?: unknown }> } | null = null;
function relaySays(): Promise<{ makeRoomPassword?: unknown; cloud?: unknown; github?: unknown }> {
  if (!saying || Date.now() - saying.at > 1000) {
    saying = { at: Date.now(), said: fetch('/app/version', { cache: 'no-store' }).then((answer) => answer.json() as Promise<{ makeRoomPassword?: unknown; cloud?: unknown }>) };
  }
  return saying.said;
}

const run = (): void => {
  const secure = location.protocol === 'https:';
  const seat = new BrowserSeat({
    relayUrl: `${secure ? 'wss' : 'ws'}://${location.host}/ws`,
    base: location.origin,
    store: storage(),
    socket: (url) => new WebSocket(url) as unknown as SeatSocket,
    asksPassword: () =>
      relaySays()
        .then((said) => said.makeRoomPassword === true)
        .catch(() => null),
    // Only whether a room can be hosted in the cloud now: the relay says nothing more of its cloud service here.
    cloudRooms: () =>
      relaySays()
        .then((said) => said.cloud === true)
        .catch(() => null),
    // And whether a room's repository can go through the GitHub App, with the app's install link, and nothing more of it.
    github: () => relaySays().then((said) => githubOffered(said.github)),
    invited: codeFromHash(location.hash),
    random: (bytes) => crypto.getRandomValues(bytes),
    objectUrl: (bytes, type) => URL.createObjectURL(new Blob([bytes as BlobPart], { type })),
    revoke: (url) => URL.revokeObjectURL(url),
    // The code is after the "#", which the browser keeps to itself, so loading the page again finds the room again.
    showCode: (code) => history.replaceState(null, '', code ? `/room#${code}` : '/room'),
    reload: reloadOnce,
  });
  useLink(seat);
  fillFiles(seat);
  // Another invitation opened in the same tab is another room.
  window.addEventListener('hashchange', () => location.reload());
  void import('../ui/app.ts');
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
else run();
