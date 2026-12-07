import { CLOUD_NO_REPOSITORY, OPENAI_NO_CLOUD, OPENAI_NO_REPOSITORY, type HostState, type Provider, type RoomEvent } from '../protocol.ts';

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
export const CLOUD_LINE_WAKING = "Waking the room's machine in the cloud.";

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

/**
 * Why a new room cannot be hosted in the cloud with this provider, or null when it can. The relay refuses the same, in
 * the same sentence: a room hosted in the cloud runs on Claude only for now.
 */
export const cloudRefused = (provider: Provider): string | null => (provider === 'openai' ? OPENAI_NO_CLOUD : null);

/**
 * Why a room cannot have a shared repository, or null when it can: one on OpenAI cannot, and nor can one hosted in the
 * cloud, unless the relay's cloud service has the Co-op Mode GitHub App (`app`), through which alone such a room reaches
 * one. The start pages say it in place of the repository part, and so does Settings; the relay refuses the same, in the
 * same sentence.
 */
export const repositoryRefused = (provider: Provider, cloud: boolean, app = false): string | null => (provider === 'openai' ? OPENAI_NO_REPOSITORY : cloud && !app ? CLOUD_NO_REPOSITORY : null);

/**
 * The choice of hosting a new room in the cloud, on the start page, drawn only when the relay can host one now. In the
 * app it is a box to tick: the room otherwise runs on each sender's own computer. In a browser, which never runs a
 * turn, a room needs a host, so it is a choice between two: the cloud, which is ticked, and waiting for someone with
 * the app to host it. Either way the input that asks for the cloud is `#cloud`, and `#cloud-why` says why it is off.
 */
export function cloudChoiceHtml(browser: boolean): string {
  if (!browser) {
    return `<div class="cloud-choice">
      <label class="check"><input type="checkbox" id="cloud" /> Host it in the cloud</label>
      <p class="hint">The room gets a machine of its own on this relay's cloud service. It runs everyone's messages, so the others need nothing installed, not even the app: they can take part from a browser. Whoever runs the relay pays, up to a limit a day. It sleeps when the room is quiet, and a message wakes it. Making one needs the relay's password. Claude rooms only, for now.</p>
      <p class="hint trouble" id="cloud-why" hidden></p>
    </div>`;
  }
  return `<fieldset class="cloud-choice provider-pick">
      <legend>Where its messages run</legend>
      <div class="provider-choices">
        <label class="provider-choice">
          <input type="radio" name="where" id="cloud" value="cloud" checked />
          <span class="provider-text"><strong>In the cloud</strong>, on a machine of the room's own
            <span class="hint">Nothing to install, for you or anyone you invite. Whoever runs this relay pays, up to a limit a day. The machine sleeps when the room is quiet, and a message wakes it. Claude rooms only, for now.</span>
          </span>
        </label>
        <label class="provider-choice">
          <input type="radio" name="where" id="cloud-not" value="host" />
          <span class="provider-text"><strong>On a host</strong>, once someone with the app hosts it
            <span class="hint">Until then the room has no host, and messages wait in line.</span>
          </span>
        </label>
      </div>
      <p class="hint trouble" id="cloud-why" hidden></p>
    </fieldset>`;
}

/** What a browser's start page says where the cloud is not offered: a room made there has no host to begin with. */
export const NO_HOST_YET = 'A room made here has no host until someone with the app hosts it, and until then messages wait in line.';
