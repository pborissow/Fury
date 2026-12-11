import { NextRequest, NextResponse } from 'next/server';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { parseTranscriptJsonl, type TranscriptMessage } from '@/lib/transcriptParser';
import { archiveSessionFromDisk, loadTranscript } from '@/lib/transcriptArchiver';
import { sessionJsonlPath } from '@/lib/sessionPaths';
import { sessionManager } from '@/lib/sessionManager';
import { sdkSessionManager } from '@/lib/sdkSessionManager';
import { fallbackGen, getParsedSession } from '@/lib/transcriptPageCache';
import {
  pickPageStart, snapToTurnStart, turnsBefore,
  type PagedTranscriptResponse, type PlanInfo,
} from '@/lib/transcriptPaging';

export const runtime = 'nodejs';

// How long (ms) since the JSONL was last modified before we consider
// the response "stale" and eligible for an incomplete-response suggestion.
// Claude API delays and conversation compaction can cause gaps of 1+ min.
// Cache parsed history.jsonl keyed by file mtime to avoid re-reading
// the entire file on every /api/transcript request.
let historyCache: {
  mtimeMs: number;
  bySession: Map<string, TranscriptMessage[]>;
} | null = null;

/**
 * When no JSONL transcript exists (pre-persistence sessions), extract
 * whatever user prompts were saved in history.jsonl for this session.
 */
async function getHistoryPrompts(sessionId: string): Promise<TranscriptMessage[]> {
  try {
    const historyPath = join(homedir(), '.claude', 'history.jsonl');
    const fileStat = await fs.stat(historyPath);

    if (!historyCache || historyCache.mtimeMs !== fileStat.mtimeMs) {
      const content = await fs.readFile(historyPath, 'utf-8');
      const lines = content.trim().split('\n');
      const bySession = new Map<string, TranscriptMessage[]>();

      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          if (!entry.sessionId || !entry.display || !entry.display.trim()) continue;
          const trimmed = entry.display.trim();
          if (/^\/[a-z]/i.test(trimmed)) continue;
          if (trimmed.toLowerCase() === 'exit') continue;

          let arr = bySession.get(entry.sessionId);
          if (!arr) {
            arr = [];
            bySession.set(entry.sessionId, arr);
          }
          arr.push({
            role: 'user',
            content: entry.display,
            timestamp: typeof entry.timestamp === 'number'
              ? new Date(entry.timestamp).toISOString()
              : entry.timestamp,
          });
        } catch {
          // Skip unparseable lines
        }
      }

      historyCache = { mtimeMs: fileStat.mtimeMs, bySession };
    }

    return historyCache.bySession.get(sessionId) || [];
  } catch {
    return [];
  }
}

/** Any of these selects paged mode (docs/ticket-chat-transcript-pagination.md §4.2). */
const PAGED_PARAMS = ['page', 'beforeSeq', 'fromSeq', 'includeSeq', 'budget', 'lineChars', 'gen'];

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get('sessionId');
  const project = searchParams.get('project');

  if (!sessionId || !project) {
    return NextResponse.json(
      { error: 'sessionId and project are required' },
      { status: 400 }
    );
  }

  if (PAGED_PARAMS.some(k => searchParams.has(k))) {
    return pagedGET(searchParams, sessionId, project);
  }
  return legacyGET(sessionId, project);
}

/**
 * Legacy mode: the full transcript, plan bubble spliced into `messages`, no
 * `seq`. Unchanged; kept for useLimitHandling and the existing tests.
 */
async function legacyGET(sessionId: string, project: string) {
  try {

    // Sanitize sessionId to prevent path traversal
    const sanitizedSessionId = sessionId.replace(/[^a-zA-Z0-9-]/g, '');

    // Locate the transcript JSONL subst-drive / symlink safe. This replaces a
    // hand-rolled naive→realpath→scan chain that duplicated (and had drifted from)
    // lib/sessionPaths' findSessionJsonlDir.
    const resolvedJsonlPath = sessionJsonlPath(sanitizedSessionId, project);
    let content = '';
    if (resolvedJsonlPath) {
      try {
        content = await fs.readFile(resolvedJsonlPath, 'utf-8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (!content) {
      // JSONL missing — try SQLite archive, then history.jsonl.
      try {
        const archived = await loadTranscript(sanitizedSessionId);
        if (archived && archived.messages.length > 0) {
          return NextResponse.json({
            messages: archived.messages,
            fromArchive: true,
          });
        }
      } catch (archiveErr) {
        console.error('[Transcript API] Archive fallback error:', archiveErr);
      }

      const historyMessages = await getHistoryPrompts(sanitizedSessionId);
      // A missing JSONL does NOT always mean "the CLI never persisted this
      // session": a brand-new session's JSONL only appears a few seconds after
      // the first turn spawns the CLI. If the session is LIVE right now (either
      // backend), this is that startup window — report it as `pending` (benign;
      // the stream buffer paints the in-flight turn) instead of `partial`, which
      // makes ChatTab show the scary "transcripts were not persisted" banner on
      // an actively-streaming session.
      const liveNow = sessionManager.getSessionHealth(sanitizedSessionId).isProcessing
        || sdkSessionManager.isSessionProcessing(sanitizedSessionId)
        || sdkSessionManager.isBackgroundActive(sanitizedSessionId);
      return NextResponse.json({
        messages: historyMessages,
        ...(liveNow ? { pending: true } : { partial: true }),
      });
    }

    // Parse the JSONL using shared parser
    const { messages, planSlug, planInsertAfter, numCompactions, pendingAskUserQuestion, currentModel } = parseTranscriptJsonl(content);

    // If the session wrote a plan file, inject it at the right position
    if (planSlug && planInsertAfter != null) {
      const planPath = join(homedir(), '.claude', 'plans', `${planSlug}.md`);
      try {
        const planContent = await fs.readFile(planPath, 'utf-8');
        if (planContent.trim()) {
          const planMessage: typeof messages[0] = {
            role: 'assistant',
            content: planContent.trim(),
            timestamp: messages[planInsertAfter].timestamp,
          };
          messages.splice(planInsertAfter + 1, 0, planMessage);
        }
      } catch {
        // Plan file doesn't exist or isn't readable — skip
      }
    }

    // --- Unprocessed prompts detection ---
    // history.jsonl entries are written the instant the user hits send,
    // but the JSONL transcript only contains messages that Claude actually
    // processed.  If Claude was interrupted (or the process never started),
    // trailing history prompts won't appear in the JSONL.  Return them
    // separately so the frontend can pre-fill the editor for re-sending.
    //
    // We can't compare counts because the JSONL may contain auto-injected
    // user messages (e.g. "This session is being continued...") that never
    // appear in history.jsonl.  Instead, match by content prefix.
    let unprocessedPrompt: string | undefined;
    const historyPrompts = await getHistoryPrompts(sanitizedSessionId);
    if (historyPrompts.length > 0) {
      const jsonlUserPrefixes = new Set(
        messages
          .filter(m => m.role === 'user')
          .map(m => m.content.substring(0, 150))
      );

      // Walk backwards from the end of history to find the contiguous
      // block of trailing prompts that have no match in the JSONL.
      // Use the last one as the prompt to pre-fill in the editor.
      for (let i = historyPrompts.length - 1; i >= 0; i--) {
        const prefix = historyPrompts[i].content.substring(0, 150);
        if (!jsonlUserPrefixes.has(prefix)) {
          unprocessedPrompt = historyPrompts[i].content;
        } else {
          break;
        }
      }
    }

    // Archive to SQLite (fire-and-forget — never blocks the response). From the
    // FILE, not from this response's copy: the file is canonical
    // (docs/ticket-transcript-rearchive-cost.md §6.9 (a)). This copy carries the
    // plan-mode bubble spliced in above, which file-reading passes don't
    // produce, and mixing the two would shift every later turn_index. The disk
    // pass is a stat() when nothing changed, or an append when the file grew.
    const display = historyPrompts[0]?.content || messages.find(m => m.role === 'user')?.content || sanitizedSessionId;
    archiveSessionFromDisk(sanitizedSessionId, project, display.substring(0, 200), 'route')
      .catch(err => console.error('[Transcript API] Archive error:', err));

    // For a LIVE (managed) session, report the model its next turn will use, not
    // the transcript-derived one: after a mid-session switch the transcript's most
    // recent assistant message still names the OLD model until a turn runs on the
    // new one, which would revert the composer's label on every reload. For a cold
    // or non-SDK session getManagedModel returns null and we keep the transcript
    // model — so a stale persisted override can't permanently mask what actually
    // served the session's turns.
    const liveModel = sdkSessionManager.getManagedModel(sanitizedSessionId);
    const effectiveModel = liveModel || currentModel;

    return NextResponse.json({ messages, unprocessedPrompt, numCompactions, pendingAskUserQuestion, currentModel: effectiveModel });
  } catch (error) {
    console.error('[Transcript API] Error:', error);
    return NextResponse.json(
      { error: 'Failed to load transcript' },
      { status: 500 }
    );
  }
}

// ---- Paged mode (docs/ticket-chat-transcript-pagination.md §4.2) ----

function intParam(params: URLSearchParams, name: string): number | null {
  const raw = params.get(name);
  if (raw == null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

/** The trailing history.jsonl prompts that never reached the JSONL (same rule as legacy mode). */
function findUnprocessedPrompt(messages: TranscriptMessage[], historyPrompts: TranscriptMessage[]): string | undefined {
  if (historyPrompts.length === 0) return undefined;
  const jsonlUserPrefixes = new Set(
    messages.filter(m => m.role === 'user').map(m => m.content.substring(0, 150)),
  );
  let unprocessedPrompt: string | undefined;
  for (let i = historyPrompts.length - 1; i >= 0; i--) {
    const prefix = historyPrompts[i].content.substring(0, 150);
    if (!jsonlUserPrefixes.has(prefix)) unprocessedPrompt = historyPrompts[i].content;
    else break;
  }
  return unprocessedPrompt;
}

type PageMode = 'tail' | 'older' | 'refresh';

interface PageSelection {
  mode: PageMode;
  start: number;
  end: number;
  reset: boolean;
}

/**
 * Which slice of `messages` (the session's full parse, generation `gen`) the
 * request asks for. Every page starts at a turn boundary. A stale `gen` on an
 * older/refresh request yields a fresh tail page flagged `reset`.
 */
function selectPage(params: URLSearchParams, messages: TranscriptMessage[], gen: string): PageSelection {
  const total = messages.length;
  const sizing = { budget: intParam(params, 'budget'), lineChars: intParam(params, 'lineChars') };
  const beforeSeq = intParam(params, 'beforeSeq');
  const fromSeq = intParam(params, 'fromSeq');
  const tail = (): PageSelection => ({ mode: 'tail', start: pickPageStart(messages, total, sizing), end: total, reset: false });

  if (fromSeq == null && beforeSeq == null) return tail();
  if (params.get('gen') !== gen) return { ...tail(), reset: true };

  if (fromSeq != null) {
    // Refresh: everything from the turn boundary at/below fromSeq, no budget.
    return { mode: 'refresh', start: snapToTurnStart(messages, Math.min(fromSeq, total)), end: total, reset: false };
  }
  // Older: the page ending just before beforeSeq (a boundary the client got from us).
  const end = total === 0 ? 0 : beforeSeq! >= total ? total : snapToTurnStart(messages, beforeSeq!);
  let start = pickPageStart(messages, end, sizing);
  const includeSeq = intParam(params, 'includeSeq');
  if (includeSeq != null && includeSeq >= 0 && includeSeq < start) start = snapToTurnStart(messages, includeSeq);
  return { mode: 'older', start, end, reset: false };
}

function pageResponse(
  messages: TranscriptMessage[],
  sel: PageSelection,
  extra: { stableSeq: number; gen: string; plan?: PlanInfo | null },
): PagedTranscriptResponse<TranscriptMessage> {
  return {
    messages: messages.slice(sel.start, sel.end).map((m, i) => ({ ...m, seq: sel.start + i })),
    startSeq: sel.start,
    total: messages.length,
    hasMore: sel.start > 0,
    firstTurnOrdinal: turnsBefore(messages, sel.start),
    stableSeq: extra.stableSeq,
    gen: extra.gen,
    ...(sel.reset ? { reset: true as const } : {}),
    ...(extra.plan ? { plan: extra.plan } : {}),
  };
}

async function pagedGET(params: URLSearchParams, sessionId: string, project: string) {
  try {
    const sanitizedSessionId = sessionId.replace(/[^a-zA-Z0-9-]/g, '');
    const jsonlPath = sessionJsonlPath(sanitizedSessionId, project);
    const parsed = jsonlPath ? await getParsedSession(sanitizedSessionId, jsonlPath) : null;

    if (!parsed || parsed.size === 0) {
      // JSONL missing (or empty) — page the SQLite archive in memory, then
      // fall back to the prompts history.jsonl kept. Same shape either way.
      try {
        const archived = await loadTranscript(sanitizedSessionId);
        if (archived && archived.messages.length > 0) {
          const gen = fallbackGen('archive');
          const sel = selectPage(params, archived.messages, gen);
          return NextResponse.json({
            ...pageResponse(archived.messages, sel, {
              gen,
              stableSeq: snapToTurnStart(archived.messages, archived.messages.length),
            }),
            fromArchive: true,
          });
        }
      } catch (archiveErr) {
        console.error('[Transcript API] Archive fallback error:', archiveErr);
      }

      const historyMessages = await getHistoryPrompts(sanitizedSessionId);
      // See legacy mode: a live session's JSONL may simply not exist YET.
      const liveNow = sessionManager.getSessionHealth(sanitizedSessionId).isProcessing
        || sdkSessionManager.isSessionProcessing(sanitizedSessionId)
        || sdkSessionManager.isBackgroundActive(sanitizedSessionId);
      // History-only responses are tiny: always one page.
      const gen = fallbackGen('history');
      const stale = (params.has('fromSeq') || params.has('beforeSeq')) && params.get('gen') !== gen;
      return NextResponse.json({
        ...pageResponse(historyMessages, { mode: 'tail', start: 0, end: historyMessages.length, reset: stale }, {
          gen,
          stableSeq: snapToTurnStart(historyMessages, historyMessages.length),
        }),
        ...(liveNow ? { pending: true } : { partial: true }),
      });
    }

    const { messages, gen, stableSeq } = parsed;
    const sel = selectPage(params, messages, gen);

    // The plan bubble is NOT spliced into messages (that would shift every later
    // seq): the client inserts it after `afterSeq`.
    let plan: PlanInfo | null = null;
    if (parsed.planSlug && parsed.planInsertAfter != null && messages[parsed.planInsertAfter]) {
      const planPath = join(homedir(), '.claude', 'plans', `${parsed.planSlug}.md`);
      try {
        const planContent = await fs.readFile(planPath, 'utf-8');
        if (planContent.trim()) {
          plan = {
            afterSeq: parsed.planInsertAfter,
            content: planContent.trim(),
            timestamp: messages[parsed.planInsertAfter].timestamp,
          };
        }
      } catch {
        // Plan file doesn't exist or isn't readable — skip
      }
    }

    const historyPrompts = await getHistoryPrompts(sanitizedSessionId);
    const unprocessedPrompt = sel.mode === 'older' ? undefined : findUnprocessedPrompt(messages, historyPrompts);

    // Archive-on-read, as in legacy mode (a stat when nothing changed). Not on
    // older-page requests: scrolling up doesn't change the file.
    if (sel.mode !== 'older') {
      const display = historyPrompts[0]?.content || messages.find(m => m.role === 'user')?.content || sanitizedSessionId;
      archiveSessionFromDisk(sanitizedSessionId, project, display.substring(0, 200), 'route')
        .catch(err => console.error('[Transcript API] Archive error:', err));
    }

    const liveModel = sdkSessionManager.getManagedModel(sanitizedSessionId);
    return NextResponse.json({
      ...pageResponse(messages, sel, { stableSeq, gen, plan }),
      // Session-level fields, computed over the FULL parse, on every response.
      numCompactions: parsed.numCompactions,
      pendingAskUserQuestion: parsed.pendingAskUserQuestion,
      currentModel: liveModel || parsed.currentModel,
      ...(unprocessedPrompt ? { unprocessedPrompt } : {}),
    });
  } catch (error) {
    console.error('[Transcript API] Error:', error);
    return NextResponse.json(
      { error: 'Failed to load transcript' },
      { status: 500 }
    );
  }
}
