/**
 * Bottom-up transcript pagination (docs/ticket-chat-transcript-pagination.md).
 *
 * Pure and shared by the server (`/api/transcript` page selection) and the
 * client (the loaded-suffix merges in useSessionStream), so both sides agree on
 * what a page boundary is and how big a page is.
 *
 * Vocabulary:
 *  - `seq`: a message's index in the PARSER's output (`parseTranscript`), the
 *    same numbering the archive stores as `turn_index` and Search returns.
 *  - turn boundary: the seq of a turn-starting message (a user message that is
 *    not an AskUserQuestion answer), or 0. `groupTurns` on a suffix that starts
 *    at a turn boundary yields exactly the tail of `groupTurns` on the full array.
 *  - the client holds a contiguous SUFFIX `[loadedFrom, total)` of the session.
 */

import type { TranscriptMsg } from './types';
import { groupTurns } from './transcriptTurns';

type Msg = Pick<TranscriptMsg, 'role' | 'content'> & {
  askAnswer?: boolean;
  images?: TranscriptMsg['images'];
};

/** A transcript message as returned in paged mode: carries its absolute index. */
export type SeqMsg<M = TranscriptMsg> = M & { seq: number };

/** The plan-mode bubble, inserted by the client after the message with `seq === afterSeq`. */
export interface PlanInfo {
  afterSeq: number;
  content: string;
  timestamp: string;
}

// ---- Turn boundaries ----

/** Does this message start a turn (as groupTurns sees it)? */
export function isTurnStart(m: { role: string; askAnswer?: boolean }): boolean {
  return m.role === 'user' && !m.askAnswer;
}

/**
 * The greatest turn boundary ≤ `idx` (clamped to `[0, messages.length]`).
 * `messages.length` itself is a boundary only when it is 0.
 */
export function snapToTurnStart(messages: readonly { role: string; askAnswer?: boolean }[], idx: number): number {
  let i = Math.min(Math.max(0, Math.floor(idx)), messages.length);
  if (i === messages.length) i = messages.length - 1;
  for (; i > 0; i--) {
    if (isTurnStart(messages[i])) return i;
  }
  return 0;
}

/**
 * How many turns `groupTurns` produces from `messages[0, idx)`, where `idx` is a
 * turn boundary. Messages before the first turn-starting user message form a
 * turn of their own (no "You" bubble), exactly as groupTurns groups them.
 */
export function turnsBefore(messages: readonly { role: string; askAnswer?: boolean }[], idx: number): number {
  const end = Math.min(idx, messages.length);
  if (end <= 0) return 0;
  let n = isTurnStart(messages[0]) ? 0 : 1;
  for (let i = 0; i < end; i++) if (isTurnStart(messages[i])) n++;
  return n;
}

// ---- Page sizing (§4.4) ----

/** Screens of content per page. A starting value; see the ticket's §10. */
export const PAGE_SCREENS = 2;
/** Upper bounds per page, whatever the budget. */
export const PAGE_MAX_TURNS = 60;
export const PAGE_MAX_BYTES = 500_000;
/** Fallbacks when the client sends no (or a nonsensical) budget. */
export const DEFAULT_BUDGET_LINES = 120;
export const DEFAULT_LINE_CHARS = 90;

const IMAGE_LINES = 12;
const BUBBLE_OVERHEAD_LINES = 3;
const FENCE_RE = /^\s{0,3}(```|~~~)/;

/**
 * Estimated rendered height of one bubble, in text lines of `lineChars`
 * characters. Prose lines wrap; code-block lines don't (the block scrolls
 * horizontally), so each counts as one. Monotonic: adding content never lowers
 * the estimate.
 */
export function estimateLines(msg: Msg, lineChars: number): number {
  const width = Math.max(10, Math.floor(lineChars) || DEFAULT_LINE_CHARS);
  let lines = BUBBLE_OVERHEAD_LINES;
  let inFence = false;
  const content = msg.content || '';
  if (content) {
    for (const line of content.split('\n')) {
      if (FENCE_RE.test(line)) {
        inFence = !inFence;
        lines += 1;
      } else if (inFence) {
        lines += 1;
      } else {
        lines += Math.max(1, Math.ceil(line.length / width));
      }
    }
  }
  lines += (msg.images?.length ?? 0) * IMAGE_LINES;
  return lines;
}

/** Bytes a message adds to a response (text plus inline image data). */
function messageBytes(msg: Msg): number {
  let n = (msg.content?.length ?? 0) + 64;
  for (const img of msg.images ?? []) n += (img.dataUrl?.length ?? 0) + 64;
  return n;
}

/** Estimated lines of the bubbles a turn actually renders (intermediaries hide behind the chip). */
function visibleTurnLines<M extends TranscriptMsg>(slice: M[], lineChars: number): number {
  let lines = 0;
  for (const t of groupTurns(slice)) {
    if (t.user) lines += estimateLines(t.user, lineChars);
    if (t.assistant) lines += estimateLines(t.assistant, lineChars);
  }
  return lines;
}

export interface PageSizing {
  /** Target page height, in lines. */
  budget?: number | null;
  /** Characters per rendered line. */
  lineChars?: number | null;
}

function sanitizeSizing(s: PageSizing): { budget: number; lineChars: number } {
  const budget = Number.isFinite(s.budget) && (s.budget as number) > 0 ? (s.budget as number) : DEFAULT_BUDGET_LINES;
  const lineChars = Number.isFinite(s.lineChars) && (s.lineChars as number) > 0 ? (s.lineChars as number) : DEFAULT_LINE_CHARS;
  return { budget, lineChars };
}

/**
 * The start of the page that ends at `end` (exclusive; a turn boundary or the
 * array length): whole turns accumulated backwards until the estimate reaches
 * the budget. At least one turn; at most PAGE_MAX_TURNS turns or about
 * PAGE_MAX_BYTES. A single turn larger than all of that is returned whole.
 */
export function pickPageStart<M extends TranscriptMsg>(messages: M[], end: number, sizing: PageSizing = {}): number {
  const { budget, lineChars } = sanitizeSizing(sizing);
  let stop = Math.min(Math.max(0, end), messages.length);
  if (stop === 0) return 0;
  let lines = 0;
  let bytes = 0;
  let turns = 0;
  let start = stop;
  while (start > 0) {
    const from = snapToTurnStart(messages, start - 1);
    const slice = messages.slice(from, stop);
    let sliceBytes = 0;
    for (const m of slice) sliceBytes += messageBytes(m);
    if (turns > 0 && bytes + sliceBytes > PAGE_MAX_BYTES) break;
    lines += visibleTurnLines(slice, lineChars);
    bytes += sliceBytes;
    turns++;
    start = from;
    stop = from;
    if (lines >= budget || turns >= PAGE_MAX_TURNS) break;
  }
  return start;
}

// ---- The paged response and the client's loaded suffix (§4.2, §4.3) ----

export interface PagedTranscriptResponse<M = TranscriptMsg> {
  messages: SeqMsg<M>[];
  startSeq: number;
  total: number;
  hasMore: boolean;
  firstTurnOrdinal: number;
  stableSeq: number;
  gen: string;
  reset?: true;
  plan?: PlanInfo | null;
  numCompactions?: number;
  pendingAskUserQuestion?: unknown;
  currentModel?: string | null;
  unprocessedPrompt?: string;
  partial?: boolean;
  pending?: boolean;
  fromArchive?: boolean;
}

export interface TranscriptState<M = TranscriptMsg> {
  /** The loaded suffix (possibly with the in-flight turn stripped off its end). */
  messages: SeqMsg<M>[];
  /** seq of messages[0] as loaded: the oldest page's startSeq. */
  loadedFrom: number;
  hasMore: boolean;
  /** Turns before loadedFrom (absolute ordinal of the first loaded turn). */
  firstTurnOrdinal: number;
  /** Messages with seq < stableSeq are final on the server. */
  stableSeq: number;
  /** Transcript generation the suffix belongs to ('' = nothing loaded). */
  gen: string;
  plan: PlanInfo | null;
  total: number;
}

export function emptyTranscriptState<M = TranscriptMsg>(): TranscriptState<M> {
  return { messages: [], loadedFrom: 0, hasMore: false, firstTurnOrdinal: 0, stableSeq: 0, gen: '', plan: null, total: 0 };
}

/** Open / switch / reset: replace everything with the response. */
export function applyTail<M>(resp: PagedTranscriptResponse<M>): TranscriptState<M> {
  return {
    messages: resp.messages,
    loadedFrom: resp.startSeq,
    hasMore: resp.hasMore,
    firstTurnOrdinal: resp.firstTurnOrdinal,
    stableSeq: resp.stableSeq,
    gen: resp.gen,
    plan: resp.plan ?? null,
    total: resp.total,
  };
}

/**
 * Load older: prepend an adjacent page. Returns null when the page can't be
 * merged (another generation, or not adjacent) — the caller must reload the
 * tail instead of merging.
 */
export function applyOlder<M>(prev: TranscriptState<M>, resp: PagedTranscriptResponse<M>): TranscriptState<M> | null {
  if (resp.reset || resp.gen !== prev.gen) return null;
  if (resp.startSeq + resp.messages.length !== prev.loadedFrom) return null;
  return {
    ...prev,
    messages: [...resp.messages, ...prev.messages],
    loadedFrom: resp.startSeq,
    hasMore: resp.hasMore,
    firstTurnOrdinal: resp.firstTurnOrdinal,
    plan: resp.plan ?? prev.plan,
  };
}

/**
 * The `fromSeq` a refresh should request: the unsettled tail only, so the
 * settled prefix keeps its object identity. Never above the end of what is
 * actually held (a strip may have cut the in-flight turn off) — the server
 * snaps it down to a turn boundary.
 */
export function refreshFromSeq<M>(state: TranscriptState<M>): number {
  const n = state.messages.length;
  const next = n > 0 ? state.messages[n - 1].seq + 1 : state.loadedFrom;
  return Math.max(0, Math.min(Math.max(state.loadedFrom, state.stableSeq), next));
}

/**
 * Refresh: keep everything below the response's startSeq, replace the rest.
 * Returns null when the response can't be merged — another generation, or it
 * would leave a hole (the held suffix no longer reaches resp.startSeq because
 * it was stripped after the request was issued). A `reset` response is the
 * caller's to handle (applyTail).
 */
export function applyRefresh<M>(prev: TranscriptState<M>, resp: PagedTranscriptResponse<M>): TranscriptState<M> | null {
  if (resp.reset || resp.gen !== prev.gen) return null;
  let cut = 0;
  while (cut < prev.messages.length && prev.messages[cut].seq < resp.startSeq) cut++;
  const keep = prev.messages.slice(0, cut);
  const nextSeq = keep.length > 0 ? keep[keep.length - 1].seq + 1 : prev.loadedFrom;
  if (keep.length > 0 ? nextSeq !== resp.startSeq : resp.startSeq > prev.loadedFrom) return null;
  const tail = reconcileMessages(prev.messages.slice(cut), resp.messages);
  const extended = resp.startSeq < prev.loadedFrom;
  return {
    messages: keep.length === 0 && tail === resp.messages ? resp.messages : [...keep, ...tail],
    loadedFrom: extended ? resp.startSeq : prev.loadedFrom,
    hasMore: extended ? resp.hasMore : prev.hasMore,
    firstTurnOrdinal: extended ? resp.firstTurnOrdinal : prev.firstTurnOrdinal,
    stableSeq: resp.stableSeq,
    gen: resp.gen,
    plan: resp.plan ?? null,
    total: resp.total,
  };
}

// ---- Structural sharing (§4.1) ----

type Comparable = {
  seq: number;
  role: string;
  content: string;
  timestamp?: string;
  uuid?: string;
  askAnswer?: boolean;
  askQuestion?: boolean;
  images?: { dataUrl?: string; hash?: string; placeholder?: boolean }[];
  turnMeta?: unknown;
};

function sameImages(a: Comparable['images'], b: Comparable['images']): boolean {
  const la = a?.length ?? 0;
  if (la !== (b?.length ?? 0)) return false;
  for (let i = 0; i < la; i++) {
    const x = a![i], y = b![i];
    if (x.hash !== y.hash || x.dataUrl !== y.dataUrl || !!x.placeholder !== !!y.placeholder) return false;
  }
  return true;
}

function sameMessage(a: Comparable, b: Comparable): boolean {
  return a.role === b.role
    && a.content === b.content
    && a.timestamp === b.timestamp
    && a.uuid === b.uuid
    && !!a.askAnswer === !!b.askAnswer
    && !!a.askQuestion === !!b.askQuestion
    && sameImages(a.images, b.images)
    // TTS reads turnMeta off the final bubble; it can change while the content doesn't.
    && (a.turnMeta === b.turnMeta || JSON.stringify(a.turnMeta) === JSON.stringify(b.turnMeta));
}

/**
 * For each incoming message, reuse the PREVIOUS object when it holds the same
 * seq and equal content, so memoized bubbles see unchanged props. Returns
 * `next` itself when nothing could be reused.
 */
export function reconcileMessages<M>(prev: readonly M[], next: M[]): M[] {
  if (prev.length === 0 || next.length === 0) return next;
  const bySeq = new Map<number, M>();
  for (const p of prev) bySeq.set((p as unknown as Comparable).seq, p);
  let reused = 0;
  const out = next.map((n) => {
    const p = bySeq.get((n as unknown as Comparable).seq);
    if (p !== undefined && sameMessage(p as unknown as Comparable, n as unknown as Comparable)) {
      reused++;
      return p;
    }
    return n;
  });
  return reused === 0 ? next : out;
}

// ---- Client helpers ----

/** The plan bubble as a transcript message (no seq: it isn't a parser message). */
export function planMessage(plan: PlanInfo): TranscriptMsg {
  return { role: 'assistant', content: plan.content, timestamp: plan.timestamp };
}

/**
 * Insert the plan bubble after the message with `seq === plan.afterSeq`, if
 * that message is loaded (and not stripped). `planMsg` is passed in so the
 * caller can keep its identity stable across renders.
 */
export function insertPlan<M extends { seq?: number }>(messages: M[], plan: PlanInfo | null, planMsg: M | null): M[] {
  if (!plan || !planMsg) return messages;
  const idx = messages.findIndex(m => m.seq === plan.afterSeq);
  if (idx < 0) return messages;
  return [...messages.slice(0, idx + 1), planMsg, ...messages.slice(idx + 1)];
}

/**
 * Trim a (cached) suffix to its last page — a switch always lands on the last
 * page. Uses the same page selection as the server.
 */
export function trimToLastPage<M extends TranscriptMsg>(state: TranscriptState<M>, sizing: PageSizing): TranscriptState<M> {
  const start = pickPageStart(state.messages, state.messages.length, sizing);
  if (start <= 0) return state;
  return {
    ...state,
    messages: state.messages.slice(start),
    loadedFrom: state.messages[start].seq,
    hasMore: true,
    firstTurnOrdinal: state.firstTurnOrdinal + turnsBefore(state.messages, start),
  };
}

/** Where to cut the loaded suffix for a rewind: the clicked user message, by uuid, else by seq. */
export function findRewindCut(messages: readonly { uuid?: string; seq?: number; askAnswer?: boolean; role: string }[], target: { uuid?: string; seq?: number }): number {
  if (target.uuid) {
    const i = messages.findIndex(m => m.uuid === target.uuid && m.role === 'user' && !m.askAnswer);
    if (i >= 0) return i;
  }
  if (typeof target.seq === 'number') {
    const i = messages.findIndex(m => m.seq === target.seq);
    if (i >= 0) return i;
  }
  return -1;
}
