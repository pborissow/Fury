/**
 * Archive-pass telemetry (docs/ticket-transcript-rearchive-cost.md §4).
 *
 * Counts what transcript archive passes cost — reactive watch, history-updated,
 * /api/transcript, the boot scan, delete and backfill — and, since §6,
 * whether each pass was a cheap skip, an incremental append or a full rewrite
 * (with the full rewrite's reason), plus the shadow/verify comparison results.
 *
 * Shape, chosen to fit the memory sampler (lib/memorySampler.ts):
 *  - Counters are CUMULATIVE since process start. The sampler appends one sample
 *    a minute and summarizeGrowth() reports counter deltas, so per-hour rates fall
 *    out of the existing tooling with no reset logic.
 *  - Durations are reported over a rolling window of recent passes (by time), so
 *    reading the stats has NO side effects — the diagnostics route and the
 *    sampler can both read without stealing each other's window.
 *  - Everything is bounded: a fixed-size duration ring, and per-session in-flight
 *    entries that are deleted when they drop back to zero.
 *
 * Pinned to globalThis so an HMR re-evaluation doesn't reset the counters
 * mid-investigation.
 */

export type ArchiveOutcome =
  /** Content hash matched the archive; nothing parsed or written. */
  | 'skipped'
  /** Parsed and rewritten into SQLite (a full rewrite). */
  | 'rewritten'
  /** Only the appended bytes were parsed and written (§6.4). */
  | 'incremental'
  /** invalidateArchive(): the archive token was cleared (rewind, backfill). */
  | 'invalidated'
  /** Only the subagent sidecar usage rows were refreshed (§6.7). */
  | 'refreshed'
  /** No file / empty file / no messages — nothing to archive. */
  | 'empty'
  /** The shrink guard refused a destructive overwrite. */
  | 'refused'
  /** Threw. */
  | 'failed';

/** Rolling window the duration percentiles are computed over. */
const DURATION_WINDOW_MS = 60_000;
/** Hard cap on retained durations, whatever the pass rate. */
const DURATION_RING = 512;

interface State {
  counters: {
    passes: Record<ArchiveOutcome, number>;
    /** Passes that were a retry of a failed one. */
    retried: number;
    /** Archive requests folded into an already-queued pass instead of running. */
    coalesced: number;
    /** Requests by trigger (watch / history / delete / backfill / route / boot). */
    requests: Record<string, number>;
    /** Full rewrites by reason (noState, invalidToken, shrank, headHash, …). */
    fullRewrite: Record<string, number>;
    /** Shadow mode: incremental results compared against the full rewrite. */
    shadowCompared: number;
    shadowMismatch: number;
    /** Verify mode: database compared against an in-memory full parse. */
    verifyCompared: number;
    verifyMismatch: number;
    /** Bytes newly archived by incremental passes. */
    bytesAppended: number;
    /** Bytes read off disk (or handed in) and hashed by archive passes. */
    bytesRead: number;
    /** Bytes that went through a full parse (hash mismatch). */
    bytesParsed: number;
    /** Rows deleted-and-reinserted (messages + raw_jsonl + usage_events). */
    rowsWritten: number;
    /** UNIQUE-constraint failures, by table, while rewriting. */
    uniqueFailures: Record<string, number>;
    /** Highest number of passes ever simultaneously in flight for ONE session. */
    maxConcurrentPerSession: number;
  };
  durations: { t: number; ms: number }[];
  inFlight: Map<string, number>;
}

const KEY = '__fury_archive_stats__';
const state: State =
  (globalThis as any)[KEY] ??
  ((globalThis as any)[KEY] = {
    counters: {
      passes: { skipped: 0, rewritten: 0, incremental: 0, invalidated: 0, refreshed: 0, empty: 0, refused: 0, failed: 0 },
      retried: 0,
      coalesced: 0,
      fullRewrite: {},
      shadowCompared: 0,
      shadowMismatch: 0,
      verifyCompared: 0,
      verifyMismatch: 0,
      bytesAppended: 0,
      requests: {},
      bytesRead: 0,
      bytesParsed: 0,
      rowsWritten: 0,
      uniqueFailures: {},
      maxConcurrentPerSession: 0,
    },
    durations: [],
    inFlight: new Map(),
  } satisfies State);

/**
 * Mark a pass for `sessionId` as started. Returns the matching `end` callback,
 * which records the outcome and duration. Tracks per-session concurrency so an
 * overlap (the thing the ticket suspects) shows up as maxConcurrentPerSession > 1.
 */
export function beginArchivePass(sessionId: string): (outcome: ArchiveOutcome) => number {
  const start = performance.now();
  const n = (state.inFlight.get(sessionId) ?? 0) + 1;
  state.inFlight.set(sessionId, n);
  if (n > state.counters.maxConcurrentPerSession) state.counters.maxConcurrentPerSession = n;

  let ended = false;
  return (outcome) => {
    const ms = performance.now() - start;
    if (ended) return ms;
    ended = true;
    const left = (state.inFlight.get(sessionId) ?? 1) - 1;
    if (left <= 0) state.inFlight.delete(sessionId);
    else state.inFlight.set(sessionId, left);

    state.counters.passes[outcome] = (state.counters.passes[outcome] ?? 0) + 1;
    state.durations.push({ t: Date.now(), ms });
    if (state.durations.length > DURATION_RING) {
      state.durations.splice(0, state.durations.length - DURATION_RING);
    }
    return ms;
  };
}

export function recordArchiveRequest(trigger: string): void {
  state.counters.requests[trigger] = (state.counters.requests[trigger] ?? 0) + 1;
}

export function recordArchiveCoalesced(): void {
  state.counters.coalesced++;
}

// `?? …` throughout: the state object is pinned to globalThis, so after an HMR
// reload it can predate these fields.

/** A full rewrite happened, and why (§6.11). */
export function recordFullRewrite(reason: string): void {
  const c = state.counters;
  c.fullRewrite = c.fullRewrite ?? {};
  c.fullRewrite[reason] = (c.fullRewrite[reason] ?? 0) + 1;
}

export function recordShadowComparison(mismatch: boolean): void {
  const c = state.counters;
  c.shadowCompared = (c.shadowCompared ?? 0) + 1;
  if (mismatch) c.shadowMismatch = (c.shadowMismatch ?? 0) + 1;
}

export function recordVerifyComparison(mismatch: boolean): void {
  const c = state.counters;
  c.verifyCompared = (c.verifyCompared ?? 0) + 1;
  if (mismatch) c.verifyMismatch = (c.verifyMismatch ?? 0) + 1;
}

export function recordBytesAppended(bytes: number): void {
  state.counters.bytesAppended = (state.counters.bytesAppended ?? 0) + bytes;
}

export function recordArchiveRetry(): void {
  state.counters.retried++;
}

export function recordArchiveBytes(read: number, parsed: number): void {
  state.counters.bytesRead += read;
  state.counters.bytesParsed += parsed;
}

export function recordArchiveRows(rows: number): void {
  state.counters.rowsWritten += rows;
}

/**
 * Count a UNIQUE-constraint failure if `err` is one. libSQL/SQLite reports it as
 * "UNIQUE constraint failed: <table>.<col>, ..."; the table is pulled out so
 * messages / raw_jsonl / usage_events can be told apart.
 */
export function recordIfUniqueFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = /UNIQUE constraint failed:\s*([A-Za-z_][\w]*)\./.exec(msg);
  if (!m && !/UNIQUE constraint failed/.test(msg)) return false;
  const table = m?.[1] ?? 'unknown';
  state.counters.uniqueFailures[table] = (state.counters.uniqueFailures[table] ?? 0) + 1;
  return true;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Flat numeric snapshot for the memory sampler's `archive.*` counters.
 * Read-only: safe to call from both the sampler and the diagnostics route.
 */
export function archiveStats(now = Date.now()): Record<string, number> {
  const c = state.counters;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(c.passes)) out[`passes.${k}`] = v;
  out.retried = c.retried;
  out.coalesced = c.coalesced;
  for (const [k, v] of Object.entries(c.fullRewrite ?? {})) out[`fullRewrite.${k}`] = v;
  out['shadow.compared'] = c.shadowCompared ?? 0;
  out['shadow.mismatch'] = c.shadowMismatch ?? 0;
  out['verify.compared'] = c.verifyCompared ?? 0;
  out['verify.mismatch'] = c.verifyMismatch ?? 0;
  out.mbAppended = round1((c.bytesAppended ?? 0) / 1024 / 1024);
  out.bytesAppended = c.bytesAppended ?? 0;
  for (const [k, v] of Object.entries(c.requests)) out[`requests.${k}`] = v;
  out.mbRead = round1(c.bytesRead / 1024 / 1024);
  out.bytesRead = c.bytesRead;
  out.mbParsed = round1(c.bytesParsed / 1024 / 1024);
  out.bytesParsed = c.bytesParsed;
  out.rowsWritten = c.rowsWritten;
  let unique = 0;
  for (const [k, v] of Object.entries(c.uniqueFailures)) { out[`uniqueFailures.${k}`] = v; unique += v; }
  out.uniqueFailures = unique;
  out.maxConcurrentPerSession = c.maxConcurrentPerSession;
  let inFlight = 0;
  for (const v of state.inFlight.values()) inFlight += v;
  out.inFlight = inFlight;

  const recent = state.durations.filter(d => now - d.t <= DURATION_WINDOW_MS).map(d => d.ms).sort((a, b) => a - b);
  out.recentPasses = recent.length;
  out.durationP50Ms = round1(percentile(recent, 50));
  out.durationMaxMs = round1(recent.length ? recent[recent.length - 1] : 0);
  return out;
}

/** Test-only: zero everything. */
export function __resetArchiveStats(): void {
  const c = state.counters;
  for (const k of Object.keys(c.passes) as ArchiveOutcome[]) c.passes[k] = 0;
  c.retried = 0;
  c.coalesced = 0;
  c.fullRewrite = {};
  c.shadowCompared = 0;
  c.shadowMismatch = 0;
  c.verifyCompared = 0;
  c.verifyMismatch = 0;
  c.bytesAppended = 0;
  c.requests = {};
  c.bytesRead = 0;
  c.bytesParsed = 0;
  c.rowsWritten = 0;
  c.uniqueFailures = {};
  c.maxConcurrentPerSession = 0;
  state.durations.length = 0;
  state.inFlight.clear();
}
