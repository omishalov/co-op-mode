import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { renderTasks } from '../tasks.ts';
import { dirname, join } from 'node:path';
import { uploadPath, type Attachment, type AttachmentKind, type Provider } from '../protocol.ts';
import type { SettingsEvent } from '../roomState.ts';

// What a file is and whether Claude can be shown it are decided the same way in a browser, so they live where it can reach them.
export { DIRECT, classify, whyNotShown } from '../fileKind.ts';
import { DIRECT, whyNotShown } from '../fileKind.ts';

/** A file as the sender's own computer holds it, ready for a turn. */
export interface LocalFile extends Attachment {
  /** For images, the type Claude is told. Null for everything else. */
  mediaType: string | null;
  /** Where the bytes are on this computer. */
  file: string;
  /** A smaller copy of a large image, made by the browser for Claude to look at. */
  smaller?: { file: string; mediaType: string };
}

const sizeLabel = (bytes: number) => (bytes < 1000 ? `${bytes} bytes` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`);

/**
 * Turns a message and its files into what Claude Code is given: the text, and the pictures and PDFs
 * as content blocks. `inContainer` is true in a room with a shared repository, where every file is
 * also placed under /uploads.
 */
/** What is put in front of Claude ahead of a message, besides the message: the room's chat and its task list. */
export interface RoomContext {
  /** Changes to the room's setup since Claude last answered, each as a sentence. */
  setup?: string[];
  chat?: { speaker: string; text: string }[];
  ownChanges?: { speaker: string; text: string; sync?: boolean }[];
  tasks?: { id: string; text: string; done: boolean; by: string }[];
}

/** How much chat goes along with one message. Older chat than this is left out, and Claude is told so. */
export const CHAT_GIVEN = { messages: 150, chars: 24_000 };

/**
 * How Claude is told that the room's setup changed under it. Null for a change it has no use for,
 * such as another model being picked.
 */
export function setupNote(event: Pick<SettingsEvent, 'before' | 'after'>, who: string): string | null {
  const said: string[] = [];
  if (event.after.web === true) said.push(`[${who}] turned web access on. You can now search the web and read web pages.`);
  if (event.after.web === false) said.push(`[${who}] turned web access off. You can no longer search the web or read web pages.`);
  if (event.after.agents === 'subagents') {
    said.push(
      event.before.agents === 'workflows'
        ? `[${who}] switched workflows off. You can still use subagents, with the Agent tool.`
        : `[${who}] let you use subagents. You now have the Agent tool.`,
    );
  }
  if (event.after.agents === 'workflows') said.push(`[${who}] let you use ${event.before.agents === 'subagents' ? '' : 'subagents and '}workflows. You now have the ${event.before.agents === 'subagents' ? '' : 'Agent and '}Workflow tool${event.before.agents === 'subagents' ? '' : 's'}.`);
  if (event.after.agents === 'off') said.push(`[${who}] switched subagents${event.before.agents === 'workflows' ? ' and workflows' : ''} off. You no longer have ${event.before.agents === 'workflows' ? 'the Agent and Workflow tools' : 'the Agent tool'}, and do the work yourself.`);
  if ('workspace' in event.after) {
    const was = event.before.workspace ?? null;
    const now = event.after.workspace ?? null;
    if (!was && now) {
      said.push(`[${who}] gave the room a shared repository: ${now.repo}. It is checked out at /workspace in a container, and you now have tools to work in it.`);
    } else if (was && !now) {
      said.push(`[${who}] took the room's shared repository away. There is no /workspace any more, and the tools for it are gone. What was committed is still in ${was.repo}.`);
    } else if (was && now && was.repo !== now.repo) {
      said.push(
        `[${who}] moved the room to another repository: ${now.repo}, in place of ${was.repo}. /workspace now holds that repository's files, in a new container. ` +
          'What you read or changed under /workspace earlier in this conversation was in the other repository, and none of it is here.',
      );
    } else if (was && now && (was.image !== now.image || was.base !== now.base)) {
      said.push(
        `[${who}] changed the container the room works in (its image is now ${now.image}). The repository at /workspace is the same one, at the same commit, but the container is new: ` +
          'files that git ignores, such as installed packages, and anything installed outside /workspace are gone.',
      );
    }
    // Only how the repository is reached changed, which makes no difference to the files: Claude is told nothing of it.
  }
  return said.length ? said.join(' ') : null;
}

function roomContext(context: RoomContext): string {
  let text = '';
  if (context.setup?.length) text += `<room-settings>\n${context.setup.join('\n')}\n</room-settings>\n\n`;
  if (context.ownChanges?.length) {
    const told = (c: { speaker: string; text: string; sync?: boolean }) =>
      c.sync ? `[${c.speaker}] brought the newest commits of the branch this room started from into the room's branch. ${c.text}` : `[${c.speaker}] changed the repository by hand. ${c.text}`;
    text += `<room-changes>\n${context.ownChanges.map(told).join('\n\n')}\n</room-changes>\n\n`;
  }
  if (context.tasks?.length) text += `<room-tasks>\n${renderTasks(context.tasks)}\n</room-tasks>\n\n`;
  const all = context.chat ?? [];
  if (all.length) {
    // The newest chat matters most, so when there is too much it is the oldest that goes.
    const kept: string[] = [];
    let size = 0;
    for (let i = all.length - 1; i >= 0 && kept.length < CHAT_GIVEN.messages; i--) {
      const line = `[${all[i]!.speaker}]: ${all[i]!.text}`;
      if (size + line.length > CHAT_GIVEN.chars && kept.length) break;
      size += line.length;
      kept.unshift(line);
    }
    const left = all.length - kept.length;
    text += `<room-chat>\n${left ? `(${left} earlier chat ${left === 1 ? 'message was' : 'messages were'} left out)\n` : ''}${kept.join('\n')}\n</room-chat>\n\n`;
  }
  return text;
}

/** What Claude is given for words a person added to their own turn while it was running. */
export const steerText = (speaker: string, text: string): string => `[${speaker}] (added while you were working): ${text}`;

/**
 * With `provider` 'openai' the message is for Codex, which is given pictures as files of their own (its --image), in
 * front of the text and numbered: they come back in `images` in that order, and no blocks are made.
 */
export function composePrompt(
  speaker: string,
  prompt: string,
  files: LocalFile[],
  inContainer: boolean,
  context: RoomContext = {},
  provider: Provider = 'claude',
): { text: string; blocks: unknown[]; images?: { file: string; name: string; mediaType: string }[] } {
  let text = `${roomContext(context)}[${speaker}]: ${prompt || '(no message, only the attached files)'}`;
  const images: { file: string; name: string; mediaType: string }[] = [];
  // The pictures for Codex are said only for Codex, so what Claude is given is exactly as it was.
  if (!files.length) return { text, blocks: [], ...(provider === 'openai' ? { images } : {}) };

  const notes: string[] = [];
  const pasted: string[] = [];
  const blocks: unknown[] = [];
  for (const file of files) {
    const saved = inContainer ? ` It is also saved at ${uploadPath(file)}.` : '';
    const hidden = whyNotShown(file, provider);
    if (hidden) {
      notes.push(
        inContainer
          ? `- ${file.name} (${sizeLabel(file.size)}) is saved at ${uploadPath(file)}. It is not shown to you here because ${hidden}; open it with your tools.`
          : `- ${file.name} (${sizeLabel(file.size)}) could not be shown to you because ${hidden}.`,
      );
    } else if (file.kind === 'text') {
      notes.push(`- ${file.name}: a text file, pasted below.${saved}`);
      pasted.push(`<attached-file name="${file.name}">\n${readFileSync(file.file, 'utf8')}\n</attached-file>`);
    } else if (file.kind === 'image' && provider === 'openai') {
      const shown = file.smaller ?? { file: file.file, mediaType: file.mediaType ?? 'image/png' };
      images.push({ file: shown.file, name: file.name, mediaType: shown.mediaType });
      notes.push(`- ${file.name}: an image, shown to you as [Image #${images.length}].${file.smaller ? ' You are looking at a smaller copy.' : ''}${saved}`);
    } else if (file.kind === 'image') {
      const shown = file.smaller ?? { file: file.file, mediaType: file.mediaType ?? 'image/png' };
      notes.push(`- ${file.name}: an image, shown below.${file.smaller ? ' You are looking at a smaller copy.' : ''}${saved}`);
      blocks.push({ type: 'text', text: `${file.name}:` });
      blocks.push({ type: 'image', source: { type: 'base64', media_type: shown.mediaType, data: readFileSync(shown.file).toString('base64') } });
    } else {
      notes.push(`- ${file.name}: a PDF, shown below.${saved}`);
      blocks.push({ type: 'document', title: file.name, source: { type: 'base64', media_type: 'application/pdf', data: readFileSync(file.file).toString('base64') } });
    }
  }
  text += `\n\n${speaker} attached ${files.length === 1 ? 'a file' : `${files.length} files`}:\n${notes.join('\n')}`;
  if (pasted.length) text += `\n\n${pasted.join('\n\n')}`;
  return { text, blocks, ...(provider === 'openai' ? { images } : {}) };
}

/** Where this computer keeps the bytes of a room's attached files. */
export class FileCache {
  constructor(private dataDir: string) {}

  path(roomId: string, fileId: string, suffix = ''): string {
    return join(this.dataDir, 'rooms', roomId, 'files', `${fileId}${suffix}`);
  }

  has(roomId: string, fileId: string): boolean {
    return existsSync(this.path(roomId, fileId));
  }

  write(roomId: string, fileId: string, data: Buffer, suffix = ''): string {
    const file = this.path(roomId, fileId, suffix);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
  }
}
