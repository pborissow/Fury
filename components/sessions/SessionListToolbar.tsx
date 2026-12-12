'use client';

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { AlignJustify, Check, ChevronDown, ListTree, Loader2, Rows2, Search, X } from 'lucide-react';
import type { SessionListView } from '@/lib/sessionListView';

const VIEWS: { id: SessionListView; label: string; Icon: typeof Rows2 }[] = [
  { id: 'cards', label: 'Cards', Icon: Rows2 },
  { id: 'compact', label: 'Compact', Icon: AlignJustify },
  { id: 'grouped', label: 'By project', Icon: ListTree },
];

interface SessionListToolbarProps {
  view: SessionListView;
  onViewChange: (view: SessionListView) => void;
  query: string;
  onQueryChange: (q: string) => void;
  /** The search box is expanded. */
  open: boolean;
  onOpen: () => void;
  /** Collapse back to the icon (the owner clears the query). */
  onClose: () => void;
  matches: number;
  total: number;
  /** The full list is still loading: a spinner stands in for the count. */
  loadingAll: boolean;
  /** Enter in the box: open the first match. */
  onSubmit: () => void;
  /** ↓ in the box: move focus into the list. */
  onArrowDown: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}

/**
 * The session list's bottom toolbar (docs/ticket-session-list-toolbar.md §1).
 *
 * At rest: a search icon and a 3-way segmented view toggle (one click to
 * switch). While searching: the filter box fills the row and the toggle folds
 * into one view button with a menu.
 */
export default function SessionListToolbar({
  view, onViewChange, query, onQueryChange, open, onOpen, onClose,
  matches, total, loadingAll, onSubmit, onArrowDown, inputRef,
}: SessionListToolbarProps) {
  if (!open) {
    return (
      <div className="flex items-center justify-between gap-2 p-2 border-t border-border" data-testid="session-list-toolbar">
        <button
          type="button"
          onClick={onOpen}
          aria-label="Filter sessions"
          title="Filter sessions (/)"
          className="h-8 w-8 flex items-center justify-center rounded-md border border-border text-muted-foreground hover:text-foreground hover:border-ring cursor-pointer"
          data-testid="session-search-button"
        >
          <Search className="h-4 w-4" />
        </button>
        <div role="radiogroup" aria-label="Session list view" className="h-8 flex items-center gap-0.5 p-0.5 rounded-md border border-border">
          {VIEWS.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={view === id}
              aria-label={label}
              title={label}
              onClick={() => onViewChange(id)}
              className={`h-full w-7 flex items-center justify-center rounded cursor-pointer transition-colors ${
                view === id ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <SearchingToolbar
      view={view} onViewChange={onViewChange} query={query} onQueryChange={onQueryChange} onClose={onClose}
      matches={matches} total={total} loadingAll={loadingAll} onSubmit={onSubmit} onArrowDown={onArrowDown} inputRef={inputRef}
    />
  );
}

/** The "while searching" shape. Mounted afresh on every open, so it starts narrow with the menu closed. */
function SearchingToolbar({
  view, onViewChange, query, onQueryChange, onClose, matches, total, loadingAll, onSubmit, onArrowDown, inputRef,
}: Omit<SessionListToolbarProps, 'open' | 'onOpen'>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // The box grows out of the icon: start narrow, widen on the next frame.
  const [grown, setGrown] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setGrown(true));
    inputRef.current?.focus();
    return () => cancelAnimationFrame(id);
  }, [inputRef]);

  const current = VIEWS.find(v => v.id === view) ?? VIEWS[0];
  const leavesToolbar = (next: EventTarget | null) => !(next instanceof Node && rootRef.current?.contains(next));

  return (
    <div ref={rootRef} className="relative flex items-center gap-2 p-2 border-t border-border" data-testid="session-list-toolbar">
      <div
        className={`flex items-center gap-1.5 h-8 px-2 rounded-md border border-border focus-within:border-ring bg-background transition-[max-width] duration-150 ease-out min-w-0 ${
          grown ? 'flex-1 max-w-full' : 'max-w-8'
        }`}
      >
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          aria-label="Filter sessions"
          placeholder="Filter sessions"
          data-testid="session-filter-input"
          onChange={(e) => onQueryChange(e.target.value)}
          onBlur={(e) => {
            // An applied filter stays visible; an empty box collapses — unless
            // focus just moved to the view button / its menu.
            if (!query.trim() && leavesToolbar(e.relatedTarget)) onClose();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (query) onQueryChange('');
              else { onClose(); inputRef.current?.blur(); }
            } else if (e.key === 'Enter') {
              e.preventDefault();
              onSubmit();
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              onArrowDown();
            }
          }}
          // ≥ 16px on touch devices so iOS doesn't zoom on focus.
          className="flex-1 min-w-0 bg-transparent outline-none text-sm pointer-coarse:text-base text-foreground placeholder:text-muted-foreground"
        />
        {query && (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums" aria-live="polite" data-testid="session-filter-count">
            {loadingAll
              ? <Loader2 className="h-3 w-3 animate-spin" aria-label="Loading all sessions" />
              : `${matches}/${total}`}
          </span>
        )}
        {/* Always there while searching: hides the search (and drops the filter). */}
        <button
          type="button"
          aria-label="Close search"
          title="Close search (Esc)"
          onMouseDown={(e) => e.preventDefault() /* no blur-collapse before the click */}
          onClick={onClose}
          className="shrink-0 text-muted-foreground hover:text-foreground cursor-pointer"
          data-testid="session-search-close"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <ViewMenu
        current={current}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        onPick={(v) => { onViewChange(v); setMenuOpen(false); inputRef.current?.focus(); }}
        onDismiss={() => { setMenuOpen(false); inputRef.current?.focus(); }}
        visible={grown}
      />
    </div>
  );
}

function ViewMenu({ current, open, onOpenChange, onPick, onDismiss, visible }: {
  current: (typeof VIEWS)[number];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (v: SessionListView) => void;
  onDismiss: () => void;
  visible: boolean;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState(0);

  // Focus the checked item as the menu mounts — synchronously, so a key pressed
  // right after opening already lands in the menu (not on the toggle button).
  useLayoutEffect(() => {
    if (!open) return;
    const i = VIEWS.findIndex(v => v.id === current.id);
    menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[i]?.focus();
  }, [open, current.id]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !buttonRef.current?.contains(e.target as Node)) onOpenChange(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, onOpenChange]);

  const move = (delta: number) => {
    const next = (active + delta + VIEWS.length) % VIEWS.length;
    setActive(next);
    menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[next]?.focus();
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`View: ${current.label}`}
        title={`View: ${current.label}`}
        onClick={() => {
          if (!open) setActive(VIEWS.findIndex(v => v.id === current.id));
          onOpenChange(!open);
        }}
        data-testid="session-view-button"
        className={`h-8 shrink-0 flex items-center gap-1 px-2 rounded-md border border-border text-muted-foreground hover:text-foreground hover:border-ring cursor-pointer transition-opacity duration-150 ${
          visible ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <current.Icon className="h-4 w-4" />
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Session list view"
          className="absolute bottom-full right-2 mb-1 z-20 min-w-40 p-1 rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onDismiss(); }
            else if (e.key === 'Tab') { onOpenChange(false); }
          }}
        >
          {VIEWS.map(({ id, label, Icon }, i) => (
            <button
              key={id}
              type="button"
              role="menuitemradio"
              aria-checked={current.id === id}
              tabIndex={i === active ? 0 : -1}
              onClick={() => onPick(id)}
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-sm text-left cursor-pointer hover:bg-muted focus:bg-muted outline-none"
            >
              <Icon className="h-4 w-4 text-muted-foreground" />
              <span className="flex-1">{label}</span>
              {current.id === id && <Check className="h-3.5 w-3.5" />}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
