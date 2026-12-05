/*
  The Terminal tool's side of things in the page: the commands the person has run and what they printed.
  Nothing here is drawn by the tool list's usual repainting, because that would replace the box the
  person is typing in each time a line of output arrived.
*/

export interface ShellRun {
  id: string;
  command: string;
  output: string;
  /** What is happening before any output, such as the container starting. */
  note: string;
  running: boolean;
  /** The line under the output once the command has ended. Empty when it ended well and said something. */
  ended: string;
  failed: boolean;
}

export interface ShellState {
  runs: ShellRun[];
  /** Commands typed before, oldest first, for the up and down arrows. */
  history: string[];
  /** Where in the history the arrows are. Null while typing something new. */
  at: number | null;
}

export const newShellState = (): ShellState => ({ runs: [], history: [], at: null });

/** How much of one command's output the page keeps. Earlier output is dropped a line at a time. */
export const OUTPUT_KEPT = 400_000;

/**
 * Adds newly printed text to what a command has printed so far. A carriage return means "start this line again",
 * which is how progress lines redraw themselves, so the text before it on the same line is replaced.
 * One at the very end is kept as it is: what follows may be a line feed, or the redrawn line.
 */
export function appendOutput(prev: string, add: string): string {
  const at = prev.lastIndexOf('\n') + 1;
  const lines = (prev.slice(at) + add).replace(/\r\n/g, '\n').split('\n');
  const done = lines.map((line, i) => {
    const pending = i === lines.length - 1 && line.endsWith('\r');
    const body = pending ? line.slice(0, -1) : line;
    const kept = body.slice(body.lastIndexOf('\r') + 1);
    return pending ? `${kept}\r` : kept;
  });
  const whole = prev.slice(0, at) + done.join('\n');
  if (whole.length <= OUTPUT_KEPT) return whole;
  const cut = whole.indexOf('\n', whole.length - OUTPUT_KEPT);
  return `[earlier output is not shown]\n${whole.slice(cut < 0 ? whole.length - OUTPUT_KEPT : cut + 1)}`;
}

/** The line shown under a command that has ended. */
export function endedLine(code: number | null, note: string | undefined, output: string): string {
  if (note) return note;
  if (code === 0) return output.trim() ? '' : 'Finished, with nothing printed.';
  return code === null ? 'Ended.' : `Exit code ${code}.`;
}

/** Steps through earlier commands. Returns what the command box should hold, or null to leave it alone. */
export function recall(state: ShellState, direction: 'older' | 'newer'): string | null {
  if (!state.history.length) return null;
  if (direction === 'older') state.at = state.at === null ? state.history.length - 1 : Math.max(0, state.at - 1);
  else if (state.at === null) return null;
  else state.at = state.at + 1 >= state.history.length ? null : state.at + 1;
  return state.at === null ? '' : state.history[state.at]!;
}

export function remember(state: ShellState, command: string): void {
  state.at = null;
  if (state.history.at(-1) !== command) state.history.push(command);
  if (state.history.length > 100) state.history.shift();
}
