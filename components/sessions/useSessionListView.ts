'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { pruneCollapsed, SESSION_LIST_VIEWS, type SessionListView } from '@/lib/sessionListView';
import type { HistoryEntry } from '@/lib/types';

/** The persisted part (docs/ticket-session-list-toolbar.md §5). The query is not. */
export interface SessionListPrefs {
  view: SessionListView;
  /** Grouped view: the user's collapse overrides, by normalized project path. */
  collapsed: Record<string, boolean>;
}

interface Options {
  initial?: Partial<SessionListPrefs>;
  onPersist?: (prefs: Partial<SessionListPrefs>) => void;
  /** Load the whole session list (search and the grouped view need it). */
  ensureAllLoaded: () => void;
}

/**
 * The session list's toolbar state: the view, the filter query, whether the
 * search box is open, and the grouped view's collapse overrides.
 */
export function useSessionListView({ initial, onPersist, ensureAllLoaded }: Options) {
  const [view, setViewState] = useState<SessionListView>(
    initial?.view && SESSION_LIST_VIEWS.includes(initial.view) ? initial.view : 'cards',
  );
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(
    initial?.collapsed && typeof initial.collapsed === 'object' ? initial.collapsed : {},
  );

  const persistRef = useRef(onPersist);
  useEffect(() => { persistRef.current = onPersist; });
  const ensureRef = useRef(ensureAllLoaded);
  useEffect(() => { ensureRef.current = ensureAllLoaded; });

  // A restored grouped view needs the full list from the start.
  useEffect(() => {
    if (view === 'grouped') ensureRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, []);

  const viewRef = useRef(view);
  const setView = useCallback((v: SessionListView) => {
    if (viewRef.current !== v) {
      viewRef.current = v;
      setViewState(v);
      persistRef.current?.({ view: v });
    }
    if (v === 'grouped') ensureRef.current();
  }, []);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    ensureRef.current();
  }, []);

  /** Collapse back to the icon (clears the query). */
  const closeSearch = useCallback(() => {
    setQuery('');
    setSearchOpen(false);
  }, []);

  /**
   * The user toggled a group. Persisted as an override; overrides for projects
   * no longer listed are pruned — only when the full list is loaded, or
   * not-yet-loaded projects would lose theirs.
   */
  const collapsedRef = useRef(collapsed);
  const setGroupCollapsed = useCallback((key: string, value: boolean, entries: HistoryEntry[], fullyLoaded: boolean) => {
    const prev = collapsedRef.current;
    const next = { ...(fullyLoaded ? pruneCollapsed(prev, entries) : prev), [key]: value };
    collapsedRef.current = next;
    setCollapsed(next);
    persistRef.current?.({ collapsed: next });
  }, []);

  return { view, setView, query, setQuery, searchOpen, openSearch, closeSearch, collapsed, setGroupCollapsed };
}

export type SessionListViewState = ReturnType<typeof useSessionListView>;
