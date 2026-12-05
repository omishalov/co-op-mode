import { LIMITS, type ActiveTurn, type HelperReport, type StepReport, type TurnHelper, type TurnStep } from './protocol.ts';

/*
  What a running turn is doing, as things with a beginning and an end: the steps Claude takes, and the
  helpers it starts, each with steps of its own. The app whose turn it is reports them as they happen; the
  relay keeps them, stamps them with its own clock and passes them on, so that everyone in the room, and
  anyone who arrives part-way, sees the same list with the same times.

  The same code keeps the list on the relay and in the app that is taking the turn, so the two agree.
*/

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 120;

/** A helper that has finished is not in the middle of anything: whatever step of its own never said it ended, ended with it. */
function settle(turn: ActiveTurn, helper: TurnHelper): void {
  if (helper.done === undefined) return;
  for (const step of turn.steps ?? []) if (step.helper === helper.id && step.done === undefined) step.done = helper.done;
}

/** Keeps the list of steps short by letting go of the oldest ones that have finished, and counts what went. */
function trim(turn: ActiveTurn): void {
  const steps = turn.steps!;
  while (steps.length > LIMITS.turnSteps) {
    const finished = steps.findIndex((s) => s.done !== undefined);
    steps.splice(finished < 0 ? 0 : finished, 1);
    turn.earlier = (turn.earlier ?? 0) + 1;
  }
}

/**
 * Takes in what the turn's own app says happened, at `now`. Returns the step and the helper as they now
 * stand, for passing on; nothing is returned for a report that changed nothing or made no sense.
 */
export function reportProgress(turn: ActiveTurn, report: { step?: StepReport; helper?: HelperReport }, now: number): { step?: TurnStep; helper?: TurnHelper } {
  const steps = (turn.steps ??= []);
  const helpers = (turn.helpers ??= []);
  const told: { step?: TurnStep; helper?: TurnHelper } = {};

  const h = report.helper;
  if (h && typeof h === 'object' && isId(h.id)) {
    let helper = helpers.find((x) => x.id === h.id);
    if (!helper && helpers.length < LIMITS.turnHelpers) {
      helper = { id: h.id, kind: h.kind === 'workflow' ? 'workflow' : 'subagent', name: clip(h.name, 80) || 'a part of the work', at: now, steps: 0 };
      helpers.push(helper);
    }
    if (helper) {
      const report = clip(h.report, LIMITS.helperReportChars);
      if (report) helper.report = report;
      if (h.done === true && helper.done === undefined) {
        helper.done = now;
        if (h.failed === true) helper.failed = true;
      } else if (h.done === false && helper.done !== undefined) {
        // It answered and was thought finished, and has turned out to be working still.
        delete helper.done;
        delete helper.failed;
      }
      settle(turn, helper);
      told.helper = helper;
    }
  }

  const s = report.step;
  if (s && typeof s === 'object' && isId(s.id)) {
    let step = steps.find((x) => x.id === s.id);
    const label = clip(s.label, LIMITS.activityChars);
    if (!step && label) {
      const helper = isId(s.helper) ? helpers.find((x) => x.id === s.helper) : undefined;
      step = { id: s.id, label, at: now, ...(helper ? { helper: helper.id } : {}) };
      steps.push(step);
      if (helper) {
        // A helper's last few steps are kept with it, so what it did can still be read when the turn is over.
        helper.steps += 1;
        (helper.did ??= []).push(label.slice(0, 120));
        if (helper.did.length > LIMITS.helperSteps) helper.did.shift();
        told.helper = helper;
      }
      trim(turn);
    }
    if (step) {
      if (s.done === true && step.done === undefined) {
        step.done = now;
        if (s.failed === true) step.failed = true;
      }
      told.step = step;
    }
  }
  if (told.step || told.helper) turn.lastAt = now;
  return told;
}

/** Takes in a step or a helper as the relay passed it on, already stamped. */
export function absorbProgress(turn: ActiveTurn, told: { step?: TurnStep; helper?: TurnHelper; earlier?: number }, now: number): void {
  const steps = (turn.steps ??= []);
  const helpers = (turn.helpers ??= []);
  if (told.helper) {
    const at = helpers.findIndex((x) => x.id === told.helper!.id);
    if (at >= 0) helpers[at] = told.helper;
    else helpers.push(told.helper);
    settle(turn, told.helper);
  }
  if (told.step) {
    const at = steps.findIndex((x) => x.id === told.step!.id);
    if (at >= 0) steps[at] = told.step;
    else steps.push(told.step);
    trim(turn);
  }
  if (typeof told.earlier === 'number') turn.earlier = told.earlier;
  turn.lastAt = now;
}

/**
 * Two accounts of what the same turn is doing, one of them possibly a moment behind the other: what the two
 * know between them. The app taking the turn knows of a step before the relay does, and the relay's word
 * arrives after the app has moved on, so neither can simply replace the other.
 */
export function mergeProgress(mine: ActiveTurn, theirs: ActiveTurn): Pick<ActiveTurn, 'steps' | 'helpers' | 'earlier' | 'lastAt'> {
  const steps = (theirs.steps ?? []).map((step) => ({ ...step }));
  const known = new Map(steps.map((step) => [step.id, step]));
  const own = mine.steps ?? [];
  // A step of mine that theirs lacks is one they have not heard of yet if it comes after the last one we share,
  // and one they have let go of if it comes before.
  const shared = own.reduce((last, step, i) => (known.has(step.id) ? i : last), -1);
  own.forEach((step, i) => {
    const same = known.get(step.id);
    if (!same) {
      if (i > shared) steps.push({ ...step });
    } else if (step.done !== undefined && same.done === undefined) {
      same.done = step.done;
      if (step.failed) same.failed = true;
    }
  });
  const helpers = (theirs.helpers ?? []).map((helper) => ({ ...helper }));
  for (const helper of mine.helpers ?? []) {
    const same = helpers.find((x) => x.id === helper.id);
    if (!same) {
      helpers.push({ ...helper });
      continue;
    }
    if (helper.steps > same.steps) [same.steps, same.did] = [helper.steps, helper.did];
    if (helper.report && !same.report) same.report = helper.report;
    if (helper.done !== undefined && same.done === undefined) {
      same.done = helper.done;
      if (helper.failed) same.failed = true;
    }
  }
  const merged: ActiveTurn = { ...theirs, steps, helpers, earlier: Math.max(mine.earlier ?? 0, theirs.earlier ?? 0) };
  trim(merged);
  const lastAt = Math.max(mine.lastAt ?? 0, theirs.lastAt ?? 0);
  return { ...(steps.length ? { steps } : {}), ...(helpers.length ? { helpers } : {}), ...(merged.earlier ? { earlier: merged.earlier } : {}), ...(lastAt ? { lastAt } : {}) };
}

/** The helpers of a turn that has ended, each closed off, for keeping with the reply. Undefined when there were none. */
export function finishedHelpers(turn: ActiveTurn, now: number): TurnHelper[] | undefined {
  if (!turn.helpers?.length) return undefined;
  return turn.helpers.map((helper) => ({ ...helper, done: helper.done ?? now }));
}
