/**
 * Incremental transcript archiving (docs/ticket-transcript-rearchive-cost.md
 * §6, test plan §9).
 *
 * The core property is EQUIVALENCE: feed a transcript to the archive in
 * arbitrary appends — including ones that end mid-line and mid-multi-byte
 * character — running a pass after each, and the database must end up equal
 * to a full rewrite of the final file.
 *
 * Real initDb + archive path against a throwaway home (mocked homedir). The
 * equivalence corpus is synthetic (tests/unit/fixtures/syntheticTranscripts.ts);
 * real transcripts are never committed (§7.4).
 */
import { describe, it, expect, afterAll, beforeEach, beforeAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  FAKE_PNG, askExchange, imagePrompt, taskNotification, assistantText, compactionSummary, edgeCaseContent, kitchenSinkSegments, resetSynthetic,
  toJsonl, turn, userPrompt,
} from './fixtures/syntheticTranscripts';

const TEMP_HOME = mkdtempSync(join(tmpdir(), 'fury-archive-incr-'));
mkdirSync(join(TEMP_HOME, '.claude'), { recursive: true });

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => TEMP_HOME };
});

const PROJECT = '/tmp/fury-archive-incr-project';

// ---- helpers ----

async function slugDir(): Promise<string> {
  const { projectPathToSlug } = await import('../../lib/utils');
  const d = join(TEMP_HOME, '.claude', 'projects', projectPathToSlug(PROJECT));
  mkdirSync(d, { recursive: true });
  return d;
}
async function jsonlPath(sid: string) { return join(await slugDir(), `${sid}.jsonl`); }
async function writeSession(sid: string, data: string | Buffer) { writeFileSync(await jsonlPath(sid), data); }

async function writeSidecar(sid: string, agent: string, lines: string[]) {
  const d = join(await slugDir(), sid, 'subagents');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `agent-${agent}.jsonl`), toJsonl(lines));
}

function setImageMode(mode: 'persist' | 'ephemeral') {
  const d = join(TEMP_HOME, '.fury', 'state');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'settings.json'), JSON.stringify({ imagePersistence: mode }));
}

async function archive(sid: string, display?: string): Promise<void> {
  const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');
  await archiveSessionFromDisk(sid, PROJECT, display, 'watch');
}

async function db() {
  const { getDb } = await import('../../lib/db');
  return getDb();
}

/** Everything the archive stores for a session, minus the token and timestamps. */
async function dump(sid: string) {
  const c = await db();
  const q = async (sql: string) => (await c.execute({ sql, args: [sid] })).rows.map(r => ({ ...r }));
  const sess = (await q('SELECT message_count, display, metadata, jsonl_hash FROM sessions WHERE session_id = ?'))[0] as any;
  const state = (await q('SELECT * FROM archive_state WHERE session_id = ?'))[0] as any;
  if (state) { delete state.token; delete state.updated_at; delete state.file_mtime_ms; }
  return {
    raw: await q('SELECT line_number, content FROM raw_jsonl WHERE session_id = ? ORDER BY line_number'),
    messages: await q('SELECT role, content, timestamp, turn_index FROM messages WHERE session_id = ? ORDER BY turn_index'),
    usage: await q(`SELECT message_id, model, ts, input, output, cache_write, cache_write_5m, cache_write_1h, cache_read,
                      context_window, is_sidechain, agent_id FROM usage_events WHERE session_id = ? ORDER BY message_id`),
    messageCount: sess?.message_count,
    display: sess?.display,
    metadata: sess?.metadata ? JSON.parse(sess.metadata) : null,
    state,
  };
}

/** The reference: a full rewrite of the same file, from scratch. */
async function referenceDump(sid: string) {
  const c = await db();
  await c.execute({ sql: 'DELETE FROM archive_state WHERE session_id = ?', args: [sid] });
  await c.execute({ sql: 'UPDATE sessions SET jsonl_hash = NULL WHERE session_id = ?', args: [sid] });
  const prev = process.env.FURY_ARCHIVE_MODE;
  process.env.FURY_ARCHIVE_MODE = 'full';
  try { await archive(sid); } finally { process.env.FURY_ARCHIVE_MODE = prev; }
  return dump(sid);
}

async function stats() {
  const { archiveStats } = await import('../../lib/archiveStats');
  return archiveStats();
}

function fullRewriteReasons(s: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(s).filter(([k]) => k.startsWith('fullRewrite.')).map(([k, v]) => [k.slice(12), v]));
}

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` random cut points in (0, len], plus cuts INSIDE multi-byte characters. */
function randomCuts(buf: Buffer, n: number, seed: number): number[] {
  const r = rng(seed);
  const cuts = new Set<number>();
  for (let i = 0; i < n; i++) cuts.add(1 + Math.floor(r() * buf.length));
  // Continuation bytes (10xxxxxx): cutting just before one splits a character.
  const mid: number[] = [];
  for (let i = 0; i < buf.length; i++) if ((buf[i] & 0xc0) === 0x80) mid.push(i);
  for (let i = 0; i < 6 && mid.length; i++) cuts.add(mid[Math.floor(r() * mid.length)]);
  cuts.add(buf.length);
  return [...cuts].sort((a, b) => a - b);
}

/** Write growing prefixes of `content`, archiving after each. */
async function feed(sid: string, content: Buffer, cuts: number[], onStep?: (cut: number, i: number) => Promise<void> | void) {
  for (let i = 0; i < cuts.length; i++) {
    await writeSession(sid, content.subarray(0, cuts[i]));
    if (onStep) await onStep(cuts[i], i);
    await archive(sid);
  }
}

/** Cut points at the end of each segment. */
function segmentCuts(segments: string[][]): { content: Buffer; cuts: number[] } {
  const cuts: number[] = [];
  let acc = '';
  for (const seg of segments) {
    acc += toJsonl(seg);
    cuts.push(Buffer.byteLength(acc));
  }
  return { content: Buffer.from(acc), cuts };
}

let sidN = 0;
const newSid = (tag: string) => `incr-${tag}-${++sidN}`;

// ---- suite ----

beforeAll(async () => {
  await db();
});

beforeEach(async () => {
  process.env.FURY_ARCHIVE_MODE = 'incremental';
  process.env.FURY_ARCHIVE_VERIFY_EVERY = '0';
  setImageMode('persist');
  const { __resetArchiveStats } = await import('../../lib/archiveStats');
  __resetArchiveStats();
});

afterAll(async () => {
  delete process.env.FURY_ARCHIVE_MODE;
  delete process.env.FURY_ARCHIVE_VERIFY_EVERY;
  try { (await db()).close(); } catch { /* ignore */ }
  try { rmSync(TEMP_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('equivalence: incremental passes == a full rewrite of the final file', () => {
  it('kitchen sink, one pass per segment (compaction at a boundary, AskUserQuestion answered a pass later, …)', async () => {
    const sid = newSid('segments');
    const { content, cuts } = segmentCuts(kitchenSinkSegments());
    await feed(sid, content, cuts);
    const s = await stats();
    expect(s['passes.incremental']).toBe(cuts.length - 1);
    expect(fullRewriteReasons(s)).toEqual({ noState: 1 });
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  for (const seed of [20261009, 7, (Date.now() % 1_000_000) + 1]) {
    it(`kitchen sink, random appends incl. mid-line and mid-character cuts (seed ${seed})`, async () => {
      console.log(`[archive-incremental] equivalence seed = ${seed}`);
      const sid = newSid('random');
      const content = Buffer.from(toJsonl(kitchenSinkSegments().flat()));
      await feed(sid, content, randomCuts(content, 30, seed));
      const s = await stats();
      expect(s['passes.incremental']).toBeGreaterThan(0);
      expect(Object.keys(fullRewriteReasons(s))).toEqual(['noState']);
      expect(await dump(sid)).toEqual(await referenceDump(sid));
    });
  }

  it('CRLF line endings, blank lines and an unparseable line', async () => {
    const sid = newSid('edge');
    const content = Buffer.from(edgeCaseContent());
    await feed(sid, content, randomCuts(content, 20, 99));
    expect(Object.keys(fullRewriteReasons(await stats()))).toEqual(['noState']);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  for (const mode of ['persist', 'ephemeral'] as const) {
    it(`images are scrubbed on appended lines (${mode} mode), never stored as base64`, async () => {
      setImageMode(mode);
      const sid = newSid(`img-${mode}`);
      const { content, cuts } = segmentCuts(kitchenSinkSegments());
      await feed(sid, content, cuts);
      const inc = await dump(sid);
      expect(JSON.stringify(inc.raw)).not.toContain(FAKE_PNG);
      expect(JSON.stringify(inc.raw)).toContain(mode === 'persist' ? 'fury-img://' : 'image previously analyzed');
      expect(inc).toEqual(await referenceDump(sid));
    });
  }

  it('subagent sidecar files changing mid-turn; totalTokens = SUM(usage_events)', async () => {
    const sid = newSid('sidecars');
    const { content, cuts } = segmentCuts(kitchenSinkSegments());
    resetSynthetic();
    const agentLines = [assistantText('sub_1', 'a'), assistantText('sub_2', 'b'), assistantText('sub_3', 'c')];
    await feed(sid, content, cuts, async (_cut, i) => {
      if (i === 3) await writeSidecar(sid, 'aaa', agentLines.slice(0, 1));
      if (i === 6) await writeSidecar(sid, 'aaa', agentLines.slice(0, 3));
      if (i === 9) await writeSidecar(sid, 'bbb', agentLines.slice(1, 2));
    });
    const inc = await dump(sid);
    expect(inc.usage.filter((u: any) => u.agent_id).length).toBe(4);
    const c = await db();
    const sum = Number((await c.execute({
      sql: 'SELECT SUM(input + output + cache_write + cache_read) AS t FROM usage_events WHERE session_id = ?', args: [sid],
    })).rows[0].t);
    expect(inc.metadata.totalTokens).toBe(sum);
    expect(inc.metadata.hasUsageEvents).toBe(true);
    expect(inc).toEqual(await referenceDump(sid));
  });

  it('a session whose first pass is incremental after a restart', async () => {
    const sid = newSid('restart');
    const { content, cuts } = segmentCuts(kitchenSinkSegments());
    await feed(sid, content, cuts.slice(0, 5));
    vi.resetModules(); // fresh module state (sidecar cache, failure counts); DB and state persist
    const { __resetArchiveStats } = await import('../../lib/archiveStats');
    __resetArchiveStats();
    await feed(sid, content, cuts.slice(5));
    const s = await stats();
    expect(s['passes.incremental']).toBe(cuts.length - 5);
    expect(fullRewriteReasons(s)).toEqual({});
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('writes tens of rows per pass on a large session, not thousands', async () => {
    const sid = newSid('large');
    resetSynthetic();
    const big: string[] = [];
    for (let i = 0; i < 400; i++) big.push(...turn(i));
    await writeSession(sid, toJsonl(big));
    await archive(sid);
    const before = (await stats()).rowsWritten;
    const more = toJsonl(big) + toJsonl(turn(400));
    await writeSession(sid, more);
    await archive(sid);
    const s = await stats();
    expect(s['passes.incremental']).toBe(1);
    expect(s.rowsWritten - before).toBeLessThan(30);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });
});

describe('cheap skip (§6.10)', () => {
  it('an unchanged file is skipped from a stat(), without reading it', async () => {
    const sid = newSid('skip');
    resetSynthetic();
    await writeSession(sid, toJsonl([...turn(1), ...turn(2)]));
    await archive(sid);
    const before = await stats();
    await archive(sid);
    await archive(sid);
    const s = await stats();
    expect(s['passes.skipped'] - (before['passes.skipped'] ?? 0)).toBe(2);
    expect(s.bytesRead).toBe(before.bytesRead);
  });

  it('a trailing partial line is left for the next pass', async () => {
    const sid = newSid('partial');
    resetSynthetic();
    const done = toJsonl([...turn(1)]);
    const next = userPrompt('second');
    await writeSession(sid, done + next.slice(0, 20));
    await archive(sid);
    expect((await dump(sid)).raw.length).toBe(turn(1).length);
    await writeSession(sid, done + next + '\n');
    await archive(sid);
    expect((await dump(sid)).raw.length).toBe(turn(1).length + 1);
    expect((await stats())['passes.incremental']).toBe(1);
  });
});

describe('fallbacks to a full rewrite, each with its reason', () => {
  async function seeded(tag: string) {
    const sid = newSid(tag);
    const { content, cuts } = segmentCuts(kitchenSinkSegments());
    await feed(sid, content, cuts.slice(0, -2));
    const { __resetArchiveStats } = await import('../../lib/archiveStats');
    __resetArchiveStats();
    return { sid, content, cuts };
  }

  async function expectReason(sid: string, reason: string) {
    expect(fullRewriteReasons(await stats())).toEqual({ [reason]: 1 });
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  }

  it('invalidateArchive (token NULL) → invalidToken', async () => {
    const { sid, content, cuts } = await seeded('invalidate');
    const { invalidateArchive } = await import('../../lib/transcriptArchiver');
    await invalidateArchive(sid);
    await feed(sid, content, cuts.slice(-1));
    await expectReason(sid, 'invalidToken');
  });

  it('parser-version bump → parserVersion', async () => {
    const { sid, content, cuts } = await seeded('parserver');
    await (await db()).execute({ sql: 'UPDATE archive_state SET parser_version = 0 WHERE session_id = ?', args: [sid] });
    await feed(sid, content, cuts.slice(-1));
    await expectReason(sid, 'parserVersion');
  });

  it('a foreign full rewrite that did not update the state (rollback, §7.6) → invalidToken', async () => {
    const { sid, content, cuts } = await seeded('foreign');
    const c = await db();
    // What an older build does: rewrite rows, stamp its own content SHA, ignore archive_state.
    await c.execute({ sql: 'DELETE FROM messages WHERE session_id = ? AND turn_index > 3', args: [sid] });
    await c.execute({ sql: "UPDATE sessions SET jsonl_hash = 'sha-from-an-older-build' WHERE session_id = ?", args: [sid] });
    await feed(sid, content, cuts.slice(-1));
    await expectReason(sid, 'invalidToken');
  });

  it('rows changed behind the state\'s back → stateMismatch', async () => {
    const { sid, content, cuts } = await seeded('mismatch');
    await (await db()).execute({ sql: 'DELETE FROM raw_jsonl WHERE session_id = ? AND line_number = (SELECT MAX(line_number) FROM raw_jsonl WHERE session_id = ?)', args: [sid, sid] });
    await feed(sid, content, cuts.slice(-1));
    await expectReason(sid, 'stateMismatch');
  });

  it('file shrank (rewind) → shrank', async () => {
    const { sid, content, cuts } = await seeded('shrank');
    await writeSession(sid, content.subarray(0, cuts[3]));
    await archive(sid);
    await expectReason(sid, 'shrank');
  });

  it('head changed (same length) → headHash', async () => {
    const { sid, content, cuts } = await seeded('head');
    const edited = Buffer.from(content.subarray(0, cuts[cuts.length - 1]));
    const at = edited.indexOf('first prompt');
    edited.write('FIRST', at); // same byte length, inside the first 4 KB
    await writeSession(sid, edited);
    await archive(sid);
    await expectReason(sid, 'headHash');
  });

  it('tail changed in place (same length) → tailHash', async () => {
    const { sid, content, cuts } = await seeded('tail');
    const archived = content.subarray(0, cuts[cuts.length - 3]).toString('utf-8');
    const grown = content.subarray(0, cuts[cuts.length - 1]).toString('utf-8');
    // Edit something in the last 4 KB of the archived bytes, keeping the
    // length, then let the file grow.
    const idx = archived.lastIndexOf('halfway');
    await writeSession(sid, grown.slice(0, idx) + 'HALFWAY' + grown.slice(idx + 'halfway'.length));
    await archive(sid);
    await expectReason(sid, 'tailHash');
  });

  it('an earlier turn shortened (the live image scrub) → caught before any append', async () => {
    const { sid, content, cuts } = await seeded('scrubbed');
    const archived = content.subarray(0, cuts[cuts.length - 3]).toString('utf-8');
    const grown = content.subarray(0, cuts[cuts.length - 1]).toString('utf-8');
    // Shortening shifts every later byte, so the archived end no longer lands
    // on a newline (or, if it happens to, the tail window changes).
    const idx = archived.lastIndexOf('halfway');
    await writeSession(sid, grown.slice(0, idx) + 'half' + grown.slice(idx + 'halfway'.length));
    await archive(sid);
    const reasons = fullRewriteReasons(await stats());
    expect(Object.keys(reasons)).toHaveLength(1);
    expect(['noNewline', 'tailHash']).toContain(Object.keys(reasons)[0]);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('no newline at archived_bytes − 1 → noNewline', async () => {
    const { sid, content, cuts } = await seeded('nonl');
    const ab = cuts[cuts.length - 3];
    const buf = Buffer.from(content.subarray(0, cuts[cuts.length - 1]));
    buf[ab - 1] = 0x20; // the archived prefix's final '\n' becomes a space
    await writeSession(sid, buf);
    await archive(sid);
    await expectReason(sid, 'noNewline');
  });

  it('a usage id on both sides of the resume point → caught by verify (tailId) and by shadow', async () => {
    resetSynthetic();
    const first = [userPrompt('one'), assistantText('dup_id', 'first answer', { output: 5 })];
    const second = [userPrompt('two'), assistantText('dup_id', 'same id again', { output: 9 })];

    process.env.FURY_ARCHIVE_VERIFY_EVERY = '1';
    const sid = newSid('tailid');
    await writeSession(sid, toJsonl(first));
    await archive(sid);
    await writeSession(sid, toJsonl([...first, ...second]));
    await archive(sid);
    let s = await stats();
    expect(s['verify.mismatch']).toBe(1);
    expect(fullRewriteReasons(s)).toEqual({ noState: 1, tailId: 1 });
    expect(await dump(sid)).toEqual(await referenceDump(sid));

    process.env.FURY_ARCHIVE_MODE = 'shadow';
    const sid2 = newSid('tailid-shadow');
    await writeSession(sid2, toJsonl(first));
    await archive(sid2);
    await writeSession(sid2, toJsonl([...first, ...second]));
    await archive(sid2);
    s = await stats();
    expect(s['shadow.compared']).toBe(1);
    expect(s['shadow.mismatch']).toBe(1);
  });
});

describe('failure injection (§7.9)', () => {
  async function addFailTrigger() {
    await (await db()).execute(`CREATE TRIGGER IF NOT EXISTS test_fail_raw BEFORE INSERT ON raw_jsonl
      WHEN NEW.content LIKE '%FAILME%' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  }
  async function dropFailTrigger() {
    await (await db()).execute('DROP TRIGGER IF EXISTS test_fail_raw');
  }
  async function tokenOf(sid: string) {
    const r = await (await db()).execute({ sql: 'SELECT s.jsonl_hash, a.token FROM sessions s LEFT JOIN archive_state a USING (session_id) WHERE s.session_id = ?', args: [sid] });
    return { ...r.rows[0] };
  }

  it('a statement failing mid-batch leaves the database exactly as before; the next pass recovers', async () => {
    const sid = newSid('fail');
    resetSynthetic();
    const base = toJsonl([...turn(1), ...turn(2)]);
    await writeSession(sid, base);
    await archive(sid);
    const before = await dump(sid);
    const beforeToken = await tokenOf(sid);

    await addFailTrigger();
    try {
      await writeSession(sid, base + toJsonl([userPrompt('FAILME please'), assistantText('m_fail', 'x')]));
      await expect(archive(sid)).rejects.toThrow(/injected failure/);
      expect(await dump(sid)).toEqual(before);
      expect(await tokenOf(sid)).toEqual(beforeToken);
    } finally {
      await dropFailTrigger();
    }
    await archive(sid);
    const s = await stats();
    expect(s['passes.failed']).toBe(1);
    expect(s['passes.incremental']).toBe(1);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('two consecutive failures → the next pass is a full rewrite', async () => {
    const sid = newSid('fail2');
    resetSynthetic();
    const base = toJsonl([...turn(1)]);
    await writeSession(sid, base);
    await archive(sid);
    await addFailTrigger();
    try {
      await writeSession(sid, base + toJsonl([userPrompt('FAILME 1')]));
      await expect(archive(sid)).rejects.toThrow();
      await writeSession(sid, base + toJsonl([userPrompt('FAILME 1'), userPrompt('FAILME 2')]));
      await expect(archive(sid)).rejects.toThrow();
    } finally {
      await dropFailTrigger();
    }
    await archive(sid);
    expect(fullRewriteReasons(await stats())).toEqual({ noState: 1, repeatedFailure: 1 });
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });
});

describe('safety', () => {
  it('a file deleted between passes changes no rows', async () => {
    const sid = newSid('deleted');
    resetSynthetic();
    await writeSession(sid, toJsonl([...turn(1), ...turn(2)]));
    await archive(sid);
    const before = await dump(sid);
    unlinkSync(await jsonlPath(sid));
    await archive(sid);
    expect(await dump(sid)).toEqual(before);
    expect((await stats())['passes.empty']).toBe(1);
  });

  it('a file recreated smaller with a newer head is refused by the shrink guard', async () => {
    const sid = newSid('recreated');
    resetSynthetic();
    await writeSession(sid, toJsonl([...turn(1), ...turn(2), ...turn(3)]));
    await archive(sid);
    const before = await dump(sid);
    await writeSession(sid, toJsonl([...turn(9)])); // later timestamps, fewer messages
    await archive(sid);
    expect((await stats())['passes.refused']).toBe(1);
    expect(await dump(sid)).toEqual(before);
  });

  it('a stealth (internal) project is never written', async () => {
    const { furyHome } = await import('../../lib/furyHome');
    const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');
    const sid = newSid('stealth');
    await archiveSessionFromDisk(sid, join(furyHome(), 'internal', 'search'), undefined, 'watch');
    const r = await (await db()).execute({ sql: 'SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?', args: [sid] });
    expect(Number(r.rows[0].n)).toBe(0);
  });

  it('a boot scan leaves archive-only sessions untouched and archives live ones', async () => {
    const gone = newSid('archive-only');
    const live = newSid('boot-live');
    resetSynthetic();
    await writeSession(gone, toJsonl([...turn(1), ...turn(2)]));
    await archive(gone);
    const fingerprint = await dump(gone);
    unlinkSync(await jsonlPath(gone));
    await writeSession(live, toJsonl([...turn(3)]));
    writeFileSync(join(TEMP_HOME, '.claude', 'history.jsonl'),
      [gone, live].map(sessionId => JSON.stringify({ sessionId, project: PROJECT, display: 'from history' })).join('\n') + '\n');

    const { scanAndArchiveAll } = await import('../../lib/db');
    await scanAndArchiveAll(await db());
    expect(await dump(gone)).toEqual(fingerprint);
    const l = await dump(live);
    expect(l.messageCount).toBeGreaterThan(0);
    expect(l.display).toBe('from history');
    expect(l.state).toBeTruthy();
  });

  it('refreshSubagentUsage keeps inline sidechain rows (only sidecar rows are replaced)', async () => {
    const sid = newSid('inline-side');
    const { content } = segmentCuts(kitchenSinkSegments());
    await writeSession(sid, content);
    await archive(sid);
    const inline = (await dump(sid)).usage.filter((u: any) => u.is_sidechain === 1 && u.agent_id === null);
    expect(inline.length).toBe(2);
    resetSynthetic();
    await writeSidecar(sid, 'ccc', [assistantText('sub_x', 'x')]);
    const { refreshSubagentUsage } = await import('../../lib/transcriptArchiver');
    await refreshSubagentUsage(sid, PROJECT);
    const after = (await dump(sid)).usage;
    expect(after.filter((u: any) => u.is_sidechain === 1 && u.agent_id === null)).toEqual(inline);
    expect(after.filter((u: any) => u.agent_id === 'ccc').length).toBe(1);
  });
});

describe('subagent sidecars: only changed agents are rewritten', () => {
  const AGENTS = 10;
  const PER_AGENT = 20;
  const agentLines = (a: number, n: number, tag = '') =>
    Array.from({ length: n }, (_, i) => assistantText(`sub_${a}_${i}`, `agent ${a} step ${i}${tag}`));

  /** A session with AGENTS sidecars of PER_AGENT usage rows each, archived. */
  async function delegatedSession(tag: string) {
    const sid = newSid(tag);
    resetSynthetic();
    const base = toJsonl([...turn(1), ...turn(2)]);
    await writeSession(sid, base);
    for (let a = 0; a < AGENTS; a++) await writeSidecar(sid, `a${a}`, agentLines(a, PER_AGENT));
    await archive(sid);
    const { __resetArchiveStats } = await import('../../lib/archiveStats');
    __resetArchiveStats();
    return { sid, base };
  }
  const sidecarRows = async (sid: string) => (await dump(sid)).usage.filter((u: any) => u.agent_id);

  it('one agent changing rewrites that agent\'s rows only, and matches a full rewrite', async () => {
    const { sid, base } = await delegatedSession('sc-one');
    expect((await sidecarRows(sid)).length).toBe(AGENTS * PER_AGENT);
    await writeSidecar(sid, 'a3', agentLines(3, PER_AGENT + 1)); // agent 3 made one more call
    await writeSession(sid, base + toJsonl([userPrompt('next')]));
    await archive(sid);
    const s = await stats();
    expect(s['passes.incremental']).toBe(1);
    // 1 new raw line + a few re-derived messages + agent 3's 21 rows — not 201.
    expect(s.rowsWritten).toBeLessThan(40);
    expect(s.rowsWritten).toBeGreaterThanOrEqual(PER_AGENT + 1);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('nothing changed in the sidecars → no sidecar rows written', async () => {
    const { sid, base } = await delegatedSession('sc-none');
    await writeSession(sid, base + toJsonl([userPrompt('next')]));
    await archive(sid);
    expect((await stats()).rowsWritten).toBeLessThan(10);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('a sidecar file that disappears loses its rows; a new one gains them', async () => {
    const { sid, base } = await delegatedSession('sc-gone');
    unlinkSync(join(await slugDir(), sid, 'subagents', 'agent-a5.jsonl'));
    await writeSidecar(sid, 'a99', agentLines(99, 3));
    await writeSession(sid, base + toJsonl([userPrompt('next')]));
    await archive(sid);
    const rows = await sidecarRows(sid);
    expect(rows.some((u: any) => u.agent_id === 'a5')).toBe(false);
    expect(rows.filter((u: any) => u.agent_id === 'a99').length).toBe(3);
    expect(rows.length).toBe(AGENTS * PER_AGENT - PER_AGENT + 3);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('refreshSubagentUsage rewrites only the agent that changed', async () => {
    const { sid } = await delegatedSession('sc-refresh');
    await writeSidecar(sid, 'a7', agentLines(7, PER_AGENT, ' (revised)'));
    const { refreshSubagentUsage } = await import('../../lib/transcriptArchiver');
    await refreshSubagentUsage(sid, PROJECT);
    const s = await stats();
    expect(s['passes.refreshed']).toBe(1);
    expect(s.rowsWritten).toBe(PER_AGENT);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('after a restart (no record of what was written) the first pass replaces every sidecar row, then per-agent again', async () => {
    const { sid, base } = await delegatedSession('sc-restart');
    // A restart drops globalThis as well as the module.
    delete (globalThis as any).__fury_archive_sidecar_notes__;
    vi.resetModules();
    const { __resetArchiveStats } = await import('../../lib/archiveStats');
    __resetArchiveStats();
    // Lines built once: the fixture stamps a fresh timestamp on every call.
    const next = userPrompt('next');
    const again = userPrompt('again');
    await writeSidecar(sid, 'a1', agentLines(1, PER_AGENT + 1));
    await writeSession(sid, base + toJsonl([next]));
    await archive(sid);
    expect((await stats()).rowsWritten).toBeGreaterThanOrEqual(AGENTS * PER_AGENT);
    __resetArchiveStats();
    await writeSidecar(sid, 'a2', agentLines(2, PER_AGENT + 1));
    await writeSession(sid, base + toJsonl([next, again]));
    await archive(sid);
    expect((await stats()).rowsWritten).toBeLessThan(40);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('a second copy of the module (server.ts vs the Next bundle) shares the notes', async () => {
    const { sid } = await delegatedSession('sc-two-copies');
    vi.resetModules(); // a fresh module instance, same process (globalThis kept)
    const { __resetArchiveStats } = await import('../../lib/archiveStats');
    __resetArchiveStats();
    await writeSidecar(sid, 'a3', agentLines(3, PER_AGENT, ' (revised)'));
    const { refreshSubagentUsage } = await import('../../lib/transcriptArchiver');
    await refreshSubagentUsage(sid, PROJECT);
    expect((await stats()).rowsWritten).toBe(PER_AGENT);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });

  it('a write this process did not make (token changed) forces a full sidecar replace', async () => {
    const { sid, base } = await delegatedSession('sc-foreign');
    const c = await db();
    // Someone else rewrote the session's sidecar rows (and so the token).
    await c.execute({ sql: "DELETE FROM usage_events WHERE session_id = ? AND agent_id = 'a4'", args: [sid] });
    await c.execute({ sql: "UPDATE sessions SET jsonl_hash = 'foreign' WHERE session_id = ?", args: [sid] });
    await c.execute({ sql: "UPDATE archive_state SET token = 'foreign' WHERE session_id = ?", args: [sid] });
    await writeSession(sid, base + toJsonl([userPrompt('next')]));
    await archive(sid);
    expect((await stats())['passes.incremental']).toBe(1);
    expect((await sidecarRows(sid)).filter((u: any) => u.agent_id === 'a4').length).toBe(PER_AGENT);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });
});

describe('metadata (§6.6)', () => {
  it('contextTokens survives a pass that contains only a user prompt', async () => {
    const sid = newSid('ctx');
    resetSynthetic();
    const base = toJsonl([...turn(1), ...turn(2)]);
    await writeSession(sid, base);
    await archive(sid);
    const ctx = (await dump(sid)).metadata.contextTokens;
    expect(ctx).toBeGreaterThan(0);
    await writeSession(sid, base + toJsonl([userPrompt('just the prompt so far')]));
    await archive(sid);
    expect((await stats())['passes.incremental']).toBe(1);
    expect((await dump(sid)).metadata.contextTokens).toBe(ctx);
  });

  it('display is never changed by incremental passes', async () => {
    const sid = newSid('display');
    resetSynthetic();
    const base = toJsonl([...turn(1)]);
    await writeSession(sid, base);
    await archive(sid, 'Custom label');
    await writeSession(sid, base + toJsonl([...turn(2, 'a brand new prompt')]));
    await archive(sid, 'A different label');
    expect((await stats())['passes.incremental']).toBe(1);
    expect((await dump(sid)).display).toBe('Custom label');
  });

  it('numCompactions counts a compaction appended in a later pass exactly once', async () => {
    const sid = newSid('compact');
    resetSynthetic();
    const a = toJsonl([...turn(1)]);
    const b = a + toJsonl([compactionSummary()]);
    const c = b + toJsonl([...turn(2)]);
    for (const content of [a, b, c]) { await writeSession(sid, content); await archive(sid); }
    expect((await dump(sid)).metadata.numCompactions).toBe(1);
    expect(await dump(sid)).toEqual(await referenceDump(sid));
  });
});

describe('modes (§7.7)', () => {
  it('full (default): rewrites, and still records archive_state', async () => {
    delete process.env.FURY_ARCHIVE_MODE;
    const sid = newSid('mode-full');
    const { content, cuts } = segmentCuts(kitchenSinkSegments());
    await feed(sid, content, cuts.slice(0, 4));
    const s = await stats();
    expect(s['passes.incremental']).toBe(0);
    expect(fullRewriteReasons(s)).toEqual({ noState: 1, mode: 3 });
    expect((await dump(sid)).state).toBeTruthy();
  });

  it('shadow: every pass is a full rewrite, the incremental result is compared, no mismatches', async () => {
    process.env.FURY_ARCHIVE_MODE = 'shadow';
    const sid = newSid('mode-shadow');
    const { content, cuts } = segmentCuts(kitchenSinkSegments());
    await feed(sid, content, cuts);
    const s = await stats();
    expect(s['passes.incremental']).toBe(0);
    expect(s['shadow.compared']).toBe(cuts.length - 1);
    expect(s['shadow.mismatch']).toBe(0);
  });

  it('incremental + verify every pass: no mismatches over the kitchen sink', async () => {
    process.env.FURY_ARCHIVE_VERIFY_EVERY = '1';
    const sid = newSid('mode-verify');
    const content = Buffer.from(toJsonl(kitchenSinkSegments().flat()));
    await feed(sid, content, randomCuts(content, 25, 4242));
    const s = await stats();
    expect(s['verify.compared']).toBe(s['passes.incremental']);
    expect(s['verify.mismatch']).toBe(0);
  });

  it('turn end marks the next incremental pass for verification', async () => {
    const sid = newSid('turn-end');
    resetSynthetic();
    const base = toJsonl([...turn(1)]);
    await writeSession(sid, base);
    await archive(sid);
    const { noteTurnActivity } = await import('../../lib/transcriptArchiver');
    noteTurnActivity(sid, true);
    noteTurnActivity(sid, false);
    await writeSession(sid, base + toJsonl([...turn(2)]));
    await archive(sid);
    const s = await stats();
    expect(s['verify.compared']).toBe(1);
    expect(s['verify.mismatch']).toBe(0);
  });
});

// ---- Fuzz (§9): long-running, NOT in CI. FURY_ARCHIVE_FUZZ=<steps> to run;
// FURY_ARCHIVE_FUZZ_SEED to replay a failure. ----

const FUZZ_STEPS = Number(process.env.FURY_ARCHIVE_FUZZ ?? 0);

describe.skipIf(!FUZZ_STEPS)('fuzz: random appends, rewinds and live image scrubs', () => {
  it(`stays equal to a full rewrite after every step (${FUZZ_STEPS} steps)`, async () => {
    const seed = Number(process.env.FURY_ARCHIVE_FUZZ_SEED) || (Date.now() % 1_000_000) + 1;
    console.log(`[archive-incremental] fuzz seed = ${seed} (replay with FURY_ARCHIVE_FUZZ_SEED=${seed})`);
    const r = rng(seed);
    const { scrubImages } = await import('../../lib/imageScrubber');
    const sid = newSid('fuzz');
    const ref = `${sid}-ref`;
    resetSynthetic();
    let n = 0;
    const nextChunk = (): string => {
      const k = r();
      n++;
      if (k < 0.45) return toJsonl(turn(n));
      if (k < 0.55) { const a = askExchange(n); return toJsonl(a.question) + (r() < 0.5 ? toJsonl(a.answer) : ''); }
      if (k < 0.62) return toJsonl([compactionSummary()]);
      if (k < 0.72) return toJsonl([imagePrompt(`img ${n}`), assistantText(`m_img_${n}`, 'seen')]);
      if (k < 0.8) return toJsonl([taskNotification(), assistantText(`m_tn_${n}`, 'noted')]);
      if (k < 0.88) return toJsonl([assistantText(`m_sc_${n}`, 'side', { sidechain: true })]);
      return toJsonl([userPrompt(`p ${n}`), assistantText(`m_${n}`, `partial ${n} ✓`)]);
    };
    let file = Buffer.alloc(0);
    let pending = Buffer.from(toJsonl(turn(0)));
    const c = await db();

    for (let step = 0; step < FUZZ_STEPS; step++) {
      const op = r();
      let what: string;
      if (op < 0.8 || file.length === 0) {
        while (pending.length < 4096) pending = Buffer.concat([pending, Buffer.from(nextChunk())]);
        const take = 1 + Math.floor(r() * Math.min(pending.length, 3000));
        file = Buffer.concat([file, pending.subarray(0, take)]);
        pending = pending.subarray(take);
        what = `append ${take}`;
      } else if (op < 0.9) {
        // Rewind to a line boundary, keeping at least the first line.
        const nl: number[] = [];
        for (let i = 0; i < file.length; i++) if (file[i] === 0x0a) nl.push(i + 1);
        const cut = nl.length > 1 ? nl[1 + Math.floor(r() * (nl.length - 1))] : file.length;
        file = file.subarray(0, cut);
        what = `rewind to ${cut}`;
      } else {
        // The live per-turn scrub: older turns' images collapse, shortening the file.
        file = Buffer.from(scrubImages(file.toString('utf-8'), { keepRecentTurns: 1, persist: r() < 0.5, sessionId: sid }).content);
        what = 'live scrub';
      }
      await writeSession(sid, file);
      await archive(sid);

      // Reference: a clean full rewrite of the same bytes under another id.
      await c.execute({ sql: 'DELETE FROM sessions WHERE session_id = ?', args: [ref] });
      await writeSession(ref, file);
      const prev = process.env.FURY_ARCHIVE_MODE;
      process.env.FURY_ARCHIVE_MODE = 'full';
      try { await archive(ref); } finally { process.env.FURY_ARCHIVE_MODE = prev; }
      const a = await dump(sid);
      const b = await dump(ref);
      if (a.state) delete a.state.session_id;
      if (b.state) delete b.state.session_id;
      // The shrink guard may legitimately refuse a rewind the reference (empty
      // history) accepts; only compare when the session took the file.
      if (a.messageCount !== b.messageCount && (await stats())['passes.refused']) continue;
      expect(a, `step ${step} (${what}), seed ${seed}`).toEqual(b);
    }
    const s = await stats();
    console.log(`[archive-incremental] fuzz: ${s['passes.incremental']} incremental, ${JSON.stringify(fullRewriteReasons(s))}`);
    // The point is to exercise the incremental path, not only fallbacks.
    expect(s['passes.incremental']).toBeGreaterThan(FUZZ_STEPS / 4);
    expect(s['passes.failed']).toBe(0);
  }, 30 * 60_000);
});


describe('test isolation (§7.3)', () => {
  it('refuses a database outside the temp dir under test', async () => {
    const { assertTestDbPath } = await import('../../lib/db');
    expect(() => assertTestDbPath(join(TEMP_HOME, '.fury', 'fury.db'))).not.toThrow();
    expect(() => assertTestDbPath(join(process.cwd(), 'not-temp', 'fury.db'))).toThrow(/Refusing/);
  });

  it('the setup file stripped FURY_HOME / FURY_DB_PATH / FURY_IMAGES_PATH', () => {
    // Set by tests/setup/env.ts before this module loaded; any of these
    // exported in the developer's shell would otherwise redirect the database.
    expect(readFileSync(join(process.cwd(), 'tests', 'setup', 'env.ts'), 'utf-8')).toContain('FURY_HOME');
    expect(process.env.FURY_HOME).toBeUndefined();
    expect(process.env.FURY_DB_PATH).toBeUndefined();
  });
});
