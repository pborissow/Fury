/**
 * Pricing poller — keeps the Stats tab's cost estimates current by periodically
 * fetching Anthropic's published pricing page and recording what it finds.
 *
 * Design (mirrors lib/providerSwitch's durable-timer pattern):
 *   - Every attempt (ok or failed) is written to the `pricing_checks` table.
 *   - On boot, `rehydratePricingPoller()` reads the last check and schedules the
 *     next run at lastCheck + interval — so a restart never resets the cadence.
 *     If overdue (server was off longer than the interval), it runs shortly
 *     after boot.
 *   - Cadence is configurable via settings (`pricingPollIntervalDays`, default 7)
 *     and re-read on every (re)schedule.
 *   - A discovered rate change is applied FORWARD-ONLY: it's stored as a dated
 *     period in `pricing_overrides` (effective today), merged on top of the code
 *     constant. Events before today keep their old rate. The git-versioned
 *     constant remains the reviewed source of truth; a human reconciles overrides
 *     into lib/pricing.ts at leisure.
 *
 * The pricing page (https://platform.claude.com/docs/en/about-claude/pricing.md)
 * is a stable markdown table: `Model | Base Input | 5m Cache Writes | 1h Cache
 * Writes | Cache Hits & Refreshes | Output`.
 */

import type { Client } from '@libsql/client';
import { getDb } from './db';
import { settingsPersistence } from './settingsPersistence';
import { PRICING_AS_OF, setPricingOverrides, latestRate, normalizeModelId, type ModelRates, type RatePeriod } from './pricing';

const PRICING_URL = 'https://platform.claude.com/docs/en/about-claude/pricing.md';
const TZ = 'America/New_York';
const DAY_MS = 86_400_000;
const FETCH_TIMEOUT_MS = 15_000;
const MIN_DELAY_MS = 5_000; // don't run instantly at boot; let startup settle
const STATE_KEY = '__fury_pricing_poller__';

const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});
const etDay = (ms: number) => dayFmt.format(new Date(ms));

interface PollerState { timer: ReturnType<typeof setTimeout> | null }
function state(): PollerState {
  const g = globalThis as any;
  return (g[STATE_KEY] ??= { timer: null });
}

// ---- pricing-page parsing ----

/** "$5 / MTok" | "$0.50 / MTok" -> number, or null. */
function parseUsd(cell: string): number | null {
  const m = cell.replace(/,/g, '').match(/\$\s*([\d.]+)/);
  return m ? parseFloat(m[1]) : null;
}

/** "Claude Opus 4.8" / "Claude Sonnet 5 [through …](…)" -> canonical id, or null. */
function modelNameToId(name: string): string | null {
  const n = name
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // unwrap markdown links, keep text
    .replace(/\([^)]*\)/g, ' ')              // drop parentheticals
    .toLowerCase();
  const m = n.match(/claude\s+(fable|mythos|opus|sonnet|haiku)\s+(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const id = `claude-${m[1]}-${m[2].replace('.', '-')}`;
  // Legacy 3.x ids are written family-LAST in PRICING / normalizeModelId
  // ('claude-3-5-haiku', not 'claude-haiku-3-5'). Remap so a retired 3.x row on
  // the page lands on the SAME canonical key the rest of the app uses — without
  // this, now that the poller adds unknown ids, it would insert a dead duplicate
  // override under the family-first spelling. Modern ids (4.x+) are unaffected.
  const legacy: Record<string, string> = {
    // 3.x: family-last in the app's key space.
    'claude-opus-3': 'claude-3-opus',
    'claude-sonnet-3-5': 'claude-3-5-sonnet',
    'claude-haiku-3-5': 'claude-3-5-haiku',
    'claude-haiku-3': 'claude-3-haiku',
    // The ".0" generation: the page prints "Claude Opus 4" / "Claude Sonnet 4"
    // but PRICING keys them -4-0, so map onto those.
    'claude-opus-4': 'claude-opus-4-0',
    'claude-sonnet-4': 'claude-sonnet-4-0',
  };
  return legacy[id] ?? id;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
function sameRates(a: ModelRates, b: ModelRates): boolean {
  return r3(a.input) === r3(b.input) && r3(a.output) === r3(b.output) &&
    r3(a.cacheWrite5m) === r3(b.cacheWrite5m) && r3(a.cacheWrite1h) === r3(b.cacheWrite1h) &&
    r3(a.cacheRead) === r3(b.cacheRead);
}

/**
 * Parse the "Model pricing" table. Every row whose first cell is a recognized
 * Claude model name is kept (known or brand-new — see the gate in the loop). If
 * two rows map to the same id with different rates — e.g. Haiku 5.5's per-prompt-
 * size tiers, or a model's intro-vs-standard rows — that id is flagged ambiguous
 * and skipped rather than guessed.
 */
export function parsePricingMarkdown(md: string): { rates: Map<string, ModelRates>; ambiguous: string[] } {
  const collected = new Map<string, ModelRates[]>();
  let inTable = false;
  for (const line of md.split('\n')) {
    // Header detection is case-insensitive: the pricing page shifted from
    // title case ("Base Input Tokens") to sentence case ("Base input tokens")
    // in 2026-09, which silently broke the poller (parsed 0 models) until this
    // was relaxed. Match on lowercase so a future capitalization tweak can't
    // regress it again.
    const lower = line.toLowerCase();
    if (lower.includes('base input tokens') && lower.includes('output tokens')) { inTable = true; continue; }
    if (!inTable) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) break; // table ended
    if (/^\|[\s:|-]+\|$/.test(trimmed)) continue; // header separator row
    const cols = trimmed.split('|').slice(1, -1).map(c => c.trim());
    if (cols.length < 6) continue;
    const id = modelNameToId(cols[0]);
    // Accept any id the name regex produces — NOT just ids already in PRICING.
    // Gating on `id in PRICING` meant the poller could only ever re-price a
    // known model, never introduce a new one, so a freshly-released model (e.g.
    // claude-sonnet-5-5) stayed unpriced until someone hand-edited the constant.
    // modelNameToId already restricts id to claude-(fable|mythos|opus|sonnet|
    // haiku)-N[-N]; a genuinely new id flows through latestRate(id)===null below
    // and is inserted into pricing_overrides, which getPricingTable/periodsFor
    // already union with the constant.
    if (!id) continue;
    const nums = [cols[1], cols[2], cols[3], cols[4], cols[5]].map(parseUsd);
    if (nums.some(v => v == null)) continue;
    const [input, cacheWrite5m, cacheWrite1h, cacheRead, output] = nums as number[];
    (collected.get(id) ?? collected.set(id, []).get(id)!).push({ input, output, cacheWrite5m, cacheWrite1h, cacheRead });
  }
  const rates = new Map<string, ModelRates>();
  const ambiguous: string[] = [];
  for (const [id, arr] of collected) {
    if (arr.every(x => sameRates(x, arr[0]))) rates.set(id, arr[0]);
    else ambiguous.push(id);
  }
  return { rates, ambiguous };
}

// ---- override loading ----

/** Load pricing_overrides into lib/pricing (call at boot and after each poll). */
export async function loadPricingOverrides(dbArg?: Client): Promise<void> {
  const db = dbArg ?? await getDb();
  const rows = await db.execute(
    `SELECT model, effective_from, input, output, cache_write_5m, cache_write_1h, cache_read
     FROM pricing_overrides ORDER BY effective_from ASC`,
  );
  const map: Record<string, RatePeriod[]> = {};
  for (const r of rows.rows) {
    (map[r.model as string] ??= []).push({
      effectiveFrom: r.effective_from as string,
      input: Number(r.input), output: Number(r.output),
      cacheWrite5m: Number(r.cache_write_5m), cacheWrite1h: Number(r.cache_write_1h),
      cacheRead: Number(r.cache_read),
    });
  }
  setPricingOverrides(map);
}

/**
 * The date to display as "pricing as of" — the most recent confirmation that
 * the shown rates are current. That's the LATER of:
 *   (a) PRICING_AS_OF — when a human last reviewed the git constant, and
 *   (b) the last SUCCESSFUL poll against Anthropic's pricing page.
 * A successful poll reconfirms the rates even when it finds no change, so it
 * advances the date; a failed poll (or never having polled) falls back to the
 * constant. Formatted as an ET day to match PRICING_AS_OF and the Stats tab's
 * "New York time" framing. Never throws — a DB hiccup yields the constant.
 */
export async function pricingAsOfDay(dbArg?: Client): Promise<string> {
  try {
    const db = dbArg ?? await getDb();
    const row = await db.execute(
      `SELECT MAX(checked_at) AS m FROM pricing_checks WHERE status = 'ok'`,
    );
    const lastOkAt = Number(row.rows[0]?.m) || 0;
    if (!lastOkAt) return PRICING_AS_OF;
    const day = etDay(lastOkAt);
    // ISO "YYYY-MM-DD" strings compare lexicographically = chronologically.
    return day > PRICING_AS_OF ? day : PRICING_AS_OF;
  } catch {
    return PRICING_AS_OF;
  }
}

/**
 * Distinct models that appear in usage_events but have no rate (after the
 * constant + loaded overrides) — i.e. in use yet costing $0 in Stats. Returns
 * normalized ids, sorted. Call AFTER loadPricingOverrides so a just-added rate
 * is reflected. Best-effort — the caller swallows errors.
 */
async function listUnpricedModelsInUse(db: Client): Promise<string[]> {
  const rows = await db.execute('SELECT DISTINCT model FROM usage_events WHERE model IS NOT NULL');
  const unpriced = new Set<string>();
  for (const row of rows.rows) {
    const raw = String(row.model ?? '');
    if (raw && !latestRate(raw)) unpriced.add(normalizeModelId(raw)); // latestRate normalizes internally
  }
  return [...unpriced].sort();
}

// ---- the check ----

export interface CheckResult { status: 'ok' | 'failed'; models: number; changes: number; note: string }

export async function runPricingCheck(trigger: string): Promise<CheckResult> {
  const db = await getDb();
  let status: 'ok' | 'failed' = 'ok';
  let httpStatus = 0;
  let models = 0;
  let changes = 0;
  let note = '';

  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let md: string;
    try {
      const res = await fetch(PRICING_URL, { signal: ctrl.signal, headers: { 'user-agent': 'Fury/pricing-poller' } });
      httpStatus = res.status;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      md = await res.text();
    } finally {
      clearTimeout(to);
    }

    const { rates, ambiguous } = parsePricingMarkdown(md);
    models = rates.size;
    if (models === 0) throw new Error('parsed 0 known models (page format may have changed)');

    // Compare the page against the rates we ACTUALLY charge (constant + already-
    // persisted overrides), so re-load overrides into memory first. Without this,
    // a check that runs before rehydrate — or after a dev HMR reset the in-memory
    // override map — would compare against the bare constant and re-apply an
    // override that already exists, inserting a redundant dated row.
    await loadPricingOverrides(db).catch(() => { /* fall back to whatever's loaded */ });

    const today = etDay(Date.now());
    const added: string[] = [];   // no prior rate at all — a newly-tracked model
    const changed: string[] = []; // had a rate, the page differs
    for (const [id, r] of rates) {
      const cur = latestRate(id);
      if (cur && sameRates(cur, r)) continue; // unchanged
      await db.execute({
        sql: `INSERT OR IGNORE INTO pricing_overrides
                (model, effective_from, input, output, cache_write_5m, cache_write_1h, cache_read, discovered_at, source)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [id, today, r.input, r.output, r.cacheWrite5m, r.cacheWrite1h, r.cacheRead, Date.now(), 'pricing-poller'],
      });
      (cur ? changed : added).push(`${id} $${r.input}/$${r.output}`);
    }
    changes = added.length + changed.length;
    if (changes > 0) await loadPricingOverrides(db);

    // Models with usage but STILL no rate after this poll — a model absent from
    // the page, or an ambiguous (tiered) one we skip. Surfacing them keeps a
    // check from reading as "all current" while in-use models are unpriced, which
    // is exactly what masked claude-sonnet-5-5 going unpriced. Best-effort.
    const unpricedInUse = await listUnpricedModelsInUse(db).catch(() => [] as string[]);

    note = [
      added.length ? `added: ${added.join('; ')}` : '',
      changed.length ? `changed: ${changed.join('; ')}` : '',
      !added.length && !changed.length ? 'no changes' : '',
      ambiguous.length ? `ambiguous(skipped): ${ambiguous.join(',')}` : '',
      unpricedInUse.length ? `unpriced-in-use: ${unpricedInUse.join(',')}` : '',
    ].filter(Boolean).join(' · ');
  } catch (e: any) {
    status = 'failed';
    note = String(e?.message || e).slice(0, 300);
  }

  await db.execute({
    sql: `INSERT INTO pricing_checks (checked_at, status, http_status, trigger, models_seen, changes, note)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [Date.now(), status, httpStatus || null, trigger, models, changes, note || null],
  });
  const level = status === 'ok' ? 'log' : 'warn';
  console[level](`[PricingPoller] ${trigger} check: ${status}, ${models} models, ${changes} change(s). ${note}`);
  return { status, models, changes, note };
}

// ---- scheduler ----

/**
 * (Re)schedule the next check. Calibrates from the last recorded check so a
 * restart continues the existing cadence instead of resetting it. Re-reads the
 * interval from settings each time, so a settings change takes effect on the
 * next cycle (or restart).
 */
async function scheduleNext(): Promise<void> {
  const st = state();
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }

  const settings = await settingsPersistence.loadSettings();
  if (!settings.pricingPollEnabled) {
    console.log('[PricingPoller] disabled in settings — not scheduling.');
    return;
  }
  const intervalMs = Math.max(1, settings.pricingPollIntervalDays) * DAY_MS;

  const db = await getDb();
  const row = await db.execute('SELECT MAX(checked_at) AS m FROM pricing_checks');
  const lastAt = Number(row.rows[0]?.m) || 0;
  const nextAt = lastAt ? lastAt + intervalMs : Date.now(); // never checked → check now
  const overdue = nextAt <= Date.now();
  const delay = Math.max(MIN_DELAY_MS, nextAt - Date.now());

  st.timer = setTimeout(async () => {
    await runPricingCheck(overdue && lastAt ? 'scheduled-overdue' : 'scheduled').catch(e =>
      console.error('[PricingPoller] check error:', e));
    await scheduleNext().catch(e => console.error('[PricingPoller] reschedule error:', e));
  }, delay);

  console.log(
    `[PricingPoller] next check in ~${Math.round(delay / 1000)}s ` +
    `(interval ${settings.pricingPollIntervalDays}d, last check ${lastAt ? new Date(lastAt).toISOString() : 'never'})`,
  );
}

/**
 * Boot hook — load overrides, then schedule the next check calibrated from the
 * last recorded one. Idempotent (clears any existing timer). Call once after the
 * HTTP server is listening so failures don't block startup.
 */
export async function rehydratePricingPoller(): Promise<void> {
  try {
    const db = await getDb();
    await loadPricingOverrides(db);
    await scheduleNext();
  } catch (err) {
    console.error('[PricingPoller] rehydrate error:', err);
  }
}

/** Run a check now (manual trigger), then re-arm the schedule from it. */
export async function triggerPricingCheck(): Promise<CheckResult> {
  const result = await runPricingCheck('manual');
  await scheduleNext().catch(e => console.error('[PricingPoller] reschedule error:', e));
  return result;
}

/** Re-arm the schedule (e.g. after a settings change). */
export async function reschedulePricingPoller(): Promise<void> {
  await scheduleNext();
}
