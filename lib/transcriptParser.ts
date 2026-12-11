/**
 * Shared JSONL transcript parsing logic.
 *
 * Used by both the /api/transcript route and the startup DB scanner
 * so parsing behavior is consistent everywhere.
 */

/**
 * Per-turn tool composition, attached to the final assistant text message
 * of each turn. Used by the TTS pipeline to pick a context-appropriate
 * summary strategy (e.g. an implementation report can be templated from
 * file counts rather than asking an LLM to re-derive them from prose).
 */
export interface TurnMeta {
  writeFileCount: number;
  firstWriteFile?: string;
  totalTools: number;
  toolCounts: Record<string, number>;
}

// Single definition lives in lib/types.ts (the client imports it from there);
// re-exported here so parser consumers keep their existing import path.
export type { TranscriptImagePart } from './types';
import type { TranscriptImagePart } from './types';
import { IMAGE_REF_RE, isBareImagePlaceholder } from './imageRefs';

export interface TranscriptMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  turnMeta?: TurnMeta;
  /** JSONL entry uuid — surfaced for user messages so the UI can target a
   *  turn for the SDK's native rewindFiles(messageUuid). */
  uuid?: string;
  /** Image parts attached to this message (user pastes). Present only when the
   *  turn carried images (inline, scrubbed-persisted ref, or bare placeholder). */
  images?: TranscriptImagePart[];
  /** True for a user's AskUserQuestion answer recovered from the tool_result, so
   *  the renderer surfaces it as an in-turn intermediary rather than a new turn. */
  askAnswer?: boolean;
  /** True for the question half of an AskUserQuestion exchange (role assistant).
   *  Always an intermediary — never promoted to the turn's visible Claude bubble. */
  askQuestion?: boolean;
}

/**
 * Split an array-form user message's content blocks into rendered text and
 * image parts. Handles inline base64 images (recent turns), fury-img://<hash>
 * ref placeholders (scrubbed + persisted), and bare placeholders (scrubbed +
 * ephemeral). tool_result blocks are ignored here — Read-tool images belong in
 * the tool UI, not the user bubble (rendered as a follow-up). Internal text
 * blocks (system reminders etc. the CLI attaches alongside real content) are
 * dropped, mirroring the string path's isInternalContent filter.
 */
export function extractUserContent(blocks: any[]): { text: string; images: TranscriptImagePart[] } {
  const textParts: string[] = [];
  const images: TranscriptImagePart[] = [];
  for (const block of blocks) {
    if (block?.type === 'image') {
      const src = block.source;
      if (src?.type === 'base64' && typeof src.data === 'string') {
        const mediaType = typeof src.media_type === 'string' ? src.media_type : 'image/png';
        images.push({ dataUrl: `data:${mediaType};base64,${src.data}` });
      } else {
        images.push({ placeholder: true });
      }
    } else if (block?.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim();
      const refMatch = trimmed.match(IMAGE_REF_RE);
      if (refMatch) {
        images.push({ hash: refMatch[1] });
      } else if (isBareImagePlaceholder(trimmed)) {
        images.push({ placeholder: true });
      } else if (block.text && !isInternalContent(block.text)) {
        // Same filter the string path applies: CLI-attached system reminders,
        // command markers, interrupt notices etc. must not render as user text.
        textParts.push(block.text);
      }
    }
    // tool_result / tool_use / other blocks: skip for user-bubble rendering.
  }
  return { text: textParts.join('\n\n'), images };
}

/**
 * One billable usage record per unique assistant API message. Captures the
 * full token breakdown (not just output) plus the model and timestamp, so the
 * Stats tab can aggregate spend by day / project / model and compute cost.
 *
 * Streaming repeats the same message's cumulative usage across multiple JSONL
 * lines, so records are deduped by messageId (last value wins). Synthetic
 * CLI-injected messages (usage-limit notices, model `<synthetic>`) are excluded
 * — they are not billed API calls.
 */
export interface UsageEvent {
  /** Assistant API message id (msg.id), or the entry uuid as a fallback. */
  messageId: string;
  /** Model id from msg.model, e.g. "claude-opus-4-8". Null if absent. */
  model: string | null;
  /** ISO-8601 timestamp of the JSONL entry. Empty string if absent. */
  timestamp: string;
  /** Uncached input tokens (usage.input_tokens). */
  input: number;
  /** Generated output tokens (usage.output_tokens). */
  output: number;
  /** Total cache-creation input tokens (5m + 1h). Kept for token counts. */
  cacheWrite: number;
  /** 5-minute-TTL cache-creation tokens (cache_creation.ephemeral_5m_input_tokens). */
  cacheWrite5m: number;
  /** 1-hour-TTL cache-creation tokens (cache_creation.ephemeral_1h_input_tokens).
   *  When the split object is absent (older transcripts) the flat
   *  cache_creation_input_tokens total is attributed here — Claude Code writes
   *  1h cache by default (verified against the SDK's total_cost_usd). */
  cacheWrite1h: number;
  /** Cache-read input tokens (usage.cache_read_input_tokens). */
  cacheRead: number;
  /** True when this call belongs to a subagent (JSONL `isSidechain`). Its tokens
   *  are still billed — cost aggregation must keep them — but it runs its own
   *  context with its own (possibly different) model, so anything reasoning
   *  about the MAIN thread's context or window must exclude it. */
  isSidechain: boolean;
  /** The subagent id this event came from (the `agent-<id>.jsonl` sidecar), or
   *  null/undefined for a main-thread event. Set by parseSubagentUsageEvents;
   *  persisted to usage_events.agent_id for per-subagent cost drill-down. */
  agentId?: string | null;
}

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** One asked-and-answered AskUserQuestion item, as display markdown. */
export interface AskExchange {
  /** Claude's question (plus the offered option labels) — rendered as Claude. */
  question: string;
  /** The user's answer (plus any free-text notes) — rendered as You. */
  answer: string;
}

// Markdown collapses single newlines; force hard breaks so multi-line text (the
// "Other" textarea allows it) keeps its shape.
const hardBreaks = (s: string) => s.replace(/\r?\n/g, '  \n');

/**
 * Split an answered AskUserQuestion into per-question exchanges, so the question
 * can render as Claude's message and the answer as the user's — instead of the
 * one-line `"Q1"="A1", "Q2"="A2"` string, which reads as if the user wrote the
 * question and is ambiguous when questions contain quotes.
 *
 * Source is the structured `toolUseResult` the CLI saves on the tool_result
 * entry: `{ questions: [...], answers: { [questionText]: answer } }` (multi-select
 * labels arrive comma-joined; optional `annotations[q].notes` carries free text
 * given alongside a selection). `fallbackQuestions` — the tool_use's own input —
 * supplies the question order and options when `toolUseResult.questions` is
 * missing. Returns null without structured answers, so the caller falls back to
 * the flattened string (extractAskAnswer).
 */
export function buildAskExchanges(toolUseResult: unknown, fallbackQuestions?: unknown): AskExchange[] | null {
  type Q = { question?: unknown; options?: { label?: unknown }[] };
  const r = toolUseResult as {
    questions?: Q[];
    answers?: Record<string, unknown>;
    annotations?: Record<string, { notes?: unknown } | undefined>;
  } | null;
  if (!r || typeof r !== 'object' || !r.answers || typeof r.answers !== 'object') return null;

  // Question order (and options) from `questions`; `answers` is keyed by
  // question text. Append any answered keys not covered so none are lost.
  const questionList: Q[] = Array.isArray(r.questions) ? r.questions
    : Array.isArray(fallbackQuestions) ? (fallbackQuestions as Q[]) : [];
  const order: { text: string; q?: Q }[] = [];
  for (const q of questionList) {
    if (typeof q?.question === 'string' && q.question in r.answers) order.push({ text: q.question, q });
  }
  for (const k of Object.keys(r.answers)) {
    if (!order.some(o => o.text === k)) order.push({ text: k });
  }

  const out: AskExchange[] = [];
  for (const { text, q } of order) {
    const answer = r.answers[text];
    if (typeof answer !== 'string' || !answer.trim()) continue;

    let question = hardBreaks(text.trim());
    const labels = (Array.isArray(q?.options) ? q.options : [])
      .map(o => o?.label)
      .filter((l): l is string => typeof l === 'string' && l.trim() !== '');
    if (labels.length) question += '\n\n' + labels.map(l => `- ${l}`).join('\n');

    let body = hardBreaks(answer.trim());
    const notes = r.annotations?.[text]?.notes;
    if (typeof notes === 'string' && notes.trim()) body += `\n\n${hardBreaks(notes.trim())}`;

    out.push({ question, answer: body });
  }
  return out.length ? out : null;
}

/**
 * Fallback: pull the human-readable answer out of an AskUserQuestion tool_result
 * string, for entries without structured `toolUseResult` data. The CLI wraps the
 * payload in boilerplate — either `Your questions have been answered:
 * "Q"="A"[, ...]. You can now continue with these answers in mind.` or
 * `The user answered: "Q"="A"[, ...]`. We strip the wrapper down to the `"Q"="A"`
 * pairs (which carry any long free-text "Other" answer verbatim). If the wrapper
 * ever changes we fall back to the raw string rather than dropping the answer.
 * `content` is a tool_result block's content: a string, or an array of text
 * blocks (Anthropic's two content shapes).
 */
export function extractAskAnswer(content: unknown): string | null {
  const raw = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .map((b: any) => (typeof b === 'string' ? b : b?.type === 'text' ? (b.text ?? '') : ''))
          .join('')
      : '';
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripped = trimmed
    .replace(/^Your questions have been answered:\s*/i, '')
    .replace(/^The user answered:\s*/i, '')
    .replace(/\.?\s*You can now continue with these answers in mind\.?\s*$/i, '')
    .trim();
  return stripped || trimmed;
}

export function isInternalContent(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed === '') return true;
  if (
    trimmed.startsWith('<command-name>') ||
    trimmed.startsWith('<local-command') ||
    trimmed.startsWith('<system-reminder>') ||
    trimmed.startsWith('<task-notification>')
  ) return true;
  // CLI interrupt markers ("[Request interrupted by user]", "...for tool use]").
  // Written as ARRAY-form user entries, so they only became reachable when the
  // parser gained array-content support — without this they render as bubbles.
  if (trimmed.startsWith('[Request interrupted')) return true;
  if (/^\/[a-z]/.test(trimmed)) return true;
  return false;
}

/**
 * Is this JSONL entry a REAL user turn — one the user originated — as opposed
 * to CLI plumbing (tool_result deliveries, isMeta reminders, slash-command
 * markers, task-notifications, interrupt notices)?
 *
 * SINGLE source of truth for turn boundaries, shared by this parser (which
 * message entries render as user bubbles) and lib/imageScrubber.ts (how
 * keepRecentTurns counts turns). The two previously used different rules, so
 * the scrubber counted internal entries as turns and scrubbed the *current*
 * turn's image the moment a task-notification landed mid-turn.
 */
export function isRealUserTurnEntry(entry: any): boolean {
  if (entry?.type !== 'user' || entry?.isMeta) return false;
  const content = entry?.message?.content;
  if (typeof content === 'string') return !isInternalContent(content);
  if (Array.isArray(content)) {
    // Real if any block carries user-originated content: an image, or a text
    // block that isn't internal plumbing. (Scrubbed-image placeholders are NOT
    // internal — a scrubbed paste turn is still a real turn.)
    return content.some((b: any) =>
      b?.type === 'image' ||
      (b?.type === 'text' && typeof b.text === 'string' && !isInternalContent(b.text)),
    );
  }
  return false;
}

/**
 * Bump whenever a change to this parser alters anything the archive stores
 * (messages, raw line selection, usage events, numCompactions,
 * totalOutputTokens, contextTokens). Archive state written by an older parser
 * version is then invalid and the next pass does a full rewrite.
 * docs/ticket-transcript-rearchive-cost.md §6.3.
 */
export const PARSER_VERSION = 1;

/**
 * Aggregates carried across a resume point (§6.2): the values as of just
 * BEFORE the resume line, so a parse that starts there continues the totals
 * instead of restarting them.
 */
export interface ParseSeed {
  numCompactions: number;
  /** Sum of per-message-id output tokens before the resume line. */
  outputTokensSum: number;
  /** Prompt size of the last main-thread call before the resume line. */
  contextTokens: number;
}

export const EMPTY_SEED: ParseSeed = Object.freeze({ numCompactions: 0, outputTokensSum: 0, contextTokens: 0 });

/**
 * A point a later parse can restart from and produce exactly what a parse of
 * the whole input would have produced from there on.
 *
 * It is a line the parser treats as a turn start (a real user prompt, not a
 * compaction summary) at which, once any pending assistant message has been
 * flushed, no output-affecting state carries forward: no assistant text is
 * pending and no AskUserQuestion awaits its tool_result. Everything the parser
 * emits after it depends only on the lines from it onward plus `seed`.
 *
 * The rule lives HERE, in the one parser both the full and the incremental
 * archive paths call (§6.2) — never re-implement it elsewhere.
 */
export interface ResumePoint {
  /** Absolute index (in non-empty lines) of the resume line. */
  lineIndex: number;
  /** Absolute message index at that point: messages before it are final. */
  msgIndex: number;
  /** Aggregates as of just before the resume line. */
  seed: ParseSeed;
}

export interface ParseOptions {
  /** Aggregates to continue from (a previous ResumePoint's seed). */
  seed?: ParseSeed;
  /** Absolute index of `lines[0]` among the transcript's non-empty lines. */
  firstLineIndex?: number;
  /** Absolute message index the first emitted message will have. */
  firstMsgIndex?: number;
  /** Plan-mode slug already seen BEFORE `lines[0]` (the server page cache's
   *  incremental parse, docs/ticket-chat-transcript-pagination.md §4.2). Lets a
   *  range parse detect the plan-file write when the slug appeared earlier.
   *  The archive never passes it. */
  planSlug?: string | null;
}

/**
 * Parse raw JSONL transcript content into displayable messages.
 *
 * Returns both the parsed messages and the raw non-empty lines (for
 * full-fidelity archival and incomplete-response detection).
 *
 * Thin wrapper over {@link parseTranscript}: the full parse is the resumable
 * parse with an empty seed, so the archive's full and incremental paths are
 * the same code.
 */
export function parseTranscriptJsonl(content: string): ParsedTranscript {
  return parseTranscript(content.split('\n').filter(line => line.trim()));
}

export interface ParsedTranscript {
  messages: TranscriptMessage[];
  rawLines: string[];
  rawEntries: any[];
  planSlug: string | null;
  /** Index into messages[] after which the plan bubble should be inserted */
  planInsertAfter: number | null;
  /** Timestamp of the first Write to ~/.claude/plans/ (after the slug was seen),
   *  or null. planInsertAfter is derived from it (see planAnchorIndex). */
  planWriteTimestamp: string | null;
  /** Number of context compaction events in the session */
  numCompactions: number;
  /** Input from the most recent AskUserQuestion tool_use that has not yet
   *  been answered by a subsequent real user prompt. The CLI auto-errors
   *  this tool in `--print` mode, so the dialog has to be synthesized from
   *  the JSONL — without persisting this, navigating away from a session
   *  while AskUserQuestion is in flight drops the dialog. */
  pendingAskUserQuestion: any | null;
  /** Model id (e.g. "claude-opus-4-7") from the most recent non-synthetic
   *  assistant message. Null if no real assistant message was emitted. */
  currentModel: string | null;
  /** Cumulative output tokens generated across the session, summed once per
   *  unique assistant message id (streaming repeats the same message's usage
   *  on multiple JSONL lines, so we dedupe to avoid over-counting). */
  totalOutputTokens: number;
  /** Full per-message usage breakdown (input/output/cache) with model and
   *  timestamp, deduped by message id. Feeds the Stats tab's cost analytics.
   *  See {@link UsageEvent}. */
  usageEvents: UsageEvent[];
  /** Size of the conversation's CURRENT context window occupancy, in tokens:
   *  the prompt size of the most recent main-thread assistant call
   *  (input + cache write + cache read; output is not part of the next prompt).
   *
   *  This is deliberately NOT cumulative. Summing usage across a session counts
   *  the same carried context once per API call — a 600k-context session over
   *  200 calls totals ~90M, which is real for billing but ~150x what a user
   *  means by "how big is this conversation". Sidechain (subagent) calls are
   *  excluded: they run in their own throwaway context and never occupy the
   *  main thread's window. 0 when no real assistant call was made. */
  contextTokens: number;
  /** The LAST resume point in the input (§6.2). Defaults to the start of the
   *  input with the input seed, which is always a valid restart point. */
  resumePoint: ResumePoint;
}

/**
 * Index into `messages` after which the plan bubble belongs: the last assistant
 * message (or AskUserQuestion answer) at or before the plan Write. Null when
 * there is none. Exported for the server page cache, which re-derives it over
 * messages merged from an incremental parse.
 */
export function planAnchorIndex(
  messages: readonly Pick<TranscriptMessage, 'role' | 'timestamp' | 'askQuestion' | 'askAnswer'>[],
  planWriteTimestamp: string,
): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const anchor = (m.role === 'assistant' && !m.askQuestion) || m.askAnswer;
    if (anchor && m.timestamp <= planWriteTimestamp) return i;
  }
  return null;
}

/**
 * The resumable parser (docs/ticket-transcript-rearchive-cost.md §6.2).
 *
 * `lines` are non-empty JSONL lines. With no options this is a full parse.
 * With a `seed` / `firstLineIndex` / `firstMsgIndex` taken from a previous
 * parse's {@link ResumePoint}, it parses only the lines from that point on and
 * returns exactly the tail a full parse would: the messages from
 * `firstMsgIndex` on, the aggregates as session totals (seed + this range),
 * and the usage events of this range.
 *
 * Assumption (asserted by the archiver in shadow/verify mode): no assistant
 * message id appears on both sides of a resume point. A resume point is a real
 * user prompt after the previous turn's tool results, so streaming repeats of
 * one message never straddle it.
 */
export function parseTranscript(lines: string[], opts?: ParseOptions): ParsedTranscript {
  const seed = opts?.seed ?? EMPTY_SEED;
  const firstLineIndex = opts?.firstLineIndex ?? 0;
  const firstMsgIndex = opts?.firstMsgIndex ?? 0;
  const messages: TranscriptMessage[] = [];
  const rawEntries: any[] = [];
  const rawLines = lines;

  let pendingAssistant: TranscriptMessage | null = null;
  let planSlug: string | null = opts?.planSlug ?? null;
  let planWriteTimestamp: string | null = null;
  let numCompactions = seed.numCompactions;
  // Prompt size of the most recent main-thread assistant call. See the
  // contextTokens field doc on the return type. Seeded so a range with no
  // main-thread call keeps the session's current value (§6.6).
  let contextTokens = seed.contextTokens;
  // Output tokens per unique assistant message id. Streaming writes the same
  // API message's cumulative usage on multiple JSONL lines, so we key by id
  // (last value wins = the final usage for that message) and sum at the end.
  const outputTokensByMsgId = new Map<string, number>();
  // Running total of outputTokensByMsgId's values, so a resume point can
  // snapshot it without re-summing the map.
  let outputTokensRunning = 0;
  // Default resume point: the start of this input, with the input seed.
  let resumePoint: ResumePoint = { lineIndex: firstLineIndex, msgIndex: firstMsgIndex, seed: { ...seed } };
  // Full usage breakdown per unique assistant message id (last value wins),
  // for the Stats tab. Kept separate from outputTokensByMsgId so the existing
  // token-counter behavior is unchanged.
  const usageByMsgId = new Map<string, UsageEvent>();
  let currentModel: string | null = null;

  // Accumulate tool_use across the current turn (between real user
  // messages). Snapshotted onto pendingAssistant.turnMeta at push time.
  let turnToolCounts: Record<string, number> = {};
  let turnWriteFiles = new Set<string>();
  let turnFirstWriteFile: string | undefined;
  let turnTotalTools = 0;
  const resetTurnTools = () => {
    turnToolCounts = {};
    turnWriteFiles = new Set<string>();
    turnFirstWriteFile = undefined;
    turnTotalTools = 0;
  };
  const snapshotTurnMeta = (): TurnMeta | undefined => {
    if (turnTotalTools === 0) return undefined;
    return {
      writeFileCount: turnWriteFiles.size,
      firstWriteFile: turnFirstWriteFile,
      totalTools: turnTotalTools,
      toolCounts: { ...turnToolCounts },
    };
  };
  // Track the latest AskUserQuestion input seen; cleared whenever a real
  // user-turn message comes after it (which means the user already answered).
  let pendingAskUserQuestion: any | null = null;
  // AskUserQuestion calls by tool_use id, so the matching tool_result (the
  // user's answer) can be recovered. On the SDK path the answer resolves the
  // tool in place and is otherwise dropped, so this is the only record of what
  // the user actually chose (incl. long free-text "Other" answers). Keeps the
  // asked questions (fallback order/options) and when they were asked (the
  // timestamp for the rendered question messages).
  const askQuestionToolUses = new Map<string, { questions: unknown; timestamp: string }>();

  // Record line i as the resume point. Called only from the two turn-start
  // branches below, AFTER the pending-assistant flush, so `messages.length` is
  // final for everything before the line.
  const markResume = (i: number) => {
    if (pendingAssistant !== null || askQuestionToolUses.size !== 0) return;
    resumePoint = {
      lineIndex: firstLineIndex + i,
      msgIndex: firstMsgIndex + messages.length,
      seed: { numCompactions, outputTokensSum: seed.outputTokensSum + outputTokensRunning, contextTokens },
    };
  };

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const line = rawLines[lineIdx];
    try {
      const entry = JSON.parse(line);
      rawEntries.push(entry);

      // Detect plan mode slug (present on entries while in plan mode)
      if (entry.slug && !planSlug) {
        planSlug = entry.slug;
      }

      if (entry.type !== 'user' && entry.type !== 'assistant') continue;
      if (entry.isMeta) continue;

      const msg = entry.message;
      if (!msg) continue;

      if (entry.type === 'user') {
        const isInternalString = typeof msg.content === 'string' && isInternalContent(msg.content);

        // Internal user strings — slash-command markers, system reminders, and
        // the synthetic <task-notification> injected when a background task
        // finishes — are hidden and never render as a user bubble.
        //
        // But they MUST still flush a pending assistant message. In the current
        // runtime each <task-notification> drives its OWN turn, so one can land
        // AFTER the assistant already produced a completed turn's final text. If
        // we merely `continue`d here (leaving pendingAssistant intact), the NEXT
        // turn's assistant text would OVERWRITE pendingAssistant (see the single
        // assignment below) and the earlier turn's message would be silently
        // dropped from the transcript entirely — gone from the main flow AND
        // unreachable via the intermediary dialog. (Observed 2026-09-05: a long
        // end-of-turn summary replaced by the short "file monitor timing out"
        // reply to the notification that followed it.)
        //
        // This can't split a normal turn: within a turn, successive assistant
        // texts are already separated by tool_result deliveries (array-form user
        // entries that flush at the block below), so a pendingAssistant surviving
        // up to an internal string is only ever a genuine turn-final message.
        //
        // DELIBERATELY flushing on EVERY internal string, not just known turn
        // boundaries (<task-notification> / interrupt / slash markers). The
        // residual over-flush case — a non-meta empty/'<system-reminder>' string
        // landing between two assistant texts with no tool_result between them —
        // is rare (mid-turn reminders are isMeta, caught above) and merely
        // SPLITS committed text cosmetically. Narrowing the flush would trade
        // that for the failure mode this fix exists to kill: any narrowed-away
        // string reverts to continue-without-flush, silently DROPPING the prior
        // turn's final. Fail toward the split, never the drop.
        if (isInternalString) {
          if (pendingAssistant) {
            pendingAssistant.turnMeta = snapshotTurnMeta();
            messages.push(pendingAssistant);
            pendingAssistant = null;
          }
          continue;
        }

        // Tool results are arrays (never displayed as user messages) but must
        // still flow through to flush the pending assistant turn below.
        if (pendingAssistant) {
          pendingAssistant.turnMeta = snapshotTurnMeta();
          messages.push(pendingAssistant);
          pendingAssistant = null;
        }

        if (typeof msg.content === 'string') {
          // Detect and hide context compaction summary messages.
          // These are injected as user messages whose content starts with
          // the compaction preamble — use startsWith to avoid false positives
          // when the string merely appears quoted inside a normal message.
          if (msg.content.startsWith('This session is being continued from a previous conversation that ran out of context')) {
            numCompactions++;
            continue;
          }

          // A real user prompt: a turn start, so a candidate resume point.
          markResume(lineIdx);

          // A real user prompt resolves any pending AskUserQuestion.
          pendingAskUserQuestion = null;

          messages.push({
            role: 'user',
            content: msg.content,
            timestamp: entry.timestamp,
            uuid: entry.uuid,
          });
          // New turn starting — drop any tool counts accumulated during
          // the previous turn.
          resetTurnTools();
        } else if (Array.isArray(msg.content)) {
          // Turn-start check BEFORE the tool_result loop below mutates
          // askQuestionToolUses: with the map empty that loop is a no-op, so
          // re-parsing from this line reproduces it exactly.
          if (isRealUserTurnEntry(entry)) markResume(lineIdx);

          // Recover the user's AskUserQuestion answer from its tool_result. The
          // pending assistant (the question preamble) has already been flushed
          // above, so pushing here keeps chronological order. Marked askAnswer so
          // the renderer groups it as an in-turn intermediary, not a new turn.
          for (const block of msg.content) {
            if (block?.type === 'tool_result' &&
                typeof block.tool_use_id === 'string' &&
                askQuestionToolUses.has(block.tool_use_id)) {
              const asked = askQuestionToolUses.get(block.tool_use_id);
              askQuestionToolUses.delete(block.tool_use_id);
              // The CLI (--print) auto-ERRORS AskUserQuestion and the real answer
              // arrives later as a fresh user turn (a normal "You" bubble). Only a
              // non-error result carries an actual in-place SDK answer to recover.
              if (block.is_error === true) continue;
              pendingAskUserQuestion = null; // answered — drop the replayable dialog
              // Prefer the structured per-question data: each question renders as
              // Claude's (askQuestion, stamped when it was asked) and each answer
              // as the user's (askAnswer). Both are in-turn intermediaries.
              const exchanges = buildAskExchanges(entry.toolUseResult, asked?.questions);
              if (exchanges) {
                for (const ex of exchanges) {
                  messages.push({
                    role: 'assistant',
                    content: ex.question,
                    timestamp: asked?.timestamp ?? entry.timestamp,
                    askQuestion: true,
                  });
                  messages.push({
                    role: 'user',
                    content: ex.answer,
                    timestamp: entry.timestamp,
                    uuid: entry.uuid,
                    askAnswer: true,
                  });
                }
              } else {
                // No structured data: the flattened string already names each
                // question alongside its answer, so it stands alone.
                const answer = extractAskAnswer(block.content);
                if (answer) {
                  messages.push({
                    role: 'user',
                    content: answer,
                    timestamp: entry.timestamp,
                    uuid: entry.uuid,
                    askAnswer: true,
                  });
                }
              }
            }
          }

          // Array-form user turn. Historically this fell through and rendered as
          // NOTHING (constraint 6) — a text+image paste dropped even the typed
          // text. isRealUserTurnEntry excludes pure tool_result deliveries AND
          // internal array-form plumbing ("[Request interrupted by user]",
          // attached system reminders) — the same filtering the string path
          // gets from isInternalContent, and the same rule the image scrubber
          // uses to count turns.
          if (!isRealUserTurnEntry(entry)) continue;

          const { text, images } = extractUserContent(msg.content);
          // A real user prompt resolves any pending AskUserQuestion.
          pendingAskUserQuestion = null;

          messages.push({
            role: 'user',
            content: text,
            timestamp: entry.timestamp,
            uuid: entry.uuid,
            ...(images.length > 0 ? { images } : {}),
          });
          resetTurnTools();
        }
      } else if (entry.type === 'assistant') {
        // Accumulate output tokens (deduped by message id) before any
        // filtering, so internal-exchange and tool-only turns still count
        // toward the session's billed output.
        if (typeof msg?.usage?.output_tokens === 'number') {
          const id = msg.id || entry.uuid;
          if (id) {
            outputTokensRunning += msg.usage.output_tokens - (outputTokensByMsgId.get(id) ?? 0);
            outputTokensByMsgId.set(id, msg.usage.output_tokens);
          }
        }
        // Capture the full usage breakdown for the Stats tab. Skip synthetic
        // CLI-injected messages (not billed API calls). Keyed by the API message
        // id so streaming's repeated cumulative usage collapses to one final
        // record. Real assistant messages always carry msg.id; the entry.uuid
        // fallback only applies when it's absent, and in that rare case a
        // message split across multiple JSONL lines can't be deduped (each line
        // gets a distinct uuid and sums). Matches the totalOutputTokens counter.
        if (msg?.usage && typeof msg.usage === 'object' && msg.model !== '<synthetic>') {
          const id = msg.id || entry.uuid;
          if (id) {
            const u = msg.usage;
            const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : 0);
            // Split cache writes by TTL for accurate pricing (5m = 1.25x input,
            // 1h = 2x). The CLI emits the breakdown in cache_creation; older
            // transcripts have only the flat cache_creation_input_tokens, which
            // we attribute to 1h (Claude Code's default TTL).
            const cc = u.cache_creation;
            const hasSplit = cc && (typeof cc.ephemeral_5m_input_tokens === 'number' ||
              typeof cc.ephemeral_1h_input_tokens === 'number');
            const cwFlat = num(u.cache_creation_input_tokens);
            const cw5m = hasSplit ? num(cc.ephemeral_5m_input_tokens) : 0;
            const cw1h = hasSplit ? num(cc.ephemeral_1h_input_tokens) : cwFlat;
            usageByMsgId.set(id, {
              messageId: id,
              model: typeof msg.model === 'string' ? msg.model : null,
              timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : '',
              input: num(u.input_tokens),
              output: num(u.output_tokens),
              cacheWrite: hasSplit ? cw5m + cw1h : cwFlat,
              cacheWrite5m: cw5m,
              cacheWrite1h: cw1h,
              cacheRead: num(u.cache_read_input_tokens),
              isSidechain: !!entry.isSidechain,
            });
            // Current context occupancy = this call's prompt size. Last main-
            // thread call wins, so after the loop this holds the live context.
            // Sidechains (subagents) get their own context and are skipped.
            if (!entry.isSidechain) {
              contextTokens =
                num(u.input_tokens) +
                (hasSplit ? cw5m + cw1h : cwFlat) +
                num(u.cache_read_input_tokens);
            }
          }
        }
        // Suppress by provenance, not by a post-notification window: only
        // synthetic CLI-injected assistant messages (e.g. the "No response
        // requested." stub emitted when a <task-notification> needs no reply,
        // usage-limit notices, compaction stubs) are hidden. Real assistant
        // text — including a terminal answer synthesized in reply to a
        // task-notification — must render. (Belt-and-suspenders: the
        // "No response requested." text guard below also catches the stub.)
        if (msg.model === '<synthetic>') continue;
        if (!Array.isArray(msg.content)) continue;

        // Track the most recent real model id for this session — skipping
        // synthetic messages (usage-limit notices, compaction stubs).
        if (typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>') {
          currentModel = msg.model;
        }

        // Detect plan file write (Write tool targeting ~/.claude/plans/)
        // and capture the latest AskUserQuestion input. The CLI auto-errors
        // AskUserQuestion in --print mode, so the dialog has to be replayed
        // from the JSONL if the user wasn't viewing this session when the
        // tool fired.
        for (const block of msg.content) {
          if (planSlug && planWriteTimestamp === null &&
              block.type === 'tool_use' && block.name === 'Write' &&
              typeof block.input?.file_path === 'string' &&
              block.input.file_path.replace(/\\/g, '/').includes('.claude/plans/')) {
            planWriteTimestamp = entry.timestamp;
          }
          if (block.type === 'tool_use' && block.name === 'AskUserQuestion' &&
              block.input?.questions?.length) {
            pendingAskUserQuestion = block.input;
            if (typeof block.id === 'string') {
              askQuestionToolUses.set(block.id, { questions: block.input.questions, timestamp: entry.timestamp });
            }
          }
          // Accumulate tool composition for the current turn. Snapshotted
          // onto the next pendingAssistant push as TurnMeta.
          if (block.type === 'tool_use' && typeof block.name === 'string') {
            turnToolCounts[block.name] = (turnToolCounts[block.name] || 0) + 1;
            turnTotalTools++;
            if (WRITE_TOOLS.has(block.name) && typeof block.input?.file_path === 'string') {
              const fp = block.input.file_path;
              if (!turnWriteFiles.has(fp)) {
                turnWriteFiles.add(fp);
                if (!turnFirstWriteFile) turnFirstWriteFile = fp;
              }
            }
          }
        }

        const textParts: string[] = [];
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) {
            textParts.push(block.text);
          }
        }

        if (textParts.length === 0) continue;

        const fullText = textParts.join('\n\n');
        if (!fullText.trim()) continue;

        // Filter out empty-acknowledgment messages (e.g. after ExitPlanMode errors)
        if (fullText.trim() === 'No response requested.') continue;

        pendingAssistant = {
          role: 'assistant',
          content: fullText,
          timestamp: entry.timestamp,
        };
      }
    } catch {
      // Skip unparseable lines
    }
  }

  if (pendingAssistant) {
    pendingAssistant.turnMeta = snapshotTurnMeta();
    messages.push(pendingAssistant);
  }

  // Find the message index after which the plan should be inserted.
  // This is the last assistant message at or before the plan Write timestamp.
  // AskUserQuestion exchanges need care: a question row sits where its answer
  // arrived but is stamped with the (earlier) time it was asked, so it must be
  // skipped or the plan lands between question and answer. An answer row is a
  // valid anchor, though — it's in-turn, and a plan written after the user
  // answered belongs after that answer, not back before the question.
  const planInsertAfter = planSlug && planWriteTimestamp ? planAnchorIndex(messages, planWriteTimestamp) : null;

  let totalOutputTokens = seed.outputTokensSum;
  for (const v of outputTokensByMsgId.values()) totalOutputTokens += v;

  const usageEvents = Array.from(usageByMsgId.values());

  return { messages, rawLines, rawEntries, planSlug, planInsertAfter, planWriteTimestamp, numCompactions, pendingAskUserQuestion, currentModel, totalOutputTokens, usageEvents, contextTokens, resumePoint };
}
