import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

/**
 * Event-loop delay telemetry (docs/ticket-transcript-rearchive-cost.md §4).
 *
 * The ticket's leading theory for "every route takes ~2 s during a long turn" is
 * that synchronous JSON.parse of a large transcript blocks the loop. This tests
 * that theory independently of the archiver: if p99/max delay spikes during a
 * turn and is flat at idle, something synchronous is hogging the loop.
 *
 * The histogram is rotated on its own fixed window (unref'd timer) rather than
 * reset by whoever reads it, so the memory sampler and the diagnostics route can
 * both read without stealing each other's data. `last*` describes the most recent
 * COMPLETED window; `cur*` the window in progress.
 *
 * Reading the numbers:
 *  - The idle baseline is NOT zero. Each sample includes the 20 ms resolution
 *    plus OS timer granularity: ~31-33 ms idle on Windows. Compare turn vs idle
 *    on the same machine; never read an absolute ~30 ms as a stall.
 *  - A reset() discards the interval in progress, so a stall that lands in the
 *    rotation tick (before OR after the reset — verified empirically; deferring
 *    the reset doesn't help) is missing from both windows. The rotation is
 *    therefore OFFSET by half a window from the memory sampler's 60 s timer
 *    (both start at boot), so the sampler's own work is recorded normally and
 *    only the near-empty rotation tick sits in the gap. As a backstop,
 *    `maxEverMs` comes from a second histogram that is NEVER reset and so
 *    cannot drop it. It only moves on a new record, so it bounds
 *    the worst stall seen rather than dating every one; when it does jump
 *    between two samples, that minute had the stall even if `lastMaxMs` missed it.
 *
 * Pinned to globalThis so HMR can't start a second histogram/timer.
 */

const WINDOW_MS = 60_000;
/** Sampling resolution of the histogram, ms. */
const RESOLUTION_MS = 20;

interface Monitor {
  h: IntervalHistogram;
  /** Never reset: lifetime max, immune to the rotation-tick gap. */
  lifetime: IntervalHistogram;
  /** The half-window offset timeout, then the rotation interval. */
  timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>;
  last: { p50: number; p99: number; max: number; mean: number } | null;
}

const KEY = '__fury_event_loop_monitor__';
const nsToMs = (ns: number) => Math.round((ns / 1e6) * 10) / 10;

function summarize(h: IntervalHistogram) {
  // An empty histogram reports NaN/huge sentinels for min/mean; guard to 0.
  const ok = h.count > 0;
  return {
    p50: ok ? nsToMs(h.percentile(50)) : 0,
    p99: ok ? nsToMs(h.percentile(99)) : 0,
    max: ok ? nsToMs(h.max) : 0,
    mean: ok && Number.isFinite(h.mean) ? nsToMs(h.mean) : 0,
  };
}

/** Idempotent. Called by the memory sampler wiring at boot. */
export function startEventLoopMonitor(): void {
  const g = globalThis as any;
  if (g[KEY]) return;
  const h = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  h.enable();
  const lifetime = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  lifetime.enable();
  const rotate = () => {
    mon.last = summarize(h);
    h.reset();
  };
  // Half a window out of phase with the sampler (startMemorySampling starts the
  // sampler right after this), so a reset never shares a tick with its work.
  const mon: Monitor = {
    h,
    lifetime,
    last: null,
    timer: setTimeout(() => {
      rotate();
      mon.timer = setInterval(rotate, WINDOW_MS);
      mon.timer.unref?.();
    }, WINDOW_MS / 2),
  };
  mon.timer.unref?.();
  g[KEY] = mon;
}

/** Flat numeric snapshot for the sampler's `eventLoop.*` counters. Read-only. */
export function eventLoopStats(): Record<string, number> {
  const mon = (globalThis as any)[KEY] as Monitor | undefined;
  if (!mon) return { running: 0 };
  const cur = summarize(mon.h);
  const out: Record<string, number> = {
    running: 1,
    curP99Ms: cur.p99,
    curMaxMs: cur.max,
    maxEverMs: mon.lifetime.count > 0 ? nsToMs(mon.lifetime.max) : 0,
  };
  if (mon.last) {
    out.lastP50Ms = mon.last.p50;
    out.lastP99Ms = mon.last.p99;
    out.lastMaxMs = mon.last.max;
    out.lastMeanMs = mon.last.mean;
  }
  return out;
}
