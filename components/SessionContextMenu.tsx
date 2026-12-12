'use client';

import { useEffect } from 'react';
import { Archive, Pencil } from 'lucide-react';

interface SessionContextMenuProps {
  x: number;
  y: number;
  sessionId: string;
  project: string;
  display: string;
  isLive: boolean;
  /** The session's current custom label ('' / undefined = none). */
  label?: string;
  onEditLabel: (sessionId: string, currentLabel: string) => void;
  onArchive: (entry: { sessionId: string; project: string; display: string; isLive: boolean }) => void;
  onClose: () => void;
}

export default function SessionContextMenu({ x, y, sessionId, project, display, isLive, label, onEditLabel, onArchive, onClose }: SessionContextMenuProps) {
  // Close on click-outside or Escape
  useEffect(() => {
    const handleClick = () => onClose();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('click', handleClick);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('click', handleClick);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  return (
    <div
      role="menu"
      aria-label="Session actions"
      className="fixed z-50 min-w-[160px] bg-popover border border-border rounded-md shadow-md py-1"
      style={{ left: x, top: y }}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        role="menuitem"
        className="w-full px-3 py-2 text-sm text-left flex items-center gap-2 hover:bg-muted"
        onClick={() => {
          onEditLabel(sessionId, label || '');
          onClose();
        }}
      >
        <Pencil className="h-4 w-4" />
        {label ? 'Edit Label' : 'Add Label'}
      </button>
      {/* Not styled destructive: archiving preserves the transcript and its
          accounting, and is reversible. Red would miscommunicate that. */}
      <button
        role="menuitem"
        className="w-full px-3 py-2 text-sm text-left flex items-center gap-2 hover:bg-muted"
        onClick={() => {
          onArchive({ sessionId, project, display, isLive });
          onClose();
        }}
      >
        <Archive className="h-4 w-4" />
        Archive Session
      </button>
    </div>
  );
}
