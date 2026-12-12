/**
 * Session list toolbar: filter + Cards / Compact / By project views
 * (docs/ticket-session-list-toolbar.md §8).
 *
 * Deterministic: the session list (paged by cursor, like the real API),
 * transcripts, search results and UI state are served by page.route, so
 * nothing touches real sessions and the persisted view/collapse state lives in
 * memory (a real POST would overwrite your own UI state).
 *
 * Run: npm run test:e2e -- tests/chat/session-list-toolbar.spec.ts
 */
import { test, expect, type Page, type Route } from '@playwright/test';

test.use({ headless: true, viewport: { width: 1400, height: 900 } });

const DAY = 24 * 60 * 60 * 1000;
const PAGE = 25;

interface Entry {
  display: string; timestamp: number; project: string; sessionId: string; cursorId: string;
  messageCount: number; pastedContents: object; metadata?: { label?: string };
  /** What the server reports: the project's identity, links resolved. */
  projectKey: string;
}

/** A second spelling of the WebApp path (a junction/symlink to it). */
const LINKED_WEBAPP = 'D:\\link\\EMR\\WebApp';

/**
 * 70 sessions, newest first: Fury and WebApp sessions in the last day, two
 * `javaxt-core-test` projects on different drives, an old project (60 days)
 * and "Needle Deep Session" past the first page. Two WebApp sessions use the
 * linked spelling of its path: the server gives them the same projectKey, so
 * they're one project.
 */
function makeList(now: number): Entry[] {
  const out: Entry[] = [];
  const keyOf = (project: string) =>
    (project === LINKED_WEBAPP ? 'C:\\work\\EMR\\WebApp' : project).replace(/[\\/]+/g, '/').toLowerCase();
  const add = (project: string, ago: number, label: string, display = `prompt for ${label}`) => {
    const id = `tb-${String(out.length).padStart(3, '0')}`;
    out.push({
      display, timestamp: now - ago, project, projectKey: keyOf(project),
      sessionId: id, cursorId: id, messageCount: 4, pastedContents: {},
      ...(label ? { metadata: { label } } : {}),
    });
  };
  for (let i = 0; i < 20; i++) add('U:\\dev\\Fury', i * 60_000, `Fury Topic ${i}`);
  for (let i = 0; i < 20; i++) {
    add(i === 3 || i === 7 ? LINKED_WEBAPP : 'C:\\work\\EMR\\WebApp', DAY / 2 + i * 60_000, `WebApp Task ${i}`);
  }
  for (let i = 0; i < 5; i++) add('C:\\src\\javaxt-core-test', DAY + i * 60_000, `Core C ${i}`);
  for (let i = 0; i < 5; i++) add('U:\\src\\javaxt-core-test', 2 * DAY + i * 60_000, `Core U ${i}`);
  add('U:\\dev\\Deep', 3 * DAY, 'Needle Deep Session');
  for (let i = 0; i < 19; i++) add('/old/Archive', 60 * DAY + i * 60_000, `Old Thing ${i}`);
  out.sort((a, b) => b.timestamp - a.timestamp);
  return out;
}

interface Backend {
  list: Entry[];
  uiState: Record<string, unknown>;
  historyLimits: number[];
}

async function install(page: Page, opts: { uiState?: Record<string, unknown> } = {}): Promise<Backend> {
  const now = Date.now();
  const b: Backend = { list: makeList(now), uiState: { ...(opts.uiState ?? {}) }, historyLimits: [] };
  const json = (route: Route, body: unknown) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

  await page.route('**/api/ui-state', async route => {
    if (route.request().method() === 'POST') {
      Object.assign(b.uiState, route.request().postDataJSON());
      return json(route, { success: true });
    }
    return json(route, { state: Object.keys(b.uiState).length ? b.uiState : null });
  });
  await page.route('**/api/history**', route => {
    const q = new URL(route.request().url()).searchParams;
    const limit = Number(q.get('limit') ?? PAGE);
    b.historyLimits.push(limit);
    const cursor = q.get('cursor');
    const start = cursor ? b.list.findIndex(e => `${e.timestamp}:${e.cursorId}` === cursor) + 1 : 0;
    const entries = b.list.slice(start, start + limit);
    const last = entries[entries.length - 1];
    return json(route, {
      entries, total: b.list.length, hasMore: start + entries.length < b.list.length,
      nextCursor: last ? `${last.timestamp}:${last.cursorId}` : null,
    });
  });
  await page.route('**/api/live-sessions**', route => json(route, { liveSessionIds: [] }));
  await page.route('**/api/stream-buffer**', route => json(route, { hasBuffer: false, isActive: false, isProcessing: false }));
  await page.route('**/api/health?**', route => json(route, { isProcessing: false, backgroundActive: false }));
  await page.route('**/api/transcript?**', route => {
    const sid = new URL(route.request().url()).searchParams.get('sessionId')!;
    return json(route, {
      messages: [{ role: 'user', content: `transcript of ${sid}`, timestamp: new Date(now - 1000).toISOString(), uuid: `${sid}-u`, seq: 0 }],
      startSeq: 0, total: 1, hasMore: false, firstTurnOrdinal: 0, stableSeq: 0, gen: `g-${sid}`,
      numCompactions: 0, pendingAskUserQuestion: null, currentModel: null,
    });
  });
  return b;
}

async function load(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-session-id], [data-testid="session-group"]').first()).toBeVisible({ timeout: 30_000 });
}

const input = (page: Page) => page.getByTestId('session-filter-input');
const count = (page: Page) => page.getByTestId('session-filter-count');
const rowsShown = (page: Page) => page.getByTestId('session-list').locator('[data-session-id]');
const radio = (page: Page, name: string) => page.getByRole('radio', { name });
const byLabel = (page: Page, label: string) => page.getByTestId('session-list').locator('[data-session-id]', { hasText: label });

test.describe('session list toolbar', () => {
  test('shapes, focus, count and Esc (①→②→③→⑤→⑥)', async ({ page }) => {
    await install(page);
    await load(page);
    // ① at rest
    await expect(page.getByTestId('session-search-button')).toBeVisible();
    const restHeight = (await page.getByTestId('session-list-toolbar').boundingBox())!.height;
    await expect(page.getByRole('radiogroup', { name: 'Session list view' })).toBeVisible();
    await expect(radio(page, 'Cards')).toHaveAttribute('aria-checked', 'true');
    // ② open: focused, toggles folded into the view button
    await page.getByTestId('session-search-button').click();
    await expect(input(page)).toBeFocused();
    await expect(page.getByRole('radiogroup', { name: 'Session list view' })).toHaveCount(0);
    await expect(page.getByTestId('session-view-button')).toBeVisible();
    expect((await page.getByTestId('session-list-toolbar').boundingBox())!.height, 'same height in both shapes').toBe(restHeight);
    // ③ typing: live filter + count
    await input(page).pressSequentially('fury');
    await expect(count(page)).toHaveText('20/70');
    await expect(rowsShown(page)).toHaveCount(20);
    await expect(page.getByTestId('session-list').locator('mark').first()).toHaveText(/fury/i);
    // × hides the search (and drops the filter)
    await page.getByTestId('session-search-close').click();
    await expect(input(page)).toHaveCount(0);
    await expect(rowsShown(page)).toHaveCount(70);
    await expect(radio(page, 'Cards')).toHaveAttribute('aria-checked', 'true');
    // It's there with an empty box too.
    await page.getByTestId('session-search-button').click();
    await expect(page.getByTestId('session-search-close')).toBeVisible();
    // ⑤ blur with a query: stays expanded
    await input(page).pressSequentially('webapp task 1');
    await page.getByRole('heading', { name: 'Sessions' }).click();
    await expect(input(page)).toBeVisible();
    await expect(input(page)).toHaveValue('webapp task 1');
    // ⑥ first Esc clears, second collapses; view unchanged
    await input(page).focus();
    await page.keyboard.press('Escape');
    await expect(input(page)).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(input(page)).toHaveCount(0);
    await expect(radio(page, 'Cards')).toHaveAttribute('aria-checked', 'true');
    // Blur with an empty query collapses too.
    await page.getByTestId('session-search-button').click();
    await page.getByRole('heading', { name: 'Sessions' }).click();
    await expect(input(page)).toHaveCount(0);
  });

  test('the filter covers the whole list, not just the loaded page', async ({ page }) => {
    const b = await install(page);
    await load(page);
    await expect(rowsShown(page)).toHaveCount(PAGE);
    await expect(byLabel(page, 'Needle Deep Session')).toHaveCount(0); // not loaded yet
    await page.getByTestId('session-search-button').click();
    await input(page).pressSequentially('needle');
    await expect(byLabel(page, 'Needle Deep Session')).toHaveCount(1);
    await expect(count(page)).toHaveText('1/70');
    expect(Math.max(...b.historyLimits), 'opening search requested the full list').toBeGreaterThanOrEqual(70);
    // Enter opens the first match.
    await input(page).press('Enter');
    await expect(page.getByText(`transcript of ${b.list.find(e => e.metadata?.label === 'Needle Deep Session')!.sessionId}`)).toBeVisible();
    // No matches: empty state + Clear filter.
    await input(page).fill('zzz-nothing');
    await expect(page.getByTestId('session-filter-empty')).toContainText('No sessions match');
    await page.getByTestId('session-filter-empty').getByRole('button', { name: 'Clear filter' }).click();
    await expect(input(page)).toHaveValue('');
  });

  test('`/` opens the filter from the list, never from the composer or the Search tab', async ({ page }) => {
    await install(page);
    await load(page);
    // From the list (nothing editable focused).
    await page.getByRole('heading', { name: 'Sessions' }).click();
    await page.keyboard.press('/');
    await expect(input(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(input(page)).toHaveCount(0);
    // In the composer: a literal '/'.
    await rowsShown(page).first().click();
    const editor = page.locator('[contenteditable="true"]').last();
    await editor.click();
    await page.keyboard.press('/');
    await expect(input(page)).toHaveCount(0);
    await expect(editor).toContainText('/');
    // On the Search tab: its own `/`, not ours.
    await page.getByRole('button', { name: /^search$/i }).first().click();
    await page.locator('body').click({ position: { x: 700, y: 400 } });
    await page.keyboard.press('/');
    await page.getByRole('button', { name: /^chat$/i }).first().click();
    await expect(input(page)).toHaveCount(0);
  });

  test('views switch from the toggle and from the menu mid-filter, keep the query, and survive a reload', async ({ page }) => {
    const b = await install(page);
    await load(page);
    await radio(page, 'Compact').click();
    await expect(page.getByTestId('session-row').first()).toBeVisible();
    await expect(page.getByTestId('project-tag').first()).toBeVisible();
    await page.getByTestId('session-search-button').click();
    await input(page).pressSequentially('core');
    await expect(count(page)).toHaveText('10/70');
    // Menu: keyboard to "By project", Enter; query kept, focus back in the box.
    await page.getByTestId('session-view-button').click();
    await expect(page.getByRole('menuitemradio', { name: 'Compact' })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(input(page)).toBeFocused();
    await expect(input(page)).toHaveValue('core');
    await expect(page.getByTestId('session-group')).toHaveCount(2);
    // Esc in the menu closes only the menu.
    await page.getByTestId('session-view-button').click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(input(page)).toHaveValue('core');
    expect(b.uiState.sessionListView).toBe('grouped');
    // Reload: the view survives, the query doesn't.
    await page.reload();
    await expect(page.locator('[data-session-id], [data-testid="session-group"]').first()).toBeVisible({ timeout: 30_000 });
    await expect(radio(page, 'By project')).toHaveAttribute('aria-checked', 'true');
    await expect(input(page)).toHaveCount(0);
    expect(b.uiState).not.toHaveProperty('sessionListQuery');
  });

  test('grouped: same-name projects get separate groups with hints; collapse persists; filtering expands and hides', async ({ page }) => {
    const b = await install(page, { uiState: { sessionListView: 'grouped' } });
    await load(page);
    const groups = page.getByTestId('session-group');
    await expect(groups).toHaveCount(6); // Fury, WebApp, core (C:), core (U:), Deep, Archive
    const names = await groups.getByTestId('group-name').allTextContents();
    const hints = await groups.getByTestId('group-hint').allTextContents();
    expect(names).toEqual(['Fury', 'WebApp', 'javaxt-core-test', 'javaxt-core-test', 'Deep', 'Archive']);
    expect(hints).toEqual(['C:', 'U:']);
    // The linked spelling joined its target's group: one WebApp, no hint, both paths in the tooltip.
    const webapp = groups.filter({ has: page.getByTestId('group-name').getByText('WebApp', { exact: true }) });
    await expect(webapp.getByTestId('group-count')).toHaveText('20');
    await expect(webapp.getByTestId('group-hint')).toHaveCount(0);
    await expect(webapp.getByRole('button').first()).toHaveAttribute('title', /D:\\link\\EMR\\WebApp[\s\S]*through a link/);
    // Every group starts collapsed (none holds an open session).
    await expect(page.getByTestId('session-list').locator('[data-session-id]')).toHaveCount(0);
    for (const h of await groups.getByRole('button').all()) await expect(h).toHaveAttribute('aria-expanded', 'false');
    const archive = groups.filter({ has: page.getByTestId('group-name').getByText('Archive', { exact: true }) });
    const fury = groups.filter({ has: page.getByTestId('group-name').getByText('Fury', { exact: true }) });
    // User toggles win and persist: open both, close Fury again.
    await fury.getByRole('button').first().click();
    await archive.getByRole('button').first().click();
    await expect(fury.locator('[data-session-id]')).toHaveCount(20);
    await fury.getByRole('button').first().click();
    await expect(fury.locator('[data-session-id]')).toHaveCount(0);
    await expect(archive.locator('[data-session-id]')).toHaveCount(19);
    expect(b.uiState.sessionListCollapsed).toEqual({ 'u:/dev/fury': true, '/old/archive': false });
    await page.reload();
    await expect(page.getByTestId('session-group').first()).toBeVisible({ timeout: 30_000 });
    await expect(fury.locator('[data-session-id]')).toHaveCount(0);
    await expect(archive.locator('[data-session-id]')).toHaveCount(19);
    // Filtering: matching groups expand (even the user-collapsed Fury), others hide; counts per group.
    await page.keyboard.press('/');
    await input(page).pressSequentially('topic 1');
    await expect(groups).toHaveCount(1);
    await expect(fury.getByTestId('group-count')).toHaveText('11'); // Topic 1, 10–19
    await expect(fury.locator('[data-session-id]')).toHaveCount(11);
    // ...without overwriting the persisted override.
    await page.keyboard.press('Escape');
    await expect(fury.locator('[data-session-id]')).toHaveCount(0);
    expect(b.uiState.sessionListCollapsed).toEqual({ 'u:/dev/fury': true, '/old/archive': false });
  });

  for (const view of ['compact', 'grouped'] as const) {
    test(`${view} rows: click opens, hover actions, context menu, selected highlight`, async ({ page }) => {
      const b = await install(page, { uiState: { sessionListView: view } });
      await load(page);
      const target = b.list.find(e => e.metadata?.label === 'WebApp Task 3')!;
      if (view === 'grouped') {
        // Groups start collapsed: open WebApp first.
        await page.getByTestId('session-group').filter({ has: page.getByTestId('group-name').getByText('WebApp', { exact: true }) })
          .getByRole('button').first().click();
      }
      const row = page.locator(`[data-session-id="${target.sessionId}"]`);
      await row.click();
      await expect(page.getByText(`transcript of ${target.sessionId}`)).toBeVisible();
      await expect(row).toHaveClass(/border-primary/);
      // Another row: the highlight follows.
      const other = b.list.find(e => e.metadata?.label === 'WebApp Task 4')!;
      await page.locator(`[data-session-id="${other.sessionId}"]`).click();
      await expect(page.locator(`[data-session-id="${other.sessionId}"]`)).toHaveClass(/border-primary/);
      await expect(row).not.toHaveClass(/border-primary/);
      // Hover actions replace the age.
      await row.hover();
      await row.getByTitle('Edit label').click();
      await expect(page.getByRole('dialog').filter({ hasText: 'Session Label' })).toBeVisible();
      // (Fury's dialogs ignore Escape by design — Cancel closes.)
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      // Context menu.
      await row.click({ button: 'right' });
      await expect(page.getByText('Archive Session')).toBeVisible();
    });
  }

  test('the context menu adds a label to an unlabeled session and edits an existing one', async ({ page }) => {
    const b = await install(page);
    const unlabeled = b.list[1];
    delete unlabeled.metadata; // shows its first prompt
    const saved: { sessionId: string; metadata: { label: string | null } }[] = [];
    await page.route('**/api/session', route => {
      if (route.request().method() !== 'PUT') return route.continue();
      saved.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true}' });
    });
    await load(page);
    const dialog = page.getByRole('dialog').filter({ hasText: 'Session Label' });

    // Unlabeled: "Add Label", empty box; saving shows the label at once.
    const row = page.locator(`[data-session-id="${unlabeled.sessionId}"]`);
    await row.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Edit Label', exact: true })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Add Label', exact: true }).click();
    await expect(dialog.locator('textarea')).toHaveValue('');
    await dialog.locator('textarea').fill('Brand New Label');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(row).toContainText('Brand New Label');
    expect(saved).toEqual([{ sessionId: unlabeled.sessionId, metadata: { label: 'Brand New Label' } }]);

    // Labelled: "Edit Label", pre-filled; the menu closes once chosen.
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Edit Label', exact: true }).click();
    await expect(page.getByRole('menu', { name: 'Session actions' })).toHaveCount(0);
    await expect(dialog.locator('textarea')).toHaveValue('Brand New Label');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  });

  for (const view of ['cards', 'grouped'] as const) {
    test(`deep-link reveal clears a filter that hides the target (${view})`, async ({ page }) => {
      const b = await install(page, { uiState: { sessionListView: view } });
      const target = b.list.find(e => e.metadata?.label === 'Old Thing 7')!;
      await page.route('**/api/search?**', route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({
          results: [{
            sessionId: target.sessionId, project: target.project, display: 'Old Thing 7', status: 'active',
            messageCount: 4, updatedAt: target.timestamp, titleMatch: true, hitCount: 1,
            hits: [{ role: 'user', turnIndex: 0, timestamp: new Date(target.timestamp).toISOString(), snippet: 'old thing', rank: 1 }],
          }],
          totalHits: 1, tookMs: 1,
        }),
      }));
      await load(page);
      await page.getByTestId('session-search-button').click();
      await input(page).pressSequentially('fury'); // hides the target
      await page.getByRole('button', { name: /^search$/i }).first().click();
      await page.getByPlaceholder(/Search sessions and messages/).fill('old thing');
      await page.getByTestId('search-hit').first().click();
      const row = page.locator(`[data-session-id="${target.sessionId}"]`);
      await expect(row).toBeInViewport({ timeout: 10_000 });
      await expect(input(page)).toHaveCount(0); // filter cleared, search collapsed
      if (view === 'grouped') expect(b.uiState.sessionListCollapsed ?? {}).toEqual({}); // opened, not persisted
    });
  }
});
