/**
 * LIVE drive: transcript pagination under real in-flight turns
 * (docs/ticket-chat-transcript-pagination.md §8, Playwright scenarios 4–8).
 *
 * Seeds a real multi-page session (several long turns on TEST_MODEL), then
 * drives turns through the UI and checks the in-flight invariants of §5 on a
 * paged transcript:
 *
 *   4. in flight, pinned: dots, the view stays on the bottom, no partial
 *      bubbles, the answer appears once, the intermediary chip matches a reload;
 *   5. in flight, scrolled up two pages: the view doesn't move, the
 *      "New messages" pill appears, the answer lands once, the older pages
 *      stay loaded, the pill scrolls to the bottom;
 *   6. switch away mid-turn and back: no partial bubbles, dots and the prompt
 *      restored, the answer lands once;
 *   7. open mid logical task (background task): the prompt echo and the dots on
 *      first paint, the "+N" chip equals a full-load count, a clean reveal;
 *   8. rewind from an older page: the right turn is cut, the editor is
 *      pre-filled, the transcript reloads at the bottom.
 *
 * COST/TIME: ~12 short turns on TEST_MODEL (Haiku by default), 6–10 minutes.
 * Runs in scratch projects outside the repo (../fury-e2e-paging*), wiped per
 * run; every session is deleted in afterAll.
 *
 * Run: npm run test:e2e -- tests/live-sessions/transcript-paging-live.spec.ts --reporter=line
 */
import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'crypto';
import { rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  BASE_URL, cleanupSession, driveTurn, reapPidFiles, resetProjectDir, seedTurns, sleep, waitForIdle,
} from './drive-helpers';
import {
  anchorRow, claudeBubblesAfter, composerEditor, dots, openSession, pill, rowOffset, scrollState,
  scrollToStart, scrollUp, scroller, sendFromComposer, traceTranscript, isolateUiState,
} from './chat-ui';
import { envelopeHiddenMessages } from '../../lib/transcriptStrip';

test.use({ headless: true, viewport: { width: 1400, height: 900 } });
test.describe.configure({ mode: 'serial' });

const PROJECT = join(__dirname, '..', '..', '..', 'fury-e2e-paging');
const ENV_PROJECT = join(__dirname, '..', '..', '..', 'fury-e2e-paging-env');

const MAIN = randomUUID();   // the long, multi-page session
const OTHER = randomUUID();  // somewhere to switch to
const ENV = randomUUID();    // the background-task (envelope) session

const TOPICS = ['rivers', 'birds', 'cheeses', 'mountains', 'tools', 'trees'];
const seedPrompt = (n: number) =>
  `Seed turn ${n}: reply with exactly 40 short numbered lines (1. to 40.), each naming a different ${TOPICS[n]}. No intro, no outro.`;

/** Wait for an in-flight turn shown in the UI to finish (composer back, dots gone). */
async function waitForTurnInUi(page: Page, sessionId: string, onTick?: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < 180_000) {
    if (onTick) await onTick();
    const done = await page.getByTestId('send-button').isVisible().catch(() => false)
      && !(await dots(page).isVisible().catch(() => false));
    if (done) break;
    await sleep(400);
  }
  await waitForIdle(sessionId, { settleMs: 0 });
  await expect(dots(page)).toBeHidden({ timeout: 30_000 });
}

/** "You" rows / Claude rows containing `text`. */
const userRows = (page: Page, text: string) => scroller(page).locator('[data-anchor-key$=":u"]', { hasText: text });
const claudeRows = (page: Page, text: string) => scroller(page).locator('[data-testid="claude-turn"]', { hasText: text });

/** The "+N intermediary" chip text on the last Claude bubble ('' if none). */
const lastChip = (page: Page) => scroller(page).evaluate((el) => {
  const rows = el.querySelectorAll('[data-testid="claude-turn"]');
  const last = rows[rows.length - 1];
  const chip = last && [...last.querySelectorAll('span')].find(s => /intermediary/.test(s.textContent || ''));
  return chip?.textContent?.trim() ?? '';
});

// App defaults (Cards view), whatever the user's own saved layout is.
test.beforeEach(async ({ page }) => { await isolateUiState(page); });

test.beforeAll(async () => {
  test.setTimeout(10 * 60 * 1000);
  reapPidFiles((e) => String(e.cwd || '').replace(/\\/g, '/').includes('/fury-e2e-paging'));
  await resetProjectDir(PROJECT);
  await resetProjectDir(ENV_PROJECT);
  console.log(`[E2E] main=${MAIN} other=${OTHER} env=${ENV}`);
  await seedTurns(OTHER, PROJECT, ['Reply with the single word HELLO.']);
  await seedTurns(MAIN, PROJECT, TOPICS.map((_, n) => seedPrompt(n)));
});

test.afterAll(async () => {
  for (const [id, project] of [[MAIN, PROJECT], [OTHER, PROJECT], [ENV, ENV_PROJECT]] as const) {
    await cleanupSession(id, project);
  }
  // The scratch working dirs too (recreated empty by the next run's beforeAll).
  for (const dir of [PROJECT, ENV_PROJECT]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* a lingering handle: the next run wipes it */ }
  }
});

test('the seeded session opens paged, at the bottom', async ({ page }) => {
  await page.goto('/');
  await openSession(page, MAIN);
  await sleep(1500);
  const s = await scrollState(page);
  console.log('[E2E] open', JSON.stringify(s));
  expect(s.distance).toBeLessThanOrEqual(2);
  expect(s.hasMore, 'the session is longer than one page').toBe(true);
  expect(s.minSeq).toBeGreaterThan(0);
});

test('§8.4 in flight, pinned: follows the bottom, no partial bubbles, answer once, chip matches a reload', async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  await page.goto('/');
  await openSession(page, MAIN);
  const base = await scrollState(page);

  await sendFromComposer(page, 'Scenario four. First use the Bash tool to run `node -e "console.log(6*7)"`. Then reply with exactly 30 numbered lines counting from 1, and end with the line P4-END.');
  await expect(dots(page), 'dots appear').toBeVisible({ timeout: 30_000 });

  let maxPartials = 0;
  let maxDistance = 0;
  await waitForTurnInUi(page, MAIN, async () => {
    if (!(await dots(page).isVisible().catch(() => false))) return;
    maxPartials = Math.max(maxPartials, await claudeBubblesAfter(page, base.maxSeq));
    maxDistance = Math.max(maxDistance, (await scrollState(page)).distance);
  });
  console.log(`[E2E] §8.4 maxPartials=${maxPartials} maxDistance=${maxDistance}`);
  expect(maxPartials, 'no in-flight partial rendered as a bubble').toBe(0);
  expect(maxDistance, 'the view stayed pinned to the bottom while in flight').toBeLessThanOrEqual(80);

  await expect(claudeRows(page, 'P4-END'), 'the answer appears exactly once').toHaveCount(1, { timeout: 30_000 });
  await expect(userRows(page, 'Scenario four'), 'the prompt appears exactly once').toHaveCount(1);
  const chip = await lastChip(page);

  await page.reload();
  await openSession(page, MAIN);
  await expect(claudeRows(page, 'P4-END')).toHaveCount(1);
  expect(await lastChip(page), 'the intermediary chip matches a full reload').toBe(chip);
});

test('§8.5 in flight, scrolled up: the view holds, the pill appears, pages stay loaded', async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  const trace = traceTranscript(page);
  page.on('close', () => console.log('[E2E] §8.5 transcript trace:\n  ' + trace.join('\n  ')));
  await page.goto('/');
  await openSession(page, MAIN);

  await sendFromComposer(page, 'Scenario five. Use the Bash tool to run `node -e "setTimeout(()=>console.log(1),8000)"` and wait for it. Then reply with exactly 30 numbered lines counting from 1, and end with the line P5-END.');
  await expect(dots(page)).toBeVisible({ timeout: 30_000 });

  // Read back mid-turn: scroll up until two older pages have been loaded.
  const opened = await scrollState(page);
  let pagesLoaded = 0;
  let lastMin = opened.minSeq;
  for (let i = 0; i < 30 && pagesLoaded < 2; i++) {
    await scrollUp(page, opened.clientHeight / 2);
    const now = (await scrollState(page)).minSeq;
    if (now < lastMin) { pagesLoaded++; lastMin = now; }
  }
  expect(pagesLoaded, 'older pages loaded while scrolling up mid-turn').toBe(2);
  await sleep(1000); // let the last page settle
  const anchor = await anchorRow(page);
  expect(anchor, 'a row is on screen').not.toBeNull();
  const loaded = await scrollState(page);
  expect(loaded.distance, 'scrolled away from the bottom').toBeGreaterThan(80);

  let maxDrift = 0;
  let pillSeen = false;
  await waitForTurnInUi(page, MAIN, async () => {
    const off = await rowOffset(page, anchor!.key);
    if (off != null) maxDrift = Math.max(maxDrift, Math.abs(off - anchor!.offset));
    pillSeen ||= await pill(page).isVisible().catch(() => false);
  });
  await sleep(1500); // the final answer commits after the turn ends
  const off = await rowOffset(page, anchor!.key);
  if (off != null) maxDrift = Math.max(maxDrift, Math.abs(off - anchor!.offset));
  pillSeen ||= await pill(page).isVisible().catch(() => false);
  console.log(`[E2E] §8.5 maxDrift=${maxDrift} pillSeen=${pillSeen}`);

  expect(maxDrift, 'the content being read did not move').toBeLessThanOrEqual(2);
  expect(pillSeen, 'the "New messages" pill appeared').toBe(true);
  await expect(claudeRows(page, 'P5-END'), 'the answer is present exactly once').toHaveCount(1, { timeout: 30_000 });
  expect((await scrollState(page)).minSeq, 'the pages scrolled through are still loaded').toBeLessThanOrEqual(loaded.minSeq);

  await pill(page).click();
  await expect.poll(async () => (await scrollState(page)).distance, { timeout: 5000 }).toBeLessThanOrEqual(2);
  await expect(pill(page)).toBeHidden();
});

test('§8.6 switch away mid-turn and back: no partial flash, dots and prompt restored, answer lands once', async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  await page.goto('/');
  await openSession(page, MAIN);
  const base = await scrollState(page);

  await sendFromComposer(page, 'Scenario six. Use the Bash tool to run `node -e "setTimeout(()=>console.log(1),12000)"` and wait for it. Then reply with the single line P6-END.');
  await expect(dots(page)).toBeVisible({ timeout: 30_000 });
  await sleep(2500); // let the turn commit partials to the JSONL

  await openSession(page, OTHER);
  await sleep(1500);
  await page.locator(`[data-session-id="${MAIN}"]`).first().click();

  // From the first frame after the switch back: never a partial bubble.
  let maxPartials = 0;
  let dotsSeen = false;
  let promptSeen = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 4000) {
    if (await scroller(page).isVisible().catch(() => false)) {
      maxPartials = Math.max(maxPartials, await claudeBubblesAfter(page, base.maxSeq).catch(() => 0));
      dotsSeen ||= await dots(page).isVisible().catch(() => false);
      promptSeen ||= (await userRows(page, 'Scenario six').count().catch(() => 0)) > 0;
    }
    await sleep(100);
  }
  console.log(`[E2E] §8.6 after return: maxPartials=${maxPartials} dots=${dotsSeen} prompt=${promptSeen}`);
  expect(dotsSeen, 'dots restored').toBe(true);
  expect(promptSeen, 'the in-flight prompt is restored').toBe(true);

  await waitForTurnInUi(page, MAIN, async () => {
    if (await dots(page).isVisible().catch(() => false)) {
      maxPartials = Math.max(maxPartials, await claudeBubblesAfter(page, base.maxSeq));
    }
  });
  expect(maxPartials, 'no partial bubble flashed').toBe(0);
  await expect(claudeRows(page, 'P6-END'), 'the answer lands once').toHaveCount(1, { timeout: 30_000 });
  await expect(userRows(page, 'Scenario six'), 'the prompt appears once').toHaveCount(1);
});

/**
 * A background SHELL closes the envelope by design (sdkSessionManager
 * deriveLiveness: the model's output is finished, so it is revealed with the
 * dots below). An AGENTIC wait keeps it open — so this scenario dispatches
 * background subagents, the same coercion background-subagent-liveness uses.
 *
 * Probed with Haiku: told to use "the Task tool", it sometimes reaches for
 * TaskCreate (the to-do list) and nothing backgrounds; naming the Agent tool is
 * reliable. The 90s sleep keeps the background window wide enough to open the
 * session inside it (with 30s it lasted ~10s).
 */
const ENV_CLAUDE_MD = `# Orchestrator test project

You are the ORCHESTRATOR. Follow EXACTLY:
1. Call the Agent tool TWICE in one message (subagent_type "general-purpose", run_in_background: true).
   Do NOT use TaskCreate or any to-do tool. Each subagent's prompt is exactly:
   "Run the shell command \`sleep 90\`, then reply with one line: done."
2. Do NOT wait for them. Right after dispatching both, END YOUR TURN with exactly 20
   numbered lines counting from 1, followed by the line ENV-ACK.
3. When both subagents have reported back, reply with the single line ENV-FINAL.
`;

test('§8.7 open mid logical task: echo + dots on first paint, "+N" equals a full-load count', async ({ page }) => {
  test.setTimeout(9 * 60 * 1000);
  writeFileSync(join(ENV_PROJECT, 'CLAUDE.md'), ENV_CLAUDE_MD);
  const res = await driveTurn(ENV, ENV_PROJECT, 'Scenario seven. Read CLAUDE.md and follow it exactly.');
  expect(res.ok).toBe(true);

  // The envelope's middle: the submitted turn is done, the subagents still run,
  // and the server holds the envelope open.
  const t0 = Date.now();
  for (;;) {
    const lv = (await (await fetch(`${BASE_URL}/api/health?sessionId=${ENV}`)).json()).liveness ?? {};
    if (lv.phase === 'background' && typeof lv.envelopeStartedAt === 'number') break;
    if (Date.now() - t0 > 120_000) throw new Error(`never reached an open background envelope: ${JSON.stringify(lv)}`);
    await sleep(1000);
  }

  await page.goto('/');
  await openSession(page, ENV);
  await expect(dots(page), 'dots on first paint').toBeVisible({ timeout: 5000 });
  await expect(userRows(page, 'Scenario seven'), 'the prompt echo is shown').toHaveCount(1);
  await expect(claudeRows(page, 'ENV-ACK'), 'the envelope\'s committed turn is hidden from the main flow').toHaveCount(0);

  // "+N" vs the same count from a FULL (legacy, unpaged) load and the server's
  // liveness, read together (a notification turn may commit in between: poll).
  const chip = page.getByTestId('envelope-updates-chip');
  await expect(chip, 'the +N chip is shown').toBeVisible({ timeout: 15_000 });
  let last = '';
  await expect.poll(async () => {
    const shown = Number(((await chip.textContent().catch(() => '')) ?? '').replace(/\D/g, ''));
    const lv = ((await (await fetch(`${BASE_URL}/api/stream-buffer?sessionId=${ENV}`)).json()).liveness) ?? {};
    const full = await (await fetch(`${BASE_URL}/api/transcript?sessionId=${ENV}&project=${encodeURIComponent(ENV_PROJECT)}`)).json();
    const expected = typeof lv.envelopeStartedAt === 'number'
      ? envelopeHiddenMessages(full.messages, lv.envelopeStartedAt, typeof lv.startedAt === 'number' ? lv.startedAt : null).length
      : -1;
    last = `chip=${shown} fullLoad=${expected}`;
    return shown === expected;
  }, { timeout: 15_000, message: '"+N" equals the full-load count' }).toBe(true);
  console.log(`[E2E] §8.7 ${last}`);

  // The reveal: once the subagents report and the session settles, the task's
  // output is back in the main flow, once. Notification turns have no user
  // message, so everything the task wrote folds into ONE turn: its last answer
  // is the bubble and the rest sits behind the chip, which must match a reload.
  // (Haiku often keeps replying to notifications, so no specific text is asserted.)
  await waitForIdle(ENV, { timeoutMs: 300_000, settleMs: 0 });
  await expect(dots(page)).toBeHidden({ timeout: 60_000 });
  await expect(userRows(page, 'Scenario seven'), 'the prompt appears once').toHaveCount(1);
  await expect(page.locator('[data-testid="claude-turn"]'), 'the task\'s output is revealed as one turn').toHaveCount(1, { timeout: 30_000 });
  await sleep(1500);
  const chipAfter = await lastChip(page);
  expect(chipAfter, 'the revealed turn carries its intermediaries').toMatch(/intermediary/);
  await page.reload();
  await openSession(page, ENV);
  await expect(page.locator('[data-testid="claude-turn"]')).toHaveCount(1);
  expect(await lastChip(page), 'the chip matches a full reload').toBe(chipAfter);
});

test('§8.8 rewind from an older page: cuts the right turn, pre-fills the editor, reloads at the bottom', async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);
  await page.goto('/');
  await openSession(page, MAIN);
  await scrollToStart(page);

  const target = userRows(page, 'Seed turn 2');
  await expect(target).toHaveCount(1);
  await target.hover();
  await target.locator('[data-testid^="rewind-turn-"]').click();
  const dialog = page.getByRole('dialog').filter({ hasText: 'Rewind conversation?' });
  await dialog.getByRole('button', { name: 'Conversation only' }).click();

  await expect(userRows(page, 'Seed turn 2'), 'the turn is cut').toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('send-button')).toBeVisible({ timeout: 30_000 });
  await expect(composerEditor(page), 'the editor is pre-filled with the rewound prompt').toContainText('Seed turn 2');
  await expect.poll(async () => (await scrollState(page)).distance, { timeout: 5000 }).toBeLessThanOrEqual(2);

  // On disk: exactly the turns before it remain.
  const full = await (await fetch(`${BASE_URL}/api/transcript?sessionId=${MAIN}&project=${encodeURIComponent(PROJECT)}`)).json();
  const prompts = full.messages.filter((m: { role: string; askAnswer?: boolean }) => m.role === 'user' && !m.askAnswer).map((m: { content: string }) => m.content.slice(0, 12));
  console.log(`[E2E] §8.8 remaining prompts: ${JSON.stringify(prompts)}`);
  expect(prompts).toEqual(['Seed turn 0:', 'Seed turn 1:']);
});
