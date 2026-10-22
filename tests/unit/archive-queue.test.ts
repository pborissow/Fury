/**
 * Per-session archive queue (docs/ticket-transcript-rearchive-cost.md, fix
 * option 1) and the §4 archive-pass telemetry.
 *
 * Before the queue, every `transcript:updated` started its own archive pass,
 * unawaited. Passes for the same session overlapped, each holding a full copy of
 * the transcript, and their delete-all/re-insert chunks interleaved and collided
 * on UNIQUE(session_id, turn_index) / UNIQUE(session_id, line_number).
 *
 * Same harness as archive-for-delete.test.ts: real initDb + archive path against
 * a throwaway DB via a mocked homedir, with real JSONL fixtures on disk.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const TEMP_HOME = mkdtempSync(join(tmpdir(), 'fury-archive-queue-'));
mkdirSync(join(TEMP_HOME, '.claude'), { recursive: true });

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => TEMP_HOME };
});

const PROJECT = '/tmp/fury-archive-queue-project';

async function writeJsonl(sessionId: string, lines: string[]): Promise<void> {
  const { projectPathToSlug } = await import('../../lib/utils');
  const dir = join(TEMP_HOME, '.claude', 'projects', projectPathToSlug(PROJECT));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join('\n') + '\n');
}

/** `pairs` user/assistant exchanges — enough rows to span several 500-row chunks. */
function convo(pairs: number, tag = ''): string[] {
  const out: string[] = [];
  for (let i = 0; i < pairs; i++) {
    const ts = new Date(Date.UTC(2026, 8, 1, 0, 0, i)).toISOString();
    out.push(JSON.stringify({ type: 'user', timestamp: ts, uuid: `u-${i}`, message: { role: 'user', content: `question ${i}${tag}` } }));
    out.push(JSON.stringify({ type: 'assistant', timestamp: ts, uuid: `a-${i}`, message: { role: 'assistant', model: 'claude', content: [{ type: 'text', text: `answer ${i}${tag}` }] } }));
  }
  return out;
}

async function counts(sessionId: string): Promise<{ messages: number; raw: number; hash: unknown }> {
  const { getDb } = await import('../../lib/db');
  const db = await getDb();
  const m = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', args: [sessionId] });
  const r = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM raw_jsonl WHERE session_id = ?', args: [sessionId] });
  const h = await db.execute({ sql: 'SELECT jsonl_hash FROM sessions WHERE session_id = ?', args: [sessionId] });
  return { messages: Number(m.rows[0].n), raw: Number(r.rows[0].n), hash: h.rows[0]?.jsonl_hash ?? null };
}

describe('per-session archive queue', () => {
  beforeEach(async () => {
    const { __resetArchiveStats } = await import('../../lib/archiveStats');
    // Make sure the DB (and any boot scan it kicks off) is up before counting.
    const { getDb } = await import('../../lib/db');
    await getDb();
    __resetArchiveStats();
  });

  afterAll(async () => {
    try { const { getDb } = await import('../../lib/db'); (await getDb()).close(); } catch { /* ignore */ }
    try { rmSync(TEMP_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('a burst of requests for one session runs at most one pass at a time and coalesces the rest', async () => {
    const SID = 'burst-session';
    await writeJsonl(SID, convo(400));
    const { archiveSessionFromDisk, archiverLockStats } = await import('../../lib/transcriptArchiver');
    const { archiveStats } = await import('../../lib/archiveStats');

    const burst = Array.from({ length: 8 }, () => archiveSessionFromDisk(SID, PROJECT, undefined, 'watch'));
    await Promise.all(burst);

    const s = archiveStats();
    expect(s.maxConcurrentPerSession).toBe(1);
    // First call runs, second queues, the other six fold into the queued one.
    expect(s.coalesced).toBe(6);
    expect(s['passes.rewritten']).toBe(1);
    expect(s['passes.skipped']).toBe(1); // the queued pass finds the hash current
    expect(s['passes.failed']).toBe(0);
    expect(s.uniqueFailures).toBe(0);
    expect(s['requests.watch']).toBe(8);
    expect(s.rowsWritten).toBe(1600); // 800 messages + 800 raw lines
    expect(s.mbRead).toBeGreaterThan(0);

    expect(await counts(SID)).toMatchObject({ messages: 800, raw: 800 });
    expect((await counts(SID)).hash).not.toBeNull();
    // Slots are dropped once idle.
    expect(archiverLockStats().archiveSlots).toBe(0);
  });

  it('a request made mid-pass is served by a pass that re-reads the file', async () => {
    const SID = 'grows-mid-pass';
    await writeJsonl(SID, convo(300));
    const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');

    const first = archiveSessionFromDisk(SID, PROJECT);
    // The transcript grows while the first pass is in flight.
    await writeJsonl(SID, convo(310));
    const second = archiveSessionFromDisk(SID, PROJECT);
    await Promise.all([first, second]);

    expect(await counts(SID)).toMatchObject({ messages: 620, raw: 620 });
  });

  it('a request made during the running→queued handoff does not start a parallel pass', async () => {
    // Regression (code review): the running pass's cleanup clears `running`
    // a few microtasks before the queued pass starts. A request that resumes in
    // that gap (here: a continuation on the first pass's promise) must join the
    // queued pass, not start alongside it.
    const SID = 'handoff-gap';
    await writeJsonl(SID, convo(300));
    const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');
    const { archiveStats } = await import('../../lib/archiveStats');

    const first = archiveSessionFromDisk(SID, PROJECT);
    const queued = archiveSessionFromDisk(SID, PROJECT);
    let third: Promise<void> | undefined;
    const handoff = first.then(() => { third = archiveSessionFromDisk(SID, PROJECT); });
    await Promise.all([first, queued, handoff]);
    await third;

    const s = archiveStats();
    expect(s.maxConcurrentPerSession).toBe(1);
    expect(s.coalesced).toBe(1);
    expect(s['passes.failed']).toBe(0);
  });

  it('a content archive never displaces a queued disk pass', async () => {
    // A content job (/api/transcript, boot scan) carries content its caller read
    // earlier; a queued disk job reads the file when it starts, so it is always
    // at least as fresh. Replacing the disk job could leave the archive on stale
    // content with no further file change to correct it.
    const SID = 'disk-beats-content';
    const { archiveSessionFromDisk, archiveTranscript } = await import('../../lib/transcriptArchiver');
    const { parseTranscriptJsonl } = await import('../../lib/transcriptParser');

    const stale = convo(300, '-old');
    const staleContent = stale.join('\n') + '\n';
    const parsed = parseTranscriptJsonl(staleContent);
    await writeJsonl(SID, stale);

    const running = archiveSessionFromDisk(SID, PROJECT);
    await writeJsonl(SID, convo(305, '-new')); // final write of the turn
    const disk = archiveSessionFromDisk(SID, PROJECT, undefined, 'watch'); // queued
    // A slow route request that read the file BEFORE the final write lands last.
    const route = archiveTranscript(SID, PROJECT, 'x', staleContent, parsed.messages, parsed.rawLines, undefined, { trigger: 'route' });
    await Promise.all([running, disk, route]);

    expect(await counts(SID)).toMatchObject({ messages: 610, raw: 610 });
  });

  // The stale-snapshot tests that lived here were removed with the machinery
  // they covered: /api/transcript and the boot scan now archive from the FILE
  // (docs/ticket-transcript-rearchive-cost.md §6.9 (a)), so no production path
  // archives a caller's snapshot any more.

  it('interleaved disk passes and content (route/boot) archives never collide on UNIQUE keys', async () => {
    const SID = 'mixed-writers';
    const { archiveSessionFromDisk, archiveTranscript } = await import('../../lib/transcriptArchiver');
    const { parseTranscriptJsonl } = await import('../../lib/transcriptParser');
    const { archiveStats } = await import('../../lib/archiveStats');

    const ops: Promise<void>[] = [];
    for (let round = 0; round < 4; round++) {
      const lines = convo(300 + round * 5, `-r${round}`);
      await writeJsonl(SID, lines);
      const content = lines.join('\n') + '\n';
      const parsed = parseTranscriptJsonl(content);
      ops.push(archiveSessionFromDisk(SID, PROJECT, undefined, 'watch'));
      ops.push(archiveTranscript(SID, PROJECT, 'x', content, parsed.messages, parsed.rawLines, undefined, {
        usageEvents: parsed.usageEvents, trigger: 'route',
      }));
    }
    await Promise.all(ops);
    // Settle on the final file content.
    await archiveSessionFromDisk(SID, PROJECT);

    const s = archiveStats();
    expect(s.maxConcurrentPerSession).toBe(1);
    expect(s['passes.failed']).toBe(0);
    expect(s.uniqueFailures).toBe(0);
    expect(await counts(SID)).toMatchObject({ messages: 630, raw: 630 });
  });

  it('different sessions are archived independently', async () => {
    const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');
    await writeJsonl('indep-a', convo(5));
    await writeJsonl('indep-b', convo(7));
    await Promise.all([archiveSessionFromDisk('indep-a', PROJECT), archiveSessionFromDisk('indep-b', PROJECT)]);
    expect(await counts('indep-a')).toMatchObject({ messages: 10, raw: 10 });
    expect(await counts('indep-b')).toMatchObject({ messages: 14, raw: 14 });
  });

  it('a missing transcript resolves as an empty pass, not a failure', async () => {
    const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');
    const { archiveStats } = await import('../../lib/archiveStats');
    await archiveSessionFromDisk('does-not-exist', PROJECT);
    expect(archiveStats()['passes.empty']).toBe(1);
    expect(archiveStats()['passes.failed']).toBe(0);
  });
});

describe('archive telemetry helpers', () => {
  it('recognizes and buckets UNIQUE-constraint failures by table', async () => {
    const { recordIfUniqueFailure, archiveStats, __resetArchiveStats } = await import('../../lib/archiveStats');
    __resetArchiveStats();
    expect(recordIfUniqueFailure(new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed: raw_jsonl.session_id, raw_jsonl.line_number'))).toBe(true);
    expect(recordIfUniqueFailure(new Error('UNIQUE constraint failed: messages.session_id, messages.turn_index'))).toBe(true);
    expect(recordIfUniqueFailure(new Error('disk I/O error'))).toBe(false);
    const s = archiveStats();
    expect(s['uniqueFailures.raw_jsonl']).toBe(1);
    expect(s['uniqueFailures.messages']).toBe(1);
    expect(s.uniqueFailures).toBe(2);
  });

  it('reports pass durations over the recent window and tracks overlap', async () => {
    const { beginArchivePass, archiveStats, __resetArchiveStats } = await import('../../lib/archiveStats');
    __resetArchiveStats();
    const a = beginArchivePass('s');
    const b = beginArchivePass('s'); // deliberately overlapping
    expect(archiveStats().inFlight).toBe(2);
    a('rewritten');
    b('skipped');
    a('failed'); // double-end is ignored
    const s = archiveStats();
    expect(s.maxConcurrentPerSession).toBe(2);
    expect(s.inFlight).toBe(0);
    expect(s.recentPasses).toBe(2);
    expect(s['passes.failed']).toBe(0);
    // Outside the window, durations drop out but cumulative counters stay.
    const later = archiveStats(Date.now() + 120_000);
    expect(later.recentPasses).toBe(0);
    expect(later['passes.rewritten']).toBe(1);
  });

  it('event-loop monitor reports once started', async () => {
    const { startEventLoopMonitor, eventLoopStats } = await import('../../lib/eventLoopMonitor');
    startEventLoopMonitor();
    startEventLoopMonitor(); // idempotent
    const s = eventLoopStats();
    expect(s.running).toBe(1);
    expect(typeof s.curMaxMs).toBe('number');
    expect(typeof s.maxEverMs).toBe('number');
  });
});
