import type { UiCommand, UiMessage } from '../client/app.ts';
import type { CommitChanges } from '../client/workspace/changes.ts';

/*
  What the room's page talks to. The same page is served two ways, and only this differs between them:

  - by the app on a person's own computer, where the page sends its ui.* commands to that app over a socket of its own,
    and the app is the person's seat in the room and runs their turns (appLink.ts);
  - by the relay, to someone with nothing installed, where a seat that runs in the page itself takes the same commands
    and talks to the relay directly. It never runs a turn (src/web/seat.ts).

  Either way the page gets the same local.* messages and relay messages back, and draws the room the same way.
*/

export interface PageLink {
  /** 'app' for the page the app serves; 'browser' for the page the relay serves, which is a seat of its own. */
  readonly kind: 'app' | 'browser';
  /**
   * Opens the link. `open` is called when it is ready for commands, `message` for each message, and `close` when it is
   * lost, after which the page calls `connect` again a little later.
   */
  connect(on: { open(): void; message(msg: UiMessage): void; close(): void }): void;
  /** Sends a command. False when the link is not open, so nothing was sent. */
  send(cmd: UiCommand): boolean;
  /** Whether commands can be sent now. */
  readonly open: boolean;
  /**
   * Where the page shows or saves an attached file from. Empty while the file is not here yet: the page then leaves
   * the address out of what it draws, and the link fills it in once the file has come.
   */
  fileUrl(id: string): string;
  /** Where one of Claude's visuals is shown from: a sealed page of its own, served apart from the room's page. */
  visualUrl(seq: number, index: number): string;
  /** Takes in a file the person attached to the message they are writing. Throws, with a reason to show, when it cannot. */
  attach(file: Blob, name: string): Promise<{ id: string; name: string; kind: string }>;
  /** Keeps a smaller copy of an attached picture for Claude. Left out where there is nothing to keep it on. */
  smaller?(id: string, copy: Blob): Promise<void>;
  /** What one of the room's commits changed. Left out where there is no copy of the repository to read it from. */
  changes?(rev: string): Promise<CommitChanges>;
}

let current: PageLink | null = null;

/** Says what the page talks to. Called by the page's entry, before the page itself is loaded. */
export function useLink(link: PageLink): void {
  current = link;
}

/** What the page talks to. */
export function pageLink(): PageLink {
  if (!current) throw new Error('The page was started without anything to talk to.');
  return current;
}
