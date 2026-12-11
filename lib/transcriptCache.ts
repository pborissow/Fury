/**
 * Client LRU of recently viewed sessions' transcripts
 * (docs/ticket-chat-transcript-pagination.md §4.6), so switching back to an
 * IDLE session paints at once and then revalidates. Module-level: survives
 * re-renders and remounts of the Chat tab, not page reloads.
 *
 * Only idle snapshots are useful: a live session's restore must strip its
 * in-flight partials before anything paints, so callers store live sessions
 * with `idleAtSnapshot: false` (or not at all) and never paint those.
 */

import type { TranscriptState } from './transcriptPaging';
import type { TranscriptMsg } from './types';

export interface CachedTranscript<M = TranscriptMsg> {
  state: TranscriptState<M>;
  idleAtSnapshot: boolean;
  /** The "partial transcript" banner state that goes with it. */
  partial: boolean;
}

const MAX_SESSIONS = 5;
const cache = new Map<string, CachedTranscript<unknown>>();

export function getCachedTranscript<M>(sessionId: string): CachedTranscript<M> | undefined {
  const hit = cache.get(sessionId);
  if (!hit) return undefined;
  cache.delete(sessionId);
  cache.set(sessionId, hit);
  return hit as CachedTranscript<M>;
}

export function putCachedTranscript<M>(sessionId: string, entry: CachedTranscript<M>): void {
  cache.delete(sessionId);
  cache.set(sessionId, entry as CachedTranscript<unknown>);
  while (cache.size > MAX_SESSIONS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function dropCachedTranscript(sessionId: string): void {
  cache.delete(sessionId);
}
