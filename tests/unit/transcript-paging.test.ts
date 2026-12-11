/**
 * Bottom-up transcript pagination, the pure half
 * (docs/ticket-chat-transcript-pagination.md §4.2–4.4, §8 "Unit").
 *
 *  - Page boundaries: groupTurns on a suffix starting at any boundary the
 *    server can pick equals the corresponding tail of groupTurns(full).
 *  - The three merges (applyTail / applyOlder / applyRefresh): adjacency,
 *    prefix identity, reset, non-adjacent and hole cases.
 *  - reconcileMessages identity reuse; estimateLines; page sizing.
 */
import { describe, it, expect } from 'vitest';
import { groupTurns } from '../../lib/transcriptTurns';
import {
  applyOlder, applyRefresh, applyTail, emptyTranscriptState, estimateLines, findRewindCut, insertPlan,
  isTurnStart, pickPageStart, planMessage, reconcileMessages, refreshFromSeq, snapToTurnStart,
  trimToLastPage, turnsBefore, PAGE_MAX_TURNS,
  type PagedTranscriptResponse, type SeqMsg, type TranscriptState,
} from '../../lib/transcriptPaging';
import type { TranscriptMsg } from '../../lib/types';

type M = SeqMsg<TranscriptMsg>;

// ---- fixtures ----

/** Deterministic PRNG so a failing seed reproduces. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/**
 * A random transcript shaped like the parser's output: prompts, assistant
 * texts, AskUserQuestion exchanges (question + answer, sometimes text-less
 * question turns), compaction-free, image turns, leading assistant messages.
 */
function randomTranscript(seed: number, turns = 25): M[] {
  const r = rng(seed);
  const out: TranscriptMsg[] = [];
  let t = 0;
  const ts = () => new Date(Date.UTC(2026, 0, 1) + (t += 1000)).toISOString();
  if (r() < 0.3) out.push({ role: 'assistant', content: 'leading assistant', timestamp: ts() });
  for (let n = 0; n < turns; n++) {
    const image = r() < 0.15;
    out.push({
      role: 'user', content: image && r() < 0.5 ? '' : `prompt ${n}`, timestamp: ts(), uuid: `u-${seed}-${n}`,
      ...(image ? { images: [{ hash: `h${n}` }] } : {}),
    });
    const kind = r();
    if (kind < 0.15) {
      // text-less question turn: question + answer, nothing else
      out.push({ role: 'assistant', content: `Q${n}?`, timestamp: ts(), askQuestion: true });
      out.push({ role: 'user', content: `A${n}`, timestamp: ts(), askAnswer: true, uuid: `ans-${seed}-${n}` });
    } else if (kind < 0.35) {
      out.push({ role: 'assistant', content: `preamble ${n}`, timestamp: ts() });
      out.push({ role: 'assistant', content: `Q${n}?`, timestamp: ts(), askQuestion: true });
      out.push({ role: 'user', content: `A${n}`, timestamp: ts(), askAnswer: true, uuid: `ans-${seed}-${n}` });
      if (r() < 0.6) out.push({ role: 'assistant', content: `after answer ${n}`, timestamp: ts() });
    } else {
      const k = Math.floor(r() * 3);
      for (let i = 0; i < k; i++) out.push({ role: 'assistant', content: `mid ${n}.${i}\n`.repeat(1 + Math.floor(r() * 20)), timestamp: ts() });
      if (r() < 0.9) out.push({ role: 'assistant', content: `final ${n}\n\`\`\`ts\nconst x = ${n};\n\`\`\``, timestamp: ts() });
    }
  }
  return out.map((m, seq) => ({ ...m, seq }));
}

const boundariesOf = (msgs: M[]) => [0, ...msgs.flatMap((m, i) => (i > 0 && isTurnStart(m) ? [i] : []))];

function page(msgs: M[], start: number, end: number, extra: Partial<PagedTranscriptResponse<TranscriptMsg>> = {}): PagedTranscriptResponse<TranscriptMsg> {
  return {
    messages: msgs.slice(start, end),
    startSeq: start,
    total: msgs.length,
    hasMore: start > 0,
    firstTurnOrdinal: turnsBefore(msgs, start),
    stableSeq: snapToTurnStart(msgs, msgs.length),
    gen: 'g1',
    ...extra,
  };
}

// ---- page boundaries ----

describe('page boundaries', () => {
  for (const seed of [1, 2, 3, 7, 42, 99, 1234]) {
    it(`groupTurns(suffix) equals the tail of groupTurns(full) at every boundary (seed ${seed})`, () => {
      const full = randomTranscript(seed);
      const fullTurns = groupTurns(full);
      for (const b of boundariesOf(full)) {
        const suffixTurns = groupTurns(full.slice(b));
        const skip = turnsBefore(full, b);
        const expected = fullTurns.slice(skip);
        expect(suffixTurns.length, `b=${b}`).toBe(expected.length);
        suffixTurns.forEach((t, i) => {
          expect(t.user, `b=${b} turn ${i}`).toBe(expected[i].user);
          expect(t.assistant, `b=${b} turn ${i}`).toBe(expected[i].assistant);
          expect(t.intermediaries, `b=${b} turn ${i}`).toEqual(expected[i].intermediaries);
          for (let k = 0; k < t.intermediaries.length; k++) expect(t.intermediaries[k]).toBe(expected[i].intermediaries[k]);
        });
      }
    });
  }

  it('snapToTurnStart never lands on an AskUserQuestion answer', () => {
    const full = randomTranscript(5);
    for (let i = 0; i <= full.length; i++) {
      const b = snapToTurnStart(full, i);
      expect(b).toBeLessThanOrEqual(Math.max(0, i));
      expect(b === 0 || isTurnStart(full[b])).toBe(true);
    }
  });

  it('pickPageStart returns a boundary, honors the budget, and returns at least one turn', () => {
    const full = randomTranscript(11, 40);
    const bounds = new Set(boundariesOf(full));
    for (const budget of [1, 10, 50, 200, 5000]) {
      const start = pickPageStart(full, full.length, { budget, lineChars: 80 });
      expect(bounds.has(start)).toBe(true);
      expect(start).toBeLessThan(full.length);
    }
    // A tiny budget still yields exactly the last turn.
    expect(pickPageStart(full, full.length, { budget: 1, lineChars: 80 })).toBe(snapToTurnStart(full, full.length - 1));
    // A bigger budget never yields a smaller page.
    const small = pickPageStart(full, full.length, { budget: 30, lineChars: 80 });
    const big = pickPageStart(full, full.length, { budget: 300, lineChars: 80 });
    expect(big).toBeLessThanOrEqual(small);
  });

  it('caps a page at PAGE_MAX_TURNS', () => {
    const full = randomTranscript(3, PAGE_MAX_TURNS + 30);
    const start = pickPageStart(full, full.length, { budget: 1e9, lineChars: 80 });
    expect(groupTurns(full.slice(start)).length).toBeLessThanOrEqual(PAGE_MAX_TURNS);
  });

  it('returns a single huge turn whole', () => {
    const huge = 'x'.repeat(800_000);
    const msgs: M[] = [
      { role: 'user', content: 'small', timestamp: '1', seq: 0 },
      { role: 'assistant', content: 'ok', timestamp: '2', seq: 1 },
      { role: 'user', content: 'big', timestamp: '3', seq: 2 },
      { role: 'assistant', content: huge, timestamp: '4', seq: 3 },
    ];
    expect(pickPageStart(msgs, msgs.length, { budget: 10, lineChars: 80 })).toBe(2);
  });

  it('turnsBefore counts a leading user-less turn like groupTurns does', () => {
    const msgs: M[] = [
      { role: 'assistant', content: 'lead', timestamp: '', seq: 0 },
      { role: 'user', content: 'p1', timestamp: '', seq: 1 },
      { role: 'assistant', content: 'a1', timestamp: '', seq: 2 },
      { role: 'user', content: 'p2', timestamp: '', seq: 3 },
    ];
    expect(turnsBefore(msgs, 0)).toBe(0);
    expect(turnsBefore(msgs, 1)).toBe(groupTurns(msgs.slice(0, 1)).length);
    expect(turnsBefore(msgs, 3)).toBe(groupTurns(msgs.slice(0, 3)).length);
  });
});

// ---- estimateLines ----

describe('estimateLines', () => {
  const m = (content: string, images = 0) => ({ role: 'assistant' as const, content, images: Array.from({ length: images }, () => ({ hash: 'h' })) });

  it('wraps long prose lines', () => {
    expect(estimateLines(m('x'.repeat(200)), 100)).toBe(3 + 2);
    expect(estimateLines(m('x'.repeat(201)), 100)).toBe(3 + 3);
  });

  it('counts code-block lines as one each (they scroll, not wrap)', () => {
    const code = '```\n' + 'y'.repeat(500) + '\n```';
    expect(estimateLines(m(code), 100)).toBe(3 + 3);
  });

  it('counts images and the bubble overhead', () => {
    expect(estimateLines(m('', 2), 80)).toBe(3 + 24);
  });

  it('is monotonic in content', () => {
    let prev = 0;
    let s = '';
    for (let i = 0; i < 50; i++) {
      s += i % 7 === 0 ? '\n```\ncode\n' : 'word '.repeat(i);
      const n = estimateLines(m(s), 60);
      expect(n).toBeGreaterThanOrEqual(prev);
      prev = n;
    }
  });
});

// ---- merges ----

describe('applyTail / applyOlder / applyRefresh', () => {
  const full = randomTranscript(21, 30);
  const bounds = boundariesOf(full);
  const b1 = bounds[Math.floor(bounds.length / 2)];
  const b2 = bounds[Math.floor(bounds.length / 4)];

  it('applyTail replaces everything', () => {
    const st = applyTail(page(full, b1, full.length));
    expect(st.loadedFrom).toBe(b1);
    expect(st.messages).toHaveLength(full.length - b1);
    expect(st.hasMore).toBe(true);
    expect(st.firstTurnOrdinal).toBe(turnsBefore(full, b1));
  });

  it('applyOlder prepends an adjacent page and keeps the loaded objects', () => {
    const tail = applyTail(page(full, b1, full.length));
    const older = applyOlder(tail, page(full, b2, b1));
    expect(older).not.toBeNull();
    expect(older!.loadedFrom).toBe(b2);
    expect(older!.messages.map(x => x.seq)).toEqual(full.slice(b2).map(x => x.seq));
    for (let i = 0; i < tail.messages.length; i++) expect(older!.messages[b1 - b2 + i]).toBe(tail.messages[i]);
    expect(older!.firstTurnOrdinal).toBe(turnsBefore(full, b2));
  });

  it('applyOlder refuses a non-adjacent page or another generation', () => {
    const tail = applyTail(page(full, b1, full.length));
    expect(applyOlder(tail, page(full, b2, b1 - 1 > b2 ? b1 - 1 : b1))).toBeNull();
    expect(applyOlder(tail, page(full, b2, b1, { gen: 'g2' }))).toBeNull();
    expect(applyOlder(tail, page(full, b2, b1, { reset: true }))).toBeNull();
  });

  it('applyRefresh replaces only the tail and keeps the prefix identity', () => {
    const tail = applyTail(page(full, b2, full.length));
    const fromSeq = refreshFromSeq(tail);
    const start = snapToTurnStart(full, fromSeq);
    // The server re-parses: new objects for the same messages, plus one appended.
    const appended: M = { role: 'assistant', content: 'new!', timestamp: 'z', seq: full.length };
    const fresh = [...full.slice(start).map(x => ({ ...x })), appended];
    const merged = applyRefresh(tail, { ...page(full, start, full.length), messages: fresh, total: full.length + 1 });
    expect(merged).not.toBeNull();
    expect(merged!.loadedFrom).toBe(b2);
    expect(merged!.messages.map(x => x.seq)).toEqual([...full.slice(b2).map(x => x.seq), full.length]);
    // Everything that was already loaded keeps its object (prefix by slicing,
    // the re-sent part by reconcileMessages).
    for (let i = 0; i < tail.messages.length; i++) expect(merged!.messages[i]).toBe(tail.messages[i]);
    expect(merged!.messages[merged!.messages.length - 1]).toBe(appended);
  });

  it('applyRefresh never shrinks what the user loaded', () => {
    const scrolled = applyTail(page(full, 0, full.length));
    const last = snapToTurnStart(full, full.length);
    const merged = applyRefresh(scrolled, page(full, last, full.length));
    expect(merged!.loadedFrom).toBe(0);
    expect(merged!.messages).toHaveLength(full.length);
  });

  it('applyRefresh refuses a hole (suffix stripped below the response start)', () => {
    const tail = applyTail(page(full, b2, full.length));
    const stripped: TranscriptState<TranscriptMsg> = { ...tail, messages: tail.messages.slice(0, 2) };
    const later = snapToTurnStart(full, full.length);
    expect(stripped.messages[1].seq + 1).toBeLessThan(later);
    expect(applyRefresh(stripped, page(full, later, full.length))).toBeNull();
    // ...but refreshFromSeq asks from what is actually held, which merges.
    const from = snapToTurnStart(full, refreshFromSeq(stripped));
    expect(applyRefresh(stripped, page(full, from, full.length))).not.toBeNull();
  });

  it('applyRefresh refuses another generation and a reset', () => {
    const tail = applyTail(page(full, b1, full.length));
    expect(applyRefresh(tail, page(full, b1, full.length, { gen: 'other' }))).toBeNull();
    expect(applyRefresh(tail, page(full, b1, full.length, { reset: true }))).toBeNull();
  });

  it('applyRefresh can extend below loadedFrom', () => {
    const tail = applyTail(page(full, b1, full.length));
    const merged = applyRefresh(tail, page(full, b2, full.length));
    expect(merged!.loadedFrom).toBe(b2);
    expect(merged!.firstTurnOrdinal).toBe(turnsBefore(full, b2));
  });

  it('refreshFromSeq requests the unsettled tail, never past what is held', () => {
    const st: TranscriptState<TranscriptMsg> = { ...applyTail(page(full, b2, full.length)), stableSeq: b1 };
    expect(refreshFromSeq(st)).toBe(b1);
    const stripped = { ...st, messages: st.messages.slice(0, 1) };
    expect(refreshFromSeq(stripped)).toBe(b2 + 1);
    expect(refreshFromSeq(emptyTranscriptState())).toBe(0);
  });

  it('trimToLastPage keeps a suffix with the right ordinal', () => {
    const st = applyTail(page(full, 0, full.length));
    const trimmed = trimToLastPage(st, { budget: 5, lineChars: 80 });
    expect(trimmed.loadedFrom).toBe(snapToTurnStart(full, full.length - 1));
    expect(trimmed.hasMore).toBe(true);
    expect(trimmed.firstTurnOrdinal).toBe(turnsBefore(full, trimmed.loadedFrom));
    expect(trimmed.messages[0]).toBe(st.messages[trimmed.loadedFrom]);
  });
});

// ---- reconcileMessages ----

describe('reconcileMessages', () => {
  const base: M = { role: 'user', content: 'hi', timestamp: 't', uuid: 'u1', seq: 4, images: [{ dataUrl: 'data:a' }] };

  it('reuses an unchanged message', () => {
    const out = reconcileMessages([base], [{ ...base, images: [{ dataUrl: 'data:a' }] }]);
    expect(out[0]).toBe(base);
  });

  it('takes the new object when an image part changed', () => {
    const next = { ...base, images: [{ hash: 'h' }] };
    expect(reconcileMessages([base], [next])[0]).toBe(next);
  });

  it('takes the new object when turnMeta changed', () => {
    const a: M = { role: 'assistant', content: 'x', timestamp: 't', seq: 1 };
    const b = { ...a, turnMeta: { writeFileCount: 1, totalTools: 1, toolCounts: { Edit: 1 } } } as M;
    expect(reconcileMessages([a], [b])[0]).toBe(b);
  });

  it('never matches across seqs', () => {
    const moved = { ...base, seq: 5 };
    expect(reconcileMessages([base], [moved])[0]).toBe(moved);
  });
});

// ---- plan + rewind helpers ----

describe('insertPlan / findRewindCut', () => {
  const msgs: M[] = [
    { role: 'user', content: 'p', timestamp: '1', uuid: 'u0', seq: 10 },
    { role: 'assistant', content: 'a', timestamp: '2', seq: 11 },
    { role: 'user', content: 'p2', timestamp: '3', uuid: 'u1', seq: 12 },
  ];

  it('inserts the plan after afterSeq, and only when that message is loaded', () => {
    const plan = { afterSeq: 11, content: 'PLAN', timestamp: '2' };
    const pm = { ...planMessage(plan) } as M;
    const out = insertPlan(msgs, plan, pm);
    expect(out.map(m => m.content)).toEqual(['p', 'a', 'PLAN', 'p2']);
    expect(insertPlan(msgs, { ...plan, afterSeq: 3 }, pm)).toBe(msgs);
    expect(insertPlan(msgs, null, null)).toBe(msgs);
  });

  it('cuts by uuid, then by seq', () => {
    expect(findRewindCut(msgs, { uuid: 'u1' })).toBe(2);
    expect(findRewindCut(msgs, { uuid: 'missing', seq: 12 })).toBe(2);
    expect(findRewindCut(msgs, { seq: 99 })).toBe(-1);
  });
});
