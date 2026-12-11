/**
 * Client-side page sizing for paged /api/transcript
 * (docs/ticket-chat-transcript-pagination.md §4.4): a page is about
 * PAGE_SCREENS screens of the transcript viewport. Measured at request time
 * from the transcript scroller; falls back to the window when the scroller
 * isn't mounted yet (the very first open).
 */

import { PAGE_SCREENS } from './transcriptPaging';

/** Bubbles take at most 85% of the transcript column (max-w-[85%]), minus their padding. */
const BUBBLE_WIDTH_SHARE = 0.85;
const BUBBLE_PADDING_PX = 24;

let glyphCache: { font: string; width: number } | null = null;

/** Average glyph width of `font`, measured once per font with canvas measureText. */
function averageGlyphWidth(font: string): number {
  if (glyphCache && glyphCache.font === font) return glyphCache.width;
  let width = 7.5;
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) {
      ctx.font = font;
      const sample = 'The quick brown fox jumps over the lazy dog, 0123456789 times.';
      width = ctx.measureText(sample).width / sample.length || width;
    }
  } catch {
    // keep the fallback
  }
  glyphCache = { font, width };
  return width;
}

export interface MeasuredSizing {
  /** Target page height, in lines. */
  budget: number;
  /** Characters per rendered line. */
  lineChars: number;
}

export function measurePageSizing(scroller: HTMLElement | null): MeasuredSizing {
  if (typeof window === 'undefined') return { budget: 120, lineChars: 90 };
  const height = scroller?.clientHeight || Math.round(window.innerHeight * 0.6);
  const columnWidth = scroller?.clientWidth || Math.round(Math.min(window.innerWidth * 0.5, 1000));
  let font = '14px sans-serif';
  let lineHeight = 22;
  if (scroller) {
    const cs = getComputedStyle(scroller);
    font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const lh = parseFloat(cs.lineHeight);
    const fs = parseFloat(cs.fontSize);
    lineHeight = Number.isFinite(lh) ? lh : (Number.isFinite(fs) ? fs * 1.6 : lineHeight);
  }
  const contentWidth = Math.max(120, columnWidth * BUBBLE_WIDTH_SHARE - BUBBLE_PADDING_PX);
  const lineChars = Math.max(20, Math.floor(contentWidth / averageGlyphWidth(font)));
  const budget = Math.max(20, Math.ceil(PAGE_SCREENS * (height / Math.max(10, lineHeight))));
  return { budget, lineChars };
}
