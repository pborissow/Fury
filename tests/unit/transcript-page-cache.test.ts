/**
 * Server half of transcript pagination (docs/ticket-chat-transcript-pagination.md
 * §4.2, §8 "Unit"):
 *  - the parse cache: an append parses incrementally and equals a full parse;
 *    truncation / replacement bumps `gen`; an in-place rewrite that leaves every
 *    message unchanged (the image scrub) keeps it;
 *  - paged /api/transcript: seq, page boundaries, plan as a separate field (the
 *    Search off-by-one regression), refresh / older / reset, legacy unchanged;
 *  - PATCH /api/session rewinds by uuid, including after an image-paste turn.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const TEMP_HOME = mkdtempSync(join(tmpdir(), 'fury-page-cache-'));
const PROJECT_DIR = join(TEMP_HOME, 'proj');
mkdirSync(PROJECT_DIR, { recursive: true });
mkdirSync(join(TEMP_HOME, '.claude', 'plans'), { recursive: true });
const pathFor = (id: string) => join(PROJECT_DIR, `${id}.jsonl`);

vi.mock('os', async (orig) => {
  const real = await orig<typeof import('os')>();
  return { ...real, homedir: () => TEMP_HOME, default: { ...real, homedir: () => TEMP_HOME } };
});
vi.mock('../../lib/sessionPaths', async (orig) => ({
  ...(await orig<typeof import('../../lib/sessionPaths')>()),
  sessionJsonlPath: (id: string) => pathFor(id),
}));
vi.mock('../../lib/transcriptArchiver', () => ({
  archiveSessionFromDisk: vi.fn(async () => {}),
  loadTranscript: vi.fn(async () => null),
  invalidateArchive: vi.fn(async () => {}),
  archiveForDelete: vi.fn(async () => false),
  updateSessionMetadata: vi.fn(async () => {}),
}));
vi.mock('../../lib/sessionManager', () => ({
  sessionManager: { getSessionHealth: () => ({ isProcessing: false }), killSession: async () => {} },
}));
vi.mock('../../lib/sdkSessionManager', () => ({
  sdkSessionManager: {
    isSessionProcessing: () => false,
    isBackgroundActive: () => false,
    getManagedModel: () => null,
    killSession: async () => {},
  },
}));

import { NextRequest } from 'next/server';
import { parseTranscript, parseTranscriptJsonl } from '../../lib/transcriptParser';
import { getParsedSession, __resetTranscriptPageCache } from '../../lib/transcriptPageCache';
import { GET } from '../../app/api/transcript/route';
import { PATCH } from '../../app/api/session/route';
import { groupTurns } from '../../lib/transcriptTurns';
import { applyOlder, applyRefresh, applyTail, isTurnStart } from '../../lib/transcriptPaging';
import type { TranscriptMsg } from '../../lib/types';
import {
  assistantText, assistantToolUse, imagePrompt, kitchenSinkSegments, resetSynthetic, systemLine, toJsonl,
  toolResult, turn, userPrompt,
} from './fixtures/syntheticTranscripts';

afterAll(() => rmSync(TEMP_HOME, { recursive: true, force: true }));
beforeEach(() => __resetTranscriptPageCache());

const linesOf = (content: string) => content.split('\n').filter(l => l.trim());

// ---- parse cache ----

describe('transcript page cache', () => {
  it('parses appends incrementally and matches a full parse at every step', async () => {
    const id = 'cache-append';
    const p = pathFor(id);
    writeFileSync(p, '');
    let content = '';
    let gen: string | null = null;
    for (const seg of kitchenSinkSegments()) {
      const chunk = toJsonl(seg);
      appendFileSync(p, chunk);
      content += chunk;
      const got = await getParsedSession(id, p);
      const full = parseTranscript(linesOf(content));
      expect(got).not.toBeNull();
      expect(got!.messages).toEqual(full.messages);
      expect(got!.stableSeq).toBe(full.resumePoint.msgIndex);
      expect(got!.numCompactions).toBe(full.numCompactions);
      expect(got!.currentModel).toBe(full.currentModel);
      expect(got!.planInsertAfter).toBe(full.planInsertAfter);
      if (gen === null) gen = got!.gen;
      expect(got!.gen).toBe(gen);
    }
  });

  it('a partial trailing line is left for the next read', async () => {
    resetSynthetic();
    const id = 'cache-partial';
    const p = pathFor(id);
    writeFileSync(p, toJsonl(turn(1)));
    const first = await getParsedSession(id, p);
    const next = userPrompt('second');
    appendFileSync(p, next.slice(0, 20));
    const mid = await getParsedSession(id, p);
    expect(mid!.messages).toEqual(first!.messages);
    appendFileSync(p, next.slice(20) + '\n');
    const done = await getParsedSession(id, p);
    expect(done!.messages.at(-1)!.content).toBe('second');
    expect(done!.gen).toBe(first!.gen);
  });

  it('bumps gen on truncation (rewind) and on a replaced file', async () => {
    resetSynthetic();
    const id = 'cache-truncate';
    const p = pathFor(id);
    const lines = [...turn(1), ...turn(2), ...turn(3)];
    writeFileSync(p, toJsonl(lines));
    const a = await getParsedSession(id, p);
    writeFileSync(p, toJsonl(lines.slice(0, 6)));
    const b = await getParsedSession(id, p);
    expect(b!.gen).not.toBe(a!.gen);
    expect(b!.messages).toEqual(parseTranscript(lines.slice(0, 6)).messages);

    resetSynthetic();
    writeFileSync(p, toJsonl([...turn(7, 'other'), ...turn(8), ...turn(9), ...turn(10)]));
    const c = await getParsedSession(id, p);
    expect(c!.gen).not.toBe(b!.gen);
  });

  it('keeps gen when an in-place rewrite leaves every message unchanged (image scrub)', async () => {
    resetSynthetic();
    const id = 'cache-scrub';
    const p = pathFor(id);
    const lines = [...turn(1), imagePrompt('look'), assistantText('m_img', 'A picture.'), ...turn(2), ...turn(3)];
    writeFileSync(p, toJsonl(lines));
    const a = await getParsedSession(id, p);
    // Shorten a non-message line near the end (a scrub shortens earlier lines;
    // any length change fails the append-only check the same way).
    const scrubbed = lines.map(l => (l.includes('turn_duration') ? l.replace('1234', '1') : l));
    writeFileSync(p, toJsonl(scrubbed));
    const b = await getParsedSession(id, p);
    expect(b!.messages).toEqual(a!.messages);
    expect(b!.gen).toBe(a!.gen);
  });

  it('detects a plan written after the resume point when the slug appeared before it', async () => {
    resetSynthetic();
    const id = 'cache-plan';
    const p = pathFor(id);
    const slugged = JSON.parse(userPrompt('plan it'));
    slugged.slug = 'my-plan';
    const first = [...turn(1), JSON.stringify(slugged), assistantText('m_p', 'planning')];
    writeFileSync(p, toJsonl(first));
    await getParsedSession(id, p);
    const second = [
      toolResult('none'),
      ...turn(2),
      assistantToolUse('m_w', 'Write', { file_path: '/home/x/.claude/plans/my-plan.md' }, 'toolu_w'),
      toolResult('toolu_w'),
      assistantText('m_after', 'plan written'),
    ];
    appendFileSync(p, toJsonl(second));
    const got = await getParsedSession(id, p);
    const full = parseTranscript([...first, ...second]);
    expect(full.planInsertAfter).not.toBeNull();
    expect(got!.planInsertAfter).toBe(full.planInsertAfter);
    expect(got!.planSlug).toBe('my-plan');
  });

  it('returns null for a missing file', async () => {
    expect(await getParsedSession('cache-missing', pathFor('cache-missing'))).toBeNull();
  });
});

// ---- paged /api/transcript ----

async function get(id: string, params: Record<string, string | number> = {}) {
  const q = new URLSearchParams({ sessionId: id, project: PROJECT_DIR });
  for (const [k, v] of Object.entries(params)) q.set(k, String(v));
  const res = await GET(new NextRequest(`http://localhost/api/transcript?${q}`));
  return { status: res.status, body: await res.json() };
}

/** A session with a plan bubble, an AskUserQuestion-free history of `n` turns. */
function writePlanSession(id: string, n = 12): string[] {
  resetSynthetic();
  const lines: string[] = [];
  for (let i = 1; i <= n; i++) {
    if (i === 3) {
      const slugged = JSON.parse(userPrompt('enter plan mode'));
      slugged.slug = `plan-${id}`;
      lines.push(JSON.stringify(slugged));
      lines.push(assistantToolUse('m_pw', 'Write', { file_path: `/h/.claude/plans/plan-${id}.md` }, 'toolu_pw'));
      lines.push(toolResult('toolu_pw'));
      lines.push(assistantText('m_pa', 'Here is the plan.'));
      lines.push(systemLine());
    } else {
      lines.push(...turn(i, `prompt ${i} ` + 'words '.repeat(40)));
    }
  }
  writeFileSync(pathFor(id), toJsonl(lines));
  writeFileSync(join(TEMP_HOME, '.claude', 'plans', `plan-${id}.md`), '# The Plan\n\n1. do it');
  return lines;
}

describe('paged /api/transcript', () => {
  it('legacy mode is unchanged: plan spliced into messages, no seq', async () => {
    const id = 'route-legacy';
    const lines = writePlanSession(id);
    const parsed = parseTranscriptJsonl(toJsonl(lines));
    const { body } = await get(id);
    expect(body.messages).toHaveLength(parsed.messages.length + 1);
    expect(body.messages[parsed.planInsertAfter! + 1].content).toBe('# The Plan\n\n1. do it');
    expect(body.messages.every((m: { seq?: number }) => m.seq === undefined)).toBe(true);
    expect(body.startSeq).toBeUndefined();
    expect(body.gen).toBeUndefined();
  });

  it('tail page: whole turns, absolute seq, plan returned separately', async () => {
    const id = 'route-tail';
    const lines = writePlanSession(id, 20);
    const parsed = parseTranscript(lines);
    const { body } = await get(id, { page: 'tail', budget: 40, lineChars: 80 });
    expect(body.total).toBe(parsed.messages.length);
    expect(body.startSeq).toBeGreaterThan(0);
    expect(body.hasMore).toBe(true);
    expect(isTurnStart(parsed.messages[body.startSeq])).toBe(true);
    expect(body.messages.at(-1).seq).toBe(parsed.messages.length - 1);
    body.messages.forEach((m: { seq: number; content: string }, i: number) => {
      expect(m.seq).toBe(body.startSeq + i);
      expect(m.content).toBe(parsed.messages[m.seq].content);
    });
    expect(body.firstTurnOrdinal).toBe(groupTurns(parsed.messages.slice(0, body.startSeq)).length);
    expect(body.plan).toEqual({ afterSeq: parsed.planInsertAfter, content: '# The Plan\n\n1. do it', timestamp: parsed.messages[parsed.planInsertAfter!].timestamp });
    expect(body.stableSeq).toBe(parsed.resumePoint.msgIndex);
    expect(typeof body.gen).toBe('string');
  });

  it('seq after the plan bubble is the parser index (Search off-by-one regression)', async () => {
    const id = 'route-search';
    const lines = writePlanSession(id, 8);
    const parsed = parseTranscript(lines);
    const target = parsed.planInsertAfter! + 2; // a message after the plan
    const { body } = await get(id, { page: 'tail', budget: 100000, lineChars: 80 });
    expect(body.startSeq).toBe(0);
    const hit = body.messages.find((m: { seq: number; content: string }) => m.seq === target);
    // Search's turnIndex (the archive's turn_index) names this exact message.
    expect(hit.content).toBe(parsed.messages[target].content);
    // In legacy mode the same index is shifted by the spliced plan.
    const legacy = await get(id);
    expect(legacy.body.messages[target].content).not.toBe(parsed.messages[target].content);
  });

  it('older pages are adjacent and walk back to the start', async () => {
    const id = 'route-older';
    writePlanSession(id, 30);
    const tail = await get(id, { page: 'tail', budget: 30, lineChars: 80 });
    let st = applyTail<TranscriptMsg>(tail.body);
    let guard = 0;
    while (st.hasMore && guard++ < 50) {
      const older = await get(id, { beforeSeq: st.loadedFrom, gen: st.gen, budget: 30, lineChars: 80 });
      expect(older.body.messages.at(-1).seq).toBe(st.loadedFrom - 1);
      const next = applyOlder(st, older.body);
      expect(next).not.toBeNull();
      st = next!;
    }
    expect(st.loadedFrom).toBe(0);
    expect(st.messages.map(m => m.seq)).toEqual(st.messages.map((_, i) => i));
  });

  it('includeSeq extends an older page down to a deep-link target', async () => {
    const id = 'route-include';
    writePlanSession(id, 30);
    const tail = await get(id, { page: 'tail', budget: 20, lineChars: 80 });
    const older = await get(id, { beforeSeq: tail.body.startSeq, includeSeq: 5, gen: tail.body.gen, budget: 20, lineChars: 80 });
    expect(older.body.startSeq).toBeLessThanOrEqual(5);
    expect(older.body.messages.at(-1).seq).toBe(tail.body.startSeq - 1);
  });

  it('refresh (fromSeq) returns the unsettled tail and merges after an append', async () => {
    const id = 'route-refresh';
    const lines = writePlanSession(id, 10);
    const tail = await get(id, { page: 'tail', budget: 100000, lineChars: 80 });
    const st = applyTail<TranscriptMsg>(tail.body);
    appendFileSync(pathFor(id), toJsonl(turn(99, 'appended prompt')));
    const fresh = await get(id, { fromSeq: st.stableSeq, gen: st.gen });
    expect(fresh.body.reset).toBeUndefined();
    expect(fresh.body.gen).toBe(st.gen);
    const merged = applyRefresh(st, fresh.body);
    expect(merged).not.toBeNull();
    const full = parseTranscript([...lines, ...turn(99, 'appended prompt')]);
    expect(merged!.messages.map(m => m.content)).toEqual(full.messages.map(m => m.content));
    // The settled prefix kept its objects.
    expect(merged!.messages[0]).toBe(st.messages[0]);
  });

  it('a stale gen resets to a fresh tail page', async () => {
    const id = 'route-reset';
    writePlanSession(id, 10);
    const { body } = await get(id, { fromSeq: 0, gen: 'not-the-gen', budget: 50, lineChars: 80 });
    expect(body.reset).toBe(true);
    expect(body.messages.at(-1).seq).toBe(body.total - 1);
  });
});

// ---- rewind by uuid ----

describe('PATCH /api/session rewinds by uuid', () => {
  async function patch(body: Record<string, unknown>) {
    const res = await PATCH(new NextRequest('http://localhost/api/session', { method: 'PATCH', body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  }

  it('cuts at the clicked turn, even after an image-paste turn', async () => {
    resetSynthetic();
    const id = 'rewind-image';
    const lines = [
      ...turn(1),
      imagePrompt('what is this?'), assistantText('m_img', 'A cat.'), // array-form user turn
      ...turn(3, 'third prompt'),
      ...turn(4),
    ];
    writeFileSync(pathFor(id), toJsonl(lines));
    const parsed = parseTranscript(lines);
    const third = parsed.messages.find(m => m.content === 'third prompt')!;
    const cutLine = lines.findIndex(l => l.includes(`"uuid":"${third.uuid}"`));
    // The rendered ordinal of the third turn is 2; counting string turns only
    // (the old server rule) names turn 4 instead.
    const res = await patch({ sessionId: id, project: PROJECT_DIR, uuid: third.uuid, turnIndex: 2 });
    expect(res.status).toBe(200);
    expect(linesOf(readFileSync(pathFor(id), 'utf-8'))).toEqual(lines.slice(0, cutLine));
  });

  it('does not fall back to turnIndex when the uuid is unknown', async () => {
    resetSynthetic();
    const id = 'rewind-unknown';
    const lines = [...turn(1), ...turn(2)];
    writeFileSync(pathFor(id), toJsonl(lines));
    const res = await patch({ sessionId: id, project: PROJECT_DIR, uuid: 'nope', turnIndex: 1 });
    expect(res.status).toBe(400);
    expect(linesOf(readFileSync(pathFor(id), 'utf-8'))).toEqual(lines);
  });

  it('still accepts turnIndex alone', async () => {
    resetSynthetic();
    const id = 'rewind-index';
    const lines = [...turn(1), ...turn(2)];
    writeFileSync(pathFor(id), toJsonl(lines));
    const res = await patch({ sessionId: id, project: PROJECT_DIR, turnIndex: 1 });
    expect(res.status).toBe(200);
    expect(linesOf(readFileSync(pathFor(id), 'utf-8'))).toEqual(lines.slice(0, 6));
  });

  it('gives the rewound transcript a new generation (paged clients reset)', async () => {
    resetSynthetic();
    const id = 'rewind-gen';
    const lines = [...turn(1), ...turn(2), ...turn(3)];
    writeFileSync(pathFor(id), toJsonl(lines));
    const before = await get(id, { page: 'tail', budget: 1000, lineChars: 80 });
    const second = parseTranscript(lines).messages.find(m => m.content === 'prompt 2')!;
    await patch({ sessionId: id, project: PROJECT_DIR, uuid: second.uuid });
    const after = await get(id, { fromSeq: before.body.stableSeq, gen: before.body.gen });
    expect(after.body.reset).toBe(true);
    expect(after.body.gen).not.toBe(before.body.gen);
    expect(after.body.total).toBe(2);
  });
});
