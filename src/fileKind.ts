import type { AttachmentKind } from './protocol.ts';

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

/** Why Claude cannot be shown this file directly, or null when it can. */
export function whyNotShown(file: { kind: AttachmentKind; size: number; smaller?: unknown }): string | null {
  const mb = (n: number) => `${(n / 1_000_000).toFixed(1)} MB`;
  if (file.kind === 'image') {
    return file.smaller || file.size <= DIRECT.imageBytes ? null : `it is an image over ${mb(DIRECT.imageBytes)}`;
  }
  if (file.kind === 'pdf') return file.size <= DIRECT.pdfBytes ? null : `it is a PDF over ${mb(DIRECT.pdfBytes)}`;
  if (file.kind === 'text') return file.size <= DIRECT.textChars ? null : `it is a text file over ${Math.round(DIRECT.textChars / 1000)} KB`;
  return 'Claude can only be shown images, PDFs and text files';
}
