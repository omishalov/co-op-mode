import type { HostState, RoomEvent } from '../protocol.ts';

/*
  What a room hosted in the cloud is called, and how its machine is said to be: asleep, waking up or awake. The room's
  page, in the app and in a browser, and the watch page say it in these words, so that nobody reads two accounts of the
  same machine. Nothing here touches the page.

  The relay tells the room only that the Cloud seat is its host and whether it is away (HostState). Away with nothing
  waiting is asleep, its usual state, which costs nothing. Away with a message waiting is waking up: the message is what
  wakes it, and the cloud service is starting it.
*/

/** The room's host, when it is the room's own machine in the cloud. */
export const CLOUD_HOST = "the room's machine in the cloud";

/** How long waking takes, said wherever a message waits for it. */
const WAKE_TIME = 'in a few seconds, or a minute or so the first time, while the machine is set up';

export type CloudNow = 'asleep' | 'waking' | 'awake';

type Seen = { host?: HostState | null; queue: readonly unknown[]; turn?: unknown; events?: readonly RoomEvent[] };

/** How the room's machine in the cloud is now, or null for a room that is not hosted in the cloud. */
export function cloudNow(view: Seen): CloudNow | null {
  const host = view.host;
  if (!host?.cloud) return null;
  if (!host.away) return 'awake';
  return view.queue.length > 0 || view.turn ? 'waking' : 'asleep';
}

/**
 * Whether this member is, or was, a room's machine in the cloud: its host now, or a host the room was told was in the
 * cloud. A reply that ran there says so even after the room stopped being hosted in the cloud.
 */
export function isCloudSeat(view: Seen, memberId: string): boolean {
  if (view.host?.cloud && view.host.memberId === memberId) return true;
  return (view.events ?? []).some((e) => e.type === 'host' && e.cloud === true && e.on && e.memberId === memberId);
}

/** "the room's machine in the cloud", or "the room's host, Boat". `name` is how the room names the host. */
export function hostNamed(view: Seen, hostId: string, name: string): string {
  return isCloudSeat(view, hostId) ? CLOUD_HOST : `the room's host, ${name}`;
}

/** The tag beside the Cloud seat in a list of people, after "the room's machine in the cloud": nothing while it is awake. */
export function cloudTag(view: Seen): string | null {
  const now = cloudNow(view);
  return now === 'asleep' ? 'asleep' : now === 'waking' ? 'waking up' : null;
}

/** After "On the room's own machine in the cloud.", while it is not awake. */
export function cloudAwaySaid(view: Seen): string {
  return cloudNow(view) === 'waking' ? `It is waking up for the message waiting, ${WAKE_TIME}.` : 'It is asleep, and the next message wakes it.';
}

/** In the message box, to someone whose message is the one waking it. */
export const CLOUD_WAKING_YOURS = `Your message is waking the room's machine in the cloud. It runs as soon as the machine is up, ${WAKE_TIME}.`;

/** In the message box, to anyone else, while the machine is not awake. `to` is "To Claude, on Opus 5.5 at high effort." */
export function cloudComposerSaid(view: Seen, to: string): string {
  return cloudNow(view) === 'waking'
    ? `${to} The room's machine in the cloud is waking up for the message waiting, and yours runs after it. Whoever runs the relay pays.`
    : `${to} The room's machine in the cloud is asleep; a message wakes it, and whoever runs the relay pays.`;
}

/** Under the head of the line of waiting messages, while they wait for the machine to wake. */
export const CLOUD_LINE_WAKING = `Waking the room's machine in the cloud, ${WAKE_TIME}.`;

/**
 * The log's line when a room starts or stops being hosted in the cloud. `name` names a member, `me` is the reader, or
 * null for someone watching, who is never "you". `ai` is what the room calls the one who answers.
 */
export function cloudHostEventSaid(event: Extract<RoomEvent, { type: 'host' }>, name: (memberId: string) => string, me: string | null, ai = 'Claude'): string {
  if (event.on) {
    const limit = event.limitUsd ? `, up to $${event.limitUsd.toFixed(2)} in any 24 hours` : ', with no limit set';
    return `This room is hosted in the cloud. Every message to ${ai} runs on the room's own machine there, whoever sends it, and is paid by whoever runs the relay${limit}. The machine sleeps when the room is quiet, and a message wakes it.`;
  }
  const by = event.by ? (event.by === me ? 'You' : name(event.by)) : 'Someone';
  return `${by} stopped hosting the room in the cloud. Each message to ${ai} runs on its sender's own computer and account again.`;
}
