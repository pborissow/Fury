'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeAppEvents } from '@/lib/appEventStream';
import type { HistoryEntry } from '@/lib/types';
import { applyPromotions, moveToTop } from '@/lib/historyOrder';

const HISTORY_PAGE_SIZE = 25;

export type ProviderStaleReason = 'activate' | 'switched' | 'reconnect';

interface SessionHistoryOptions {
  /** Sessions that just LEFT the live set — a turn finished (incl. background
   *  work draining). Only from a live SSE event, never from a baseline fetch
   *  (mount, reconnect catch-up): sessions that finished unseen are old news. */
  onTurnsFinished?: (sessionIds: string[]) => void;
  /** Provider status may have changed: the tab was shown ('activate'), a switch
   *  event arrived ('switched'), or the stream reconnected ('reconnect'). */
  onProviderStale?: (reason: ProviderStaleReason) => void;
}

/**
 * The session list (paged by server cursor) and which sessions are live, kept
 * current by the global `/api/events` stream while the tab is active.
 */
export function useSessionHistory(isActive: boolean, options: SessionHistoryOptions) {
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [isLoadingMoreHistory, setIsLoadingMoreHistory] = useState(false);
  const historyLengthRef = useRef(0);
  /** The server's total session count, from the last response (0 = unknown yet). */
  const historyTotalRef = useRef(0);
  const [historyTotal, setHistoryTotal] = useState(0);
  /** An ensureAllLoaded() request is in flight. */
  const [isLoadingAll, setIsLoadingAll] = useState(false);
  const loadAllRef = useRef<Promise<void> | null>(null);
  /** Something needs the whole list (the filter, the grouped view): every
   *  later refresh asks for all of it, not just the loaded depth. */
  const wantAllRef = useRef(false);
  /** Refresh (non-append) request order: an older response must not replace a
   *  newer one — e.g. the mount's first page landing after the full list. */
  const refreshSeqRef = useRef(0);
  const appliedRefreshRef = useRef(0);
  /** Server-issued cursor for the last history entry we hold (see fetchHistory). */
  const historyCursorRef = useRef<string | null>(null);
  const [liveSessionIds, setLiveSessionIds] = useState<Set<string>>(new Set());
  /** Live-session ids as of the LAST global SSE event / baseline fetch; a turn
   *  finished = an id leaving this set. */
  const prevLiveIdsRef = useRef<Set<string>>(new Set());
  // Sessions moved to the top on send, until the server's order catches up
  // (its history.jsonl append is fire-and-forget, so a refresh racing the send
  // could still carry the old timestamp): sessionId → moved-at epoch ms.
  const promotedRef = useRef<Map<string, number>>(new Map());
  // Bumped on every promotion: the sidebar scrolls its list to the top.
  const [scrollToTopRequest, setScrollToTopRequest] = useState(0);

  // The SSE effect binds once per activation; read the caller's latest callbacks.
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  // A non-append refresh (the default) is fired on `history-updated` SSE, SSE
  // reconnect, mount, and after deletes — events that arrive often while
  // chatting. To avoid collapsing previously-loaded pages back to the first 25,
  // ask the API for at least as many entries as we already display.
  // Stable: reads only refs and setters.
  const fetchHistory = useCallback(async (opts?: { append?: boolean; untilSessionId?: string; limit?: number }) => {
    const append = opts?.append === true;

    // Append pages by CURSOR, never by offset. The list mutates under us while
    // scrolling (a new session is prepended on submit, an archive removes one),
    // and a positional offset silently skips or repeats entries across that
    // seam. The cursor names the last entry we hold, so the server resumes
    // exactly after it regardless of what moved.
    if (append && !historyCursorRef.current) return;

    // A refresh re-requests everything currently on screen so a deep scroll
    // position survives it. The server applies no upper bound, so this can't
    // come back short and truncate the list.
    const wantAll = wantAllRef.current ? (historyTotalRef.current || 100_000) : 0;
    const limit = append
      ? HISTORY_PAGE_SIZE
      : Math.max(HISTORY_PAGE_SIZE, historyLengthRef.current, opts?.limit ?? 0, wantAll);
    const refreshSeq = append ? 0 : ++refreshSeqRef.current;
    // `until` extends a (non-append) refresh far enough to include the named
    // session — the deep-link reveal. The server only grows the window when
    // the session sits beyond `limit`, so when it's already loaded this is an
    // ordinary refresh.
    const qs = append
      ? `limit=${limit}&cursor=${encodeURIComponent(historyCursorRef.current!)}`
      : `limit=${limit}${opts?.untilSessionId ? `&until=${encodeURIComponent(opts.untilSessionId)}` : ''}`;

    if (append) setIsLoadingMoreHistory(true); else setIsLoadingHistory(true);
    try {
      const res = await fetch(`/api/history?${qs}`);
      if (res.ok) {
        const data = await res.json();
        const incoming: HistoryEntry[] = data.entries || [];
        if (append) {
          setHistory(prev => {
            // Dedup is a belt-and-braces guard only; the cursor should already
            // guarantee no overlap. It must NOT drive the next cursor, which
            // comes from the server's own last-returned entry.
            const seen = new Set(prev.map(e => e.sessionId).filter(Boolean) as string[]);
            const merged = [...prev];
            for (const e of incoming) {
              if (e.sessionId && seen.has(e.sessionId)) continue;
              merged.push(e);
            }
            historyLengthRef.current = merged.length;
            return merged;
          });
        } else if (refreshSeq < appliedRefreshRef.current) {
          return; // superseded by a newer refresh already on screen
        } else {
          appliedRefreshRef.current = refreshSeq;
          // Re-apply a recent send's move-to-top if this response predates it.
          const list = applyPromotions(incoming, promotedRef.current, Date.now());
          setHistory(list);
          historyLengthRef.current = list.length;
        }
        // Track the server's cursor for the last entry it returned. On a
        // refresh this re-anchors to the end of the refreshed window.
        if (typeof data.total === 'number') {
          historyTotalRef.current = data.total;
          setHistoryTotal(data.total);
        }
        if (data.nextCursor) historyCursorRef.current = data.nextCursor;
        else if (!append) historyCursorRef.current = null;
        setHistoryHasMore(!!data.hasMore);
      }
    } catch (error) {
      console.error('Failed to fetch history:', error);
    } finally {
      if (append) setIsLoadingMoreHistory(false); else setIsLoadingHistory(false);
    }
  }, []);

  const loadMoreHistory = useCallback(() => {
    fetchHistory({ append: true });
  }, [fetchHistory]);

  /** Deep-link reveal (Search/Stats → Chat): make sure the session's entry is
   *  loaded, extending the list past the current pages if needed. Safe to call
   *  when it's already loaded — that degenerates to a refresh at the current
   *  depth, which never shrinks the list (see fetchHistory). */
  const ensureSessionLoaded = useCallback((sessionId: string) => {
    return fetchHistory({ untilSessionId: sessionId });
  }, [fetchHistory]);

  /**
   * Load the WHOLE list (docs/ticket-session-list-toolbar.md §4): the session
   * filter and the grouped view work on every session, not just the loaded
   * pages. One refresh with limit = total; a no-op once everything is loaded.
   * Later refreshes re-request max(25, loaded) entries, so it stays full.
   */
  const ensureAllLoaded = useCallback((): Promise<void> => {
    wantAllRef.current = true;
    if (loadAllRef.current) return loadAllRef.current;
    const total = historyTotalRef.current;
    if (total > 0 && historyLengthRef.current >= total) return Promise.resolve();
    setIsLoadingAll(true);
    // Total unknown (the first page hasn't landed): ask for "everything".
    const p = fetchHistory({ limit: total > 0 ? total : 100_000 }).finally(() => {
      loadAllRef.current = null;
      setIsLoadingAll(false);
    });
    loadAllRef.current = p;
    return p;
  }, [fetchHistory]);

  // Fetch history on mount
  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  // Keep ref in sync with history length so a refresh keeps the loaded depth
  // even when entries are added/removed outside of fetchHistory (e.g. prepend
  // on submit, archive).
  useEffect(() => {
    historyLengthRef.current = history.length;
  }, [history.length]);

  // Global SSE for live-sessions / history / provider events. Connects when the
  // tab becomes active, disconnects when hidden to save resources; re-fetches on
  // (re)connect to cover the gap.
  useEffect(() => {
    if (!isActive) return;

    const baselineLiveSessions = () => {
      fetch('/api/live-sessions').then(res => res.json()).then(data => {
        const ids = new Set<string>(data.liveSessionIds || []);
        prevLiveIdsRef.current = ids; // baseline — never a "finished" signal
        setLiveSessionIds(ids);
      }).catch(() => {});
    };

    // Fetch initial / catch-up data
    baselineLiveSessions();
    fetchHistory();
    optionsRef.current.onProviderStale?.('activate');

    // Shares ONE socket with every other `/api/events` consumer — a per-consumer
    // EventSource here helped exhaust the browser's 6-connection-per-origin pool
    // and left ordinary fetches (notably /api/transcript) queued forever. See
    // lib/appEventStream.ts.
    return subscribeAppEvents({
      on: {
        'live-sessions': (data) => {
          const ids = new Set<string>(data.liveSessionIds || []);
          const finished = [...prevLiveIdsRef.current].filter(id => !ids.has(id));
          if (finished.length > 0) optionsRef.current.onTurnsFinished?.(finished);
          prevLiveIdsRef.current = ids;
          setLiveSessionIds(ids);
        },
        'history-updated': () => {
          fetchHistory();
        },
        'provider-switched': () => {
          optionsRef.current.onProviderStale?.('switched');
        },
      },
      // Re-fetch state to cover any events we missed while the SSE connection
      // was dropped (e.g. provider switch-back fired during a server restart).
      // Fires once the stream is back open, so the server is reachable.
      onReconnect: () => {
        baselineLiveSessions();
        fetchHistory();
        optionsRef.current.onProviderStale?.('reconnect');
      },
    });
  }, [isActive, fetchHistory]);

  /**
   * A prompt was just sent in `sessionId`: move it to the top of the list now
   * (adding `fallback` if it isn't listed yet, i.e. a brand-new session) and
   * ask the sidebar to scroll up to it. The server's refresh a moment later
   * confirms the order instead of producing it.
   */
  const promoteSession = useCallback((sessionId: string, fallback: HistoryEntry) => {
    const at = Date.now();
    promotedRef.current.set(sessionId, at);
    setHistory(prev => moveToTop(prev, sessionId, at, { ...fallback, timestamp: at }));
    setScrollToTopRequest(n => n + 1);
  }, []);

  return {
    history,
    /** Direct updates: optimistic add on send, label edits. */
    setHistory,
    isLoadingHistory,
    historyHasMore,
    isLoadingMoreHistory,
    fetchHistory,
    loadMoreHistory,
    ensureSessionLoaded,
    liveSessionIds,
    /** Optimistic add on send / removal on a rolled-back send. */
    setLiveSessionIds,
    promoteSession,
    /** Changes when the list should scroll to its top (a send promoted a session). */
    scrollToTopRequest,
    /** The server's total session count (0 until the first response). */
    historyTotal,
    ensureAllLoaded,
    isLoadingAll,
  };
}
