'use client';

import { ChevronDown, ChevronRight } from 'lucide-react';
import { formatAge, type SessionGroup } from '@/lib/sessionListView';
import SessionRow from './SessionRow';
import type { SessionItemProps } from './types';

interface SessionGroupsProps {
  groups: SessionGroup[];
  /** Effective collapsed state per group key (overrides, defaults, filter, reveal applied). */
  collapsed: Record<string, boolean>;
  onToggle: (key: string, collapsed: boolean) => void;
  /** Everything a row needs except the per-entry fields. */
  item: (entry: SessionGroup['items'][number]) => SessionItemProps;
  now: number | null;
}

/** The "By project" view (docs/ticket-session-list-toolbar.md §3.3). */
export default function SessionGroups({ groups, collapsed, onToggle, item, now }: SessionGroupsProps) {
  return (
    <>
      {groups.map(g => {
        const isCollapsed = !!collapsed[g.key];
        return (
          <div key={g.key} className="mb-1" data-project-key={g.key} data-testid="session-group">
            <button
              type="button"
              onClick={() => onToggle(g.key, !isCollapsed)}
              aria-expanded={!isCollapsed}
              title={g.paths.length > 1 ? `${g.paths.join('\n')}\n(the same folder, reached through a link)` : g.path}
              className="w-full flex items-center gap-1.5 h-8 px-2 rounded bg-muted/60 hover:bg-muted text-sm text-left cursor-pointer"
            >
              {isCollapsed
                ? <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                : <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />}
              <span className="font-semibold text-foreground truncate" data-testid="group-name">{g.name}</span>
              {g.hint && (
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground border border-border rounded px-1" data-testid="group-hint">
                  {g.hint}
                </span>
              )}
              {g.live && <span className="h-2 w-2 rounded-full bg-green-500 shrink-0" title="A session is live" />}
              <span className="flex-1" />
              <span className="shrink-0 text-[10px] text-muted-foreground bg-background border border-border rounded-full px-1.5 tabular-nums" data-testid="group-count">
                {g.items.length}
              </span>
              <span className="shrink-0 w-8 text-right text-xs text-muted-foreground tabular-nums">
                {now !== null ? formatAge(g.latestTs, now) : ''}
              </span>
            </button>
            {!isCollapsed && (
              <div className="ml-3 pl-2 mt-0.5 border-l border-border">
                {g.items.map(entry => (
                  <SessionRow key={entry.sessionId ?? `${g.key}-${entry.timestamp}`} {...item(entry)} now={now} />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
