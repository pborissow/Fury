import { NextRequest } from 'next/server';
import { readFile, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { loadArchivedSessions, loadArchivedSessionIds } from '@/lib/transcriptArchiver';
import { isInternalProject } from '@/lib/furyHome';
import { withProjectKeys } from '@/lib/projectIdentity';

export const runtime = 'nodejs';

interface HistoryEntry {
  display: string;
  timestamp: number;
  project: string;
  sessionId?: string;
  pastedContents?: Record<string, unknown>;
}

/** Sort order for the session list, and the order cursor paging walks:
 *  most recent first, ties broken by stable id so the sequence is total. */
function byRecencyThenId(
  a: { timestamp: number; cursorId?: string },
  b: { timestamp: number; cursorId?: string },
): number {
  if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
  const ai = String(a.cursorId ?? '');
  const bi = String(b.cursorId ?? '');
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

export async function GET(req: NextRequest) {
  try {
    const historyPath = join(homedir(), '.claude', 'history.jsonl');
    const url = new URL(req.url);
    const limitParam = Number.parseInt(url.searchParams.get('limit') || '', 10);
    const offsetParam = Number.parseInt(url.searchParams.get('offset') || '', 10);
    // No upper clamp: the full list is materialized below regardless of `limit`,
    // so capping it only truncates the caller's view. A refresh that re-requests
    // everything already on screen must never come back short — that silently
    // drops sessions the user has scrolled to.
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 25;
    const offset = Number.isFinite(offsetParam) && offsetParam > 0 ? offsetParam : 0;
    // Opaque cursor: "<timestamp>:<cursorId>". Preferred over `offset` for
    // paging deeper, because offsets shift when a session is prepended or
    // removed mid-scroll and silently skip entries across the seam.
    const cursor = url.searchParams.get('cursor');

    try {
      const content = await readFile(historyPath, 'utf-8');
      const lines = content.trim().split('\n').filter(line => line.trim());

      // Parse each line as JSON, most recent first
      const allEntries: HistoryEntry[] = lines
        .map(line => {
          try {
            return JSON.parse(line) as HistoryEntry;
          } catch (e) {
            console.error('Failed to parse history line:', e);
            return null;
          }
        })
        .filter((entry): entry is HistoryEntry => entry !== null)
        // Stealth sessions never write here (docs/ticket-stealth-sessions.md
        // §2); drop any internal-cwd entry anyway so a regression stays hidden.
        .filter((entry) => !isInternalProject(entry.project))
        .reverse(); // Most recent first

      // Messages that aren't useful as session summaries
      const isSkippableDisplay = (display: string): boolean => {
        const trimmed = display.trim().toLowerCase();
        return trimmed === 'exit' || trimmed.startsWith('/') || trimmed.startsWith('--');
      };

      // Count total messages per session and find best display entry
      const sessionMessageCount = new Map<string, number>();
      const sessionBestEntry = new Map<string, HistoryEntry>();

      for (const entry of allEntries) {
        const key = entry.sessionId || `no-session-${entry.timestamp}`;

        // Count every entry
        sessionMessageCount.set(key, (sessionMessageCount.get(key) || 0) + 1);

        const existing = sessionBestEntry.get(key);
        if (!existing) {
          sessionBestEntry.set(key, entry);
        } else if (isSkippableDisplay(existing.display) && !isSkippableDisplay(entry.display)) {
          sessionBestEntry.set(key, { ...entry, timestamp: existing.timestamp });
        }
      }

      // Sort by timestamp (most recent first), drop sessions with no meaningful messages.
      //
      // `cursorId` is the stable per-session key (sessionId, or a synthetic one
      // for the rare history line without a session). It breaks timestamp ties
      // deterministically so that paging by cursor can't straddle a tie and
      // repeat or skip an entry. Plain < / > is used rather than localeCompare
      // so the sort order and the cursor comparison below agree exactly —
      // locale collation and code-unit order disagree on some inputs.
      let allEntriesFlat = Array.from(sessionBestEntry.entries())
        .filter(([, entry]) => !isSkippableDisplay(entry.display))
        .map(([key, entry]) => ({
          ...entry,
          messageCount: sessionMessageCount.get(key) || 0,
          cursorId: key,
        }))
        .sort(byRecencyThenId);

      // Merge archived sessions from SQLite (surfaces sessions that survived
      // in the DB after Claude deleted the JSONL + history entries)
      try {
        const [archivedSessions, archivedIds] = await Promise.all([
          loadArchivedSessions(),
          loadArchivedSessionIds(),
        ]);

        // Soft-deleted sessions are hidden here, against the list built from
        // history.jsonl — NOT only in loadArchivedSessions (which governs just
        // the DB-merge below). The `status` column is the durable authority on
        // what the sidebar shows; the delete route's history-strip is
        // best-effort (its failure is caught and logged while the route still
        // returns success), and an external `claude --resume <id>` re-appends a
        // history line for an archived session at any time. Filtering on the
        // file's contents alone would let either case resurrect the session.
        // See docs/delete-to-archive.md (trap #1).
        if (archivedIds.size > 0) {
          allEntriesFlat = allEntriesFlat.filter(
            e => !e.sessionId || !archivedIds.has(e.sessionId)
          );
        }

        const existingIds = new Set(allEntriesFlat.map(e => e.sessionId).filter(Boolean));

        // Build a metadata lookup from archived sessions
        const metadataMap = new Map<string, Record<string, unknown>>();
        for (const archived of archivedSessions) {
          if (archived.metadata) {
            metadataMap.set(archived.session_id, archived.metadata);
          }
        }

        // Enrich existing entries with metadata from the DB
        for (const entry of allEntriesFlat) {
          if (entry.sessionId && metadataMap.has(entry.sessionId)) {
            (entry as any).metadata = metadataMap.get(entry.sessionId);
          }
        }

        for (const archived of archivedSessions) {
          if (existingIds.has(archived.session_id)) continue;
          // Same stealth guard as the history.jsonl path above. The archiver
          // refuses internal cwds, so no such row should exist — this keeps a
          // regression there (or a legacy row) out of the sidebar too.
          if (isInternalProject(archived.project)) continue;
          if (isSkippableDisplay(archived.display)) continue;
          allEntriesFlat.push({
            display: archived.display,
            timestamp: archived.updated_at,
            project: archived.project,
            sessionId: archived.session_id,
            cursorId: archived.session_id,
            messageCount: archived.message_count,
            ...(archived.metadata ? { metadata: archived.metadata } : {}),
          } as any);
        }

        // Re-sort after merging (same comparator — cursor paging depends on it)
        allEntriesFlat.sort(byRecencyThenId);
      } catch (archiveErr) {
        // Deliberately fails OPEN: on a DB error we serve the unfiltered
        // history.jsonl list rather than blanking the sidebar. The cost is that
        // an archived session whose history entry outlived the strip can
        // reappear while the DB is unreachable — narrow, and self-correcting on
        // the next successful read. Do not "fix" this by rethrowing or by
        // returning empty: a dead DB must not cost the user their session list.
        console.error('[History] Failed to load archived sessions:', archiveErr);
      }

      const total = allEntriesFlat.length;

      // Resolve the start of the page. A cursor names the LAST entry the client
      // already has; we resume at the first entry that sorts strictly after it.
      // Because that is a value comparison rather than a positional offset, it
      // stays correct when entries are prepended (a new session), removed (an
      // archive), or when the cursor's own entry no longer exists.
      let start = offset;
      if (cursor) {
        const sep = cursor.indexOf(':');
        const cTs = Number(cursor.slice(0, sep));
        const cId = cursor.slice(sep + 1);
        if (sep > 0 && Number.isFinite(cTs)) {
          const idx = allEntriesFlat.findIndex(
            e => e.timestamp < cTs || (e.timestamp === cTs && String(e.cursorId) > cId),
          );
          start = idx < 0 ? total : idx;
        }
      }

      // Reveal support (`until=<sessionId>`): extend the window so the page
      // INCLUDES the named session — the sidebar uses this to scroll a session
      // opened from Search/Stats into view even when it sits several pages
      // deep. Cheap because the full list is already materialized above; +3
      // gives the revealed card a little context below it. Unknown session →
      // behave exactly as without the param.
      const until = url.searchParams.get('until');
      let effectiveLimit = limit;
      if (until) {
        const idx = allEntriesFlat.findIndex(e => e.sessionId === until);
        if (idx >= start) effectiveLimit = Math.max(limit, idx - start + 3);
      }

      // Each entry carries its project's identity (links resolved), so the
      // session list groups a junction/symlink and its target as one project.
      const entries = await withProjectKeys(allEntriesFlat.slice(start, start + effectiveLimit));
      const last = entries[entries.length - 1];
      const nextCursor = last ? `${last.timestamp}:${last.cursorId}` : null;
      const hasMore = start + entries.length < total;

      return new Response(JSON.stringify({ entries, hasMore, total, nextCursor }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      // If file doesn't exist or can't be read, return empty array
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return new Response(JSON.stringify({ entries: [], hasMore: false, total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw error;
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const historyPath = join(homedir(), '.claude', 'history.jsonl');

    try {
      // Clear the history file by writing an empty string
      await writeFile(historyPath, '', 'utf-8');

      return new Response(JSON.stringify({ success: true, message: 'History cleared' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      // If file doesn't exist, that's fine - nothing to clear
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return new Response(JSON.stringify({ success: true, message: 'No history to clear' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw error;
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
