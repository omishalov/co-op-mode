import { LIMITS, type Task, type TaskOp } from './protocol.ts';

/*
  The room's shared task list, as Claude sees it and changes it.

  Claude has no tool for the list in a room that only talks, so it changes the list the same way it draws
  a visual: by writing a fenced block, here with the language "tasks", one change to a line.
*/

/**
 * Reads the changes written in one "tasks" block. Lines look like "add: Balance the slime", "done: 3",
 * "reopen: 3", "remove: 3" or "edit: 3: Balance the slime and the knight". A line that is none of these is skipped.
 */
export function parseTaskChanges(block: string): TaskOp[] {
  const changes: TaskOp[] = [];
  for (const raw of block.split('\n')) {
    const line = raw.replace(/^\s*[-*]\s*/, '').trim();
    const add = /^add\s*:\s*(.+)$/i.exec(line);
    const mark = /^(done|reopen|remove)\s*:\s*#?(\d+)\s*$/i.exec(line);
    const edit = /^edit\s*:\s*#?(\d+)\s*:\s*(.+)$/i.exec(line);
    if (add) changes.push({ op: 'add', text: add[1]!.trim().slice(0, LIMITS.taskChars) });
    else if (mark) changes.push({ op: mark[1]!.toLowerCase() as 'done' | 'reopen' | 'remove', id: mark[2]! });
    else if (edit) changes.push({ op: 'edit', id: edit[1]!, text: edit[2]!.trim().slice(0, LIMITS.taskChars) });
  }
  return changes;
}

/** "added 2, finished 1", for the line the page shows in place of a "tasks" block. */
export function describeTaskChanges(changes: TaskOp[]): string {
  const count = (op: TaskOp['op']) => changes.filter((c) => c.op === op).length;
  const parts = [
    [count('add'), 'added'],
    [count('done'), 'finished'],
    [count('reopen'), 'reopened'],
    [count('edit'), 'reworded'],
    [count('remove'), 'removed'],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${word} ${n}`)
    .join(', ');
}

/** The list as it is put in front of Claude: one numbered line per task, open ones first. */
export function renderTasks(tasks: (Pick<Task, 'id' | 'text' | 'done'> & { by: string })[]): string {
  const line = (t: (typeof tasks)[number]) => `${t.id}. [${t.done ? 'x' : ' '}] ${t.text} (added by ${t.by})`;
  return [...tasks.filter((t) => !t.done), ...tasks.filter((t) => t.done)].map(line).join('\n');
}
