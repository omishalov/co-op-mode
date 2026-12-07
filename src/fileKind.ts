import type { AttachmentKind, Provider } from './protocol.ts';

/*
  What an attached file is, read from its bytes, and whether Claude can be shown it directly. The app decides this on
  the sender's computer, and a seat in a browser decides it in the browser, by the same rules: the name and what the
  browser says about the file are never trusted.
*/

/** The most of each kind that is put in front of Claude directly. Everything in a message is re-sent on every later turn. */
export const DIRECT = {
  imageBytes: 3_500_000,
  pdfBytes: 4_000_000,
  textChars: 200_000,
} as const;

/** Works out what a file is from its bytes. The name and what the browser says about it are not trusted. */
export function classify(bytes: Uint8Array): { kind: AttachmentKind; mediaType: string | null } {
  const starts = (...values: number[]) => values.every((v, i) => bytes[i] === v);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { kind: 'image', mediaType: 'image/png' };
  if (starts(0xff, 0xd8, 0xff)) return { kind: 'image', mediaType: 'image/jpeg' };
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return { kind: 'image', mediaType: 'image/gif' };
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return { kind: 'image', mediaType: 'image/webp' };
  if (head.startsWith('%PDF-')) return { kind: 'pdf', mediaType: null };
  if (!bytes.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { kind: 'text', mediaType: null };
    } catch {
      // Not text.
    }
  }
  return { kind: 'other', mediaType: null };
}

/**
 * Why Claude cannot be shown this file directly, or null when it can. In a room on OpenAI the question is the same for
 * Codex, which is given pictures and text but has no way to be given a PDF (`codex exec` takes pictures with --image,
 * and nothing else besides text). The app and a seat in a browser both ask here, so a file is turned away with the
 * same sentence wherever it is attached.
 */
export function whyNotShown(file: { kind: AttachmentKind; size: number; smaller?: unknown }, provider: Provider = 'claude'): string | null {
  const mb = (n: number) => `${(n / 1_000_000).toFixed(1)} MB`;
  if (provider === 'openai' && file.kind === 'pdf') return 'Codex cannot be given PDFs. Attach the pages as pictures, or the text as a text file';
  if (provider === 'openai' && file.kind === 'other') return 'Codex can only be shown pictures and text files';
  if (file.kind === 'image') {
    return file.smaller || file.size <= DIRECT.imageBytes ? null : `it is an image over ${mb(DIRECT.imageBytes)}`;
  }
  if (file.kind === 'pdf') return file.size <= DIRECT.pdfBytes ? null : `it is a PDF over ${mb(DIRECT.pdfBytes)}`;
  if (file.kind === 'text') return file.size <= DIRECT.textChars ? null : `it is a text file over ${Math.round(DIRECT.textChars / 1000)} KB`;
  return 'Claude can only be shown images, PDFs and text files';
}

/**
 * What someone is told when a file cannot be attached in a room that only talks, in the same words from the app and
 * from a seat in a browser. A room on OpenAI cannot work in a shared repository, so one is not offered as the way round.
 */
export function notAttachedSaid(name: string, why: string, provider: Provider = 'claude'): string {
  return `${name} cannot be attached here because ${why}.${provider === 'openai' ? '' : ' A room that works in a shared repository takes any kind of file.'}`;
}

/** What someone is told when a file already attached cannot go with the message, in the same words everywhere. */
export const notSentSaid = (name: string, why: string): string => `${name} cannot be sent here because ${why}.`;
