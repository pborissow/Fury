'use client';

import FreshnessLeaf from '@/components/FreshnessLeaf';
import { formatContext } from '@/components/AnimatedTokenCount';
import { displayLabel, formatAge } from '@/lib/sessionListView';
import Highlight from './Highlight';
import SessionActions, { LoadingDots, rowHandlers } from './SessionActions';
import { SessionWarnings } from './SessionCard';
import { sessionStats } from './sessionStats';
import type { SessionItemProps } from './types';

interface SessionRowProps extends SessionItemProps {
  /** Project chip (compact view); omitted in the grouped view. */
  projectTag?: { name: string; hint: string | null } | null;
  /** Current time for the age (null before mount, to match SSR). */
  now: number | null;
}

/**
 * One 28px row (docs/ticket-session-list-toolbar.md §3.2):
 * `[status] label · [project] · [warnings] · age` — the age gives way to the
 * edit/archive actions on hover; the tooltip carries the card's details.
 */
export default function SessionRow(props: SessionRowProps) {
  const { entry, isLive, isViewing, transcriptLoading, lastActiveAt, liveContext, query, projectTag, now } = props;
  const stats = sessionStats(entry, liveContext);
  const { clickable, ...handlers } = rowHandlers(props);
  const label = displayLabel(entry);
  const tooltip = [
    entry.project,
    entry.messageCount != null ? `${entry.messageCount} message${entry.messageCount !== 1 ? 's' : ''}` : null,
    stats.contextTokens > 0
      ? `${formatContext(stats.contextTokens)} context${stats.contextWindow > 0 ? ` (${Math.round(stats.fill * 100)}%)` : ''}`
      : null,
  ].filter(Boolean).join('\n');
  const actions = !!entry.sessionId && !isLive;

  return (
    <div
      {...handlers}
      title={tooltip}
      data-testid="session-row"
      className={`group/session relative flex items-center gap-2 h-7 px-2 mb-0.5 rounded border text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        isViewing ? 'bg-primary/10 border-primary' : 'border-transparent hover:bg-muted'
      } ${clickable ? 'cursor-pointer' : ''}`}
    >
      {/* Status: live > prompt cache fresh > neutral. */}
      <span className="w-3 flex justify-center shrink-0">
        {isLive ? (
          <span className="relative flex h-2 w-2" title="Live">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-green-500"></span>
          </span>
        ) : entry.sessionId ? (
          <FreshnessLeaf
            lastActiveAt={lastActiveAt}
            fallback={<span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />}
          />
        ) : (
          <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />
        )}
      </span>
      <span className={`flex-1 min-w-0 truncate text-foreground ${isLive ? 'font-medium' : ''}`}>
        {query ? <Highlight text={label} query={query} /> : label}
      </span>
      {projectTag && (
        <span className="shrink-0 max-w-[40%] truncate text-[10px] text-muted-foreground bg-muted border border-border rounded px-1 py-px" data-testid="project-tag">
          {projectTag.name}{projectTag.hint ? <span className="font-mono opacity-80"> {projectTag.hint}</span> : null}
        </span>
      )}
      <SessionWarnings numCompactions={stats.numCompactions} contextHigh={stats.contextHigh} fill={stats.fill} />
      {isViewing && transcriptLoading && <LoadingDots />}
      <span className={`shrink-0 w-8 text-right text-xs text-muted-foreground tabular-nums ${actions ? 'group-hover/session:hidden' : ''}`}>
        {now !== null ? formatAge(entry.timestamp, now) : ''}
      </span>
      {actions && <SessionActions {...props} className="hidden group-hover/session:flex shrink-0 -my-1" />}
    </div>
  );
}
