/**
 * Read-only archive audit (docs/ticket-transcript-rearchive-cost.md §7.8).
 *
 * Checks every archived session for structural integrity, compares sessions
 * whose JSONL still exists against a fresh parse of the file, and fingerprints
 * archive-only sessions (no JSONL left — the archive is their ONLY copy) so two
 * runs can prove those never changed.
 *
 * ALWAYS RUN ON A COPY made with a read-only `VACUUM INTO` (§7.2): the libsql
 * client has no read-only mode, and the FTS integrity check is a write-form
 * statement. tools/archive-audit.ts refuses the live database.
 *
 * Output is session ids, counts and categories only — never content (§7.4).
 *
 * Deliberately does NOT import lib/db.ts (whose getDb() would open the live
 * database and start a boot scan). Images are scrubbed in ephemeral mode only,
 * which writes nothing.
 */

import { createClient, type Client } from '@libsql/client';
import { readFile } from 'fs/promises';
import { evaluateState, firstMessageDiff, firstUsageDiff, sha256, splitCompleteLines, stateFromRow } from './archiveFile';
import { lineMayHaveImage, scrubLinesForArchive } from './imageScrubber';
import { sessionJsonlPath } from './sessionPaths';
import { parseTranscript, type UsageEvent } from './transcriptParser';

export interface AuditReport {
  version: 1;
  generatedAt: string;
  dbPath: string;
  totals: {
    sessions: number;
    withFile: number;
    archiveOnly: number;
    withState: number;
  };
  database: { integrityCheck: string; ftsIntegrityCheck: string };
  /** Category → session ids. See CATEGORY_DOCS. */
  categories: Record<string, string[]>;
  /** Archive-only sessions: SHA of raw_jsonl (line order) and of messages rows. */
  fingerprints: Record<string, { raw: string; messages: string; rawLineCount: number; messageCount: number }>;
}

export const CATEGORY_DOCS: Record<string, string> = {
  rawNotContiguous: 'raw_jsonl.line_number is not 0..n-1',
  messagesNotContiguous: 'messages.turn_index is not 0..n-1',
  messageCountMismatch: 'sessions.message_count != COUNT(messages)',
  base64InRaw: 'a raw_jsonl row still holds inline base64 image data',
  stateInvalid: 'archive_state present but fails the validity rule',
  stateValid: 'archive_state present and valid (informational)',
  fileAhead: 'the JSONL has more complete lines than the archive (compared against the archived prefix)',
  fileUnreadable: 'the JSONL exists but could not be read',
  rawDiffers: 'raw_jsonl differs from the (scrubbed) file lines',
  rawNotPrefix: 'raw_jsonl is not a prefix of the file (rewritten file, older parser, or corruption)',
  planMessage: 'messages hold one extra assistant row vs. the file parse (the old /api/transcript plan bubble)',
  messagesDiffer: 'messages differ from a parse of the file',
  usageDiffers: 'main-thread usage_events differ from a parse of the file',
  aggregatesDiffer: 'numCompactions / totalOutputTokens / contextTokens differ from a parse of the file',
};

/**
 * Does this raw line carry a REAL inline base64 image block? Parsed, not
 * substring-matched: transcripts that merely talk about base64 (code, docs)
 * contain the marker as text.
 */
export function hasInlineImage(line: string): boolean {
  if (!line.includes('base64')) return false;
  let entry: unknown;
  try { entry = JSON.parse(line); } catch { return false; }
  const walk = (v: unknown, depth: number): boolean => {
    if (!v || typeof v !== 'object' || depth > 12) return false;
    if (Array.isArray(v)) return v.some(x => walk(x, depth + 1));
    const o = v as Record<string, any>;
    if (o.type === 'image' && o.source?.type === 'base64' && typeof o.source.data === 'string' && o.source.data.length > 0) return true;
    return Object.values(o).some(x => walk(x, depth + 1));
  };
  return walk(entry, 0);
}

function add(categories: Record<string, string[]>, cat: string, sid: string) {
  (categories[cat] ??= []).push(sid);
}

async function q(db: Client, sql: string, args: any[] = []) {
  return (await db.execute({ sql, args })).rows;
}

/** Run the audit against the database file at `dbPath` (a COPY). */
export async function auditArchive(dbPath: string): Promise<AuditReport> {
  const db = createClient({ url: 'file:///' + dbPath.replace(/\\/g, '/') });
  try {
    return await runAudit(db, dbPath);
  } finally {
    db.close();
  }
}

async function runAudit(db: Client, dbPath: string): Promise<AuditReport> {
  const categories: Record<string, string[]> = {};
  const fingerprints: AuditReport['fingerprints'] = {};
  const totals = { sessions: 0, withFile: 0, archiveOnly: 0, withState: 0 };

  const integrity = (await q(db, 'PRAGMA integrity_check')).map(r => String(Object.values(r)[0])).join('; ');
  let fts = 'ok';
  try {
    await db.execute("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
  } catch (err) {
    fts = err instanceof Error ? err.message : String(err);
  }
  const hasStateTable = (await q(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='archive_state'")).length > 0;

  const sessions = await q(db, 'SELECT session_id, project, message_count, metadata, jsonl_hash FROM sessions ORDER BY session_id');
  for (const s of sessions) {
    const sid = String(s.session_id);
    const project = String(s.project);
    totals.sessions++;

    // ---- structure ----
    const raw = await q(db, 'SELECT line_number, content FROM raw_jsonl WHERE session_id = ? ORDER BY line_number', [sid]);
    const msgs = await q(db, 'SELECT role, content, timestamp, turn_index FROM messages WHERE session_id = ? ORDER BY turn_index', [sid]);
    if (raw.some((r, i) => Number(r.line_number) !== i)) add(categories, 'rawNotContiguous', sid);
    if (msgs.some((m, i) => Number(m.turn_index) !== i)) add(categories, 'messagesNotContiguous', sid);
    if (Number(s.message_count) !== msgs.length) add(categories, 'messageCountMismatch', sid);
    const rawLines = raw.map(r => String(r.content));
    if (rawLines.some(hasInlineImage)) add(categories, 'base64InRaw', sid);

    if (hasStateTable) {
      const st = (await q(db, 'SELECT * FROM archive_state WHERE session_id = ?', [sid]))[0] as Record<string, unknown> | undefined;
      if (st) {
        totals.withState++;
        const verdict = evaluateState({
          state: stateFromRow(st),
          jsonlHash: (s.jsonl_hash as string | null) ?? null,
          maxLine: raw.length ? Number(raw[raw.length - 1].line_number) : null,
          msgCount: msgs.length,
        });
        add(categories, verdict.valid ? 'stateValid' : 'stateInvalid', sid);
      }
    }

    // ---- file comparison, or fingerprint ----
    const sanitized = sid.replace(/[^a-zA-Z0-9-]/g, '');
    const path = sessionJsonlPath(sanitized, project);
    if (!path) {
      totals.archiveOnly++;
      fingerprints[sid] = {
        raw: sha256(rawLines.join('\n')),
        messages: sha256(JSON.stringify(msgs.map(m => [m.role, m.content, m.timestamp, Number(m.turn_index)]))),
        rawLineCount: rawLines.length,
        messageCount: msgs.length,
      };
      continue;
    }
    totals.withFile++;
    let buf: Buffer;
    try {
      buf = await readFile(path);
    } catch {
      add(categories, 'fileUnreadable', sid);
      continue;
    }
    const fileLines = splitCompleteLines(buf, 0).lines;
    // Compare against the prefix the archive last saw, so a file that simply
    // grew since the last pass isn't reported as a mismatch.
    let lines = fileLines;
    if (fileLines.length > rawLines.length) {
      add(categories, 'fileAhead', sid);
      lines = fileLines.slice(0, rawLines.length);
    }
    // Ephemeral scrub writes nothing. Image lines can't be compared exactly
    // (persist mode stores fury-img refs) — base64InRaw covers them.
    const scrubbed = scrubLinesForArchive(lines, { persist: false });
    const rawMismatch = scrubbed.some((l, i) => !lineMayHaveImage(lines[i]) && l !== rawLines[i]) || lines.length !== rawLines.length;
    if (rawMismatch) add(categories, fileLines.length < rawLines.length ? 'rawNotPrefix' : 'rawDiffers', sid);

    const parsed = parseTranscript(lines);
    const stored = msgs.map(m => ({ role: m.role as 'user' | 'assistant', content: String(m.content), timestamp: String(m.timestamp) }));
    if (firstMessageDiff(parsed.messages, stored)) {
      const planOnly = stored.length === parsed.messages.length + 1 && stored.some((m, i) =>
        m.role === 'assistant' && !firstMessageDiff(parsed.messages, [...stored.slice(0, i), ...stored.slice(i + 1)]));
      add(categories, planOnly ? 'planMessage' : 'messagesDiffer', sid);
    }

    const usage = await q(db, `SELECT message_id, model, ts, input, output, cache_write, cache_write_5m, cache_write_1h, cache_read, is_sidechain
                               FROM usage_events WHERE session_id = ? AND agent_id IS NULL`, [sid]);
    const dbUsage: UsageEvent[] = usage.map(r => ({
      messageId: String(r.message_id), model: (r.model as string | null) ?? null, timestamp: String(r.ts ?? ''),
      input: Number(r.input), output: Number(r.output), cacheWrite: Number(r.cache_write),
      cacheWrite5m: Number(r.cache_write_5m), cacheWrite1h: Number(r.cache_write_1h), cacheRead: Number(r.cache_read),
      isSidechain: Number(r.is_sidechain) === 1,
    }));
    if (firstUsageDiff(parsed.usageEvents, dbUsage)) add(categories, 'usageDiffers', sid);

    let meta: Record<string, unknown> = {};
    try { meta = JSON.parse(String(s.metadata ?? '{}')) ?? {}; } catch { /* {} */ }
    if (
      (parsed.numCompactions > 0 && meta.numCompactions !== parsed.numCompactions) ||
      (typeof meta.totalOutputTokens === 'number' && meta.totalOutputTokens !== parsed.totalOutputTokens) ||
      (typeof meta.contextTokens === 'number' && meta.contextTokens !== parsed.contextTokens)
    ) add(categories, 'aggregatesDiffer', sid);
  }

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    dbPath,
    totals,
    database: { integrityCheck: integrity, ftsIntegrityCheck: fts },
    categories,
    fingerprints,
  };
}

export interface AuditDiff {
  /** Sessions that entered a mismatch category they weren't in before. */
  newInCategory: Record<string, string[]>;
  /** Archive-only sessions whose fingerprint changed. MUST be empty. */
  changedFingerprints: string[];
  /** Archive-only sessions present before and gone (or given a file again) now. MUST be empty. */
  missingArchiveOnly: string[];
  databaseChanged: boolean;
  ok: boolean;
}

/** Informational categories, never failures. */
const INFO = new Set(['stateValid', 'fileAhead']);

/** Compare a baseline report with a later one (§7.8: the diff is what matters). */
export function diffAudits(before: AuditReport, after: AuditReport): AuditDiff {
  const newInCategory: Record<string, string[]> = {};
  for (const [cat, ids] of Object.entries(after.categories)) {
    if (INFO.has(cat)) continue;
    const prev = new Set(before.categories[cat] ?? []);
    const fresh = ids.filter(id => !prev.has(id));
    if (fresh.length) newInCategory[cat] = fresh;
  }
  const changedFingerprints: string[] = [];
  const missingArchiveOnly: string[] = [];
  for (const [sid, fp] of Object.entries(before.fingerprints)) {
    const now = after.fingerprints[sid];
    if (!now) missingArchiveOnly.push(sid);
    else if (now.raw !== fp.raw || now.messages !== fp.messages) changedFingerprints.push(sid);
  }
  const databaseChanged =
    after.database.integrityCheck !== 'ok' || after.database.ftsIntegrityCheck !== 'ok';
  return {
    newInCategory,
    changedFingerprints,
    missingArchiveOnly,
    databaseChanged,
    ok: !Object.keys(newInCategory).length && !changedFingerprints.length && !missingArchiveOnly.length && !databaseChanged,
  };
}
