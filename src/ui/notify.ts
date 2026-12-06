import type { RoomEvent } from '../protocol.ts';
import { KEYS, readKept } from './kept.ts';

/*
  Telling a person who is looking at something else that the room needs them: Claude has answered,
  a message got no reply, or someone wrote in the room chat. Replies take minutes, and nobody watches
  a page for minutes.

  What is worth telling is worked out here, from the room's events alone. How it is told is the person's
  own choice, kept in their browser: the tab is always marked, and a sound and a desktop notification
  are there to be switched on.
*/

/** Something that happened in the room while the person was looking elsewhere. */
export interface Nudge {
  title: string;
  body: string;
  /** Whether it is about this person's own message, which they are waiting on. */
  mine: boolean;
}

/** How this person wants to be told. Each browser keeps its own. */
export interface NotifyPrefs {
  sound: boolean;
  desktop: boolean;
  /** Also tell me when Claude has answered somebody else, which is when the turn is free again. */
  others: boolean;
  /** Let the others see that I am writing, though never what. Kept here with the other choices that are this person's alone. */
  typing: boolean;
}

export const DEFAULT_NOTIFY: NotifyPrefs = { sound: false, desktop: false, others: true, typing: true };

const brief = (text: string, max = 140): string => {
  const flat = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * What to tell the person about one event, or null when it is nothing to be called back for. Their own
 * chat messages, their own requests, people joining and changes of settings are all left alone.
 */
export function nudgeFor(event: RoomEvent, me: string | null, nameOf: (memberId: string) => string, ai = 'Claude'): Nudge | null {
  switch (event.type) {
    case 'reply': {
      const mine = event.memberId === me;
      // Commits a person brought in themselves are their own doing, and no news to them.
      if (event.pushed) return mine ? null : { title: `${nameOf(event.memberId)} changed the files`, body: brief(event.text), mine: false };
      if (event.fresh) return { title: mine ? 'The conversation was started afresh' : `${nameOf(event.memberId)} started the conversation afresh`, body: brief(event.text), mine };
      return { title: mine ? `${ai} has replied to you` : `${ai} has replied to ${nameOf(event.memberId)}`, body: brief(event.text), mine };
    }
    case 'turn_failed':
      return event.memberId === me ? { title: 'Your message got no reply', body: brief(event.reason), mine: true } : null;
    case 'chat':
      return event.memberId === me ? null : { title: `${nameOf(event.memberId)} in the room chat`, body: brief(event.text), mine: false };
    default:
      return null;
  }
}

/** Whether a nudge gets past the person's switches. The mark on the tab is not one of them: it is always made. */
export function wanted(nudge: Nudge, prefs: NotifyPrefs, isChat: boolean): boolean {
  return nudge.mine || isChat || prefs.others;
}

const KEY = KEYS.notify;

export function loadPrefs(): NotifyPrefs {
  try {
    const saved = JSON.parse(readKept(localStorage, KEY) ?? 'null') as Partial<NotifyPrefs> | null;
    return { ...DEFAULT_NOTIFY, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch {
    return { ...DEFAULT_NOTIFY };
  }
}

export function savePrefs(prefs: NotifyPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // A browser that keeps nothing forgets the choice when the page is closed. Nothing else is lost.
  }
}

/** Two short notes, made here so that no sound file has to be fetched. Silent where the browser will not play. */
export function chime(): void {
  try {
    const Audio = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Audio) return;
    const audio = new Audio();
    const now = audio.currentTime;
    for (const [at, pitch] of [[0, 660], [0.16, 880]] as const) {
      const note = audio.createOscillator();
      const volume = audio.createGain();
      note.type = 'sine';
      note.frequency.value = pitch;
      volume.gain.setValueAtTime(0.0001, now + at);
      volume.gain.exponentialRampToValueAtTime(0.12, now + at + 0.02);
      volume.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.3);
      note.connect(volume).connect(audio.destination);
      note.start(now + at);
      note.stop(now + at + 0.32);
    }
    setTimeout(() => void audio.close().catch(() => {}), 900);
  } catch {
    // No sound is not worth an error.
  }
}

/** Whether this browser will show notifications at all, and whether the person has let this page. */
export function desktopState(): 'granted' | 'denied' | 'default' | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function showDesktop(nudge: Nudge, tag: string): void {
  if (desktopState() !== 'granted') return;
  try {
    const shown = new Notification(nudge.title, { body: nudge.body, tag });
    shown.onclick = () => {
      window.focus();
      shown.close();
    };
  } catch {
    // Some browsers only allow notifications from a service worker. The tab is still marked.
  }
}
