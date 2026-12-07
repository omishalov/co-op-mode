import type { ActiveTurn, TurnHelper, TurnStep } from '../protocol.ts';
import { escapeHtml as esc } from './markdown.ts';

/*
  How a running turn is drawn under the reply that is being written: the steps Claude has taken, each with
  how long it took or has been going; the helpers it started and what each is doing; and, when nothing is
  arriving, a line that says so and for how long. The room's own page and the watch page draw it the same.

  Nothing here touches the page. Times that keep counting are left as empty elements marked with the moment
  they count from, and `tickClocks` fills them in, so the same HTML stands until something really changes.
*/

/** How long nothing must have arrived before the page says that Claude is thinking. */
export const QUIET_MS = 3000;
/** How long nothing must have arrived before the page says that the turn is nonetheless alive. */
export const SILENT_MS = 3 * 60_000;
/** How many of Claude's own steps are in view. Older ones are folded away above them. */
const IN_VIEW = 5;

/** A length of time, said shortly: 8s, 1m 5s, 1h 3m. */
export function took(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** An element whose words are the time since `at`, which `tickClocks` keeps current. */
export const since = (at: number): string => `<span class="took" data-since="${Math.round(at)}"></span>`;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function stepHtml(step: TurnStep): string {
  const state = step.done === undefined ? 'going' : step.failed ? 'failed' : 'done';
  const time = step.done === undefined ? since(step.at) : `<span class="took">${step.done - step.at < 1000 ? '' : took(step.done - step.at)}</span>`;
  return `<li class="step" data-state="${state}"><span class="mark" aria-hidden="true"></span><span class="step-label">${esc(step.label)}${
    state === 'failed' ? ' <span class="step-note">did not work</span>' : ''
  }</span>${time}</li>`;
}

/** Where a helper stands: only started, taking steps, finished, or failed. */
export function helperState(helper: TurnHelper): 'started' | 'working' | 'done' | 'failed' {
  if (helper.done !== undefined) return helper.failed ? 'failed' : 'done';
  return helper.steps > 0 ? 'working' : 'started';
}

const KIND = { subagent: 'Subagent', workflow: 'Workflow' } as const;

/**
 * One helper, as a line that opens onto what it did and what it reported. `going` is the step it is on,
 * where that is known; `id` names the element, so that one a person opened stays open as the page is redrawn.
 */
function helperHtml(helper: TurnHelper, id: string, going?: TurnStep): string {
  const state = helperState(helper);
  const steps = helper.steps ? plural(helper.steps, 'step') : 'no steps of its own';
  const now =
    state === 'started'
      ? 'Started'
      : state === 'working'
        ? esc(going?.label ?? helper.did?.at(-1) ?? 'Working')
        : `${state === 'failed' ? 'Stopped' : 'Done'} after ${took(helper.done! - helper.at)}, ${steps}`;
  const did = helper.did ?? [];
  const before = helper.steps - did.length;
  return `<details class="helper" data-state="${state}" id="${id}">
    <summary><span class="mark" aria-hidden="true"></span><span class="helper-name">${esc(helper.name)}</span><span class="helper-kind">${KIND[helper.kind]}</span><span class="helper-now">${now}</span>${
      helper.done === undefined ? since(helper.at) : ''
    }</summary>
    <div class="helper-work">
      ${
        did.length
          ? `<ol class="did">${before > 0 ? `<li class="unlisted">${plural(before, 'earlier step')}</li>` : ''}${did.map((label) => `<li>${esc(label)}</li>`).join('')}</ol>`
          : `<p class="helper-none">${helper.done === undefined ? 'It has not taken a step yet.' : 'It took no steps that this app could see.'}</p>`
      }
      ${
        helper.report
          ? `<p class="helper-head">What it reported to Claude</p><p class="report">${esc(helper.report)}</p>`
          : helper.done === undefined
            ? ''
            : '<p class="helper-none">It reported nothing in words.</p>'
      }
    </div>
  </details>`;
}

/**
 * What goes under a reply that is being written. `now` is the time by the relay's clock, and `whose` is
 * how the person taking the turn is spoken of, as in "Ana's" or "your".
 */
export function liveProgress(turn: ActiveTurn, now: number, whose: string, ai = 'Claude'): string {
  const own = (turn.steps ?? []).filter((step) => !step.helper);
  const helpers = turn.helpers ?? [];
  const shown = own.slice(-IN_VIEW);
  const folded = own.slice(0, -IN_VIEW);
  // Steps let go of to keep the list short were Claude's or a helper's; they are counted with Claude's here.
  const gone = turn.earlier ?? 0;
  let html = '';

  if (folded.length + gone > 0 && own.length) {
    html += `<details class="earlier" id="live-earlier"><summary>${plural(folded.length + gone, 'earlier step')}</summary><ol class="steps">${
      gone ? `<li class="unlisted">${plural(gone, 'step')} before these ${gone === 1 ? 'is' : 'are'} no longer listed</li>` : ''
    }${folded.map(stepHtml).join('')}</ol></details>`;
  }
  if (shown.length) html += `<ol class="steps">${shown.map(stepHtml).join('')}</ol>`;

  if (helpers.length) {
    const going = helpers.filter((h) => h.done === undefined).length;
    const said = going ? `${plural(helpers.length, 'helper')}, ${going === helpers.length ? (going === 1 ? 'at work' : 'all at work') : `${going} still at work`}` : `${plural(helpers.length, 'helper')}, ${helpers.length === 1 ? 'finished' : 'all finished'}`;
    html += `<section class="helpers" aria-label="Helpers"><h3 class="helpers-head">${said}</h3>${helpers
      .map((helper, i) => helperHtml(helper, `live-helper-${i}`, (turn.steps ?? []).filter((step) => step.helper === helper.id && step.done === undefined).pop()))
      .join('')}</section>`;
  }

  // The line for when nothing is arriving. A step of Claude's own that is going says so itself, with its clock.
  const heard = turn.lastAt ?? turn.startedAt;
  const quiet = now - heard;
  const busy = own.some((step) => step.done === undefined);
  const waiting = helpers.some((h) => h.done === undefined);
  if (!busy && quiet >= QUIET_MS) {
    const doing = waiting ? 'Waiting for the helpers' : !turn.partial && !own.length && !helpers.length ? 'Reading the conversation so far' : 'Thinking';
    html += `<p class="idle"><span class="mark" aria-hidden="true"></span><span class="step-label">${doing}</span>${since(heard)}</p>`;
  }
  if (quiet >= SILENT_MS) {
    html += `<p class="silent">Nothing new has come from ${ai} for a while. The turn is still alive: ${esc(whose)} app is answering the room, which would end the turn within half a minute if it stopped. A long command or a long think looks like this.</p>`;
  }
  return html;
}

/** The helpers of a finished reply, folded away under it. */
export function helpersDone(helpers: TurnHelper[] | undefined, id: string): string {
  if (!helpers?.length) return '';
  const failed = helpers.filter((h) => h.failed).length;
  return `<details class="helped" id="${id}"><summary>${plural(helpers.length, 'helper')} worked on this${failed ? `, ${failed} without finishing` : ''}</summary><div class="helpers">${helpers
    .map((helper, i) => helperHtml(helper, `${id}-${i}`))
    .join('')}</div></details>`;
}

/** Brings every counting time under `root` up to `now`, the time by the relay's clock. */
export function tickClocks(root: ParentNode, now: number): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-since]')) {
    const text = took(now - Number(el.dataset.since));
    if (el.textContent !== text) el.textContent = text;
  }
}
