/**
 * Chat-tab UI helpers for the live drives (a non-`.spec.ts` module, like
 * drive-helpers.ts, so Playwright never collects it as a test).
 *
 * Everything here reads the real DOM contract of the transcript
 * (docs/ticket-chat-transcript-pagination.md): the scroller
 * (`transcript-scroller`), bubble rows (`data-msg-index` = absolute seq,
 * `data-anchor-key`), the top row (`transcript-load-older` /
 * `transcript-start`), the pill (`new-messages-pill`) and the dots
 * (`processing-dots`).
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { sleep } from './drive-helpers';

export const scroller = (page: Page): Locator => page.getByTestId('transcript-scroller');
export const dots = (page: Page): Locator => page.getByTestId('processing-dots');
export const pill = (page: Page): Locator => page.getByTestId('new-messages-pill');

/** The composer's editor: the contenteditable next to the send/stop button. */
export function composerEditor(page: Page): Locator {
  return page
    .getByTestId('send-button').or(page.getByTestId('stop-button'))
    .locator('xpath=ancestor::*[.//*[@contenteditable="true"]][1]//*[@contenteditable="true"]')
    .first();
}

/** Type `text` into the composer and press Send. */
export async function sendFromComposer(page: Page, text: string): Promise<void> {
  const editor = composerEditor(page);
  await editor.click();
  await editor.pressSequentially(text);
  await page.getByTestId('send-button').click();
}

/** Open a session from the sidebar and wait for its transcript. */
export async function openSession(page: Page, sessionId: string): Promise<void> {
  const row = page.locator(`[data-session-id="${sessionId}"]`).first();
  await expect(row, `session ${sessionId} appears in the sidebar`).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.getByText('Loading transcript')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('send-button').or(page.getByTestId('stop-button'))).toBeVisible({ timeout: 20_000 });
}

export interface ScrollState {
  /** px from the bottom. */
  distance: number;
  scrollTop: number;
  clientHeight: number;
  /** Lowest / highest loaded seq (data-msg-index). */
  minSeq: number;
  maxSeq: number;
  /** Claude bubbles in the DOM. */
  claudeBubbles: number;
  hasMore: boolean;
  atStart: boolean;
}

export function scrollState(page: Page): Promise<ScrollState> {
  return scroller(page).evaluate((el) => {
    const idx = [...el.querySelectorAll<HTMLElement>('[data-msg-index]')].map(e => Number(e.dataset.msgIndex));
    return {
      distance: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
      scrollTop: Math.round(el.scrollTop),
      clientHeight: el.clientHeight,
      minSeq: idx.length ? Math.min(...idx) : -1,
      maxSeq: idx.length ? Math.max(...idx) : -1,
      claudeBubbles: el.querySelectorAll('[data-testid="claude-turn"]').length,
      hasMore: !!el.querySelector('[data-testid="transcript-load-older"]'),
      atStart: !!el.querySelector('[data-testid="transcript-start"]'),
    };
  });
}

/** Claude bubbles whose seq is above `seq` (or have none: not yet committed). */
export function claudeBubblesAfter(page: Page, seq: number): Promise<number> {
  return scroller(page).evaluate((el, s) =>
    [...el.querySelectorAll<HTMLElement>('[data-testid="claude-turn"]')]
      .filter(e => e.dataset.msgIndex === undefined || Number(e.dataset.msgIndex) > s).length, seq);
}

/** The first bubble row that starts on screen, and its offset from the scroller's top. */
export function anchorRow(page: Page): Promise<{ key: string; offset: number } | null> {
  return scroller(page).evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>('[data-anchor-key]')].find(r => r.getBoundingClientRect().top >= top);
    return row ? { key: row.dataset.anchorKey!, offset: Math.round(row.getBoundingClientRect().top - top) } : null;
  });
}

/** Where row `key` sits now (offset from the scroller's top), or null if gone. */
export function rowOffset(page: Page, key: string): Promise<number | null> {
  return scroller(page).evaluate((el, k) => {
    const row = el.querySelector<HTMLElement>(`[data-anchor-key="${CSS.escape(k)}"]`);
    return row ? Math.round(row.getBoundingClientRect().top - el.getBoundingClientRect().top) : null;
  }, key);
}

/** Scroll up by `px` the way a user does (a real wheel, so it counts as user intent). */
export async function scrollUp(page: Page, px: number): Promise<void> {
  await scroller(page).hover();
  await page.mouse.wheel(0, -px);
  await sleep(400);
}

/** Scroll to the very top, loading every older page. */
export async function scrollToStart(page: Page, maxSteps = 200): Promise<void> {
  for (let i = 0; i < maxSteps; i++) {
    const s = await scrollState(page);
    if (s.atStart && s.scrollTop === 0) return;
    await scrollUp(page, 2000);
    await sleep(300);
  }
  throw new Error('scrollToStart: never reached the start of the conversation');
}

/**
 * Record every /api/transcript exchange (mode, startSeq, count, reset) — print
 * it when a paging assertion fails to see which path changed the loaded range.
 */
export function traceTranscript(page: Page): string[] {
  const log: string[] = [];
  page.on('response', async (res) => {
    const url = res.url();
    if (!url.includes('/api/transcript?')) return;
    const q = new URL(url).searchParams;
    const mode = q.has('beforeSeq') ? `older<${q.get('beforeSeq')}` : q.has('fromSeq') ? `refresh>=${q.get('fromSeq')}` : q.has('page') ? 'tail' : 'legacy';
    try {
      const b = await res.json();
      log.push(`${new Date().toISOString().slice(17, 23)} ${mode} -> ${res.status()} start=${b.startSeq} n=${b.messages?.length} total=${b.total} stable=${b.stableSeq} gen=${b.gen}${b.reset ? ' RESET' : ''}`);
    } catch {
      log.push(`${mode} -> ${res.status()} (no body)`);
    }
  });
  return log;
}

/**
 * Serve /api/ui-state from memory for this page: the app starts on its
 * defaults (Cards view, no collapsed groups) whatever the user's own saved
 * layout is, and nothing the test changes is written to the real file.
 */
export async function isolateUiState(page: Page, initial: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const state: Record<string, unknown> = { ...initial };
  await page.route('**/api/ui-state', route => {
    if (route.request().method() === 'POST') {
      Object.assign(state, route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true}' });
    }
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ state: Object.keys(state).length ? state : null }),
    });
  });
  return state;
}
