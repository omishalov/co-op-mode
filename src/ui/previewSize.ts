/*
  The size the project's page is laid out at inside the Preview's frame. "Fit" lets the page take the panel as
  it is. A preset lays the page out at a device's size, so that a phone or tablet layout can be checked without
  resizing the window: the page believes it is that wide. A panel smaller than the preset shows the frame scaled
  down, a larger one shows it at its own size on a quiet ground.

  The frame is never made again for a change of size, because that would load the project afresh. Only its
  box is changed, from the page's script.
*/

import { KEYS } from './kept.ts';

export type PreviewPreset = 'fit' | 'phone' | 'tablet' | 'desktop';
export interface PreviewSize {
  preset: PreviewPreset;
  /** Phone and tablet turned on their side. Kept for the others too, but it changes nothing there. */
  turned: boolean;
}

export const PRESETS: Record<Exclude<PreviewPreset, 'fit'>, { name: string; width: number; height: number; turns: boolean }> = {
  phone: { name: 'Phone', width: 390, height: 844, turns: true },
  tablet: { name: 'Tablet', width: 820, height: 1180, turns: true },
  desktop: { name: 'Desktop', width: 1280, height: 800, turns: false },
};

export const FIT: PreviewSize = { preset: 'fit', turned: false };
export const SIZE_KEY = KEYS.previewSize;
/** The space kept round a frame shown at a preset, so its edge can be seen against the ground. */
export const SIZE_MARGIN = 12;

/** What was kept in the browser, or Fit for anything that is not a size this page knows. */
export function parseSize(stored: string | null | undefined): PreviewSize {
  if (!stored) return FIT;
  try {
    const value = JSON.parse(stored) as { preset?: unknown; turned?: unknown };
    const preset = value?.preset;
    if (preset !== 'fit' && preset !== 'phone' && preset !== 'tablet' && preset !== 'desktop') return FIT;
    return { preset, turned: value.turned === true };
  } catch {
    return FIT;
  }
}

export const storedSize = (size: PreviewSize): string => JSON.stringify({ preset: size.preset, turned: size.turned });

/** The page's width and height at a preset, turned where it turns. Null for Fit. */
export function presetBox(size: PreviewSize): { width: number; height: number } | null {
  if (size.preset === 'fit') return null;
  const p = PRESETS[size.preset];
  return size.turned && p.turns ? { width: p.height, height: p.width } : { width: p.width, height: p.height };
}

/** Whether the size can be turned on its side. */
export const turns = (size: PreviewSize): boolean => size.preset !== 'fit' && PRESETS[size.preset].turns;

/**
 * Where the frame goes in a panel of the given size: the page's own width and height, the scale it is drawn
 * at (never above 1), and where its top left corner sits, centred. Null for Fit, where the frame fills the panel.
 */
export function placeFrame(size: PreviewSize, panel: { width: number; height: number }): { width: number; height: number; scale: number; left: number; top: number } | null {
  const box = presetBox(size);
  if (!box) return null;
  const room = { width: Math.max(1, panel.width - 2 * SIZE_MARGIN), height: Math.max(1, panel.height - 2 * SIZE_MARGIN) };
  const scale = Math.min(1, room.width / box.width, room.height / box.height);
  const shown = { width: box.width * scale, height: box.height * scale };
  return {
    ...box,
    scale,
    left: Math.max(0, Math.round((panel.width - shown.width) / 2)),
    top: Math.max(0, Math.round((panel.height - shown.height) / 2)),
  };
}

/** The scale as a person reads it: "64%". Rounded down, so a frame that is a hair smaller does not say 100%. */
export const percent = (scale: number): string => `${Math.max(1, Math.floor(scale * 100))}%`;

/** The preset's name as a person reads it: "Phone on its side". Empty for Fit. */
export const sizeName = (size: PreviewSize): string => (size.preset === 'fit' ? '' : `${PRESETS[size.preset].name}${size.turned && turns(size) ? ' on its side' : ''}`);

/**
 * What is said beside a frame shown at a preset: "64% of 844 × 390" when it is drawn smaller, or "844 × 390" at its
 * own size. The scale comes first, so that it is what is left when the line has to be cut short. Empty for Fit.
 */
export function sizeLine(size: PreviewSize, scale: number | null): string {
  const box = presetBox(size);
  if (!box) return '';
  return `${scale === null || scale >= 1 ? '' : `${percent(scale)} of `}${box.width} × ${box.height}`;
}

/** The same in full, for its tooltip: "Desktop, 1280 × 800, drawn at 22%". */
export function sizeTitle(size: PreviewSize, scale: number | null): string {
  const box = presetBox(size);
  if (!box) return '';
  return `${sizeName(size)}, ${box.width} × ${box.height}, ${scale === null || scale >= 1 ? 'at its own size' : `drawn at ${percent(scale)}`}`;
}

/** The choices for the control in the Preview's bar, in order. */
export const SIZE_CHOICES: { value: PreviewPreset; label: string }[] = [
  { value: 'fit', label: 'Fit' },
  { value: 'phone', label: 'Phone' },
  { value: 'tablet', label: 'Tablet' },
  { value: 'desktop', label: 'Desktop' },
];
