/**
 * Pure building blocks of incremental transcript archiving
 * (docs/ticket-transcript-rearchive-cost.md §6): byte-accurate line splitting,
 * the head/tail hash windows, the archive_state validity rule, the archive
 * mode switch, and the row comparisons used by shadow mode, verify mode and
 * the audit tool (lib/archiveAudit.ts).
 *
 * No database access here. File access is limited to reading byte ranges.
 */

import { createHash } from 'crypto';
import { open } from 'fs/promises';
import { PARSER_VERSION, type ParseSeed, type ResumePoint, type TranscriptMessage, type UsageEvent } from './transcriptParser';

/** Layout version of archive_state rows. Bump to force a full rebuild of every
 *  session's state (old rows become invalid). */
export const ARCHIVE_FORMAT_VERSION = 1;

/** Size of the head/tail windows hashed to detect an in-place rewrite (§6.3). */
export const HASH_WINDOW = 4096;

const NL = 0x0a;

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Token after an incremental pass: sha256(prevToken + appendedBytes) (§6.3). */
export function chainToken(prevToken: string, appended: Buffer): string {
  return createHash('sha256').update(prevToken).update(appended).digest('hex');
}

// ---- Archive mode (§7.7) ----

export type ArchiveMode = 'full' | 'shadow' | 'incremental';

/** FURY_ARCHIVE_MODE, read at pass time so a restart isn't needed to read it
 *  fresh in tests. Anything unrecognized means 'full' (the safe default). */
export function archiveMode(): ArchiveMode {
  const m = (process.env.FURY_ARCHIVE_MODE ?? '').trim().toLowerCase();
  return m === 'shadow' || m === 'incremental' ? m : 'full';
}

/** In incremental mode, verify one in N passes against a full parse
 *  (FURY_ARCHIVE_VERIFY_EVERY; default 10; 0 disables sampling — turn-end
 *  verification still runs). */
export function verifyEvery(): number {
  const raw = process.env.FURY_ARCHIVE_VERIFY_EVERY;
  if (raw === undefined || raw.trim() === '') return 10;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 10;
}

// ---- Lines and byte offsets ----

export interface FileLines {
  /** Non-empty complete lines (`line.trim() !== ''`), decoded as UTF-8. */
  lines: string[];
  /** Absolute byte offset of each line in `lines`. */
  starts: number[];
  /** Absolute byte offset just past the last '\n' in the buffer (= base when
   *  the buffer holds no complete line). */
  endOffset: number;
}

/**
 * Split `buf`, which starts at absolute file offset `base`, into its COMPLETE
 * lines. The buffer is cut at its last '\n' BEFORE decoding (§6.4 step 3), so a
 * line still being written — or a multi-byte character split by the read — is
 * never decoded; it is left for the next pass.
 *
 * Same selection as the parser's `split('\n').filter(l => l.trim())`: '\n' is
 * never part of a multi-byte UTF-8 sequence, so decoding segment by segment
 * equals decoding the whole and then splitting. A CRLF line keeps its '\r'.
 */
export function splitCompleteLines(buf: Buffer, base: number): FileLines {
  const lines: string[] = [];
  const starts: number[] = [];
  const last = buf.lastIndexOf(NL);
  if (last < 0) return { lines, starts, endOffset: base };
  let pos = 0;
  while (pos <= last) {
    const nl = buf.indexOf(NL, pos);
    const line = buf.toString('utf-8', pos, nl);
    if (line.trim()) {
      lines.push(line);
      starts.push(base + pos);
    }
    pos = nl + 1;
  }
  return { lines, starts, endOffset: base + last + 1 };
}

/**
 * One open handle on a transcript, with the size/mtime from that same handle.
 *
 * EVERY byte a disk pass relies on (the append-only checks, the appended
 * range, the new head/tail hashes, the verify prefix) must come through ONE
 * FileView. The live image scrub replaces the transcript by tmp+rename; with
 * separate opens, a rename landing between them let a pass validate one
 * version of the file and read another, silently corrupting the archive
 * (review 2026-10-10). Through one handle that can't happen:
 *  - POSIX: the rename succeeds, and the handle keeps reading the old inode;
 *  - Windows: the rename over an open file fails (EPERM), and the scrub's
 *    atomicWrite treats that as "skip this turn".
 * Not covered: an IN-PLACE rewrite (the rewind route's writeFile). That path
 * calls invalidateArchive right after, which the queue runs after this pass,
 * so the next pass is a full rewrite.
 *
 * Keep the handle open only for reads — never across parsing or the DB
 * commit — so it blocks a Windows scrub for milliseconds at most.
 */
export interface FileView {
  size: number;
  mtimeMs: number;
  /** Bytes `[start, min(end, size))`. */
  read(start: number, end: number): Promise<Buffer>;
}

export async function withFileView<T>(path: string, fn: (view: FileView) => Promise<T>): Promise<T> {
  const fh = await open(path, 'r');
  try {
    const st = await fh.stat();
    const view: FileView = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      async read(start, end) {
        const len = Math.max(0, Math.min(end, st.size) - start);
        const buf = Buffer.alloc(len);
        let got = 0;
        while (got < len) {
          const { bytesRead } = await fh.read(buf, got, len - got, start + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        return got === len ? buf : buf.subarray(0, got);
      },
    };
    return await fn(view);
  } finally {
    await fh.close();
  }
}

/** A buffer read through a FileView, with where it starts in the file. */
export interface FileRead {
  buf: Buffer;
  /** Absolute offset of buf[0]. */
  base: number;
  size: number;
  mtimeMs: number;
}

/** `[start, size)` of the view, as a FileRead. */
export async function readFromView(view: FileView, start: number): Promise<FileRead> {
  return { buf: await view.read(start, view.size), base: start, size: view.size, mtimeMs: view.mtimeMs };
}

/** The whole file through one handle. */
export async function readWhole(path: string): Promise<FileRead> {
  return withFileView(path, view => readFromView(view, 0));
}

/** [start, end) of the head window for an archive of `archivedBytes`. */
export function headWindow(archivedBytes: number): [number, number] {
  return [0, Math.min(HASH_WINDOW, archivedBytes)];
}

/** [start, end) of the tail window ending at `archivedBytes`. */
export function tailWindow(archivedBytes: number): [number, number] {
  return [archivedBytes - Math.min(HASH_WINDOW, archivedBytes), archivedBytes];
}

/** Hash `[start, end)`: from `read` when it covers the range, else through the SAME view. */
export async function hashRange(view: FileView | null, start: number, end: number, read: FileRead): Promise<string> {
  if (start >= read.base && end <= read.base + read.buf.length) {
    return sha256(read.buf.subarray(start - read.base, end - read.base));
  }
  if (!view) throw new Error('hashRange: range not covered by the read and no view to read it through');
  return sha256(await view.read(start, end));
}

// ---- archive_state ----

export interface ArchiveState {
  formatVersion: number;
  parserVersion: number;
  token: string;
  archivedBytes: number;
  archivedLines: number;
  headHash: string;
  tailHash: string;
  fileMtimeMs: number;
  resumeBytes: number;
  resumeLine: number;
  resumeMsgIndex: number;
  resumeSeed: ParseSeed;
}

export function stateFromRow(row: Record<string, unknown> | undefined): ArchiveState | null {
  if (!row || row.format_version == null) return null;
  let seed: ParseSeed;
  try {
    const s = JSON.parse(String(row.resume_seed));
    seed = {
      numCompactions: Number(s.numCompactions) || 0,
      outputTokensSum: Number(s.outputTokensSum) || 0,
      contextTokens: Number(s.contextTokens) || 0,
    };
  } catch {
    return null;
  }
  return {
    formatVersion: Number(row.format_version),
    parserVersion: Number(row.parser_version),
    token: String(row.token),
    archivedBytes: Number(row.archived_bytes),
    archivedLines: Number(row.archived_lines),
    headHash: String(row.head_hash),
    tailHash: String(row.tail_hash),
    fileMtimeMs: Number(row.file_mtime_ms),
    resumeBytes: Number(row.resume_bytes),
    resumeLine: Number(row.resume_line),
    resumeMsgIndex: Number(row.resume_msg_index),
    resumeSeed: seed,
  };
}

/** Full-rewrite reasons (§6.11). */
export type FullRewriteReason =
  | 'noState' | 'invalidToken' | 'parserVersion' | 'stateMismatch'
  | 'shrank' | 'headHash' | 'tailHash' | 'noNewline'
  | 'verify' | 'shadow' | 'tailId' | 'repeatedFailure' | 'mode';

export type StateVerdict =
  | { valid: true; state: ArchiveState }
  | { valid: false; reason: FullRewriteReason; state: ArchiveState | null };

/**
 * Is the file still the archived bytes plus an append? Returns the reason it
 * isn't, or null (§6.4 step 2). Shared by the archiver and the /api/transcript
 * page cache (lib/transcriptPageCache.ts). Reads ONLY through `view` (see FileView). The
 * image scrub SHORTENS earlier turns in the live JSONL, which shifts every
 * later byte and so changes the tail window.
 *
 * NOT detected: a same-length in-place edit outside both 4 KB windows. No code
 * path makes one today — keep it that way (anything that rewrites a transcript
 * must change its length near the end, or call invalidateArchive).
 */
export async function appendOnlyViolation(
  view: FileView,
  s: Pick<ArchiveState, 'archivedBytes' | 'headHash' | 'tailHash' | 'resumeBytes'>,
): Promise<FullRewriteReason | null> {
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

/**
 * The validity rule (§6.3). State may be used only if ALL hold:
 *  1. the row exists and its format/parser versions are current;
 *  2. its token equals sessions.jsonl_hash, which is not NULL;
 *  3. MAX(raw_jsonl.line_number) + 1 === archived_lines;
 *  4. COUNT(messages) >= resume_msg_index.
 * Anything that changes the archive without updating the state (an older
 * build's full rewrite, invalidateArchive, a hand-run fix) changes or NULLs
 * jsonl_hash, so it fails rule 2.
 */
export function evaluateState(args: {
  state: ArchiveState | null;
  jsonlHash: string | null;
  maxLine: number | null;
  msgCount: number;
}): StateVerdict {
  const { state, jsonlHash, maxLine, msgCount } = args;
  if (!state) return { valid: false, reason: 'noState', state };
  if (state.formatVersion !== ARCHIVE_FORMAT_VERSION || state.parserVersion !== PARSER_VERSION) {
    return { valid: false, reason: 'parserVersion', state };
  }
  if (!jsonlHash || state.token !== jsonlHash) return { valid: false, reason: 'invalidToken', state };
  if ((maxLine ?? -1) + 1 !== state.archivedLines) return { valid: false, reason: 'stateMismatch', state };
  if (msgCount < state.resumeMsgIndex) return { valid: false, reason: 'stateMismatch', state };
  if (state.resumeBytes > state.archivedBytes || state.resumeLine > state.archivedLines) {
    return { valid: false, reason: 'stateMismatch', state };
  }
  return { valid: true, state };
}

// ---- Comparisons (shadow / verify / audit) ----

/** First difference between two line lists, or null. `offset` labels indices. */
export function firstLineDiff(expected: string[], actual: string[], offset = 0): string | null {
  const n = Math.max(expected.length, actual.length);
  for (let i = 0; i < n; i++) {
    if (expected[i] !== actual[i]) {
      if (i >= expected.length) return `raw line ${offset + i}: unexpected extra line`;
      if (i >= actual.length) return `raw line ${offset + i}: missing`;
      return `raw line ${offset + i}: content differs (expected ${expected[i].length} chars, got ${actual[i].length})`;
    }
  }
  return null;
}

type MsgRow = Pick<TranscriptMessage, 'role' | 'content' | 'timestamp'>;

/** First difference between two message lists (role, content, timestamp). */
export function firstMessageDiff(expected: MsgRow[], actual: MsgRow[], offset = 0): string | null {
  const n = Math.max(expected.length, actual.length);
  for (let i = 0; i < n; i++) {
    const e = expected[i];
    const a = actual[i];
    if (!e) return `message ${offset + i}: unexpected extra ${a.role} message`;
    if (!a) return `message ${offset + i}: missing ${e.role} message`;
    if (e.role !== a.role) return `message ${offset + i}: role ${e.role} vs ${a.role}`;
    if (e.timestamp !== a.timestamp) return `message ${offset + i}: timestamp ${e.timestamp} vs ${a.timestamp}`;
    if (e.content !== a.content) return `message ${offset + i}: content differs (${String(e.content).length} vs ${String(a.content).length} chars)`;
  }
  return null;
}

/** The usage fields the archive stores, as a comparable string. */
export function usageSignature(u: UsageEvent): string {
  return [u.messageId, u.model ?? '', u.timestamp, u.input, u.output, u.cacheWrite, u.cacheWrite5m, u.cacheWrite1h, u.cacheRead, u.isSidechain ? 1 : 0, u.agentId ?? ''].join('|');
}

/** First difference between two usage sets (order-insensitive, keyed by id). */
export function firstUsageDiff(expected: UsageEvent[], actual: UsageEvent[]): string | null {
  const a = new Map(actual.map(u => [u.messageId, usageSignature(u)]));
  for (const e of expected) {
    const got = a.get(e.messageId);
    if (got === undefined) return `usage ${e.messageId}: missing`;
    if (got !== usageSignature(e)) return `usage ${e.messageId}: values differ`;
    a.delete(e.messageId);
  }
  for (const id of a.keys()) return `usage ${id}: unexpected extra`;
  return null;
}

export function resumePointDiff(expected: ResumePoint, actual: ResumePoint): string | null {
  if (expected.lineIndex !== actual.lineIndex) return `resume line ${expected.lineIndex} vs ${actual.lineIndex}`;
  if (expected.msgIndex !== actual.msgIndex) return `resume msg index ${expected.msgIndex} vs ${actual.msgIndex}`;
  const es = expected.seed, as = actual.seed;
  if (es.numCompactions !== as.numCompactions || es.outputTokensSum !== as.outputTokensSum || es.contextTokens !== as.contextTokens) {
    return `resume seed ${JSON.stringify(es)} vs ${JSON.stringify(as)}`;
  }
  return null;
}
