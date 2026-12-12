'use client';

import { Archive, Pencil } from 'lucide-react';
import type { SessionItemProps } from './types';

/** The hover actions (edit label, archive) — non-live sessions only. */
export default function SessionActions({ entry, isLive, onLabelEdit, onArchiveConfirm, className = '' }:
  Pick<SessionItemProps, 'entry' | 'isLive' | 'onLabelEdit' | 'onArchiveConfirm'> & { className?: string }) {
  if (!entry.sessionId || isLive) return null;
  return (
    <div className={`flex items-center gap-0.5 ${className}`}>
      <button
        className="cursor-pointer p-1 rounded hover:bg-yellow-500/20 text-muted-foreground hover:text-yellow-500"
        title="Edit label"
        onClick={(e) => {
          e.stopPropagation();
          onLabelEdit(entry.sessionId!, entry.metadata?.label || '');
        }}
      >
        <Pencil className="h-3.5 w-3.5" />
      </button>
      <button
        className="cursor-pointer p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
        title="Archive session"
        onClick={(e) => {
          e.stopPropagation();
          onArchiveConfirm({ sessionId: entry.sessionId!, project: entry.project, display: entry.display, isLive });
        }}
      >
        <Archive className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** The three bouncing dots on the viewed session while its turn is in flight. */
export function LoadingDots() {
  return (
    <div className="flex items-center gap-0.5 shrink-0" data-testid="session-loading-dots">
      <div className="dot w-1.5 h-1.5 bg-primary rounded-full"></div>
      <div className="dot w-1.5 h-1.5 bg-primary rounded-full"></div>
      <div className="dot w-1.5 h-1.5 bg-primary rounded-full"></div>
    </div>
  );
}

/** Row props shared by cards and compact rows: click, context menu, data-session-id. */
export function rowHandlers({ entry, isLive, onSelectSession, onContextMenu }:
  Pick<SessionItemProps, 'entry' | 'isLive' | 'onSelectSession' | 'onContextMenu'>) {
  const clickable = !!entry.sessionId && !!entry.project;
  return {
    'data-session-id': entry.sessionId || undefined,
    tabIndex: entry.sessionId ? -1 : undefined,
    onClick: clickable ? () => onSelectSession(entry.sessionId!, entry.project, entry.display) : undefined,
    onContextMenu: entry.sessionId ? (e: React.MouseEvent) => {
      e.preventDefault();
      onContextMenu(e, { ...entry, isLive });
    } : undefined,
    clickable,
  };
}
