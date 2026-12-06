import type { UiMessage } from '../client/app.ts';

/*
  The conversation with Claude, in the middle of the room, can be folded down to a strip, so that the open
  tools (above all the Preview) get the whole width. These decide when it can be, and what brings it back.
*/

/** Whether the conversation can be folded away: only on a wide screen, and only beside an open tool, or the page would be empty. */
export const canFoldTalk = (openTools: number, narrow: boolean): boolean => !narrow && openTools > 0;

/** Whether the conversation shows folded: the person chose it, and it can be. */
export const talkShownFolded = (chosen: boolean, openTools: number, narrow: boolean): boolean => chosen && canFoldTalk(openTools, narrow);

/**
 * What a message from the app means for a folded conversation. 'open' unfolds it, because the person has to
 * act on something in it: a message of theirs that failed or was not sent, which is put back in the message box.
 * 'mark' marks the strip: something arrived that they may want to read, but that they can come to when they
 * choose. Null leaves it as it is. `turnBefore` is the turn that was running before the message, and `lineBefore`
 * the ids of the messages that were waiting their turn, which are shown just above the message box.
 */
export function talkNews(msg: UiMessage, me: string | null, turnBefore: string | null, lineBefore: readonly string[] = []): 'open' | 'mark' | null {
  switch (msg.type) {
    case 'local.dropped':
      return 'open';
    case 'local.error':
      return 'mark';
    case 'turn.state':
      // A turn starting or ending is news, and so is a message joining the line. A +1, or a message leaving the
      // line because it started or was withdrawn, is not: the turn starting says the first, and the second is old news.
      if ((msg.turn?.turnId ?? null) !== turnBefore) return 'mark';
      return msg.queue.some((q) => !lineBefore.includes(q.requestId)) ? 'mark' : null;
    case 'event': {
      const event = msg.event;
      if (event.type === 'turn_failed') return event.memberId === me ? 'open' : 'mark';
      // Someone changing the order of the line, or adding to the turn that is running, is written in the conversation.
      return event.type === 'prompt' || event.type === 'reply' || event.type === 'moved' || event.type === 'steer' ? 'mark' : null;
    }
    default:
      return null;
  }
}
