import { LIMITS, type Pointed } from './protocol.ts';

/*
  Something in the running project that a person pointed at, to say what their message is about.

  Everything in a Pointed was read out of the project's page, by a script the app puts in front of the
  preview. So it is the project speaking and not the person: it is checked and cut to size wherever it
  arrives, shown as text and never as markup, and handed to Claude marked as what it is.
*/

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max) : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(-100_000, Math.min(100_000, Math.round(value))) : 0);
const pair = (value: unknown): [number, number] => (Array.isArray(value) ? [num(value[0]), num(value[1])] : [0, 0]);

/** What was sent as "pointed at", made safe: at most a few things, every part of the expected kind and no longer than allowed. Anything else is dropped. */
export function parsePointed(input: unknown): Pointed[] {
  if (!Array.isArray(input)) return [];
  const found: Pointed[] = [];
  for (const raw of input.slice(0, LIMITS.pointed)) {
    if (!raw || typeof raw !== 'object') continue;
    const one = raw as Record<string, unknown>;
    const tag = clip(one.tag, 40).toLowerCase().replace(/[^a-z0-9-]/g, '');
    const selector = clip(one.selector, LIMITS.pointedSelectorChars).replace(/\s+/g, ' ').trim();
    if (!tag || !selector) continue;
    const box = Array.isArray(one.box) ? ([num(one.box[0]), num(one.box[1]), num(one.box[2]), num(one.box[3])] as [number, number, number, number]) : ([0, 0, 0, 0] as [number, number, number, number]);
    const canvas = one.canvas && typeof one.canvas === 'object' ? (one.canvas as Record<string, unknown>) : null;
    found.push({
      page: clip(one.page, LIMITS.pointedSelectorChars).replace(/\s/g, '') || '/',
      selector,
      tag,
      text: clip(one.text, LIMITS.pointedTextChars).replace(/\s+/g, ' ').trim(),
      html: clip(one.html, LIMITS.pointedHtmlChars).replace(/\s+/g, ' ').trim(),
      box,
      at: pair(one.at),
      view: pair(one.view),
      ...(canvas ? { canvas: { at: pair(canvas.at), size: pair(canvas.size) } } : {}),
    });
  }
  return found;
}

/** A few words for one pointed-at thing, for showing beside a message: what it is, and what it says. */
export function pointedLabel(p: Pointed): { what: string; says: string; page: string } {
  // The last step of the selector names the element itself, which is what a person recognises.
  const what = p.selector.split(' > ').at(-1) ?? p.tag;
  const says = p.canvas ? `at ${p.canvas.at[0]}, ${p.canvas.at[1]}` : p.text.length > 60 ? `${p.text.slice(0, 59)}…` : p.text;
  return { what: what.length > 60 ? `${what.slice(0, 59)}…` : what, says, page: p.page };
}

/**
 * What Claude is told about the things a person pointed at, to go straight after their message. Empty when
 * they pointed at nothing.
 */
export function pointedNote(speaker: string, pointed: Pointed[] | undefined): string {
  if (!pointed?.length) return '';
  // The project's own words are quoted inside tags. They are kept from spelling a tag that would end the quote.
  const held = (text: string): string => text.replace(/<(\/?)\s*room-/gi, '<$1 room-');
  const lines = pointed.map((p, i) => {
    const [left, top, width, height] = p.box;
    const parts = [
      `${pointed.length > 1 ? `${i + 1}. ` : ''}A <${p.tag}> element on the page ${held(p.page)}`,
      `selector: ${held(p.selector)}`,
      p.text ? `text: ${held(JSON.stringify(p.text))}` : '',
      `on screen: ${width} by ${height} pixels, with its top left corner at ${left}, ${top}, in a page shown ${p.view[0]} wide and ${p.view[1]} tall`,
      `clicked at: ${p.at[0]}, ${p.at[1]} in the page`,
      p.canvas ? `in the canvas's own coordinates: ${p.canvas.at[0]}, ${p.canvas.at[1]} of ${p.canvas.size[0]} by ${p.canvas.size[1]}` : '',
      p.html ? `its HTML begins: ${held(p.html)}` : '',
    ];
    return parts.filter(Boolean).join('\n   ');
  });
  return `\n\n<room-pointed>\n${speaker} pointed at ${pointed.length === 1 ? 'this' : 'these'} in the running project, to show what the message is about:\n${lines.join('\n')}\n</room-pointed>`;
}
