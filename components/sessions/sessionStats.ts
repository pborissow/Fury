import type { HistoryEntry } from '@/lib/types';

export interface SessionStats {
  contextTokens: number;
  contextWindow: number;
  /** contextTokens / contextWindow, 0 when the window is unknown. */
  fill: number;
  /** ≥ 70% full: the "act now" warning. */
  contextHigh: boolean;
  numCompactions: number;
}

/**
 * The context reading a session shows. The live overlay (the in-flight turn's
 * latest call) wins outright over the archived metadata: it's the same
 * absolute measurement, taken more recently — not an increment.
 *
 * Context = the latest call's prompt size, NOT the cumulative token count
 * (summing usage re-counts the carried context once per API call, ~150x too
 * large). The window is unknowable for sessions archived before it was
 * captured: 0 means "show the size, no fill %" — never guess a denominator.
 * The 70% breakpoint comes from 173 real sessions (median fill 28%; only 13%
 * ever exceed 70%), so the warning stays quiet by default.
 */
export function sessionStats(
  entry: HistoryEntry,
  liveContext: Record<string, { tokens: number; window: number }>,
): SessionStats {
  const live = entry.sessionId ? liveContext[entry.sessionId] : undefined;
  const contextTokens = live?.tokens ?? ((entry.metadata?.contextTokens ?? 0) as number);
  const contextWindow = (live?.window || (entry.metadata?.contextWindow ?? 0)) as number;
  const fill = contextWindow > 0 ? contextTokens / contextWindow : 0;
  return {
    contextTokens,
    contextWindow,
    fill,
    contextHigh: fill >= 0.7,
    numCompactions: (entry.metadata?.numCompactions as number) || 0,
  };
}
