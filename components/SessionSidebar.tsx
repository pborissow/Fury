'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { scrollIntoViewY } from '@/lib/scrollIntoViewY';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { HistoryEntry, PendingSession } from '@/lib/types';
import SmartPath from '@/components/SmartPath';
import {
  defaultCollapsed, entryProjectKey, groupByProject, matchesQuery, normalizeQuery, projectTags,
} from '@/lib/sessionListView';
import SessionCard from '@/components/sessions/SessionCard';
import SessionRow from '@/components/sessions/SessionRow';
import SessionGroups from '@/components/sessions/SessionGroups';
import SessionListToolbar from '@/components/sessions/SessionListToolbar';
import { LoadingDots } from '@/components/sessions/SessionActions';
import { useSessionListView, type SessionListPrefs } from '@/components/sessions/useSessionListView';
import type { SessionItemProps } from '@/components/sessions/types';

interface SessionSidebarProps {
  pendingNewSessions: PendingSession[];
  history: HistoryEntry[];
  liveSessionIds: Set<string>;
  /** Per-session epoch-ms of the last turn completion, used to anchor the
   *  prompt-cache freshness leaf. Falls back to the entry timestamp. */
  sessionActivity: Record<string, number>;
  /** Per-session live context occupancy + window, overlaying the archived
   *  metadata so the reading tracks as Claude streams. An absolute level, not
   *  an increment. Keyed by sessionId; absent when no turn is in flight.
   *  `window` is 0 until the turn's result reports it. */
  liveContext: Record<string, { tokens: number; window: number }>;
  viewingTranscriptId: string | null;
  transcriptLoading: boolean;
  isLoadingHistory: boolean;
  historyHasMore: boolean;
  isLoadingMoreHistory: boolean;
  onLoadMoreHistory: () => void;
  onSelectSession: (sessionId: string, project: string, display: string) => void;
  onRestorePending: (pending: PendingSession) => void;
  onLabelEdit: (sessionId: string, currentLabel: string) => void;
  onArchiveConfirm: (entry: { sessionId: string; project: string; display: string; isLive: boolean }) => void;
  onContextMenu: (e: React.MouseEvent, entry: HistoryEntry & { isLive: boolean }) => void;
  /** Deep-link reveal (a session opened FROM Search/Stats): scroll its card to
   *  the center of the list once its entry exists. Keyed by the open request's
   *  nonce so re-opening the same session re-reveals, while ordinary in-sidebar
   *  clicks (no new nonce) never move the user's scroll position. */
  reveal?: { sessionId: string; nonce: number } | null;
  /** Changes when the list should scroll to its top (a send moved a session there). */
  scrollToTopRequest?: number;
  /** The Chat tab is visible: only then does `/` open the filter. */
  isActive?: boolean;
  /** The server's total session count (the filter's "matches / total"). */
  historyTotal?: number;
  /** Load the whole list (search and the grouped view work on every session). */
  ensureAllLoaded?: () => void;
  isLoadingAll?: boolean;
  /** Restored view + collapse overrides, and where to persist changes. */
  listPrefs?: Partial<SessionListPrefs>;
  onListPrefsChange?: (prefs: Partial<SessionListPrefs>) => void;
}

const noop = () => {};

/** Is the event target somewhere the user types? (`/` must not be stolen there.) */
function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

/** The current time, re-read every minute (relative ages in rows and group headers). */
function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/**
 * The session list: pending new sessions, then the history in one of three
 * views (Cards / Compact / By project), filtered by the bottom toolbar
 * (docs/ticket-session-list-toolbar.md). The toolbar sits OUTSIDE the scroller,
 * pinned below it.
 */
export default function SessionSidebar({
  pendingNewSessions,
  history,
  liveSessionIds,
  sessionActivity,
  liveContext,
  viewingTranscriptId,
  transcriptLoading,
  isLoadingHistory,
  historyHasMore,
  isLoadingMoreHistory,
  onLoadMoreHistory,
  onSelectSession,
  onRestorePending,
  onLabelEdit,
  onArchiveConfirm,
  onContextMenu,
  reveal,
  scrollToTopRequest = 0,
  isActive = true,
  historyTotal = 0,
  ensureAllLoaded = noop,
  isLoadingAll = false,
  listPrefs,
  onListPrefsChange,
}: SessionSidebarProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const now = useNow();

  const lv = useSessionListView({ initial: listPrefs, onPersist: onListPrefsChange, ensureAllLoaded });
  const { view, query, searchOpen, openSearch, closeSearch, setQuery } = lv;
  const filtering = normalizeQuery(query) !== '';

  // ---- Derived lists (memoized: a stream event re-renders ChatTab often) ----
  const filtered = useMemo(
    () => (filtering ? history.filter(e => matchesQuery(e, query)) : history),
    [history, query, filtering],
  );
  // Names + disambiguation hints from the FULL list, so a group's hint doesn't
  // change with the filter.
  const tags = useMemo(() => projectTags(history), [history]);
  const groups = useMemo(() => {
    if (view !== 'grouped') return [];
    return groupByProject(filtered, liveSessionIds).map(g => ({ ...g, ...(tags.get(g.key) ?? {}) }));
  }, [view, filtered, liveSessionIds, tags]);

  // Grouped view collapse: while filtering every shown group is open (the
  // overrides are ignored, not overwritten); a deep-link reveal force-opens its
  // target's group (not persisted); else the user's override, else the default.
  const [forcedOpen, setForcedOpen] = useState<string | null>(null);
  const collapsedMap = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const g of groups) {
      out[g.key] = filtering || forcedOpen === g.key
        ? false
        : lv.collapsed[g.key] ?? defaultCollapsed(g, { viewingId: viewingTranscriptId });
    }
    return out;
  }, [groups, filtering, forcedOpen, lv.collapsed, viewingTranscriptId]);

  const toggleGroup = useCallback((key: string, value: boolean) => {
    if (forcedOpen === key) setForcedOpen(null);
    lv.setGroupCollapsed(key, value, history, !historyHasMore);
  }, [forcedOpen, lv, history, historyHasMore]);

  const itemProps = (entry: HistoryEntry): SessionItemProps => ({
    entry,
    isLive: !!entry.sessionId && liveSessionIds.has(entry.sessionId),
    isViewing: !!entry.sessionId && viewingTranscriptId === entry.sessionId,
    transcriptLoading,
    lastActiveAt: (entry.sessionId && sessionActivity[entry.sessionId]) || entry.timestamp,
    liveContext,
    query: filtering ? query : '',
    onSelectSession, onLabelEdit, onArchiveConfirm, onContextMenu,
  });

  // ---- Deep-link reveal ----
  // Scroll the revealed session into view. The entry may not be loaded yet when
  // the request arrives (ChatTab's ensureSessionLoaded extends the list
  // asynchronously), so this re-runs as `history` lands. A filter hiding the
  // target is cleared first, and in the grouped view its group is opened.
  // scrollIntoViewY scrolls ONLY this list's own scroller, so on the phone an
  // off-screen Sessions pane is positioned without being yanked on screen.
  const revealedNonce = useRef(0);
  useEffect(() => {
    if (!reveal || reveal.nonce === revealedNonce.current) return;
    const entry = history.find(e => e.sessionId === reveal.sessionId);
    if (!entry) return; // not loaded yet — the history dep retries this effect
    if (filtering && !matchesQuery(entry, query)) {
      closeSearch(); // re-runs with the filter gone
      return;
    }
    if (view === 'grouped') {
      const key = entryProjectKey(entry);
      if (collapsedMap[key]) {
        // Responding to an external request (the deep link), once per nonce;
        // the effect re-runs with the group open and then scrolls.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setForcedOpen(key);
        return;
      }
    }
    const el = scrollRef.current?.querySelector(`[data-session-id="${CSS.escape(reveal.sessionId)}"]`);
    if (!el) return;
    revealedNonce.current = reveal.nonce;
    scrollIntoViewY(el, { block: 'center', behavior: 'smooth' });
  }, [reveal, history, filtering, query, view, collapsedMap, closeSearch]);

  // A send moved its session to the top: scroll up so it's in view. Only this
  // list's own scroller moves (an off-screen phone pane isn't yanked on screen);
  // already at the top, scrollTo is a no-op. Runs after the reordered list
  // has rendered (the request and the move are set together). In the grouped
  // view the session's group is now the first one.
  useEffect(() => {
    if (!scrollToTopRequest) return;
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [scrollToTopRequest]);

  // Infinite scroll, via a sentinel below the last row.
  //
  // This replaces a scroll-event handler that measured scrollTop against
  // scrollHeight. That approach stalled: it bailed while a page was in flight,
  // and nothing re-evaluated once the page landed — so scrolling to the bottom
  // during a load left the list stuck until the user scrolled AGAIN. An
  // IntersectionObserver is level-triggered rather than edge-triggered: if the
  // sentinel is still visible after new rows render, it fires again on its own,
  // which also covers the short-list case (content doesn't fill the viewport)
  // without a separate layout measurement.
  const showSentinel = historyHasMore && history.length > 0 && !filtering && view !== 'grouped';
  useEffect(() => {
    const el = sentinelRef.current;
    const root = scrollRef.current;
    if (!el || !root || !showSentinel) return;
    if (isLoadingHistory || isLoadingMoreHistory) return;

    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadMoreHistory();
      },
      // Start fetching before the sentinel is actually on screen so the next
      // page is usually already there by the time the user reaches it.
      { root, rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [history.length, showSentinel, isLoadingHistory, isLoadingMoreHistory, onLoadMoreHistory]);

  // ---- Keyboard ----
  // `/` opens the filter: only on the Chat tab (the Search tab binds `/` too),
  // never while typing somewhere (the composer, an input, a dialog's field),
  // and never with a modal open.
  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (isEditable(e.target) || document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      if (searchOpen) inputRef.current?.focus();
      else openSearch();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, searchOpen, openSearch]);

  const rows = () => [...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-session-id]') ?? [])];
  const openFirstMatch = () => {
    const first = filtered.find(e => e.sessionId && e.project);
    if (first) onSelectSession(first.sessionId!, first.project, first.display);
  };
  // ↑/↓ move between rows once focus is in the list; Enter opens the row.
  const onListKeyDown = (e: React.KeyboardEvent) => {
    const list = rows();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    if (e.key === 'ArrowDown' && i < list.length - 1) { e.preventDefault(); list[i + 1].focus(); scrollIntoViewY(list[i + 1], { block: 'nearest' }); }
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (i > 0) { list[i - 1].focus(); scrollIntoViewY(list[i - 1], { block: 'nearest' }); }
      else if (searchOpen) inputRef.current?.focus();
    } else if (e.key === 'Enter') { e.preventDefault(); list[i].click(); }
  };

  const noMatches = filtering && filtered.length === 0 && !isLoadingAll;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-2" onKeyDown={onListKeyDown} data-testid="session-list">
        <TooltipProvider>
          {/* Pending new sessions (not yet submitted) — never filtered. */}
          {pendingNewSessions.map((pending) => {
            const isViewing = viewingTranscriptId === pending.sessionId;
            return (
              <div
                key={`pending-${pending.sessionId}`}
                className={`mb-2 p-3 rounded border cursor-pointer transition-colors ${
                  isViewing
                    ? 'bg-primary/10 border-primary'
                    : 'bg-muted border-dashed border-border hover:border-ring'
                }`}
                onClick={() => !isViewing && onRestorePending(pending)}
              >
                <div className="flex justify-between items-start mb-1">
                  <span className="text-sm font-medium text-foreground">New Session</span>
                  {isViewing && transcriptLoading && <LoadingDots />}
                </div>
                <SmartPath path={pending.project} className="mt-1 text-xs text-muted-foreground font-mono" />
              </div>
            );
          })}

          {view === 'cards' && filtered.map(entry => (
            // Keyed by session, not position: a session moving to the top keeps
            // its own DOM (hover state, animated counters).
            <SessionCard key={entry.sessionId ?? `history-${entry.timestamp}`} {...itemProps(entry)} />
          ))}

          {view === 'compact' && filtered.map(entry => (
            <SessionRow
              key={entry.sessionId ?? `history-${entry.timestamp}`}
              {...itemProps(entry)}
              projectTag={tags.get(entryProjectKey(entry)) ?? null}
              now={now}
            />
          ))}

          {view === 'grouped' && (
            <SessionGroups groups={groups} collapsed={collapsedMap} onToggle={toggleGroup} item={itemProps} now={now} />
          )}

          {noMatches && (
            <div className="text-center text-muted-foreground mt-8 text-sm space-y-2" data-testid="session-filter-empty">
              <p>No sessions match &ldquo;{query.trim()}&rdquo;</p>
              <button
                type="button"
                onClick={() => { setQuery(''); inputRef.current?.focus(); }}
                className="text-xs underline underline-offset-2 hover:text-foreground cursor-pointer"
              >
                Clear filter
              </button>
            </div>
          )}

          {history.length === 0 && !isLoadingHistory && (
            <div className="text-center text-muted-foreground mt-8 text-sm">
              No sessions found
            </div>
          )}

          {/* Infinite-scroll sentinel. Rendered (not conditional on a loading flag)
              so the observer above has a stable target to watch; it self-triggers
              whenever it scrolls into range. Not while filtering or grouped: those
              load the whole list. */}
          {showSentinel && (
            <div ref={sentinelRef} className="w-full py-3 text-center text-xs text-muted-foreground">
              {isLoadingMoreHistory ? 'Loading…' : ''}
            </div>
          )}
        </TooltipProvider>
      </div>
      <SessionListToolbar
        view={view}
        onViewChange={lv.setView}
        query={query}
        onQueryChange={setQuery}
        open={searchOpen}
        onOpen={openSearch}
        onClose={closeSearch}
        matches={filtered.length}
        total={Math.max(historyTotal, history.length)}
        loadingAll={isLoadingAll}
        onSubmit={openFirstMatch}
        onArrowDown={() => rows()[0]?.focus()}
        inputRef={inputRef}
      />
    </div>
  );
}
