/**
 * The resumable parser (docs/ticket-transcript-rearchive-cost.md §6.2, PR 1).
 *
 *  1. Golden: parseTranscriptJsonl — now a thin wrapper over parseTranscript —
 *     produces exactly what the pre-refactor parser did, on the synthetic
 *     corpus and, when FURY_EQUIV_CORPUS names a local directory of real
 *     transcripts, on those (never committed — §7.4).
 *  2. Resume property: for every prefix of a transcript, re-parsing from the
 *     prefix's resume point with its seed reproduces the full parse's tail
 *     exactly — messages, aggregates, usage, and the next resume point.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { parseTranscript, parseTranscriptJsonl } from '../../lib/transcriptParser';
import { legacyParseTranscriptJsonl } from './fixtures/legacyTranscriptParser';
import {
  askExchange, assistantText, compactionSummary, edgeCaseContent, kitchenSinkSegments, resetSynthetic,
  toJsonl, turn, userPrompt,
} from './fixtures/syntheticTranscripts';

function corpus(): { name: string; content: string }[] {
  const out = [
    { name: 'kitchen-sink', content: toJsonl(kitchenSinkSegments().flat()) },
    { name: 'edge-cases', content: edgeCaseContent() },
    { name: 'empty', content: '' },
    { name: 'no-user-turn', content: toJsonl([assistantText('m1', 'hello')]) },
  ];
  const dir = process.env.FURY_EQUIV_CORPUS;
  if (dir) {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (f.endsWith('.jsonl') && statSync(p).isFile()) out.push({ name: f, content: readFileSync(p, 'utf-8') });
    }
  }
  return out;
}

// Fields added after the pre-refactor parser: resumePoint (§6.2) and
// planWriteTimestamp (exposed for the /api/transcript page cache,
// docs/ticket-chat-transcript-pagination.md §4.2).
const strip = (r: ReturnType<typeof parseTranscriptJsonl>) => {
  const { resumePoint: _rp, planWriteTimestamp: _pw, ...rest } = r;
  return rest;
};

describe('parseTranscriptJsonl — golden vs the pre-refactor parser', () => {
  for (const { name, content } of corpus()) {
    it(`identical output: ${name}`, () => {
      expect(strip(parseTranscriptJsonl(content))).toEqual(legacyParseTranscriptJsonl(content));
    });
  }
});

/** Non-empty lines, exactly as the parser selects them. */
const linesOf = (content: string) => content.split('\n').filter(l => l.trim());

function checkResumeProperty(lines: string[], cuts?: number[]) {
  const full = parseTranscript(lines);
  for (const cut of cuts ?? Array.from({ length: lines.length + 1 }, (_, i) => i)) {
    const prefix = parseTranscript(lines.slice(0, cut));
    const rp = prefix.resumePoint;
    const tail = parseTranscript(lines.slice(rp.lineIndex), {
      seed: rp.seed, firstLineIndex: rp.lineIndex, firstMsgIndex: rp.msgIndex,
    });
    const ctx = `cut=${cut} resume=${rp.lineIndex}/${rp.msgIndex}`;
    expect(tail.messages.map(m => [m.role, m.content, m.timestamp]), ctx)
      .toEqual(full.messages.slice(rp.msgIndex).map(m => [m.role, m.content, m.timestamp]));
    expect(tail.numCompactions, ctx).toBe(full.numCompactions);
    expect(tail.totalOutputTokens, ctx).toBe(full.totalOutputTokens);
    expect(tail.contextTokens, ctx).toBe(full.contextTokens);
    expect(tail.resumePoint, ctx).toEqual(full.resumePoint);
    const fullById = new Map(full.usageEvents.map(u => [u.messageId, u]));
    for (const u of tail.usageEvents) expect(fullById.get(u.messageId), ctx).toEqual(u);
    // No usage id may straddle the resume point (the §6.2 assumption).
    const before = new Set(parseTranscript(lines.slice(0, rp.lineIndex)).usageEvents.map(u => u.messageId));
    for (const u of tail.usageEvents) expect(before.has(u.messageId), `${ctx} id ${u.messageId}`).toBe(false);
  }
}

describe('parseTranscript — resume points', () => {
  it('a full parse is the resumable parse with an empty seed', () => {
    const content = toJsonl(kitchenSinkSegments().flat());
    expect(parseTranscriptJsonl(content)).toEqual(parseTranscript(linesOf(content)));
  });

  it('re-parsing from any prefix\'s resume point reproduces the full tail (kitchen sink)', () => {
    checkResumeProperty(linesOf(toJsonl(kitchenSinkSegments().flat())));
  });

  it('re-parsing from any prefix\'s resume point reproduces the full tail (edge cases)', () => {
    checkResumeProperty(linesOf(edgeCaseContent()));
  });

  it('never resumes at a compaction summary, and the seed carries the count from before it', () => {
    resetSynthetic();
    const lines = [...turn(1), compactionSummary(), ...turn(2)];
    const r = parseTranscript(lines);
    expect(r.numCompactions).toBe(1);
    expect(lines[r.resumePoint.lineIndex]).not.toContain('This session is being continued');
    // The last resume point is turn 2's prompt, AFTER the compaction line.
    expect(r.resumePoint.lineIndex).toBe(turn(1).length + 1);
    expect(r.resumePoint.seed.numCompactions).toBe(1);
  });

  it('never resumes between an AskUserQuestion and its answer', () => {
    resetSynthetic();
    const ask = askExchange(1);
    // A real user prompt arrives while the question is still unanswered.
    const lines = [...turn(1), ...ask.question, userPrompt('meanwhile…'), ...ask.answer];
    const r = parseTranscript(lines);
    // Resume stays at turn 1's prompt: the map still held the question at "meanwhile".
    expect(r.resumePoint.lineIndex).toBe(0);
    expect(r.messages.some(m => m.askAnswer)).toBe(true);
    checkResumeProperty(lines);
  });

  it('defaults to the start of the input when it has no turn start', () => {
    const r = parseTranscript([assistantText('m1', 'hi')], {
      seed: { numCompactions: 2, outputTokensSum: 7, contextTokens: 9 }, firstLineIndex: 5, firstMsgIndex: 3,
    });
    expect(r.resumePoint).toEqual({ lineIndex: 5, msgIndex: 3, seed: { numCompactions: 2, outputTokensSum: 7, contextTokens: 9 } });
    expect(r.numCompactions).toBe(2);
    expect(r.totalOutputTokens).toBe(7 + 50);
  });

  // Real transcripts (local only, §7.4): 25 evenly spaced cuts per file.
  for (const { name, content } of corpus().filter(c => process.env.FURY_EQUIV_CORPUS && c.name.endsWith('.jsonl'))) {
    it(`resume property on the local corpus: ${name}`, () => {
      const lines = linesOf(content);
      const cuts = Array.from({ length: 25 }, (_, i) => Math.round((i / 24) * lines.length));
      checkResumeProperty(lines, cuts);
    }, 120_000);
  }

  it('contextTokens falls back to the seed when the range has no main-thread call', () => {
    const r = parseTranscript([userPrompt('just a prompt')], {
      seed: { numCompactions: 0, outputTokensSum: 0, contextTokens: 12345 }, firstLineIndex: 10, firstMsgIndex: 4,
    });
    expect(r.contextTokens).toBe(12345);
  });
});
