/**
 * Transcript archival layer — persists parsed transcripts to SQLite
 * and retrieves them when the original JSONL files are gone.
 */

import { createHash } from 'crypto';
import { mkdir, open, stat, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { getDb } from './db';
import { eventBus } from './eventBus';
import {
  PARSER_VERSION,
  parseTranscript,
  parseTranscriptJsonl,
  type ParsedTranscript,
  type TranscriptMessage,
  type UsageEvent,
} from './transcriptParser';
import { parseSubagentUsageEvents, subagentsDirFor } from './subagentUsage';
import { projectPathToSlug } from './utils';
import { sessionJsonlPath } from './sessionPaths';
import { deleteSessionImages } from './imageStore';
import { lineMayHaveImage, scrubLinesForArchive } from './imageScrubber';
import { settingsPersistence } from './settingsPersistence';
import { isInternalProject } from './furyHome';
import { log } from './logger';
import {
  ARCHIVE_FORMAT_VERSION,
  archiveMode,
  chainToken,
  evaluateState,
  firstLineDiff,
  firstMessageDiff,
  firstUsageDiff,
  hashRange,
  headWindow,
  readFromView,
  readWhole,
  resumePointDiff,
  sha256,
  splitCompleteLines,
  stateFromRow,
  tailWindow,
  usageSignature,
  verifyEvery,
  withFileView,
  type ArchiveState,
  type FileLines,
  type FileRead,
  type FileView,
  type FullRewriteReason,
  type StateVerdict,
} from './archiveFile';
import {
  beginArchivePass,
  recordArchiveBytes,
  recordArchiveCoalesced,
  recordArchiveRequest,
  recordArchiveRetry,
  recordArchiveRows,
  recordBytesAppended,
  recordFullRewrite,
  recordIfUniqueFailure,
  recordShadowComparison,
  recordVerifyComparison,
  type ArchiveOutcome,
} from './archiveStats';

export interface SessionMetadata {
  label?: string;
  [key: string]: unknown;
}

/**
 * Per-session serialization for `sessions.metadata` read-modify-writes (P3).
 *
 * Every metadata write here is an unguarded SELECT metadata → JSON.parse → set
 * one key → UPDATE the whole blob. Two of them fire back-to-back and unawaited on
 * a single `result` (persistSessionModel + persistSessionContextWindow), and the
 * archive / subagent-refresh paths can overlap with them too. Without a lock both
 * SELECTs can read the same pre-update blob and the second UPDATE clobbers the key
 * the first one wrote — dropping a user's model override or the context window.
 *
 * Same shape as lib/mcpApprove.ts's withLock: a per-key promise chain so all
 * metadata RMWs for one sessionId run strictly sequentially. Different sessions
 * never contend. The tail is swallowed so one failure can't reject the next op.
 */
const metaChains = new Map<string, Promise<unknown>>();

/** Retention probe for GET /api/diagnostics/memory. Read-only. A non-trivial
 *  standing value here means archive operations are queueing behind the lock. */
export function archiverLockStats(): { metaChains: number; archiveSlots: number; archiveQueued: number } {
  let queued = 0;
  for (const slot of archiveSlots.values()) if (slot.queued) queued++;
  return { metaChains: metaChains.size, archiveSlots: archiveSlots.size, archiveQueued: queued };
}
function withSessionMetaLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = metaChains.get(sessionId) ?? Promise.resolve();
  const run = prev.then(fn, fn); // run regardless of the previous op's outcome
  // Prune the map entry once this op is the tail, so it can't grow unbounded
  // across the process life (one entry per distinct session otherwise).
  const tail = run.then(() => {}, () => {});
  metaChains.set(sessionId, tail);
  void tail.then(() => {
    if (metaChains.get(sessionId) === tail) metaChains.delete(sessionId);
  });
  return run;
}

/**
 * Session lifecycle status. 'archived' is a soft delete — the row and all its
 * child data survive intact; only the sidebar hides it. See setSessionStatus.
 */
export type SessionStatus = 'active' | 'archived';

export interface SessionRecord {
  session_id: string;
  project: string;
  display: string;
  message_count: number;
  created_at: number;
  updated_at: number;
  metadata?: SessionMetadata;
  status?: SessionStatus;
}

export function computeHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Check if a session is already archived with the same JSONL content.
 */
export async function isCurrentlyArchived(
  sessionId: string,
  jsonlHash: string
): Promise<boolean> {
  const db = await getDb();
  const row = await db.execute({
    sql: 'SELECT jsonl_hash FROM sessions WHERE session_id = ?',
    args: [sessionId],
  });
  return row.rows.length > 0 && row.rows[0].jsonl_hash === jsonlHash;
}

/**
 * Archive a caller-supplied transcript snapshot to SQLite (a "content job").
 * Skips if the content hash hasn't changed.
 *
 * NO PRODUCTION CALLER since docs/ticket-transcript-rearchive-cost.md §6.9 (a):
 * the file is canonical, so /api/transcript and the boot scan archive through
 * archiveSessionFromDisk. Kept for tests and tooling that archive synthetic
 * content. A content write is a full rewrite that DELETES the session's
 * archive_state in the same batch, so the next disk pass can never append to
 * offsets that don't describe this content.
 *
 * Runs through the per-session archive queue. A queued content job never
 * displaces a queued disk job (the disk job re-reads the file, so it is at
 * least as fresh).
 */
export async function archiveTranscript(
  sessionId: string,
  project: string,
  display: string,
  jsonlContent: string,
  messages: TranscriptMessage[],
  rawLines?: string[],
  skipHashCheck?: boolean,
  opts?: ArchiveTranscriptOpts & {
    /** Telemetry label for docs/ticket-transcript-rearchive-cost.md §4. */
    trigger?: string;
  }
): Promise<void> {
  if (isInternalProject(project)) return; // stealth session — see writeFullArchive
  await enqueueArchive(sessionId, {
    trigger: opts?.trigger ?? 'direct',
    kind: 'content',
    run: () => writeArchive(sessionId, project, display, jsonlContent, messages, rawLines, skipHashCheck, opts),
  });
}

interface ArchiveTranscriptOpts {
    numCompactions?: number;
    totalOutputTokens?: number;
    usageEvents?: UsageEvent[];
    /** Current context occupancy in tokens (parseTranscriptJsonl().contextTokens). */
    contextTokens?: number;
    /** The model's context window. NOT derivable from the JSONL — the transcript
     *  records "claude-opus-4-8" whether or not the [1m] beta was active, and
     *  carries no window field. Supplied by the session manager from the SDK's
     *  `result.modelUsage[model].contextWindow`. When omitted we fall back to
     *  whatever a previous run already stored, so re-archiving never loses it. */
    contextWindow?: number;
}

/** What one archive pass did, for telemetry. */
interface PassResult {
  outcome: ArchiveOutcome;
  /** Bytes read off disk / handed in and hashed. */
  bytesRead?: number;
  /** Bytes run through the transcript parser. */
  bytesParsed?: number;
  /** Rows written (messages + raw_jsonl + usage_events). */
  rows?: number;
  /** Why a full rewrite happened (§6.11). */
  reason?: string;
  /** Bytes newly archived by an incremental pass. */
  bytesAppended?: number;
}

type Stmt = { sql: string; args: any[] };

const USAGE_INSERT_SQL =
  `INSERT OR REPLACE INTO usage_events (session_id, message_id, model, ts, input, output, cache_write, cache_write_5m, cache_write_1h, cache_read, context_window, is_sidechain, agent_id)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** INSERT OR REPLACE one usage row. Sidechain rows carry window 0: a subagent
 *  runs its own context under a possibly different model, so the parent's
 *  window must not be attributed to it (Stats excludes is_sidechain anyway). */
function usageInsert(sessionId: string, u: UsageEvent, contextWindow: number): Stmt {
  return {
    sql: USAGE_INSERT_SQL,
    args: [sessionId, u.messageId, u.model, u.timestamp, u.input, u.output, u.cacheWrite, u.cacheWrite5m, u.cacheWrite1h, u.cacheRead, u.isSidechain ? 0 : contextWindow, u.isSidechain ? 1 : 0, u.agentId ?? null],
  };
}

/**
 * Authoritative DB-leanness guard: strip ALL inline base64 images out of the
 * copy that lands in raw_jsonl (keepRecentTurns:0 semantics). The DB is a
 * downstream fallback that never needs inline vision, so the recent-turn image
 * the LIVE JSONL keeps must NOT be copied verbatim here. Runs on in-memory lines
 * and NEVER touches the live JSONL. In persist mode the bytes are externalized
 * to the per-session store (content-hash keyed, so re-scrubbing is harmless).
 * Line by line (§6.8), so an incremental pass scrubs only what it appends and
 * still matches a full rewrite. Text-only lines pay one substring check.
 */
async function scrubForArchive(sessionId: string, lines: string[]): Promise<string[]> {
  if (!lines.some(lineMayHaveImage)) return lines;
  let persist = false;
  try {
    persist = (await settingsPersistence.loadSettings()).imagePersistence === 'persist';
  } catch (err) {
    console.error('[archive] settings load failed; scrubbing images in ephemeral mode:', err);
  }
  return scrubLinesForArchive(lines, { persist, sessionId });
}

/** Derived metadata an archive write merges into sessions.metadata. */
interface MetaUpdate {
  /** Authoritative count (0 removes the key, so a rewind past a compaction
   *  lowers it); undefined leaves the stored value alone. */
  numCompactions?: number;
  totalOutputTokens?: number;
  contextTokens?: number;
  /** Caller-known window; else the stored one is kept. */
  contextWindow?: number;
  /** usage_events were written: recompute totalTokens from SQL and set hasUsageEvents. */
  usage: boolean;
}

/**
 * Commit an archive write as ONE db.batch (atomic: a failing statement rolls
 * the whole batch back — §7.9), including the merged metadata, under the
 * session's metadata lock so a concurrent persistSessionModel /
 * ContextWindow can neither read a pre-merge blob nor be clobbered (P3).
 *
 * `build` receives the resolved context window (the caller's, else the stored
 * one — the window can't be recovered from the transcript, so re-archiving
 * must never stamp 0 over it) and returns the data statements.
 *
 * totalTokens is summed in SQL over every usage row AFTER the write (§6.6), so
 * it is right for incremental writes too and includes subagent sidecars.
 * Never uses client.transaction(): while one is open every other write on the
 * shared client fails with SQLITE_BUSY (§7.9).
 */
async function commitArchiveBatch(
  sessionId: string,
  meta: MetaUpdate,
  build: (contextWindow: number) => Stmt[],
): Promise<void> {
  await withSessionMetaLock(sessionId, async () => {
    const db = await getDb();
    const prior = await db.execute({ sql: 'SELECT metadata FROM sessions WHERE session_id = ?', args: [sessionId] });
    let stored: Record<string, unknown> = {};
    if (prior.rows[0]?.metadata) {
      try { stored = JSON.parse(prior.rows[0].metadata as string); } catch { /* keep {} */ }
    }
    let contextWindow = meta.contextWindow ?? 0;
    if (!(contextWindow > 0)) {
      const w = stored.contextWindow;
      contextWindow = typeof w === 'number' && isFinite(w) && w > 0 ? w : 0;
    }
    const stmts = build(contextWindow);

    const m: Record<string, unknown> = { ...stored };
    if (typeof meta.numCompactions === 'number') {
      if (meta.numCompactions > 0) m.numCompactions = meta.numCompactions;
      else delete m.numCompactions;
      delete m.hasCompaction; // clean up old key if present
    }
    if (typeof meta.totalOutputTokens === 'number') m.totalOutputTokens = meta.totalOutputTokens;
    // Current context occupancy + the window it's measured against. The session
    // list renders these directly. contextWindow stays absent when unknown.
    if (typeof meta.contextTokens === 'number') m.contextTokens = meta.contextTokens;
    if (contextWindow > 0) m.contextWindow = contextWindow;
    if (Object.keys(m).length > 0) {
      stmts.push({ sql: 'UPDATE sessions SET metadata = ? WHERE session_id = ?', args: [JSON.stringify(m), sessionId] });
    }
    if (meta.usage) {
      // Marks usage_events as populated (so the backfill skips it) and stores the
      // total billed tokens — input + output + cache write + cache read, main
      // thread AND subagents — so the session list matches the Stats aggregate.
      stmts.push({
        sql: `UPDATE sessions SET metadata = json_set(COALESCE(metadata, '{}'),
                '$.totalTokens', (SELECT COALESCE(SUM(input + output + cache_write + cache_read), 0) FROM usage_events WHERE session_id = ?),
                '$.hasUsageEvents', json('true'))
              WHERE session_id = ?`,
        args: [sessionId, sessionId],
      });
    }
    await db.batch(stmts, 'write');
  });
}

/** archive_state upsert. */
function stateUpsert(sessionId: string, s: ArchiveState, now: number): Stmt {
  return {
    sql: `INSERT INTO archive_state (session_id, format_version, parser_version, token, archived_bytes, archived_lines,
            head_hash, tail_hash, file_mtime_ms, resume_bytes, resume_line, resume_msg_index, resume_seed, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            format_version = excluded.format_version, parser_version = excluded.parser_version,
            token = excluded.token, archived_bytes = excluded.archived_bytes, archived_lines = excluded.archived_lines,
            head_hash = excluded.head_hash, tail_hash = excluded.tail_hash, file_mtime_ms = excluded.file_mtime_ms,
            resume_bytes = excluded.resume_bytes, resume_line = excluded.resume_line,
            resume_msg_index = excluded.resume_msg_index, resume_seed = excluded.resume_seed,
            updated_at = excluded.updated_at`,
    args: [sessionId, s.formatVersion, s.parserVersion, s.token, s.archivedBytes, s.archivedLines,
      s.headHash, s.tailHash, s.fileMtimeMs, s.resumeBytes, s.resumeLine, s.resumeMsgIndex,
      JSON.stringify(s.resumeSeed), now],
  };
}

interface FullArchiveInput {
  sessionId: string;
  project: string;
  display: string;
  /** New sessions.jsonl_hash (= archive_state.token when `state` is given). */
  token: string;
  messages: TranscriptMessage[];
  /** raw_jsonl rows, ALREADY scrubbed. */
  lines: string[];
  /** Main-thread + inline-sidechain + sidecar usage. Undefined = leave usage_events alone. */
  usageEvents?: UsageEvent[];
  meta: Omit<MetaUpdate, 'usage'>;
  /** State to store with the rewrite; null deletes the row (content path). */
  state: ArchiveState | null;
}

/**
 * A full rewrite: replace every messages / raw_jsonl (/ usage_events) row of
 * the session, in ONE atomic batch (§6.5) — no more 500-row chunks, so a
 * concurrent reader can never see a half-written archive. Only ever runs inside
 * the session's archive queue.
 */
async function writeFullArchive(input: FullArchiveInput): Promise<PassResult> {
  const { sessionId, project, display, token, messages, lines, usageEvents, state } = input;
  // Stealth sessions (cwd under ~/.fury/internal/) never get a sessions row. That
  // one refusal is what keeps them out of search, the Stats session table and the
  // history DB-merge. docs/ticket-stealth-sessions.md §2. Every archive write
  // funnels through here, so no path can bypass it; the public entry points
  // also return early, so a stealth transcript is never queued or read.
  if (isInternalProject(project)) return { outcome: 'empty' };

  const db = await getDb();
  const now = Date.now();

  // created_at: keep existing if present, otherwise the earliest message timestamp.
  const existing = await db.execute({ sql: 'SELECT created_at FROM sessions WHERE session_id = ?', args: [sessionId] });
  const createdAt = existing.rows.length > 0
    ? (existing.rows[0].created_at as number)
    : (messages.length > 0 ? new Date(messages[0].timestamp).getTime() || now : now);

  // Shrink guard: refuse to overwrite the archive when the incoming transcript
  // has fewer messages than what's archived AND the shrink looks catastrophic
  // rather than a user-initiated rewind:
  //   - Empty incoming over a non-empty archive (CLI cleaned up the JSONL and a
  //     resume recreated an empty file).
  //   - Smaller incoming whose first message is NEWER than what's archived (the
  //     original head was lost — not a prefix).
  // A real rewind preserves the first message, so it is allowed.
  const archivedSnapshot = await db.execute({
    sql: 'SELECT COUNT(*) AS cnt, MIN(timestamp) AS first_ts FROM messages WHERE session_id = ?',
    args: [sessionId],
  });
  const archivedCount = Number(archivedSnapshot.rows[0]?.cnt ?? 0);
  const archivedFirstTs = archivedSnapshot.rows[0]?.first_ts as string | undefined;
  if (
    archivedCount > 0 &&
    messages.length < archivedCount &&
    (messages.length === 0 || (archivedFirstTs && messages[0].timestamp > archivedFirstTs))
  ) {
    console.warn(
      `[archiveTranscript] REFUSING destructive overwrite for session ${sessionId}: ` +
      `incoming ${messages.length} msgs` +
      (messages.length > 0 ? ` starting ${messages[0].timestamp}` : ' (empty)') + `, ` +
      `archived ${archivedCount} msgs starting ${archivedFirstTs}. ` +
      `Looks like catastrophic shrink (JSONL recreated). Keeping archive intact.`
    );
    return { outcome: 'refused' };
  }

  let rows = 0;
  await commitArchiveBatch(sessionId, { ...input.meta, usage: Array.isArray(usageEvents) }, (contextWindow) => {
    // NOTE: `status` is deliberately absent from both the INSERT column list and
    // the DO UPDATE set-list, and must stay that way: re-archiving an archived
    // session must not resurrect it into the sidebar. docs/delete-to-archive.md (trap #2).
    const stmts: Stmt[] = [
      {
        sql: `INSERT INTO sessions (session_id, project, display, message_count, created_at, updated_at, jsonl_hash)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(session_id) DO UPDATE SET
                project = excluded.project,
                display = excluded.display,
                message_count = excluded.message_count,
                updated_at = excluded.updated_at,
                jsonl_hash = excluded.jsonl_hash`,
        args: [sessionId, project, display.substring(0, 200), messages.length, createdAt, now, token],
      },
      { sql: 'DELETE FROM messages WHERE session_id = ?', args: [sessionId] },
      { sql: 'DELETE FROM raw_jsonl WHERE session_id = ?', args: [sessionId] },
    ];
    // Only wipe usage_events when the caller provides a fresh set — a usage-less
    // call must not silently clear the analytics data.
    if (usageEvents) stmts.push({ sql: 'DELETE FROM usage_events WHERE session_id = ?', args: [sessionId] });
    for (let i = 0; i < messages.length; i++) {
      stmts.push({
        sql: 'INSERT INTO messages (session_id, role, content, timestamp, turn_index) VALUES (?, ?, ?, ?, ?)',
        args: [sessionId, messages[i].role, messages[i].content, messages[i].timestamp, i],
      });
    }
    for (let i = 0; i < lines.length; i++) {
      stmts.push({
        sql: 'INSERT INTO raw_jsonl (session_id, line_number, content) VALUES (?, ?, ?)',
        args: [sessionId, i, lines[i]],
      });
    }
    if (usageEvents) for (const u of usageEvents) stmts.push(usageInsert(sessionId, u, contextWindow));
    stmts.push(state
      ? stateUpsert(sessionId, state, now)
      : { sql: 'DELETE FROM archive_state WHERE session_id = ?', args: [sessionId] });
    rows = messages.length + lines.length + (usageEvents?.length ?? 0);
    return stmts;
  });
  return { outcome: 'rewritten', rows };
}

/**
 * The content-job write (archiveTranscript). A full rewrite of caller-supplied
 * content, with no archive_state (see archiveTranscript).
 */
async function writeArchive(
  sessionId: string,
  project: string,
  display: string,
  jsonlContent: string,
  messages: TranscriptMessage[],
  rawLines?: string[],
  skipHashCheck?: boolean,
  opts?: ArchiveTranscriptOpts,
): Promise<PassResult> {
  if (isInternalProject(project)) return { outcome: 'empty' };
  const hash = computeHash(jsonlContent);
  if (!skipHashCheck && await isCurrentlyArchived(sessionId, hash)) return { outcome: 'skipped' };

  // Fold in subagent (sidechain) usage from the sidecar transcripts — only when
  // the caller passed a main-thread set, so a usage-less call stays usage-less.
  const usageEvents = opts?.usageEvents
    ? [...opts.usageEvents, ...(await parseSubagentUsageEvents(subagentsDirFor(sessionId, project)))]
    : undefined;
  const lines = await scrubForArchive(sessionId, rawLines ?? jsonlContent.split('\n').filter(l => l.trim()));
  const r = await writeFullArchive({
    sessionId, project, display, token: hash, messages, lines, usageEvents, state: null,
    meta: {
      numCompactions: opts?.numCompactions,
      totalOutputTokens: opts?.totalOutputTokens,
      contextTokens: opts?.contextTokens,
      contextWindow: opts?.contextWindow,
    },
  });
  if (r.outcome === 'rewritten') {
    r.reason = 'content';
    if (usageEvents) noteSidecars(sessionId, hash, usageEvents.filter(u => u.agentId));
  }
  return r;
}

// ---- Subagent sidecar usage (§6.7) ----

/**
 * What this process last wrote for each session's sidecar rows: one signature
 * PER SUBAGENT (agent_id), keyed by the archive token it was written under.
 *
 * Lets a pass rewrite only the agents whose usage changed. A heavily delegated
 * session can carry thousands of sidecar rows (one observed: ~57 agents, ~5,600
 * rows), and while its subagents run, a single-agent change used to delete and
 * re-insert all of them on every pass (600–2,500 ms passes).
 *
 * Only trusted while the token still matches sessions.jsonl_hash: any archive
 * write this process didn't make changes the token, and an unknown or stale
 * note falls back to replacing every sidecar row, as before.
 */
interface SidecarNote {
  token: string;
  /** agent_id → signature of that agent's rows as written. */
  agents: Map<string, string>;
}
// Pinned to globalThis like the archive queue: server.ts (tsx) and the Next
// bundle each load their own copy of this module, and both write through the
// one shared queue — a per-copy note would always look stale to the other copy
// and force a full sidecar replace on every pass it runs.
const SIDECAR_NOTES_KEY = '__fury_archive_sidecar_notes__';
const sidecarNotes: Map<string, SidecarNote> =
  (globalThis as any)[SIDECAR_NOTES_KEY] ?? ((globalThis as any)[SIDECAR_NOTES_KEY] = new Map());
const SIDECAR_NOTES_MAX = 5000;

function groupByAgent(events: UsageEvent[]): Map<string, UsageEvent[]> {
  const groups = new Map<string, UsageEvent[]>();
  for (const u of events) {
    const key = u.agentId ?? '';
    const g = groups.get(key);
    if (g) g.push(u); else groups.set(key, [u]);
  }
  return groups;
}

function agentSignatures(groups: Map<string, UsageEvent[]>): Map<string, string> {
  const sigs = new Map<string, string>();
  for (const [agent, evs] of groups) sigs.set(agent, sha256(evs.map(usageSignature).sort().join('\n')));
  return sigs;
}

/** Record what was just committed. Call only AFTER the batch succeeded. */
function noteSidecars(sessionId: string, token: string | null, events: UsageEvent[]): void {
  if (!token) { sidecarNotes.delete(sessionId); return; }
  if (sidecarNotes.size >= SIDECAR_NOTES_MAX) sidecarNotes.clear();
  sidecarNotes.set(sessionId, { token, agents: agentSignatures(groupByAgent(events)) });
}

/**
 * Statements that bring the session's sidecar rows (agent_id set) from what was
 * last written to `events` — never touching the inline sidechain rows parsed
 * from the main transcript. Per agent when the note is trustworthy (only the
 * agents that changed or disappeared); otherwise a full sidecar replace.
 * `changed` false means the rows already match and nothing needs writing.
 */
function sidecarUpdate(
  sessionId: string,
  token: string | null,
  events: UsageEvent[],
): { stmts: Stmt[]; rows: number; changed: boolean } {
  const groups = groupByAgent(events);
  const prev = sidecarNotes.get(sessionId);
  if (!prev || !token || prev.token !== token) {
    const stmts: Stmt[] = [{
      sql: 'DELETE FROM usage_events WHERE session_id = ? AND is_sidechain = 1 AND agent_id IS NOT NULL',
      args: [sessionId],
    }];
    for (const u of events) stmts.push(usageInsert(sessionId, u, 0));
    return { stmts, rows: events.length, changed: true };
  }
  const sigs = agentSignatures(groups);
  const touched = new Set<string>();
  for (const [agent, sig] of sigs) if (prev.agents.get(agent) !== sig) touched.add(agent);
  for (const agent of prev.agents.keys()) if (!sigs.has(agent)) touched.add(agent);
  if (touched.size === 0) return { stmts: [], rows: 0, changed: false };
  const stmts: Stmt[] = [];
  let rows = 0;
  for (const agent of touched) {
    stmts.push({
      sql: 'DELETE FROM usage_events WHERE session_id = ? AND is_sidechain = 1 AND agent_id = ?',
      args: [sessionId, agent],
    });
    for (const u of groups.get(agent) ?? []) { stmts.push(usageInsert(sessionId, u, 0)); rows++; }
  }
  return { stmts, rows, changed: true };
}

/**
 * Refresh ONLY a session's subagent (sidecar) usage_events from the current
 * sidecar transcripts — WITHOUT re-reading the (possibly huge) main JSONL or
 * rewriting messages/raw_jsonl.
 *
 * Captures trailing subagent tokens that finished AFTER the session's last
 * main-thread turn — a session killed mid-background, or a detached Monitor that
 * outlives the last turn — which no main-JSONL change would archive
 * (docs/ticket-stats-undercount-subagent-tokens.md).
 *
 * Runs through the per-session archive queue (§6.7), so it is never a second
 * writer of usage_events alongside an archive pass. Replaces only sidecar rows
 * (agent_id IS NOT NULL); inline sidechain rows from older transcripts belong to
 * the main-transcript archive and are kept. No-op when the session isn't
 * archived yet. Keeps metadata.totalTokens in sync so the sidebar matches Stats.
 */
export function refreshSubagentUsage(sessionId: string, project: string): Promise<void> {
  if (isInternalProject(project)) return Promise.resolve();
  return enqueueArchive(sessionId, {
    trigger: 'subagents',
    kind: 'subagents',
    run: () => refreshSidecarsPass(sessionId, project),
  });
}

async function refreshSidecarsPass(sessionId: string, project: string): Promise<PassResult> {
  const db = await getDb();
  // Only touch sessions we've archived — usage_events FKs to sessions.
  const sess = await db.execute({ sql: 'SELECT jsonl_hash FROM sessions WHERE session_id = ?', args: [sessionId] });
  if (!sess.rows.length) return { outcome: 'empty' };
  const token = (sess.rows[0].jsonl_hash as string | null) ?? null;
  const events = await parseSubagentUsageEvents(subagentsDirFor(sessionId, project));
  const upd = sidecarUpdate(sessionId, token, events);
  if (!upd.changed) return { outcome: 'skipped' };
  await commitArchiveBatch(sessionId, { usage: true }, () => upd.stmts);
  noteSidecars(sessionId, token, events);
  return { outcome: 'refreshed', rows: upd.rows };
}

/**
 * Persist a session's model override (the catalog id the user picked, e.g.
 * 'haiku' or 'opus[1m]'; undefined = follow the CLI default).
 *
 * The override otherwise lives only in sdkSessionManager's in-memory map, so a
 * server restart drops it and the session silently reverts to the default on its
 * next turn — the exact drift the override exists to prevent. It's stored beside
 * contextWindow because it has the same property: chosen at runtime and
 * unrecoverable from the transcript, which logs the model that SERVED each turn,
 * never the one that was selected (they differ under a fallbackModel demotion).
 *
 * Best-effort: a failure costs the override across a restart, never a turn.
 * Safe to call on every result — it no-ops when the stored value is unchanged.
 */
export async function persistSessionModel(
  sessionId: string,
  model: string | undefined
): Promise<void> {
  try {
    await withSessionMetaLock(sessionId, async () => {
      const db = await getDb();
      const row = await db.execute({
        sql: 'SELECT metadata FROM sessions WHERE session_id = ?',
        args: [sessionId],
      });
      // Same as persistSessionContextWindow: the row may not exist yet on the
      // first turn (the archiver creates it), so callers re-persist on later
      // results rather than gating on change alone.
      if (row.rows.length === 0) return;
      let meta: Record<string, unknown> = {};
      if (row.rows[0]?.metadata) {
        try { meta = JSON.parse(row.rows[0].metadata as string); } catch {}
      }
      const stored = typeof meta.model === 'string' ? meta.model : undefined;
      if (stored === model) return;
      // Delete rather than store null: "no override" and "key absent" mean the
      // same thing, and loadSessionModel only trusts a string.
      if (model === undefined) delete meta.model;
      else meta.model = model;
      await db.execute({
        sql: 'UPDATE sessions SET metadata = ? WHERE session_id = ?',
        args: [JSON.stringify(meta), sessionId],
      });
    });
  } catch (err) {
    console.warn(`[persistSessionModel] failed for ${sessionId}:`, err);
  }
}

/**
 * Parsed sessions.metadata for a session, or null when there's no row yet /
 * it's unreadable. The single read behind the typed loaders below — callers
 * needing several fields should use this directly rather than one query each.
 */
export async function loadSessionMeta(sessionId: string): Promise<Record<string, unknown> | null> {
  try {
    const db = await getDb();
    const row = await db.execute({
      sql: 'SELECT metadata FROM sessions WHERE session_id = ?',
      args: [sessionId],
    });
    if (row.rows.length === 0 || !row.rows[0]?.metadata) return null;
    return JSON.parse(row.rows[0].metadata as string);
  } catch (err) {
    console.warn(`[loadSessionMeta] failed for ${sessionId}:`, err);
    return null;
  }
}

/** The persisted model override for a session, or null if none/unreadable. */
export async function loadSessionModel(sessionId: string): Promise<string | null> {
  return modelFromMeta(await loadSessionMeta(sessionId));
}

/** The model override held in an already-loaded metadata blob. */
export function modelFromMeta(meta: Record<string, unknown> | null): string | null {
  const m = meta?.model;
  return typeof m === 'string' && m ? m : null;
}

/**
 * The context occupancy (latest call's prompt size) held in an already-loaded
 * metadata blob — written by the archiver, and the only source once a session
 * is no longer in the manager's memory.
 */
export function contextTokensFromMeta(meta: Record<string, unknown> | null): number {
  const t = meta?.contextTokens;
  return typeof t === 'number' && t > 0 ? t : 0;
}

/**
 * Persist a session's context window onto its metadata.
 *
 * The window is only ever reported by the running CLI/SDK (on the `result`
 * envelope's modelUsage) and is unrecoverable from the transcript afterwards —
 * the JSONL logs "claude-opus-4-8" whether or not the [1m] beta was active and
 * carries no window field. Capturing it here is what lets an archived session
 * render a fill %; without it the list shows context size only.
 *
 * Best-effort: a failure costs a fill bar, never a turn. Safe to call on every
 * result — it no-ops when the value is unchanged.
 */
export async function persistSessionContextWindow(
  sessionId: string,
  contextWindow: number
): Promise<void> {
  if (!(contextWindow > 0)) return;
  try {
    await withSessionMetaLock(sessionId, async () => {
      const db = await getDb();
      const row = await db.execute({
        sql: 'SELECT metadata FROM sessions WHERE session_id = ?',
        args: [sessionId],
      });
      // The row may not exist yet on a session's first turn; the archiver creates
      // it and the next result persists the window.
      if (row.rows.length === 0) return;
      let meta: Record<string, unknown> = {};
      if (row.rows[0]?.metadata) {
        try { meta = JSON.parse(row.rows[0].metadata as string); } catch {}
      }
      if (meta.contextWindow === contextWindow) return;
      meta.contextWindow = contextWindow;
      await db.execute({
        sql: 'UPDATE sessions SET metadata = ? WHERE session_id = ?',
        args: [JSON.stringify(meta), sessionId],
      });
    });
  } catch (err) {
    console.warn(`[persistSessionContextWindow] failed for ${sessionId}:`, err);
  }
}

/**
 * Load a transcript from the archive. Returns null if not found.
 */
export async function loadTranscript(
  sessionId: string
): Promise<{ messages: TranscriptMessage[]; rawLines: string[] } | null> {
  const db = await getDb();

  const msgResult = await db.execute({
    sql: 'SELECT role, content, timestamp FROM messages WHERE session_id = ? ORDER BY turn_index',
    args: [sessionId],
  });

  if (msgResult.rows.length === 0) return null;

  const messages: TranscriptMessage[] = msgResult.rows.map(row => ({
    role: row.role as 'user' | 'assistant',
    content: row.content as string,
    timestamp: row.timestamp as string,
  }));

  const rawResult = await db.execute({
    sql: 'SELECT content FROM raw_jsonl WHERE session_id = ? ORDER BY line_number',
    args: [sessionId],
  });

  const rawLines = rawResult.rows.map(row => row.content as string);

  // The messages table has no images column (no schema change for this
  // feature — the JSONL is the source of truth). Re-derive image parts from the
  // stored raw_jsonl so a file-gone session still renders thumbnail refs.
  //
  // Joined by (role, timestamp) — NOT by array index. The stored rows are not
  // guaranteed to mirror a fresh reparse one-to-one: /api/transcript splices a
  // synthetic plan-mode assistant bubble into the array it archives (raw_jsonl
  // can't reproduce it), and rows archived by an older parser may lack
  // array-form user turns entirely. An index zip guarded by an exact count
  // match silently disabled enrichment for exactly those sessions; the keyed
  // join enriches every row it CAN match and ignores the rest. Duplicate keys
  // are consumed in order (queue) so twin-timestamped messages stay aligned.
  // (Post-archive purge means the bytes 404 → placeholder chip; intended.)
  //
  // The table has no columns for the AskUserQuestion flags either (askQuestion /
  // askAnswer). Without them a question row reads as Claude's final reply and
  // the answer as a new user prompt — splitting the turn and shifting rewind
  // numbering for every later turn. Restored from the same reparse; see
  // restoreAskFlags for why that join is keyed on content, not timestamp.
  if (rawLines.length > 0) {
    const joined = rawLines.join('\n');
    // Cheap gates: skip the full reparse when neither enrichment can apply.
    const mayHaveImages = joined.includes('fury-img://')
      || joined.includes('"type":"image"') || joined.includes('"type": "image"');
    const mayHaveAsk = joined.includes('AskUserQuestion');
    if (mayHaveImages || mayHaveAsk) {
      let reparsed: TranscriptMessage[] | null = null;
      try {
        reparsed = parseTranscriptJsonl(joined).messages;
      } catch {
        // Best-effort enrichment — fall back to the plain rows.
      }
      if (reparsed && mayHaveImages) {
        const byKey = new Map<string, TranscriptMessage[]>();
        for (const m of reparsed) {
          if (!m.images?.length) continue;
          const key = `${m.role}|${m.timestamp}`;
          const q = byKey.get(key);
          if (q) q.push(m); else byKey.set(key, [m]);
        }
        for (const msg of messages) {
          const q = byKey.get(`${msg.role}|${msg.timestamp}`);
          const match = q?.shift();
          if (match?.images) msg.images = match.images;
        }
      }
      if (reparsed && mayHaveAsk) restoreAskFlags(messages, reparsed);
    }
  }

  return { messages, rawLines };
}

/**
 * Copy the AskUserQuestion flags (askQuestion / askAnswer) from a fresh reparse
 * of raw_jsonl onto the archived rows, which can't store them.
 *
 * The archived rows stay the source of truth rather than being replaced by the
 * reparse: they include the plan-mode bubble /api/transcript splices in from the
 * plan file, which raw_jsonl can't reproduce (and the file may be gone too).
 *
 * Joined on role + timestamp + content, consuming duplicates in order. Both
 * halves of the key matter:
 *  - timestamp: rows archived before question/answer rows existed LACK the
 *    exchange a fresh reparse now produces. With content alone, that unarchived
 *    answer (say "Yes") matched the next stored row with the same text — a real
 *    later prompt — flagging it, absorbing it into the previous turn and shifting
 *    rewind numbering. An answer carries its own entry's timestamp, which a later
 *    prompt can't share.
 *  - content: a question row carries the time it was ASKED, which can equal the
 *    preamble's timestamp (same assistant entry); content keeps them apart.
 * Every reparsed message is queued, flagged or not, so an ordinary message never
 * steals a flag from a duplicate-keyed neighbour. Rows with no reparse
 * counterpart (the plan bubble, rows from an older parser) are left as-is.
 */
export function restoreAskFlags(stored: TranscriptMessage[], reparsed: TranscriptMessage[]): void {
  const keyOf = (m: TranscriptMessage) => `${m.role}\u0000${m.timestamp}\u0000${m.content}`;
  const byKey = new Map<string, TranscriptMessage[]>();
  for (const m of reparsed) {
    const key = keyOf(m);
    const q = byKey.get(key);
    if (q) q.push(m); else byKey.set(key, [m]);
  }
  for (const msg of stored) {
    const match = byKey.get(keyOf(msg))?.shift();
    if (match?.askQuestion) msg.askQuestion = true;
    if (match?.askAnswer) msg.askAnswer = true;
  }
}

/**
 * Restore a session JSONL on disk from the SQLite archive. Used to make
 * "resume" actually resume after Claude CLI's 30-day cleanup deletes the
 * original JSONL. Returns the path on success, null if the archive has
 * nothing for this session or if writing failed.
 *
 * Writes the slug directory derived from `projectPath`. The caller is
 * responsible for not clobbering an already-existing JSONL — this function
 * checks and refuses to overwrite.
 */
export async function restoreJsonlFromArchive(
  sessionId: string,
  projectPath: string,
): Promise<string | null> {
  const archived = await loadTranscript(sessionId);
  if (!archived || archived.rawLines.length === 0) return null;

  // Write to the CANONICAL dir the CLI will use, not the caller's projectPath
  // slug. On a Windows subst-mapped drive the two differ (`C:\Users\…` vs the
  // `U:\…` the CLI recorded), and the CLI — which Fury spawns with the cwd stored
  // INSIDE this transcript — reads/writes the canonical slug. Writing the restore
  // under the naive slug would strand it in a dir the CLI ignores while
  // findSessionJsonlDir's tier-1 (naive slug, checked first) still surfaces it
  // ahead of the CLI's real copy — the divergence #2 was about, on the write side.
  // The cwd is on the transcript's own entries, so read it back from the content.
  let canonicalCwd = projectPath;
  for (const line of archived.rawLines.slice(0, 50)) {
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.cwd === 'string' && entry.cwd) { canonicalCwd = entry.cwd; break; }
    } catch { /* skip non-JSON / partial line */ }
  }
  const slug = projectPathToSlug(canonicalCwd);
  const dir = join(homedir(), '.claude', 'projects', slug);
  const jsonlPath = join(dir, `${sessionId}.jsonl`);

  try {
    // Don't clobber an existing JSONL — caller should have checked, but be safe.
    await stat(jsonlPath).then(
      () => { throw new Error('JSONL already exists; refusing to overwrite'); },
      (err: any) => { if (err.code !== 'ENOENT') throw err; },
    );
    await mkdir(dir, { recursive: true });
    await writeFile(jsonlPath, archived.rawLines.join('\n') + '\n', 'utf-8');
    console.log(`[restoreJsonlFromArchive] Wrote ${archived.rawLines.length} lines to ${jsonlPath}`);
    return jsonlPath;
  } catch (err) {
    console.error('[restoreJsonlFromArchive] Failed:', err);
    return null;
  }
}

/**
 * Load archived sessions for the history list.
 *
 * Defaults to active sessions only. This filter is load-bearing: /api/history
 * merges these rows in specifically to surface sessions whose JSONL file is gone
 * but whose DB row survives — which is *exactly* the shape of an archived
 * session (row kept, file deleted). Without it every archived session would
 * reappear in the sidebar on the next history refresh and archiving would look
 * like a no-op. See docs/delete-to-archive.md (trap #1).
 *
 * Pass `includeArchived` to get every status (a future restore UI will want it).
 * Legacy pre-migration rows are covered by the column's 'active' default.
 */
export async function loadArchivedSessions(opts?: {
  limit?: number;
  offset?: number;
  project?: string;
  /** Include soft-deleted ('archived') sessions. Default: active only. */
  includeArchived?: boolean;
}): Promise<SessionRecord[]> {
  const db = await getDb();
  const limit = opts?.limit ?? 200;
  const offset = opts?.offset ?? 0;

  let sql = 'SELECT session_id, project, display, message_count, created_at, updated_at, metadata, status FROM sessions';
  const args: any[] = [];
  const where: string[] = [];

  if (!opts?.includeArchived) {
    where.push("status = 'active'");
  }
  if (opts?.project) {
    where.push('project = ?');
    args.push(opts.project);
  }
  if (where.length > 0) {
    sql += ' WHERE ' + where.join(' AND ');
  }

  sql += ' ORDER BY updated_at DESC LIMIT ? OFFSET ?';
  args.push(limit, offset);

  const result = await db.execute({ sql, args });

  return result.rows.map(row => {
    let metadata: SessionMetadata | undefined;
    if (row.metadata) {
      try { metadata = JSON.parse(row.metadata as string); } catch { /* ignore bad JSON */ }
    }
    return {
      session_id: row.session_id as string,
      project: row.project as string,
      display: row.display as string,
      message_count: row.message_count as number,
      created_at: row.created_at as number,
      updated_at: row.updated_at as number,
      metadata,
      status: row.status as SessionStatus,
    };
  });
}

/**
 * The session_ids of every soft-deleted session.
 *
 * The sidebar's authority on what's hidden. /api/history builds its primary list
 * from history.jsonl, which carries no status, so the DB flag has to be applied
 * to that list explicitly — otherwise hiding an archived session depends
 * entirely on the delete route's best-effort history-strip having succeeded, and
 * an archived session whose history entry survives (failed strip; or an external
 * `claude --resume <id>` appending a fresh line) renders in the sidebar forever.
 *
 * Deliberately NOT loadArchivedSessions({ includeArchived: true }) partitioned
 * in JS: that applies its LIMIT in SQL, so archived rows would eat the budget
 * and silently drop active sessions off the end of the sidebar. This is an
 * unbounded single-column read covered by idx_sessions_status.
 */
export async function loadArchivedSessionIds(): Promise<Set<string>> {
  const db = await getDb();
  const result = await db.execute(
    "SELECT session_id FROM sessions WHERE status = 'archived'"
  );
  return new Set(result.rows.map(row => row.session_id as string));
}

/**
 * Update the metadata JSON for a session (merges with existing metadata).
 */
export async function updateSessionMetadata(sessionId: string, patch: Partial<SessionMetadata>): Promise<void> {
  // Serialize against the other metadata writers (P3) so a concurrent
  // persist/archive can't clobber the key this patch sets, or vice versa.
  await withSessionMetaLock(sessionId, async () => {
    const db = await getDb();
    // Read existing metadata, merge, and write back
    const existing = await db.execute({
      sql: 'SELECT metadata FROM sessions WHERE session_id = ?',
      args: [sessionId],
    });
    let current: SessionMetadata = {};
    if (existing.rows.length > 0 && existing.rows[0].metadata) {
      try { current = JSON.parse(existing.rows[0].metadata as string); } catch { /* ignore */ }
    }
    const merged = { ...current, ...patch };
    // Remove keys set to null/undefined
    for (const key of Object.keys(merged)) {
      if (merged[key] == null) delete merged[key];
    }
    const json = Object.keys(merged).length > 0 ? JSON.stringify(merged) : null;
    await db.execute({
      sql: 'UPDATE sessions SET metadata = ? WHERE session_id = ?',
      args: [json, sessionId],
    });
  });
}

/**
 * Set a session's lifecycle status. 'archived' soft-deletes it: the row and all
 * its usage_events / raw_jsonl / messages are preserved (Stats keeps counting
 * it; a future restore can bring it back), but the sidebar hides it.
 *
 * No-ops if the session has no DB row (e.g. a brand-new session deleted before
 * its first archive) — there's no accounting to preserve, so no tombstone is
 * written. Idempotent: re-archiving an archived session is an UPDATE to the
 * same value.
 */
export async function setSessionStatus(
  sessionId: string,
  status: SessionStatus
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: 'UPDATE sessions SET status = ? WHERE session_id = ?',
    args: [status, sessionId],
  });
}

/** True if a durable `sessions` row exists (gates the delete route's JSONL unlink). */
async function sessionRowExists(sessionId: string): Promise<boolean> {
  const db = await getDb();
  const r = await db.execute({
    sql: 'SELECT 1 FROM sessions WHERE session_id = ? LIMIT 1',
    args: [sessionId],
  });
  return r.rows.length > 0;
}

/**
 * Persist a session to SQLite BEFORE the delete route destroys its JSONL, then flip
 * it to 'archived'. Returns whether a durable row now exists.
 *
 * The delete route MUST NOT unlink the JSONL unless this returns true — otherwise a
 * session with no prior DB row (deleted inside the fire-and-forget startup-archive
 * window, db.ts, or a history entry that never archived) loses its ONLY copy, and its
 * usage vanishes from Stats even though the confirm dialog promised otherwise.
 *
 * Because a row now exists with status 'archived' when we return true, a reactive
 * re-archive racing the delete can only UPDATE (the ON CONFLICT upsert never writes
 * `status`), so it can't resurrect the session as 'active'. The status flip runs
 * under the per-session meta lock so it serializes with those reactive archives.
 * archiveSessionFromDisk is called OUTSIDE the lock because it acquires the lock
 * itself (via archiveTranscript) — nesting would deadlock.
 */
export async function archiveForDelete(sessionId: string, project: string | null): Promise<boolean> {
  const sanitized = sessionId.replace(/[^a-zA-Z0-9-]/g, '');
  if (project) {
    try {
      await archiveSessionFromDisk(sanitized, project, undefined, 'delete');
    } catch (err) {
      console.error('[archiveForDelete] archive failed; JSONL will be preserved:', err);
    }
  }
  // Purge the session's on-disk image store (plan §3 retention). No cross-session
  // dedup, so this is a self-contained `rm -rf <sessionId>/`. Post-archive the
  // session renders from the SQLite fallback with ref placeholders whose bytes
  // are now gone — thumbnails 404 → graceful placeholder chip, as intended.
  try {
    await deleteSessionImages(sanitized);
  } catch (err) {
    console.error('[archiveForDelete] image purge failed:', err);
  }
  return withSessionMetaLock(sanitized, async () => {
    const exists = await sessionRowExists(sanitized);
    if (exists) {
      const db = await getDb();
      await db.execute({
        sql: 'UPDATE sessions SET status = ? WHERE session_id = ?',
        args: ['archived', sanitized],
      });
    }
    return exists;
  });
}

/**
 * Hard-delete a session and — via ON DELETE CASCADE — its messages, raw_jsonl
 * and usage_events.
 *
 * NOT used by the delete route any more: deleting a session archives it instead
 * (see setSessionStatus), because dropping usage_events retroactively rewrites
 * the Stats tab's history. Kept as the seam for a future explicit hard-purge.
 */
export async function deleteArchivedSession(sessionId: string): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: 'DELETE FROM sessions WHERE session_id = ?',
    args: [sessionId],
  });
}

/**
 * Invalidate a session's archive token so the next pass does a full rewrite.
 * Used after rewind operations and by the subagent backfill.
 *
 * Through the archive queue, so it can't interleave with a pass in flight:
 * a pass that commits AFTER the NULL would otherwise re-validate offsets that
 * no longer describe the (truncated) file. The NULL token fails the validity
 * rule (§6.3), so the next pass is a full rewrite ('invalidToken').
 */
export function invalidateArchive(sessionId: string): Promise<void> {
  return enqueueArchive(sessionId, {
    trigger: 'invalidate',
    kind: 'invalidate',
    run: async () => {
      const db = await getDb();
      await db.execute({ sql: 'UPDATE sessions SET jsonl_hash = NULL WHERE session_id = ?', args: [sessionId] });
      return { outcome: 'invalidated' };
    },
  });
}

// ---- Per-session archive queue ----
//
// docs/ticket-transcript-rearchive-cost.md, fix option 1. Every archive write
// (reactive watch, history-updated, /api/transcript, boot scan, delete,
// backfill, sidecar refresh, invalidation) funnels through here so that, per
// session:
//   - at most ONE pass is in flight — one writer per session, which is what
//     makes the incremental pass's offset arithmetic safe;
//   - at most ONE pass is queued behind it. A request that arrives while one is
//     already queued shares its promise instead of starting yet another pass,
//     and is folded into what the queued pass will do (see composeJobs).
// Different sessions never contend. Slots are deleted once idle.
//
// Nothing that runs INSIDE a job may enqueue another job for the same session
// and await it — that would wait on itself.

type JobKind = 'disk' | 'content' | 'subagents' | 'invalidate';

interface ArchiveJob {
  /** Telemetry label: watch / history / route / boot / delete / backfill / retry / subagents / invalidate / direct. */
  trigger: string;
  /**
   * 'disk' archives the file as it is when the pass runs; 'content' archives a
   * caller-supplied snapshot; 'subagents' refreshes only sidecar usage;
   * 'invalidate' clears the archive token.
   */
  kind: JobKind;
  run: () => Promise<PassResult>;
}

interface ArchiveSlot {
  running: Promise<void> | null;
  /** Every request folded into the queued pass, at most one per kind (latest wins). */
  queued: { jobs: ArchiveJob[]; promise: Promise<void> } | null;
}

const SLOTS_KEY = '__fury_archive_slots__';
// Pinned to globalThis: an HMR re-evaluation must not create a second, empty
// queue alongside passes still running against the first.
const archiveSlots: Map<string, ArchiveSlot> =
  (globalThis as any)[SLOTS_KEY] ?? ((globalThis as any)[SLOTS_KEY] = new Map());

const noop = () => {};

function enqueueArchive(sessionId: string, job: ArchiveJob): Promise<void> {
  recordArchiveRequest(job.trigger);
  let slot = archiveSlots.get(sessionId);
  if (!slot) {
    slot = { running: null, queued: null };
    archiveSlots.set(sessionId, slot);
  }
  // Busy = a pass is running OR one is queued. The queued check matters during
  // the handoff: the running pass's cleanup clears `running` a few microtasks
  // before the queued pass starts, and a request landing in that gap must join
  // the queued pass rather than start a second one alongside it.
  if (!slot.running && !slot.queued) {
    slot.running = startArchiveJob(sessionId, slot, job);
    return slot.running;
  }
  if (slot.queued) {
    // Coalesce: one queued pass covers every request made while it waits.
    recordArchiveCoalesced();
    slot.queued.jobs = [...slot.queued.jobs.filter(j => j.kind !== job.kind), job];
    return slot.queued.promise;
  }
  const s = slot;
  const queued = { jobs: [job], promise: null as unknown as Promise<void> };
  queued.promise = s.running!.then(noop, noop).then(() => {
    s.queued = null;
    s.running = startArchiveJob(sessionId, s, composeJobs(queued.jobs));
    return s.running;
  });
  s.queued = queued;
  return queued.promise;
}

/**
 * The single pass a queued slot runs for everything folded into it:
 *  - an invalidation runs FIRST (so a disk pass behind it sees the NULL token
 *    and does a full rewrite of the current file);
 *  - then ONE main job: disk beats content (the disk job reads the file when it
 *    starts, so it is at least as fresh as any snapshot a caller read earlier —
 *    dropping it could leave the archive stale with no later change to correct
 *    it), and either beats a sidecar refresh;
 *  - a sidecar refresh folded behind a disk/content pass that wrote nothing
 *    (skipped, empty, refused) still runs, since only a writing pass picks up
 *    the sidecars.
 */
function composeJobs(jobs: ArchiveJob[]): ArchiveJob {
  const of = (k: JobKind) => jobs.find(j => j.kind === k);
  const inv = of('invalidate');
  const sub = of('subagents');
  const main = of('disk') ?? of('content') ?? sub;
  if (!main) return inv!;
  if (!inv && (main === sub || !sub)) return main;
  return {
    trigger: main.trigger,
    kind: main.kind,
    run: async () => {
      if (inv) await inv.run();
      const r = await main.run();
      if (sub && main !== sub && (r.outcome === 'skipped' || r.outcome === 'empty' || r.outcome === 'refused')) {
        await sub.run();
      }
      return r;
    },
  };
}

function startArchiveJob(sessionId: string, slot: ArchiveSlot, job: ArchiveJob): Promise<void> {
  const p: Promise<void> = runArchiveJob(sessionId, job).finally(() => {
    if (slot.running === p) slot.running = null;
    if (!slot.running && !slot.queued && archiveSlots.get(sessionId) === slot) {
      archiveSlots.delete(sessionId);
    }
  });
  return p;
}

/** Passes that read/hash at least this long get logged even when skipped. */
const SLOW_SKIP_MS = 250;

/** Consecutive failed passes per session (§7.9: two in a row → full rewrite). */
const consecutiveFailures = new Map<string, number>();

async function runArchiveJob(sessionId: string, job: ArchiveJob): Promise<void> {
  const end = beginArchivePass(sessionId);
  let result: PassResult;
  try {
    result = await job.run();
  } catch (err) {
    const unique = recordIfUniqueFailure(err);
    const ms = end('failed');
    if (job.kind === 'disk') consecutiveFailures.set(sessionId, (consecutiveFailures.get(sessionId) ?? 0) + 1);
    log.warn('archive.pass', 'failed', {
      sessionId,
      data: { trigger: job.trigger, ms: Math.round(ms), unique, error: err instanceof Error ? err.message : String(err) },
    });
    throw err;
  }
  if (job.kind === 'disk') consecutiveFailures.delete(sessionId);
  recordArchiveBytes(result.bytesRead ?? 0, result.bytesParsed ?? 0);
  if (result.rows) recordArchiveRows(result.rows);
  if (result.bytesAppended) recordBytesAppended(result.bytesAppended);
  if (result.outcome === 'rewritten') recordFullRewrite(result.reason ?? 'unknown');
  const ms = end(result.outcome);
  // One line per pass that wrote something (or was slow anyway). Cheap skips
  // are only counted — the history listener alone produces up to 20 per prompt.
  // Every full rewrite is logged with its reason (§6.11).
  if (result.outcome === 'rewritten' || result.outcome === 'incremental' || result.outcome === 'refused' || ms >= SLOW_SKIP_MS) {
    log.info('archive.pass', result.outcome, {
      sessionId,
      data: {
        trigger: job.trigger,
        ms: Math.round(ms),
        reason: result.reason,
        bytesRead: result.bytesRead ?? 0,
        bytesParsed: result.bytesParsed ?? 0,
        bytesAppended: result.bytesAppended ?? 0,
        rows: result.rows ?? 0,
      },
    });
  }
}

// ---- Reactive archive listener ----

const LISTENER_KEY = '__fury_archive_listener__';

/**
 * Archive a single session from its JSONL file. THE way every production path
 * archives (§6.9 (a): the file is canonical).
 *
 * Queued per session (see enqueueArchive): calling this while a pass for the
 * same session is running does not start a second one — it shares (or becomes)
 * the single queued pass, which reads the file afresh when it starts. The
 * returned promise settles once a pass that began AFTER this call has finished.
 *
 * `display` labels the session only when its row is created or fully
 * rewritten; incremental passes never rename a session (§6.6).
 */
export function archiveSessionFromDisk(
  sessionId: string,
  project: string,
  display?: string,
  trigger = 'direct',
): Promise<void> {
  if (isInternalProject(project)) return Promise.resolve(); // stealth session — see writeFullArchive
  return enqueueArchive(sessionId, {
    trigger,
    kind: 'disk',
    run: () => archiveFromDiskPass(sessionId, project, display),
  });
}

/** Sessions whose turn just ended: their next incremental pass is verified (§7.7). */
const verifyPending = new Set<string>();
const VERIFY_PENDING_MAX = 1000;
let incrementalPassCount = 0;
let shadowPassCount = 0;

interface StateLookup {
  verdict: StateVerdict;
  jsonlHash: string | null;
}

/** The session's archive_state plus everything the validity rule needs, in one query. */
async function loadArchiveState(sessionId: string): Promise<StateLookup> {
  const db = await getDb();
  const r = await db.execute({
    sql: `SELECT s.jsonl_hash AS jsonl_hash,
                 (SELECT MAX(line_number) FROM raw_jsonl WHERE session_id = s.session_id) AS max_line,
                 (SELECT COUNT(*) FROM messages WHERE session_id = s.session_id) AS msg_count,
                 a.format_version, a.parser_version, a.token, a.archived_bytes, a.archived_lines,
                 a.head_hash, a.tail_hash, a.file_mtime_ms, a.resume_bytes, a.resume_line,
                 a.resume_msg_index, a.resume_seed
          FROM sessions s LEFT JOIN archive_state a ON a.session_id = s.session_id
          WHERE s.session_id = ?`,
    args: [sessionId],
  });
  const row = r.rows[0] as Record<string, unknown> | undefined;
  const jsonlHash = (row?.jsonl_hash as string | null | undefined) ?? null;
  const verdict = evaluateState({
    state: stateFromRow(row),
    jsonlHash,
    maxLine: row?.max_line == null ? null : Number(row.max_line),
    msgCount: Number(row?.msg_count ?? 0),
  });
  return { verdict, jsonlHash };
}

/**
 * Is the file still the archived bytes plus an append? Returns the reason it
 * isn't, or null (§6.4 step 2). Reads ONLY through `view` (see FileView). The
 * image scrub SHORTENS earlier turns in the live JSONL, which shifts every
 * later byte and so changes the tail window.
 *
 * NOT detected: a same-length in-place edit outside both 4 KB windows. No code
 * path makes one today — keep it that way (anything that rewrites a transcript
 * must change its length near the end, or call invalidateArchive).
 */
async function appendOnlyViolation(view: FileView, s: ArchiveState): Promise<FullRewriteReason | null> {
  if (view.size < s.archivedBytes) return 'shrank';
  if (s.archivedBytes === 0) return null;
  const [ts, te] = tailWindow(s.archivedBytes);
  const tail = await view.read(ts, te);
  if (tail.length !== te - ts) return 'shrank';
  if (tail[tail.length - 1] !== 0x0a) return 'noNewline';
  const [hs, he] = headWindow(s.archivedBytes);
  if (sha256(await view.read(hs, he)) !== s.headHash) return 'headHash';
  if (sha256(tail) !== s.tailHash) return 'tailHash';
  // The resume offset must still start a line.
  if (s.resumeBytes > 0) {
    const before = await view.read(s.resumeBytes - 1, s.resumeBytes);
    if (before[0] !== 0x0a) return 'stateMismatch';
  }
  return null;
}

/** What an incremental pass read, all through one handle. */
interface IncrementalRead {
  /** `[resumeBytes, size)`. */
  range: FileRead;
  /** Just past the last complete line in the range. */
  newEnd: number;
  /** Head/tail hashes for `[0, newEnd)` (when something was appended). */
  windows?: { headHash: string; tailHash: string };
  /** `[0, newEnd)`, when this pass will be verified. */
  prefix?: Buffer;
}

type DiskRead =
  | { kind: 'fallback'; reason: FullRewriteReason }
  | { kind: 'shadow'; whole: FileRead }
  | { kind: 'incremental'; read: IncrementalRead };

async function archiveFromDiskPass(
  sessionId: string,
  project: string,
  display?: string,
): Promise<PassResult> {
  if (isInternalProject(project)) return { outcome: 'empty' };
  const sanitizedId = sessionId.replace(/[^a-zA-Z0-9-]/g, '');
  // MUST resolve the same subst-drive / symlink safe way the delete route's unlink
  // does. If archive-read and unlink resolve to DIFFERENT files, a mapped-drive
  // session archives nothing yet still reports an existing (stale) DB row, and
  // the delete then unlinks the real JSONL. Shared locator keeps them in step.
  const jsonlPath = sessionJsonlPath(sanitizedId, project);
  if (!jsonlPath) return { outcome: 'empty' };

  // A missing file means DO NOTHING (§7.9): never delete or rewrite rows for a
  // session whose JSONL is gone — the archive may be its only copy.
  let st: { size: number; mtimeMs: number };
  try {
    st = await stat(jsonlPath);
  } catch {
    return { outcome: 'empty' };
  }

  const { verdict, jsonlHash } = await loadArchiveState(sessionId);
  const mode = archiveMode();

  // §6.10 cheap skip: an unchanged file is detected WITHOUT reading it. (The
  // stat is only ever used to SKIP; everything that leads to a write is read
  // through the single handle below.)
  if (verdict.valid && st.size === verdict.state.archivedBytes && st.mtimeMs === verdict.state.fileMtimeMs) {
    return { outcome: 'skipped' };
  }

  let reason: FullRewriteReason | null = verdict.valid ? null : verdict.reason;
  if ((consecutiveFailures.get(sessionId) ?? 0) >= 2) reason = 'repeatedFailure';
  if (reason || !verdict.valid) {
    return fullRewriteFromDisk(sessionId, project, display, jsonlPath, reason ?? 'noState', jsonlHash);
  }
  const s = verdict.state;
  const every = verifyEvery();
  const wantVerify = mode === 'incremental'
    && (verifyPending.has(sessionId) || (every > 0 && (incrementalPassCount + 1) % every === 0));

  // ONE handle for every byte this pass relies on (see FileView).
  let dr: DiskRead;
  try {
    dr = await withFileView(jsonlPath, async (view): Promise<DiskRead> => {
      const violation = await appendOnlyViolation(view, s);
      if (violation) return { kind: 'fallback', reason: violation };
      if (mode === 'full') return { kind: 'fallback', reason: 'mode' };
      if (mode === 'shadow') return { kind: 'shadow', whole: await readFromView(view, 0) };
      const range = await readFromView(view, s.resumeBytes);
      const newEnd = s.resumeBytes + range.buf.lastIndexOf(0x0a) + 1;
      if (newEnd <= s.archivedBytes) return { kind: 'incremental', read: { range, newEnd } };
      const [hs, he] = headWindow(newEnd);
      const [ts, te] = tailWindow(newEnd);
      const windows = {
        headHash: await hashRange(view, hs, he, range),
        tailHash: await hashRange(view, ts, te, range),
      };
      const prefix = wantVerify ? await view.read(0, newEnd) : undefined;
      return { kind: 'incremental', read: { range, newEnd, windows, prefix } };
    });
  } catch {
    return { outcome: 'empty' }; // vanished between the stat and the open
  }

  if (dr.kind === 'fallback') return fullRewriteFromDisk(sessionId, project, display, jsonlPath, dr.reason, jsonlHash);
  if (dr.kind === 'shadow') return shadowPass(sessionId, project, display, jsonlPath, s, jsonlHash, dr.whole);
  return incrementalPass(sessionId, project, display, jsonlPath, s, jsonlHash, dr.read);
}

/** Everything a full parse of the file's complete lines yields. */
interface FullParse {
  read: FileRead;
  fl: FileLines;
  parsed: ParsedTranscript;
  token: string;
}

function parseWhole(read: FileRead): FullParse {
  const fl = splitCompleteLines(read.buf, 0);
  return {
    read,
    fl,
    parsed: parseTranscript(fl.lines),
    token: sha256(read.buf.subarray(0, fl.endOffset)),
  };
}

/**
 * The full-rewrite fallback (§6.5): parse every complete line of the file and
 * replace the session's rows in one atomic batch, establishing archive_state.
 * Reads the file ONCE (or uses `pre`, read by the caller's handle); the window
 * hashes come from that same buffer.
 */
async function fullRewriteFromDisk(
  sessionId: string,
  project: string,
  display: string | undefined,
  jsonlPath: string,
  reason: FullRewriteReason,
  jsonlHash: string | null,
  pre?: FullParse,
): Promise<PassResult> {
  let full: FullParse;
  if (pre) {
    full = pre;
  } else {
    let read: FileRead;
    try { read = await readWhole(jsonlPath); } catch { return { outcome: 'empty' }; }
    const bytesRead = read.buf.length;
    const end = read.buf.lastIndexOf(0x0a) + 1;
    if (end === 0) return { outcome: 'empty', bytesRead };
    // Unchanged content with no usable state: skip on the HASH, before any
    // parsing — what the pre-§6 code did. ('noState' is an archive from before
    // §6, i.e. most sessions until they next change; 'mode' is full mode with an
    // mtime-only change.) The state is established on the session's next real
    // change. Parsing first cost every history-updated ~22 MB of JSON.parse for
    // nothing (review 2026-10-10).
    const token = sha256(read.buf.subarray(0, end));
    if ((reason === 'noState' || reason === 'mode') && jsonlHash && token === jsonlHash) {
      return { outcome: 'skipped', bytesRead };
    }
    full = parseWhole(read);
  }
  const { read, fl, parsed, token } = full;
  const bytesRead = read.buf.length;
  if (fl.lines.length === 0) return { outcome: 'empty', bytesRead };
  if (parsed.messages.length === 0) return { outcome: 'empty', bytesRead, bytesParsed: bytesRead };

  const label = display || parsed.messages.find(m => m.role === 'user')?.content?.substring(0, 200) || sessionId;
  const sidecars = await parseSubagentUsageEvents(subagentsDirFor(sessionId, project));
  const lines = await scrubForArchive(sessionId, fl.lines);
  const rp = parsed.resumePoint;
  const [hs, he] = headWindow(fl.endOffset);
  const [ts, te] = tailWindow(fl.endOffset);
  const state: ArchiveState = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    parserVersion: PARSER_VERSION,
    token,
    archivedBytes: fl.endOffset,
    archivedLines: fl.lines.length,
    headHash: await hashRange(null, hs, he, read),
    tailHash: await hashRange(null, ts, te, read),
    fileMtimeMs: read.mtimeMs,
    resumeBytes: fl.starts[rp.lineIndex],
    resumeLine: rp.lineIndex,
    resumeMsgIndex: rp.msgIndex,
    resumeSeed: rp.seed,
  };
  const r = await writeFullArchive({
    sessionId, project, display: label, token,
    messages: parsed.messages,
    lines,
    usageEvents: [...parsed.usageEvents, ...sidecars],
    state,
    meta: {
      numCompactions: parsed.numCompactions,
      totalOutputTokens: parsed.totalOutputTokens,
      contextTokens: parsed.contextTokens,
    },
  });
  if (r.outcome === 'rewritten') noteSidecars(sessionId, token, sidecars);
  return { ...r, reason, bytesRead, bytesParsed: bytesRead };
}

/** The range from the resume point, parsed with the stored seed. */
interface RangeParse {
  fl: FileLines;
  parsed: ParsedTranscript;
  /** Lines in the range that were already archived (re-parsed, not re-inserted). */
  overlap: number;
}

function parseRange(read: FileRead, s: ArchiveState): RangeParse | null {
  const fl = splitCompleteLines(read.buf, read.base);
  const overlap = fl.starts.filter(off => off < s.archivedBytes).length;
  // The range must re-read exactly the lines archived after the resume point;
  // anything else means the offsets don't describe this file. (That the resume
  // offset starts a line is checked in appendOnlyViolation, through the same
  // handle.)
  if (s.resumeLine + overlap !== s.archivedLines) return null;
  const parsed = parseTranscript(fl.lines, {
    seed: s.resumeSeed,
    firstLineIndex: s.resumeLine,
    firstMsgIndex: s.resumeMsgIndex,
  });
  return { fl, parsed, overlap };
}

/**
 * Usage ids parsed both before and from `resumeLine` — the assumption §6.2
 * rests on is that there are none. Costs two parses; shadow/verify only.
 */
function idsStraddling(lines: string[], resumeLine: number): string[] {
  const before = new Set(parseTranscript(lines.slice(0, resumeLine)).usageEvents.map(u => u.messageId));
  return parseTranscript(lines.slice(resumeLine)).usageEvents.map(u => u.messageId).filter(id => before.has(id));
}

/**
 * Compare an in-memory incremental result with the full parse of the same
 * bytes (shadow mode, §7.7 stage 1). Returns the first difference, or null.
 */
function compareRangeToFull(full: FullParse, range: RangeParse, s: ArchiveState): string | null {
  const f = full.parsed;
  const r = range.parsed;
  return firstLineDiff(full.fl.lines.slice(s.resumeLine), range.fl.lines, s.resumeLine)
    ?? firstMessageDiff(f.messages.slice(s.resumeMsgIndex), r.messages, s.resumeMsgIndex)
    ?? (f.numCompactions !== r.numCompactions ? `numCompactions ${f.numCompactions} vs ${r.numCompactions}` : null)
    ?? (f.totalOutputTokens !== r.totalOutputTokens ? `totalOutputTokens ${f.totalOutputTokens} vs ${r.totalOutputTokens}` : null)
    ?? (f.contextTokens !== r.contextTokens ? `contextTokens ${f.contextTokens} vs ${r.contextTokens}` : null)
    ?? firstUsageDiff(f.usageEvents.filter(u => r.usageEvents.some(x => x.messageId === u.messageId)), r.usageEvents)
    ?? resumePointDiff(f.resumePoint, r.resumePoint);
}

/**
 * Shadow mode (§7.7 stage 1): still a full rewrite, but the incremental result
 * is first computed IN MEMORY from the same bytes and compared with it. `read`
 * is the whole file, read through the same handle as the append-only checks.
 */
async function shadowPass(
  sessionId: string,
  project: string,
  display: string | undefined,
  jsonlPath: string,
  s: ArchiveState,
  jsonlHash: string | null,
  read: FileRead,
): Promise<PassResult> {
  const full = parseWhole(read);
  if (full.fl.endOffset <= s.archivedBytes) return { outcome: 'skipped', bytesRead: read.buf.length };

  const rangeRead: FileRead = { ...read, buf: read.buf.subarray(s.resumeBytes), base: s.resumeBytes };
  const range = parseRange(rangeRead, s);
  let diff: string | null = range ? compareRangeToFull(full, range, s) : 'range does not re-read the archived lines';
  // The straddling-id check costs two more full parses per resume point, so
  // like verify it runs at turn end and on one pass in N, not on every pass —
  // shadow mode soaks in the everyday server and must not triple its cost.
  shadowPassCount++;
  const every = verifyEvery();
  const checkIds = verifyPending.delete(sessionId) || (every > 0 && shadowPassCount % every === 0);
  if (!diff && range && checkIds) {
    // Both the resume point this pass started from and the one it hands on.
    for (const at of new Set([s.resumeLine, range.parsed.resumePoint.lineIndex])) {
      const shared = idsStraddling(full.fl.lines, at);
      if (shared.length) {
        diff = `tailId: ${shared.length} usage id(s) on both sides of resume line ${at} (first ${shared[0]})`;
        break;
      }
    }
  }
  recordShadowComparison(!!diff);
  if (diff) {
    log.warn('archive.shadow', 'mismatch', {
      sessionId,
      data: { diff, resumeLine: s.resumeLine, resumeMsgIndex: s.resumeMsgIndex, archivedLines: s.archivedLines },
    });
  }
  return fullRewriteFromDisk(sessionId, project, display, jsonlPath, 'shadow', jsonlHash, full);
}

/**
 * One incremental pass (§6.4): parse only from the resume point, append the
 * new raw lines, re-derive messages from the resume message index, and write
 * everything — rows, usage, state, token, metadata — in ONE atomic batch.
 * Every byte it uses was read through one handle in archiveFromDiskPass.
 */
async function incrementalPass(
  sessionId: string,
  project: string,
  display: string | undefined,
  jsonlPath: string,
  s: ArchiveState,
  jsonlHash: string | null,
  ir: IncrementalRead,
): Promise<PassResult> {
  const read = ir.range;
  const bytesRead = read.buf.length;

  if (ir.newEnd <= s.archivedBytes || !ir.windows) {
    // Nothing complete appended — a write in progress, or only the mtime moved.
    // Record the mtime when the size is unchanged so the cheap skip applies again.
    if (read.size === s.archivedBytes && read.mtimeMs !== s.fileMtimeMs) {
      const db = await getDb();
      await db.execute({
        sql: 'UPDATE archive_state SET file_mtime_ms = ? WHERE session_id = ? AND token = ?',
        args: [read.mtimeMs, sessionId, s.token],
      });
    }
    return { outcome: 'skipped', bytesRead };
  }

  const range = parseRange(read, s);
  if (!range) return fullRewriteFromDisk(sessionId, project, display, jsonlPath, 'stateMismatch', jsonlHash);
  const { fl, parsed, overlap } = range;
  const newEnd = fl.endOffset;
  const appended = read.buf.subarray(s.archivedBytes - s.resumeBytes, newEnd - s.resumeBytes);
  const token = chainToken(s.token, appended);
  const newLines = await scrubForArchive(sessionId, fl.lines.slice(overlap));
  const sidecars = await parseSubagentUsageEvents(subagentsDirFor(sessionId, project));
  const sidecarUpd = sidecarUpdate(sessionId, jsonlHash, sidecars);
  const rp = parsed.resumePoint;
  const state: ArchiveState = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    parserVersion: PARSER_VERSION,
    token,
    archivedBytes: newEnd,
    archivedLines: s.archivedLines + newLines.length,
    ...ir.windows,
    fileMtimeMs: read.mtimeMs,
    resumeBytes: fl.starts[rp.lineIndex - s.resumeLine],
    resumeLine: rp.lineIndex,
    resumeMsgIndex: rp.msgIndex,
    resumeSeed: rp.seed,
  };
  const messageCount = s.resumeMsgIndex + parsed.messages.length;
  const now = Date.now();

  await commitArchiveBatch(sessionId, {
    numCompactions: parsed.numCompactions,
    totalOutputTokens: parsed.totalOutputTokens,
    contextTokens: parsed.contextTokens,
    usage: true,
  }, (contextWindow) => {
    // `display` is deliberately NOT written: this pass only sees the current
    // turn, and labelling from it would rename every session to its latest
    // prompt (§6.6). Safe to build from the state read at the start of the
    // pass: this job is the session's only archive writer (the queue).
    const stmts: Stmt[] = [{
      sql: 'UPDATE sessions SET message_count = ?, updated_at = ?, jsonl_hash = ? WHERE session_id = ?',
      args: [messageCount, now, token, sessionId],
    }];
    for (let i = 0; i < newLines.length; i++) {
      stmts.push({
        sql: 'INSERT INTO raw_jsonl (session_id, line_number, content) VALUES (?, ?, ?)',
        args: [sessionId, s.archivedLines + i, newLines[i]],
      });
    }
    // Bounded delete: only the messages re-derived from the resume point. The
    // FTS triggers follow, and turn_index stays contiguous.
    stmts.push({ sql: 'DELETE FROM messages WHERE session_id = ? AND turn_index >= ?', args: [sessionId, s.resumeMsgIndex] });
    for (let i = 0; i < parsed.messages.length; i++) {
      const m = parsed.messages[i];
      stmts.push({
        sql: 'INSERT INTO messages (session_id, role, content, timestamp, turn_index) VALUES (?, ?, ?, ?, ?)',
        args: [sessionId, m.role, m.content, m.timestamp, s.resumeMsgIndex + i],
      });
    }
    for (const u of parsed.usageEvents) stmts.push(usageInsert(sessionId, u, contextWindow));
    if (sidecarUpd.changed) stmts.push(...sidecarUpd.stmts);
    stmts.push(stateUpsert(sessionId, state, now));
    return stmts;
  });
  noteSidecars(sessionId, token, sidecars);
  incrementalPassCount++;

  const result: PassResult = {
    outcome: 'incremental',
    bytesRead,
    bytesParsed: bytesRead,
    bytesAppended: appended.length,
    rows: newLines.length + parsed.messages.length + parsed.usageEvents.length + sidecarUpd.rows,
  };

  // Verify (§7.7 stage 2/3): on turn end, and on one pass in N. The prefix was
  // read through the same handle as everything else (archiveFromDiskPass).
  if (ir.prefix) {
    const turnEnded = verifyPending.delete(sessionId);
    const diff = await verifyAgainstDb(sessionId, ir.prefix, state);
    recordVerifyComparison(!!diff);
    if (diff) {
      log.warn('archive.verify', 'mismatch', { sessionId, data: { diff, turnEnded } });
      const reason: FullRewriteReason = diff.startsWith('tailId') ? 'tailId' : 'verify';
      const rewrite = await fullRewriteFromDisk(sessionId, project, display, jsonlPath, reason, token);
      return { ...rewrite, bytesRead: (rewrite.bytesRead ?? 0) + bytesRead + ir.prefix.length };
    }
    result.bytesRead = bytesRead + ir.prefix.length;
  }
  return result;
}

/**
 * Verify mode: full-parse the archived prefix (`buf` = `[0, archivedBytes)`)
 * IN MEMORY and compare it with what the database now holds. Returns the first
 * difference, or null.
 */
async function verifyAgainstDb(sessionId: string, buf: Buffer, s: ArchiveState): Promise<string | null> {
  if (buf.length !== s.archivedBytes) return 'file shorter than the archived prefix';
  const fl = splitCompleteLines(buf, 0);
  const full = parseTranscript(fl.lines);
  const db = await getDb();
  const raw = await db.execute({ sql: 'SELECT content FROM raw_jsonl WHERE session_id = ? ORDER BY line_number', args: [sessionId] });
  const msgs = await db.execute({ sql: 'SELECT role, content, timestamp FROM messages WHERE session_id = ? ORDER BY turn_index', args: [sessionId] });
  const usage = await db.execute({
    sql: `SELECT message_id, model, ts, input, output, cache_write, cache_write_5m, cache_write_1h, cache_read, is_sidechain
          FROM usage_events WHERE session_id = ? AND agent_id IS NULL`,
    args: [sessionId],
  });
  const meta = await db.execute({ sql: 'SELECT message_count, metadata FROM sessions WHERE session_id = ?', args: [sessionId] });
  let m: Record<string, unknown> = {};
  try { m = JSON.parse(String(meta.rows[0]?.metadata ?? '{}')); } catch { /* compare against {} */ }

  const expectedLines = await scrubForArchive(sessionId, fl.lines);
  const dbUsage: UsageEvent[] = usage.rows.map(r => ({
    messageId: String(r.message_id), model: (r.model as string | null) ?? null, timestamp: String(r.ts ?? ''),
    input: Number(r.input), output: Number(r.output), cacheWrite: Number(r.cache_write),
    cacheWrite5m: Number(r.cache_write_5m), cacheWrite1h: Number(r.cache_write_1h), cacheRead: Number(r.cache_read),
    isSidechain: Number(r.is_sidechain) === 1,
  }));
  const diff = firstLineDiff(expectedLines, raw.rows.map(r => String(r.content)))
    ?? firstMessageDiff(full.messages, msgs.rows.map(r => ({ role: r.role as 'user' | 'assistant', content: String(r.content), timestamp: String(r.timestamp) })))
    ?? firstUsageDiff(full.usageEvents, dbUsage)
    ?? (Number(meta.rows[0]?.message_count) !== full.messages.length ? `message_count ${full.messages.length} vs ${meta.rows[0]?.message_count}` : null)
    ?? (full.numCompactions > 0 && m.numCompactions !== full.numCompactions ? `numCompactions ${full.numCompactions} vs ${m.numCompactions}` : null)
    ?? (m.totalOutputTokens !== full.totalOutputTokens ? `totalOutputTokens ${full.totalOutputTokens} vs ${m.totalOutputTokens}` : null)
    ?? (m.contextTokens !== full.contextTokens ? `contextTokens ${full.contextTokens} vs ${m.contextTokens}` : null)
    ?? resumePointDiff(full.resumePoint, { lineIndex: s.resumeLine, msgIndex: s.resumeMsgIndex, seed: s.resumeSeed });
  if (diff) return diff;
  // The assumption under §6.2: no usage id on both sides of the resume point
  // the next pass will start from.
  const shared = idsStraddling(fl.lines, s.resumeLine);
  return shared.length ? `tailId: ${shared.length} usage id(s) on both sides of resume line ${s.resumeLine} (first ${shared[0]})` : null;
}

/**
 * Read the tail of a file (last `bytes` bytes). Returns the partial
 * content as a UTF-8 string. Falls back to full read for small files.
 */
async function readTail(filePath: string, bytes = 8192): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const fileStat = await fh.stat();
    if (fileStat.size <= bytes) {
      const buf = Buffer.alloc(fileStat.size);
      await fh.read(buf, 0, fileStat.size, 0);
      return buf.toString('utf-8');
    }
    const buf = Buffer.alloc(bytes);
    await fh.read(buf, 0, bytes, fileStat.size - bytes);
    return buf.toString('utf-8');
  } finally {
    await fh.close();
  }
}

/**
 * When history.jsonl changes, find recently-active sessions and archive them.
 * Reads only the tail (~8KB) of history.jsonl to identify which sessions were updated.
 */
async function onHistoryUpdated(): Promise<void> {
  let tail: string;
  try {
    tail = await readTail(join(homedir(), '.claude', 'history.jsonl'));
  } catch {
    return; // history.jsonl unreadable — skip
  }

  // The first line may be partial (cut mid-JSON) — skip it
  const lines = tail.split('\n');
  const safeLines = lines.slice(1).filter(l => l.trim());

  // Only process the most recent entries (last 20) to keep it fast
  const recentLines = safeLines.slice(-20);
  const seen = new Set<string>();

  for (const line of recentLines) {
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; } // skip unparseable
    if (!entry?.sessionId || !entry.project || seen.has(entry.sessionId)) continue;
    seen.add(entry.sessionId);
    // Sequential across sessions (bounds this listener to one pass at a time);
    // a session the watcher is already archiving just coalesces into its queue.
    await archiveWithRetry(entry.sessionId, entry.project, entry.display, 'history');
  }
}

const RETRY_DELAY_MS = 2000;

/**
 * Queue a disk archive; if it fails, retry ONCE after a delay. The retry goes
 * back through the queue, so it coalesces with whatever the watcher queued in
 * the meantime rather than adding a parallel pass. Never rejects.
 *
 * (The previous withRetry wrapper never actually retried: the function it
 * wrapped swallowed its own errors.)
 */
async function archiveWithRetry(
  sessionId: string,
  project: string,
  display: string | undefined,
  trigger: string,
): Promise<void> {
  try {
    await archiveSessionFromDisk(sessionId, project, display, trigger);
  } catch (err) {
    console.warn(`[ArchiveListener] ${trigger}(${sessionId}) failed, retrying in ${RETRY_DELAY_MS}ms:`, err);
    await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
    recordArchiveRetry();
    try {
      await archiveSessionFromDisk(sessionId, project, display, 'retry');
    } catch (retryErr) {
      console.error(`[ArchiveListener] ${trigger}(${sessionId}) retry failed:`, retryErr);
    }
  }
}

/**
 * Start listening for eventBus events and reactively archive transcripts.
 * Idempotent — safe to call multiple times.
 *
 * Call this from the SSE events route alongside liveSessionScanner.start()
 * and fileWatchers.startHistoryWatcher().
 */
export function startArchiveListener(): void {
  const g = globalThis as any;
  if (g[LISTENER_KEY]) return;
  g[LISTENER_KEY] = true;

  eventBus.onApp(payload => {
    switch (payload.type) {
      case 'history-updated':
        void onHistoryUpdated();
        break;

      case 'transcript:updated':
        // Not awaited, by design — and no longer a source of overlap: the queue
        // keeps one pass in flight per session and folds the rest into one.
        void archiveWithRetry(payload.sessionId, payload.project, undefined, 'watch');
        break;

      case 'session:health':
        noteTurnActivity(payload.sessionId, payload.isProcessing);
        break;
    }
  });
}

/** Sessions currently mid-turn, to spot the processing → idle edge. */
const processingSessions = new Set<string>();

/**
 * Turn end (processing → idle) marks the session's NEXT incremental pass for
 * verification (§7.7 stage 2). The flag waits for a pass that actually
 * appends, since the final write may already have been archived.
 */
export function noteTurnActivity(sessionId: string, isProcessing: boolean): void {
  if (isProcessing) {
    processingSessions.add(sessionId);
    return;
  }
  if (!processingSessions.delete(sessionId)) return;
  if (verifyPending.size >= VERIFY_PENDING_MAX) verifyPending.clear();
  verifyPending.add(sessionId);
}
