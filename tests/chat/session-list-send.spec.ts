/**
 * Session list on send: the session moves to the top of the sidebar at once
 * and the list scrolls up to it, so a session restarted from a page or two
 * down stays in view. Rows are keyed by session, so the moved row keeps its
 * own DOM element.
 *
 * Deterministic: history, transcript and the send itself are served by
 * page.route — no real turn runs, nothing touches real sessions.
 *
 * Run: npm run test:e2e -- tests/chat/session-list-send.spec.ts
 */
import { test, expect, type Route } from '@playwright/test';

test.use({ headless: true, viewport: { width: 1400, height: 900 } });

const PROJECT = '/fury-e2e/session-list-project';
const N = 60;
const id = (i: number) => `e2e-list-${String(i).padStart(3, '0')}`;

// In every session-list view (docs/ticket-session-list-toolbar.md §8.8): all
// sessions share one project, so in the grouped view the session moves to the
// top of the (first, only) group.
for (const view of ['cards', 'compact', 'grouped'] as const) test(`sending moves the session to the top and scrolls the list up to it (${view})`, async ({ page }) => {
  const now = Date.now();
  const json = (route: Route, body: unknown) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  let sent = 0;

  // In-memory UI state: the view under test, and no writes to the real file.
  await page.route('**/api/ui-state', route => json(route,
    route.request().method() === 'POST' ? { success: true } : { state: { sessionListView: view } }));

  await page.route('**/api/history**', route => json(route, {
    entries: Array.from({ length: N }, (_, i) => ({
      display: `List session ${i}`, timestamp: now - i * 60_000, project: PROJECT,
      sessionId: id(i), cursorId: id(i), messageCount: 2, pastedContents: {},
    })),
    hasMore: false, total: N, nextCursor: null,
  }));
  await page.route('**/api/live-sessions**', route => json(route, { liveSessionIds: [] }));
  await page.route('**/api/stream-buffer**', route => json(route, { hasBuffer: false, isActive: false, isProcessing: false }));
  await page.route('**/api/health?**', route => json(route, { isProcessing: false, backgroundActive: false }));
  await page.route('**/api/transcript?**', route => {
    const sid = new URL(route.request().url()).searchParams.get('sessionId')!;
    return json(route, {
      messages: [
        { role: 'user', content: `hello from ${sid}`, timestamp: new Date(now - 120_000).toISOString(), uuid: `${sid}-u0`, seq: 0 },
        { role: 'assistant', content: 'hi', timestamp: new Date(now - 110_000).toISOString(), seq: 1 },
      ],
      startSeq: 0, total: 2, hasMore: false, firstTurnOrdinal: 0, stableSeq: 0, gen: `gen-${sid}`,
      numCompactions: 0, pendingAskUserQuestion: null, currentModel: null,
    });
  });
  // The send: accepted, nothing runs.
  await page.route(/\/api\/claude(\?|$)/, route => {
    if (route.request().method() !== 'POST') return route.continue();
    sent++;
    return json(route, { ok: true });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (view === 'grouped') {
    // Groups start collapsed: open the (only) project's group.
    await page.getByTestId('session-group').first().getByRole('button').first().click();
  }
  const target = page.locator(`[data-session-id="${id(40)}"]`);
  await target.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await target.click();
  await expect(page.getByText(`hello from ${id(40)}`)).toBeVisible({ timeout: 15_000 });

  const list = target.locator('xpath=ancestor::div[contains(@class,"overflow-y-auto")][1]');
  const scrolledDown = await list.evaluate(el => el.scrollTop);
  expect(scrolledDown, 'the session sits a few pages down').toBeGreaterThan(500);
  const rowBefore = await target.elementHandle();
  // Chrome's native scroll anchoring can follow the moved row up on its own,
  // depending on which row it picked as the anchor; Safari has none. Turn it
  // off so this checks the app's own scroll, not the browser's luck.
  await list.evaluate(el => { el.style.overflowAnchor = 'none'; });

  const editor = page.locator('[contenteditable="true"]').last();
  await editor.click();
  await editor.pressSequentially('restart this one');
  await page.getByTestId('send-button').click();
  await expect.poll(() => sent).toBe(1);

  const firstRow = page.locator('[data-session-id]').first();
  await expect(firstRow, 'the session moved to the top').toHaveAttribute('data-session-id', id(40));
  await expect.poll(() => list.evaluate(el => el.scrollTop), { message: 'the list scrolled to the top' }).toBe(0);
  await expect(firstRow).toBeInViewport();
  expect(await rowBefore!.evaluate((el, sid) => el.isConnected && (el as HTMLElement).dataset.sessionId === sid, id(40)),
    'the moved row kept its own DOM element (keyed by session)').toBe(true);
  // Its old neighbours just closed the gap.
  await expect(page.locator('[data-session-id]').nth(41)).toHaveAttribute('data-session-id', id(41));
});
