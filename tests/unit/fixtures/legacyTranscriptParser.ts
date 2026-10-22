/**
 * FROZEN copy of lib/transcriptParser.ts's parseTranscriptJsonl as of 2026-10-09,
 * before the resumable-parser refactor (docs/ticket-transcript-rearchive-cost.md
 * §6.2, PR 1). The golden test (transcript-parser-resumable.test.ts) asserts the
 * refactored parser produces byte-identical output. Do not edit — it is the
 * reference, not product code.
 */
/* eslint-disable */
import { buildAskExchanges, extractAskAnswer, extractUserContent, isInternalContent, isRealUserTurnEntry, type TranscriptMessage, type TurnMeta, type UsageEvent } from '../../../lib/transcriptParser';

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export function legacyParseTranscriptJsonl(content: string): {
  messages: TranscriptMessage[];
  rawLines: string[];
  rawEntries: any[];
  planSlug: string | null;
  /** Index into messages[] after which the plan bubble should be inserted */
  planInsertAfter: number | null;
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
} {
  const messages: TranscriptMessage[] = [];
  const rawEntries: any[] = [];
  const rawLines = content.split('\n').filter(line => line.trim());

  let pendingAssistant: TranscriptMessage | null = null;
  let planSlug: string | null = null;
  let planWriteTimestamp: string | null = null;
  let numCompactions = 0;
  // Prompt size of the most recent main-thread assistant call. See the
  // contextTokens field doc on the return type.
  let contextTokens = 0;
  // Output tokens per unique assistant message id. Streaming writes the same
  // API message's cumulative usage on multiple JSONL lines, so we key by id
  // (last value wins = the final usage for that message) and sum at the end.
  const outputTokensByMsgId = new Map<string, number>();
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

  for (const line of rawLines) {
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
          if (id) outputTokensByMsgId.set(id, msg.usage.output_tokens);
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
  let planInsertAfter: number | null = null;
  if (planSlug && planWriteTimestamp) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const anchor = (m.role === 'assistant' && !m.askQuestion) || m.askAnswer;
      if (anchor && m.timestamp <= planWriteTimestamp) {
        planInsertAfter = i;
        break;
      }
    }
  }

  let totalOutputTokens = 0;
  for (const v of outputTokensByMsgId.values()) totalOutputTokens += v;

  const usageEvents = Array.from(usageByMsgId.values());

  return { messages, rawLines, rawEntries, planSlug, planInsertAfter, numCompactions, pendingAskUserQuestion, currentModel, totalOutputTokens, usageEvents, contextTokens };
}
