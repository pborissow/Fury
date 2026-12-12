/**
 * Session-list ordering on send (the sidebar's optimistic move-to-top).
 * Pure, so the race handling is unit-testable; used by useSessionHistory.
 */
import type { HistoryEntry } from './types';

/** How long an optimistic move-to-top outranks an older server timestamp. */
export const PROMOTION_TTL_MS = 10_000;

/**
 * Put `sessionId` first with timestamp `at`: the existing entry if present
 * (label, metadata kept), else `fallback`. The same array if it's already first.
 */
export function moveToTop(list: HistoryEntry[], sessionId: string, at: number, fallback?: HistoryEntry): HistoryEntry[] {
  const i = list.findIndex(e => e.sessionId === sessionId);
  if (i === 0 && list[0].timestamp >= at) return list;
  const entry = i >= 0 ? { ...list[i], timestamp: Math.max(list[i].timestamp, at) } : fallback;
  if (!entry) return list;
  return [entry, ...list.filter((_, k) => k !== i)];
}

/**
 * A refreshed list from the server, with recent sends' moves re-applied where
 * the response predates them (the server's history.jsonl append is
 * fire-and-forget, so a refresh can race a send). Mutates `promoted`: drops
 * entries the server has caught up with, or that are older than the TTL.
 */
export function applyPromotions(incoming: HistoryEntry[], promoted: Map<string, number>, now: number): HistoryEntry[] {
  let list = incoming;
  // Oldest first, so the most recent send ends up on top.
  for (const [id, at] of [...promoted].sort((a, b) => a[1] - b[1])) {
    if (now - at > PROMOTION_TTL_MS) { promoted.delete(id); continue; }
    const server = list.find(e => e.sessionId === id);
    if (server && server.timestamp >= at) { promoted.delete(id); continue; }
    list = moveToTop(list, id, at);
  }
  return list;
}
