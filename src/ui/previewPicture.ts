import type { PreviewSize } from './previewSize.ts';

/*
  A picture of what the Preview shows. The page cannot draw the project's frame, which is another origin, so it
  asks the app's own script inside the frame to copy the page into a picture, and that script answers with a PNG.

  Everything in the frame, that script included, shares the page with the project's own code, which is not
  trusted. So an answer is believed only if it is to the question this page asked, and then only as a picture:
  bytes that are a PNG of a sane size, which the page decodes before attaching. Anything else is dropped.
*/

/** The most a picture of the preview may weigh, and the most pixels it may have on a side. The frame's script keeps to them too. */
export const PICTURE_LIMITS = { bytes: 5 * 1024 * 1024, side: 4000 } as const;

/** How long the frame has to say it is taking the picture, and then to take it. */
export const PICTURE_WAIT = { answer: 2000, picture: 30_000 } as const;

/** A question this page has put to the frame, waiting for its answer. */
export interface PictureAsk {
  ask: string;
  /** The frame's window and origin when it was asked. An answer from anywhere else is not the answer. */
  from: unknown;
  origin: string;
}

/** A fresh, unguessable name for a question to the frame. */
export function newAsk(random: (bytes: Uint8Array) => Uint8Array): string {
  return [...random(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The width and height a PNG says it has, or null when the bytes are not a PNG. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 33 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
  // The first chunk of a PNG is IHDR, thirteen bytes long, beginning with the width and the height.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

export type PictureAnswer =
  /** Not the answer to this page's question: say nothing, and keep waiting. */
  | { kind: 'ignore' }
  /** The frame is working on it. */
  | { kind: 'taking' }
  /** The answer, and it is no picture: why, in a sentence for the person. */
  | { kind: 'refused'; why: string }
  | { kind: 'picture'; png: Uint8Array; width: number; height: number; view: [number, number]; page: string; gaps: string[] };

const text = (value: unknown, most: number): string =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, most)
    : '';

/**
 * What a message from the frame means for the question this page asked. `source` and `origin` are the message's;
 * `asked` is the question waiting for an answer, or null when there is none, in which case nothing is believed.
 */
export function readPictureAnswer(asked: PictureAsk | null, source: unknown, origin: string, data: unknown): PictureAnswer {
  if (!asked || source !== asked.from || origin !== asked.origin || !data || typeof data !== 'object') return { kind: 'ignore' };
  const said = data as Record<string, unknown>;
  if (said.ask !== asked.ask) return { kind: 'ignore' };
  if (said.multiplayerPoint === 'picture-taking') return { kind: 'taking' };
  if (said.multiplayerPoint !== 'picture') return { kind: 'ignore' };
  if (typeof said.error === 'string') return { kind: 'refused', why: text(said.error, 300) || 'The preview could not take the picture.' };
  const bytes = said.png instanceof ArrayBuffer ? new Uint8Array(said.png) : said.png instanceof Uint8Array ? said.png : null;
  if (!bytes) return { kind: 'refused', why: 'The preview did not send a picture.' };
  if (bytes.byteLength > PICTURE_LIMITS.bytes) return { kind: 'refused', why: `The picture is larger than ${PICTURE_LIMITS.bytes / 1024 / 1024} MB, so it was not attached.` };
  const size = pngSize(bytes);
  if (!size) return { kind: 'refused', why: 'What came back from the preview is not a PNG picture, so it was not attached.' };
  if (size.width > PICTURE_LIMITS.side || size.height > PICTURE_LIMITS.side) {
    return { kind: 'refused', why: `The picture is ${size.width} by ${size.height} pixels, more than ${PICTURE_LIMITS.side} on a side, so it was not attached.` };
  }
  const view = Array.isArray(said.view) && said.view.length === 2 && said.view.every((n) => Number.isFinite(n) && n > 0 && n <= 100_000) ? (said.view.map((n: number) => Math.round(n)) as [number, number]) : null;
  if (!view) return { kind: 'refused', why: 'The preview did not say what size the picture is of.' };
  const gaps = Array.isArray(said.gaps) ? said.gaps.map((g) => text(g, 200)).filter(Boolean).slice(0, 12) : [];
  return { kind: 'picture', png: bytes, ...size, view, page: text(said.page, 300) || '/', gaps };
}

/** The page's path as a few words for a file name: "/" is "home", "/shop/cart.html?x=1" is "shop-cart.html". */
export function pageSlug(page: string): string {
  const path = page.split(/[?#]/)[0]!.replace(/^\/+|\/+$/g, '');
  const slug = path
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(0, 40)
    .replace(/[-.]+$/, '');
  return slug || 'home';
}

/**
 * The attached file's name, which is all an attachment carries to say what it is: when it was taken, at what
 * size, of which page, and whether something in it could not be copied.
 * "preview-1432-phone-390x844-shop.html.png", "preview-0907-fit-1033x611-home-with-gaps.png".
 */
export function pictureName(at: Date, size: PreviewSize, view: [number, number], page: string, gaps: boolean): string {
  const hhmm = `${String(at.getHours()).padStart(2, '0')}${String(at.getMinutes()).padStart(2, '0')}`;
  return `preview-${hhmm}-${size.preset}-${view[0]}x${view[1]}-${pageSlug(page)}${gaps ? '-with-gaps' : ''}.png`;
}

/** What the page says once a picture is attached, with what it could not show. */
export function pictureSaid(gaps: string[]): string {
  if (!gaps.length) return 'The picture is attached to your message.';
  return `The picture is attached to your message, with gaps marked by stripes. It could not show ${gaps.join('; ')}.`;
}
