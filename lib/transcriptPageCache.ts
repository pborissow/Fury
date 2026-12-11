/**
 * Server-side parse cache for paged `/api/transcript`
 * (docs/ticket-chat-transcript-pagination.md §4.2).
 *
 * Paging is only cheap if a page request doesn't re-read and re-parse the
 * whole JSONL. This holds the parsed messages of the last few sessions and
 * brings them up to date the way the archiver does:
 *  - same size and mtime → reuse;
 *  - the file grew (append-only checks pass) → read from the last resume
 *    point's byte offset and continue with the resumable parser;
 *  - anything else → full parse.
 *
 * `gen` identifies "these seqs still point at the same messages". It is kept
 * across an append, and across a full re-parse that is message-for-message
 * identical below the old last turn (an image scrub rewrites the file in place
 * without changing any message's text). Anything else — a rewind truncation, a
 * replaced file, an evicted entry, a server restart — gets a new gen, and the
 * client's next paged request resets instead of merging.
 *
 * Raw lines / entries are never kept. Pinned to globalThis so an HMR
 * re-evaluation doesn't strand a second cache.
 */

import { stat } from 'fs/promises';
import { randomBytes } from 'crypto';
import {
  appendOnlyViolation,
  hashRange,
  headWindow,
  readFromView,
  readWhole,
  splitCompleteLines,
  tailWindow,
  withFileView,
  type FileRead,
} from './archiveFile';
import {
  parseTranscript,
  planAnchorIndex,
  type ParseSeed,
  type TranscriptMessage,
} from './transcriptParser';
import { snapToTurnStart } from './transcriptPaging';

export interface ParsedSession {
  path: string;
  size: number;
  mtimeMs: number;
  gen: string;
  messages: TranscriptMessage[];
  planSlug: string | null;
  planWriteTimestamp: string | null;
  planInsertAfter: number | null;
  numCompactions: number;
  pendingAskUserQuestion: unknown;
  currentModel: string | null;
  /** Messages below this are final (the last ResumePoint's msgIndex). */
  stableSeq: number;
}

interface CacheEntry extends ParsedSession {
  /** Bytes covered by the parse: just past the last complete line. */
  parsedBytes: number;
  /** Non-empty complete lines parsed. */
  parsedLines: number;
  headHash: string;
  tailHash: string;
  resumeBytes: number;
  resumeLine: number;
  resumeMsgIndex: number;
  resumeSeed: ParseSeed;
  /** Approximate footprint for the size cap. */
  textBytes: number;
}

const MAX_ENTRIES = 8;
const MAX_TEXT_BYTES = 50 * 1024 * 1024;

interface CacheStore {
  bootId: string;
  counter: number;
  entries: Map<string, CacheEntry>;
  chains: Map<string, Promise<unknown>>;
}

const KEY = '__fury_transcript_page_cache__';
const store: CacheStore = (globalThis as any)[KEY] ?? ((globalThis as any)[KEY] = {
  bootId: randomBytes(4).toString('hex'),
  counter: 0,
  entries: new Map(),
  chains: new Map(),
});

function newGen(): string {
  store.counter++;
  return `${store.bootId}.${store.counter}`;
}

/** A gen for a session served from a source other than its JSONL (archive, history). */
export function fallbackGen(kind: 'archive' | 'history'): string {
  return `${store.bootId}.${kind}`;
}

function footprint(messages: TranscriptMessage[]): number {
  let n = 0;
  for (const m of messages) {
    n += (m.content?.length ?? 0) * 2 + 200;
    for (const img of m.images ?? []) n += (img.dataUrl?.length ?? 0) * 2;
  }
  return n;
}

function remember(sessionId: string, entry: CacheEntry): void {
  store.entries.delete(sessionId);
  store.entries.set(sessionId, entry);
  let total = 0;
  for (const e of store.entries.values()) total += e.textBytes;
  for (const [id, e] of store.entries) {
    if (store.entries.size <= MAX_ENTRIES && total <= MAX_TEXT_BYTES) break;
    if (id === sessionId) continue;
    store.entries.delete(id);
    total -= e.textBytes;
  }
}

/** Drop a session's entry (rewind, delete): its next load is a full parse with a new gen. */
export function invalidateTranscriptPageCache(sessionId: string): void {
  store.entries.delete(sessionId);
}

/**
 * How much of a previous parse a client may still rely on: everything below the
 * old last turn's start (a client keeps messages below its refresh `fromSeq`,
 * which is at most max(loadedFrom, stableSeq) — both ≤ that start — and its
 * hasMore / firstTurnOrdinal describe what lies below loadedFrom). At least the
 * first message, so a replaced file is never mistaken for the same one.
 */
function reliedOnPrefix(prev: CacheEntry): number {
  const n = prev.messages.length;
  return Math.max(prev.resumeMsgIndex, snapToTurnStart(prev.messages, n), n > 0 ? 1 : 0);
}

/** Do two parses agree on every message below `upTo`? (What keeps `gen` across a full re-parse.) */
function samePrefix(a: TranscriptMessage[], b: TranscriptMessage[], upTo: number): boolean {
  if (a.length < upTo || b.length < upTo) return false;
  for (let i = 0; i < upTo; i++) {
    const x = a[i], y = b[i];
    if (x.role !== y.role || x.timestamp !== y.timestamp || x.uuid !== y.uuid
      || x.content !== y.content || !!x.askAnswer !== !!y.askAnswer || !!x.askQuestion !== !!y.askQuestion) {
      return false;
    }
  }
  return true;
}

async function fullParse(path: string, prev: CacheEntry | undefined, read?: FileRead): Promise<CacheEntry | null> {
  const r = read ?? await readWhole(path);
  const fl = splitCompleteLines(r.buf, 0);
  const parsed = parseTranscript(fl.lines);
  const rp = parsed.resumePoint;
  const [hs, he] = headWindow(fl.endOffset);
  const [ts, te] = tailWindow(fl.endOffset);
  const gen = prev && samePrefix(prev.messages, parsed.messages, reliedOnPrefix(prev)) ? prev.gen : newGen();
  return {
    path,
    size: r.size,
    mtimeMs: r.mtimeMs,
    gen,
    messages: parsed.messages,
    planSlug: parsed.planSlug,
    planWriteTimestamp: parsed.planWriteTimestamp,
    planInsertAfter: parsed.planInsertAfter,
    numCompactions: parsed.numCompactions,
    pendingAskUserQuestion: parsed.pendingAskUserQuestion,
    currentModel: parsed.currentModel,
    stableSeq: rp.msgIndex,
    parsedBytes: fl.endOffset,
    parsedLines: fl.lines.length,
    headHash: await hashRange(null, hs, he, r),
    tailHash: await hashRange(null, ts, te, r),
    resumeBytes: fl.lines.length > 0 ? (fl.starts[rp.lineIndex] ?? 0) : 0,
    resumeLine: rp.lineIndex,
    resumeMsgIndex: rp.msgIndex,
    resumeSeed: rp.seed,
    textBytes: footprint(parsed.messages),
  };
}

/**
 * Bring `prev` up to date by parsing only from its resume point. Returns null
 * when the file isn't `prev`'s bytes plus an append (the caller re-parses in
 * full), or `prev` itself when nothing changed.
 */
async function incrementalParse(path: string, prev: CacheEntry): Promise<CacheEntry | 'full' | null> {
  return withFileView(path, async (view) => {
    if (await appendOnlyViolation(view, {
      archivedBytes: prev.parsedBytes,
      headHash: prev.headHash,
      tailHash: prev.tailHash,
      resumeBytes: prev.resumeBytes,
    })) {
      return 'full' as const;
    }
    const range = await readFromView(view, prev.resumeBytes);
    const fl = splitCompleteLines(range.buf, prev.resumeBytes);
    if (fl.endOffset === prev.parsedBytes) {
      // Only an incomplete line was added (or just the mtime changed).
      return { ...prev, size: view.size, mtimeMs: view.mtimeMs };
    }
    // The range must re-read exactly the lines parsed after the resume point.
    const overlap = fl.starts.filter(off => off < prev.parsedBytes).length;
    if (prev.resumeLine + overlap !== prev.parsedLines) return 'full' as const;

    const parsed = parseTranscript(fl.lines, {
      seed: prev.resumeSeed,
      firstLineIndex: prev.resumeLine,
      firstMsgIndex: prev.resumeMsgIndex,
      planSlug: prev.planSlug,
    });
    const messages = prev.messages.slice(0, prev.resumeMsgIndex).concat(parsed.messages);
    // Plan: the parser keeps the FIRST slug and the FIRST write after it.
    const planSlug = prev.planSlug ?? parsed.planSlug;
    const planWriteTimestamp = prev.planWriteTimestamp ?? parsed.planWriteTimestamp;
    const rp = parsed.resumePoint;
    const [hs, he] = headWindow(fl.endOffset);
    const [ts, te] = tailWindow(fl.endOffset);
    return {
      path,
      size: view.size,
      mtimeMs: view.mtimeMs,
      gen: prev.gen,
      messages,
      planSlug,
      planWriteTimestamp,
      planInsertAfter: planSlug && planWriteTimestamp ? planAnchorIndex(messages, planWriteTimestamp) : null,
      numCompactions: parsed.numCompactions,
      pendingAskUserQuestion: parsed.pendingAskUserQuestion,
      currentModel: parsed.currentModel ?? prev.currentModel,
      stableSeq: rp.msgIndex,
      parsedBytes: fl.endOffset,
      parsedLines: prev.resumeLine + fl.lines.length,
      headHash: await hashRange(view, hs, he, range),
      tailHash: await hashRange(view, ts, te, range),
      resumeBytes: fl.starts[rp.lineIndex - prev.resumeLine] ?? prev.resumeBytes,
      resumeLine: rp.lineIndex,
      resumeMsgIndex: rp.msgIndex,
      resumeSeed: rp.seed,
      textBytes: footprint(messages),
    };
  });
}

async function load(sessionId: string, path: string): Promise<ParsedSession | null> {
  let st: { size: number; mtimeMs: number };
  try {
    st = await stat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      store.entries.delete(sessionId);
      return null;
    }
    throw err;
  }
  const prev = store.entries.get(sessionId);
  if (prev && prev.path === path) {
    if (prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
      remember(sessionId, prev); // LRU touch
      return prev;
    }
    let next: CacheEntry | 'full' | null = null;
    try {
      next = await incrementalParse(path, prev);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        store.entries.delete(sessionId);
        return null;
      }
      next = 'full';
    }
    if (next && next !== 'full') {
      remember(sessionId, next);
      return next;
    }
  }
  let entry: CacheEntry | null;
  try {
    entry = await fullParse(path, prev && prev.path === path ? prev : undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      store.entries.delete(sessionId);
      return null;
    }
    throw err;
  }
  if (entry) remember(sessionId, entry);
  return entry;
}

/**
 * The session's parsed transcript, up to date with the file at `path`; null
 * when the file doesn't exist. Loads for one session are serialized, so two
 * concurrent page requests never parse the same append twice.
 */
export function getParsedSession(sessionId: string, path: string): Promise<ParsedSession | null> {
  const prior = store.chains.get(sessionId) ?? Promise.resolve();
  const p = prior.then(() => load(sessionId, path), () => load(sessionId, path));
  const tail = p.catch(() => {});
  store.chains.set(sessionId, tail);
  tail.then(() => {
    if (store.chains.get(sessionId) === tail) store.chains.delete(sessionId);
  });
  return p;
}

/** Test hook: forget everything. */
export function __resetTranscriptPageCache(): void {
  store.entries.clear();
  store.chains.clear();
}
