'use client';

import { AlertTriangle, ShieldAlert } from 'lucide-react';
import HistoryTimestamp from '@/components/HistoryTimestamp';
import SmartPath from '@/components/SmartPath';
import FreshnessLeaf from '@/components/FreshnessLeaf';
import AnimatedTokenCount, { formatContext } from '@/components/AnimatedTokenCount';
import { displayLabel } from '@/lib/sessionListView';
import Highlight from './Highlight';
import SessionActions, { LoadingDots, rowHandlers } from './SessionActions';
import { sessionStats } from './sessionStats';
import type { SessionItemProps } from './types';

/** The Cards view's card (today's look; the label is highlighted while filtering). */
export default function SessionCard(props: SessionItemProps) {
  const { entry, isLive, isViewing, transcriptLoading, lastActiveAt, liveContext, query } = props;
  const { contextTokens, contextWindow, fill, contextHigh, numCompactions } = sessionStats(entry, liveContext);
  const { clickable, ...handlers } = rowHandlers(props);
  return (
    <div
      {...handlers}
      className={`group/session relative mb-2 p-3 rounded border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        isViewing
          ? 'bg-primary/10 border-primary'
          : isLive
          ? 'border-green-600/50 hover:border-green-500'
          : 'bg-muted border-border hover:border-ring'
      } ${clickable ? 'cursor-pointer' : ''}`}
    >
      <SessionActions
        {...props}
        className="absolute top-1.5 right-1.5 opacity-0 group-hover/session:opacity-100 transition-opacity z-10"
      />
      <div className="flex justify-between items-start mb-1">
        <div className="flex items-center gap-1.5">
          <HistoryTimestamp timestamp={entry.timestamp} />
          {entry.sessionId && <FreshnessLeaf lastActiveAt={lastActiveAt} live={isLive} />}
        </div>
        <div className="flex items-center gap-1.5">
          {isViewing && transcriptLoading && <LoadingDots />}
          {isLive && (
            <span className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-green-700 bg-green-100 border border-green-300 dark:text-green-400 dark:bg-green-950/60 dark:border-green-700/50 rounded px-1.5 py-0.5">
              <span className="relative flex h-1.5 w-1.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-green-400"></span>
              </span>
              Live
            </span>
          )}
        </div>
      </div>
      <div className="text-sm text-foreground break-words line-clamp-2">
        {query ? <Highlight text={displayLabel(entry)} query={query} /> : (entry.metadata?.label || entry.display)}
      </div>
      {entry.messageCount != null && (
        <div className="mt-1 text-xs text-muted-foreground flex items-center gap-1">
          <span>
            {entry.messageCount} message{entry.messageCount !== 1 ? 's' : ''}
            {contextTokens > 0 && (
              <>
                {', '}
                <AnimatedTokenCount value={contextTokens} format={formatContext} />
                {contextWindow > 0 && (
                  <span className={contextHigh ? 'text-amber-700 dark:text-yellow-500' : undefined}>
                    {' '}({Math.round(fill * 100)}%)
                  </span>
                )}
              </>
            )}
          </span>
          <SessionWarnings numCompactions={numCompactions} contextHigh={contextHigh} fill={fill} />
        </div>
      )}
      <SmartPath path={entry.project} className="mt-1 text-xs text-muted-foreground font-mono" />
    </div>
  );
}

/**
 * Two distinct failure modes, not two severities of one, so rendered
 * independently (a session can be in both at once — the worst state):
 *  - orange shield (compacted): detail was summarised away — a fidelity loss a
 *    restart avoids (compaction already fixed the cost);
 *  - amber triangle (≥ 70% full): approaching the wall — act now.
 */
export function SessionWarnings({ numCompactions, contextHigh, fill }: { numCompactions: number; contextHigh: boolean; fill: number }) {
  return (
    <>
      {numCompactions > 0 && (
        <span
          className="shrink-0"
          title={
            `Context was auto-summarised ${numCompactions} time${numCompactions !== 1 ? 's' : ''} — ` +
            `earlier detail may be lost. Start a new session if you need it.`
          }
        >
          <ShieldAlert className="h-3 w-3 text-orange-700 dark:text-orange-500" />
        </span>
      )}
      {contextHigh && (
        <span
          className="shrink-0"
          title={`Context ${Math.round(fill * 100)}% full — start a new session to avoid losing detail when it is auto-summarised.`}
        >
          <AlertTriangle className="h-3 w-3 text-amber-700 dark:text-yellow-500" />
        </span>
      )}
    </>
  );
}
