/** Something the message box can do instead of sending a message, typed as a slash and a name. */
export interface Command {
  /** Without the slash. */
  name: string;
  /** One line saying what it does. */
  about: string;
}

/**
 * The commands a draft could turn into: it must be a slash and the start of a command's name, and nothing else.
 * Null for anything that should be sent as a message, which includes a slash followed by words no command starts with,
 * so a message such as "/etc/hosts looks wrong" still goes to the room.
 */
export function matchCommands<T extends Command>(draft: string, commands: T[]): T[] | null {
  const typed = /^\/([a-z]*)$/i.exec(draft);
  if (!typed) return null;
  const start = typed[1]!.toLowerCase();
  const found = commands.filter((c) => c.name.startsWith(start));
  return found.length ? found : null;
}
