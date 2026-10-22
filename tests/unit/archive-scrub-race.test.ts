/**
 * Regression: the live image scrub replacing the transcript DURING an archive
 * pass (review 2026-10-10; docs/ticket-transcript-rearchive-cost.md).
 *
 * The scrub writes a temp file and renames it over the transcript. An earlier
 * incremental pass opened the file three times (append-only checks, the range
 * read, the new hashes); a rename landing between those opens let it validate
 * version A and read version B. With B = A with an earlier image shortened by
 * exactly the resume line's length, a line-count check passed by coincidence
 * and the archive silently lost lines — including turn 2's prompt — and stored
 * hashes of B, so later passes built on the damage.
 *
 * Implementation-agnostic: every open() of the transcript and every read on a
 * handle to it is a point where the scrub may land. For each point k, the scrub
 * is applied there with its REAL mechanism (tmp + rename; a refused rename —
 * Windows, while a handle is open — is skipped, exactly as atomicWrite does).
 * After one more ordinary append and pass, the archive must equal a full
 * rewrite of the final file.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, unlinkSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const TEMP_HOME = mkdtempSync(join(tmpdir(), 'fury-scrub-race-'));
mkdirSync(join(TEMP_HOME, '.claude'), { recursive: true });

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => TEMP_HOME };
});

/** Fires `swap` at the k-th open/read event on `path`. */
const hook: { path: string | null; k: number; count: number; swap: (() => void) | null; events: string[] } = {
  path: null, k: 0, count: 0, swap: null, events: [],
};
function tick(what: string) {
  if (!hook.path || !hook.swap) return;
  hook.count++;
  hook.events.push(what);
  if (hook.count === hook.k) { const s = hook.swap; hook.swap = null; s(); }
}
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const open = async (p: any, ...rest: any[]) => {
    const isTarget = hook.path !== null && String(p) === hook.path;
    if (isTarget) tick('open');
    const fh = await (actual.open as any)(p, ...rest);
    if (!isTarget) return fh;
    const read = fh.read.bind(fh);
    fh.read = (...args: any[]) => { tick('read'); return read(...args); };
    return fh;
  };
  const readFile = async (p: any, ...rest: any[]) => {
    if (hook.path !== null && String(p) === hook.path) tick('readFile');
    return (actual.readFile as any)(p, ...rest);
  };
  return { ...actual, open, readFile, default: { ...(actual as any).default, open, readFile } };
});

const PROJECT = '/tmp/fury-scrub-race-project';

const line = (o: unknown) => JSON.stringify(o);
const ts = (s: number) => new Date(Date.UTC(2026, 9, 1, 0, 0, s)).toISOString();
const user = (s: number, text: string) => line({ type: 'user', timestamp: ts(s), uuid: `u${s}`, message: { role: 'user', content: text } });
const asst = (s: number, text: string) => line({ type: 'assistant', timestamp: ts(s), uuid: `a${s}`, message: { id: `m${s}`, role: 'assistant', model: 'claude', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } });
const imageUser = (s: number, b64: string) => line({ type: 'user', timestamp: ts(s), uuid: `u${s}`, message: { role: 'user', content: [
  { type: 'text', text: 'look at this' },
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
] } });

async function sessionPath(sid: string) {
  const { projectPathToSlug } = await import('../../lib/utils');
  const dir = join(TEMP_HOME, '.claude', 'projects', projectPathToSlug(PROJECT));
  mkdirSync(dir, { recursive: true });
  return join(dir, `${sid}.jsonl`);
}

/** The scrub's real write: tmp + rename; a refused rename skips the scrub (atomicWrite). */
function scrubWrite(path: string, content: string): boolean {
  const tmp = path + '.scrub.tmp';
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, path);
    return true;
  } catch (err: any) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    if (['EBUSY', 'EACCES', 'EPERM'].includes(err?.code)) return false;
    throw err;
  }
}

async function dump(sid: string) {
  const { getDb } = await import('../../lib/db');
  const db = await getDb();
  const q = async (sql: string) => (await db.execute({ sql, args: [sid] })).rows.map(r => ({ ...r }));
  return {
    raw: (await q('SELECT line_number, content FROM raw_jsonl WHERE session_id = ? ORDER BY line_number')),
    messages: (await q('SELECT role, content, timestamp, turn_index FROM messages WHERE session_id = ? ORDER BY turn_index')),
    count: (await q('SELECT message_count FROM sessions WHERE session_id = ?'))[0]?.message_count,
  };
}

const archive = async (sid: string) => {
  const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');
  await archiveSessionFromDisk(sid, PROJECT, undefined, 'watch');
};

beforeEach(() => {
  process.env.FURY_ARCHIVE_MODE = 'incremental';
  process.env.FURY_ARCHIVE_VERIFY_EVERY = '0'; // the pass itself must be right, not rescued by verify
  hook.path = null; hook.swap = null; hook.count = 0; hook.events = [];
});

afterAll(async () => {
  delete process.env.FURY_ARCHIVE_MODE;
  delete process.env.FURY_ARCHIVE_VERIFY_EVERY;
  try { const { getDb } = await import('../../lib/db'); (await getDb()).close(); } catch { /* ignore */ }
  try { rmSync(TEMP_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('the live scrub replacing the transcript mid-pass', () => {
  // The reviewer's file: B is A with turn 1's image shortened by exactly the
  // resume line's length, so naive line-count checks pass by coincidence.
  const prompt2 = user(10, 'second turn: please do the thing');
  const p = Buffer.byteLength(prompt2) + 1;
  const bigB64 = 'A'.repeat(20000);
  const head = [user(1, 'first turn'), imageUser(2, bigB64), asst(3, 'nice picture'), prompt2, asst(11, 'working on it')];
  const appended = [asst(12, 'step one '.repeat(20)), asst(13, 'step two'), asst(14, 'done')];
  const A = head.join('\n') + '\n' + appended.join('\n') + '\n';
  const B = A.replace(bigB64, 'A'.repeat(20000 - p));
  const followUp = asst(15, 'follow-up') + '\n';

  it('B differs from A by exactly the resume line (the coincidence the old check missed)', () => {
    expect(Buffer.byteLength(A) - Buffer.byteLength(B)).toBe(p);
  });

  for (let k = 1; k <= 12; k++) {
    it(`never corrupts the archive when the scrub lands at I/O event ${k}`, async () => {
      const sid = `race-${k}`;
      const path = await sessionPath(sid);
      writeFileSync(path, head.join('\n') + '\n');
      await archive(sid); // full rewrite; resume point = prompt2

      writeFileSync(path, A);
      let swapped: boolean | null = null;
      hook.path = path; hook.k = k; hook.count = 0; hook.events = [];
      hook.swap = () => { swapped = scrubWrite(path, B); };
      await archive(sid);
      const events = hook.events.join(',');
      hook.path = null; hook.swap = null;

      // One more ordinary turn write and pass.
      const final = readFileSync(path, 'utf-8') + followUp;
      writeFileSync(path, final);
      await archive(sid);
      const got = await dump(sid);

      // Reference: a clean full rewrite of the same final bytes.
      const ref = `${sid}-ref`;
      const refPath = await sessionPath(ref);
      writeFileSync(refPath, final);
      process.env.FURY_ARCHIVE_MODE = 'full';
      await archive(ref);
      process.env.FURY_ARCHIVE_MODE = 'incremental';
      const want = await dump(ref);

      expect(got, `k=${k} swapped=${swapped} events=${events}`).toEqual(want);
      expect(got.messages.some((m: any) => String(m.content).includes('second turn'))).toBe(true);
    });
  }
});

describe('guards added with the single-handle fix', () => {
  it('a resume offset that no longer starts a line forces a full rewrite (stateMismatch)', async () => {
    const { getDb } = await import('../../lib/db');
    const { __resetArchiveStats, archiveStats } = await import('../../lib/archiveStats');
    const sid = 'resume-not-line-start';
    const path = await sessionPath(sid);
    const base = [user(1, 'one'), asst(2, 'a'), user(3, 'two'), asst(4, 'b')].join('\n') + '\n';
    writeFileSync(path, base);
    await archive(sid);
    const db = await getDb();
    await db.execute({ sql: 'UPDATE archive_state SET resume_bytes = resume_bytes + 1 WHERE session_id = ?', args: [sid] });
    __resetArchiveStats();
    writeFileSync(path, base + asst(5, 'c') + '\n');
    await archive(sid);
    expect(archiveStats()['fullRewrite.stateMismatch']).toBe(1);
  });

  it('an unchanged session archived before §6 (no state) is skipped on its hash, without parsing', async () => {
    const { parseTranscriptJsonl } = await import('../../lib/transcriptParser');
    const { archiveTranscript } = await import('../../lib/transcriptArchiver');
    const { __resetArchiveStats, archiveStats } = await import('../../lib/archiveStats');
    const sid = 'no-state-unchanged';
    const path = await sessionPath(sid);
    const content = [user(1, 'one'), asst(2, 'a'), user(3, 'two'), asst(4, 'b')].join('\n') + '\n';
    writeFileSync(path, content);
    // What an older build left behind: rows + a whole-file hash, no archive_state.
    const parsed = parseTranscriptJsonl(content);
    await archiveTranscript(sid, PROJECT, 'x', content, parsed.messages, parsed.rawLines, true, { usageEvents: parsed.usageEvents });
    __resetArchiveStats();
    await archive(sid);
    const s = archiveStats();
    expect(s['passes.skipped']).toBe(1);
    expect(s.bytesRead).toBe(Buffer.byteLength(content));
    expect(s.bytesParsed).toBe(0);
  });
});
