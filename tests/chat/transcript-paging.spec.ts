/**
 * Chat transcript pagination, end to end (docs/ticket-chat-transcript-pagination.md §8).
 *
 * Deterministic: every transcript-related API is served by page.route from
 * synthetic sessions built here, paged with the same pure functions the server
 * uses (lib/transcriptPaging). Nothing touches real transcripts or the archive.
 * The rest of the app (layout, SSE socket) comes from the dev server.
 *
 * Run: npm run test:e2e -- tests/chat/transcript-paging.spec.ts
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import { pickPageStart, snapToTurnStart, turnsBefore } from '../../lib/transcriptPaging';
import type { TranscriptMsg } from '../../lib/types';
import { isolateUiState } from '../live-sessions/chat-ui';

test.use({ headless: true, viewport: { width: 1400, height: 900 } });

const PROJECT = '/fury-e2e/paging-project';

type Msg = TranscriptMsg & { seq: number };

interface FakeSession {
  id: string;
  label: string;
  messages: Msg[];
  /** Delay before answering tail / refresh requests. */
  tailDelayMs?: number;
  /** Answer older-page requests with a 500. */
  failOlder?: boolean;
  /** Answer the next N tail requests with a 500. */
  failTail?: number;
}

/** `turns` turns: a prompt and a ~12-line answer; every `imageEvery`-th prompt carries 3 images. */
function makeSession(id: string, label: string, turns: number, imageEvery = 0): FakeSession {
  const messages: TranscriptMsg[] = [];
  let t = Date.UTC(2026, 11, 1, 9, 0, 0);
  const ts = () => new Date((t += 1000)).toISOString();
  for (let n = 0; n < turns; n++) {
    const images = imageEvery && n % imageEvery === 0 ? [{ hash: `${id}-img-${n}-a` }, { hash: `${id}-img-${n}-b` }, { hash: `${id}-img-${n}-c` }] : undefined;
    messages.push({ role: 'user', content: `${label} prompt ${n}`, timestamp: ts(), uuid: `${id}-u-${n}`, ...(images ? { images } : {}) });
    const body = Array.from({ length: 12 }, (_, i) => `${label} answer ${n}, line ${i}: lorem ipsum dolor sit amet.`).join('\n\n');
    messages.push({ role: 'assistant', content: body, timestamp: ts() });
  }
  return { id, label, messages: messages.map((m, seq) => ({ ...m, seq })) };
}

interface Backend {
  sessions: Map<string, FakeSession>;
  /** Every /api/transcript request, as `sessionId?query`. */
  transcriptRequests: string[];
}

/** An SVG "photo" with an intrinsic size, so a thumbnail grows when it loads. */
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="180"><rect width="240" height="180" fill="#468"/></svg>';

async function installBackend(page: Page, sessions: FakeSession[], opts: { imageDelayMs?: number; imageStaggerMs?: number } = {}): Promise<Backend> {
  const backend: Backend = { sessions: new Map(sessions.map(s => [s.id, s])), transcriptRequests: [] };
  const now = Date.now();
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  // App defaults (Cards view), whatever the user's own saved layout is.
  await isolateUiState(page);
  await page.route('**/api/history**', route => json(route, {
    entries: sessions.map((s, i) => ({
      display: s.label, timestamp: now - i * 60_000, project: PROJECT, sessionId: s.id,
      messageCount: s.messages.length, cursorId: s.id, pastedContents: {},
    })),
    hasMore: false, total: sessions.length, nextCursor: null,
  }));
  await page.route('**/api/live-sessions**', route => json(route, { liveSessionIds: [] }));
  await page.route('**/api/stream-buffer**', route => json(route, { hasBuffer: false, isActive: false, isProcessing: false }));
  await page.route('**/api/health?**', route => json(route, { isProcessing: false, backgroundActive: false }));
  await page.route('**/api/images/**', async route => {
    // Optionally stagger a bubble's images (-a, -b, -c) so they finish loading
    // frames apart — the case where an anchor correction's own scroll event is
    // handled after the next image has already shifted the layout.
    const slot = { a: 0, b: 1, c: 2 }[route.request().url().slice(-1) as 'a' | 'b' | 'c'] ?? 0;
    const delay = (opts.imageDelayMs ?? 0) + slot * (opts.imageStaggerMs ?? 0);
    if (delay) await new Promise(r => setTimeout(r, delay));
    await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG });
  });

  await page.route('**/api/transcript?**', async route => {
    const url = new URL(route.request().url());
    const p = url.searchParams;
    const s = backend.sessions.get(p.get('sessionId') ?? '');
    backend.transcriptRequests.push(`${p.get('sessionId')}?${[...p].filter(([k]) => k !== 'sessionId' && k !== 'project').map(([k, v]) => `${k}=${v}`).join('&')}`);
    if (!s) return json(route, { messages: [], partial: true });
    const msgs = s.messages;
    const gen = `gen-${s.id}`;
    const num = (k: string) => (p.get(k) == null ? null : Number(p.get(k)));
    const sizing = { budget: num('budget'), lineChars: num('lineChars') };
    const beforeSeq = num('beforeSeq');
    const fromSeq = num('fromSeq');

    if (beforeSeq != null) {
      if (s.failOlder) return json(route, { error: 'boom' }, 500);
    } else {
      if (s.tailDelayMs) await new Promise(r => setTimeout(r, s.tailDelayMs));
      if (s.failTail && s.failTail > 0) {
        s.failTail--;
        return json(route, { error: 'boom' }, 500);
      }
    }

    let start: number;
    let end = msgs.length;
    let reset = false;
    if (fromSeq == null && beforeSeq == null) {
      start = pickPageStart(msgs, end, sizing);
    } else if (p.get('gen') !== gen) {
      start = pickPageStart(msgs, end, sizing);
      reset = true;
    } else if (fromSeq != null) {
      start = snapToTurnStart(msgs, Math.min(fromSeq, msgs.length));
    } else {
      end = beforeSeq! >= msgs.length ? msgs.length : snapToTurnStart(msgs, beforeSeq!);
      start = pickPageStart(msgs, end, sizing);
      const include = num('includeSeq');
      if (include != null && include < start) start = snapToTurnStart(msgs, include);
    }
    return json(route, {
      messages: msgs.slice(start, end),
      startSeq: start,
      total: msgs.length,
      hasMore: start > 0,
      firstTurnOrdinal: turnsBefore(msgs, start),
      stableSeq: snapToTurnStart(msgs, msgs.length),
      gen,
      ...(reset ? { reset: true } : {}),
      numCompactions: 0,
      pendingAskUserQuestion: null,
      currentModel: null,
    });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`[data-session-id="${sessions[0].id}"]`, { timeout: 30_000 });
  return backend;
}

const scroller = (page: Page) => page.locator('[data-testid="transcript-scroller"]');

async function openSession(page: Page, id: string) {
  await page.locator(`[data-session-id="${id}"]`).click();
  await expect(page.getByText('Loading transcript')).toHaveCount(0, { timeout: 15_000 });
}

/** Distance from the scroller's bottom, in px. */
const distanceFromBottom = (page: Page) =>
  scroller(page).evaluate(el => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));

const olderRequests = (b: Backend, id: string) => b.transcriptRequests.filter(r => r.startsWith(`${id}?`) && r.includes('beforeSeq='));

test.describe('transcript pagination', () => {
  test('opens at the bottom with only the last page in the DOM', async ({ page }) => {
    const long = makeSession('e2e-long', 'Long', 120);
    await installBackend(page, [long]);
    await openSession(page, long.id);
    await page.waitForTimeout(1000);
    expect(await distanceFromBottom(page)).toBeLessThanOrEqual(2);
    const turns = await page.locator('[data-turn-key]').count();
    expect(turns).toBeGreaterThan(0);
    expect(turns).toBeLessThan(60);
    await expect(page.getByText('Long prompt 119')).toBeVisible();
  });

  test('scrolling up loads older pages without moving what is on screen, even as images load', async ({ page }) => {
    test.setTimeout(150_000);
    const img = makeSession('e2e-images', 'Pics', 36, 3);
    await installBackend(page, [img], { imageDelayMs: 400, imageStaggerMs: 12 });
    await openSession(page, img.id);
    await page.waitForTimeout(1000);

    const drifts: number[] = [];
    for (let i = 0; i < 150; i++) {
      // Scroll up 600px, then note where the first row starting on screen sits.
      const before = await scroller(page).evaluate(el => {
        el.scrollTop = Math.max(0, el.scrollTop - 600);
        const top = el.getBoundingClientRect().top;
        const row = [...el.querySelectorAll<HTMLElement>('[data-msg-index]')].find(r => r.getBoundingClientRect().top >= top);
        return row ? { idx: row.dataset.msgIndex!, off: row.getBoundingClientRect().top - top, atTop: el.scrollTop === 0 } : null;
      });
      // Older pages land and their thumbnails load (300ms each) in this window.
      await page.waitForTimeout(700);
      if (!before) continue;
      const after = await scroller(page).evaluate((el, idx) => {
        const top = el.getBoundingClientRect().top;
        const row = el.querySelector<HTMLElement>(`[data-msg-index="${idx}"]`);
        return { off: row ? row.getBoundingClientRect().top - top : null, start: !!el.querySelector('[data-testid="transcript-start"]'), scrollTop: el.scrollTop };
      }, before.idx);
      if (after.off != null) drifts.push(Math.round(after.off - before.off));
      if (after.start && after.scrollTop === 0) break;
    }
    await expect(page.getByTestId('transcript-start')).toBeVisible();
    await expect(page.getByText('Pics prompt 0', { exact: true })).toBeVisible();
    expect(drifts.length).toBeGreaterThan(5);
    expect(drifts.filter(d => Math.abs(d) > 2), `drifts: ${drifts.join(',')}`).toEqual([]);
  });

  test('a failing older page is not retried in a loop, and Retry recovers', async ({ page }) => {
    const s = makeSession('e2e-fail-older', 'Flaky', 80);
    s.failOlder = true;
    const backend = await installBackend(page, [s]);
    await openSession(page, s.id);
    await scroller(page).evaluate(el => { el.scrollTop = 0; });
    await page.waitForTimeout(3000);
    expect(olderRequests(backend, s.id).length).toBeLessThanOrEqual(2);
    const retry = page.getByRole('button', { name: /retry/i });
    await expect(retry).toBeVisible();

    s.failOlder = false;
    const turnsBefore = await page.locator('[data-turn-key]').count();
    await retry.click();
    await expect.poll(() => page.locator('[data-turn-key]').count()).toBeGreaterThan(turnsBefore);
  });

  test('clicking the open session does nothing; after a failed open it reloads', async ({ page }) => {
    const ok = makeSession('e2e-reclick', 'Steady', 30);
    const bad = makeSession('e2e-failed-open', 'Broken', 10);
    bad.failTail = 1;
    const backend = await installBackend(page, [ok, bad]);

    await openSession(page, ok.id);
    await page.waitForTimeout(800);
    // Older-page loads (the sentinel) are fine; a re-open would be a tail request.
    const reopens = () => backend.transcriptRequests.filter(r => r.startsWith(`${ok.id}?`) && !r.includes('beforeSeq=')).length;
    const count = reopens();
    const scrollTop = await scroller(page).evaluate(el => el.scrollTop);
    await page.locator(`[data-session-id="${ok.id}"]`).click();
    await page.locator(`[data-session-id="${ok.id}"]`).dblclick();
    await page.waitForTimeout(800);
    expect(reopens()).toBe(count);
    expect(await scroller(page).evaluate(el => el.scrollTop)).toBe(scrollTop);

    await openSession(page, bad.id);
    await expect(page.getByText('Broken prompt 9')).toHaveCount(0);
    await page.locator(`[data-session-id="${bad.id}"]`).click();
    await expect(page.getByText('Broken prompt 9')).toBeVisible();
  });

  test('rapid switching A→B→A→C ends on C with nothing from A or B', async ({ page }) => {
    const a = makeSession('e2e-a', 'Alpha', 20);
    const b = makeSession('e2e-b', 'Bravo', 20);
    const c = makeSession('e2e-c', 'Charlie', 20);
    a.tailDelayMs = 900;
    b.tailDelayMs = 500;
    c.tailDelayMs = 50;
    await installBackend(page, [a, b, c]);
    for (const s of [a, b, a, c]) {
      await page.locator(`[data-session-id="${s.id}"]`).click();
      await page.waitForTimeout(60);
    }
    await page.waitForTimeout(2000); // past every delayed response
    await expect(page.getByText('Charlie prompt 19')).toBeVisible();
    const text = await scroller(page).innerText();
    expect(text).not.toContain('Alpha');
    expect(text).not.toContain('Bravo');
  });

  test('switching back to an idle session paints from the cache, at the bottom', async ({ page }) => {
    const a = makeSession('e2e-cache-a', 'Cached', 40);
    const b = makeSession('e2e-cache-b', 'Other', 10);
    await installBackend(page, [a, b]);
    await openSession(page, a.id);
    await openSession(page, b.id);
    a.tailDelayMs = 2000; // the revalidation is slow; the paint must not wait for it
    await page.locator(`[data-session-id="${a.id}"]`).click();
    await page.waitForTimeout(150);
    await expect(page.getByText('Loading transcript')).toHaveCount(0);
    await expect(page.getByText('Cached prompt 39')).toBeVisible();
    expect(await distanceFromBottom(page)).toBeLessThanOrEqual(2);
  });
});
