import type { HistoryEntry } from '@/lib/types';

/** What every session row/card needs, in all three views. */
export interface SessionItemProps {
  entry: HistoryEntry;
  isLive: boolean;
  isViewing: boolean;
  /** The viewed session's turn is in flight (loading dots). */
  transcriptLoading: boolean;
  /** Prompt-cache freshness anchor (last turn completion), epoch ms. */
  lastActiveAt: number;
  liveContext: Record<string, { tokens: number; window: number }>;
  /** The filter query, for highlighting ('' = none). */
  query: string;
  onSelectSession: (sessionId: string, project: string, display: string) => void;
  onLabelEdit: (sessionId: string, currentLabel: string) => void;
  onArchiveConfirm: (entry: { sessionId: string; project: string; display: string; isLive: boolean }) => void;
  onContextMenu: (e: React.MouseEvent, entry: HistoryEntry & { isLive: boolean }) => void;
}
