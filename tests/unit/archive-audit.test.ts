/**
 * The read-only archive audit (docs/ticket-transcript-rearchive-cost.md §7.8):
 * runs against a COPY of a database the real archiver wrote, finds structural
 * damage, and its diff flags new mismatches and changed archive-only
 * fingerprints.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetSynthetic, toJsonl, turn } from './fixtures/syntheticTranscripts';

const TEMP_HOME = mkdtempSync(join(tmpdir(), 'fury-archive-audit-'));
mkdirSync(join(TEMP_HOME, '.claude'), { recursive: true });

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => TEMP_HOME };
});

const PROJECT = '/tmp/fury-archive-audit-project';

async function writeSession(sid: string, content: string) {
  const { projectPathToSlug } = await import('../../lib/utils');
  const d = join(TEMP_HOME, '.claude', 'projects', projectPathToSlug(PROJECT));
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${sid}.jsonl`), content);
  return join(d, `${sid}.jsonl`);
}

let copyN = 0;
/** What the CLI's snapshot does, minus Python: checkpoint, then copy the file. */
async function copyDb(): Promise<string> {
  const { getDb } = await import('../../lib/db');
  const db = await getDb();
  await db.execute('PRAGMA wal_checkpoint(TRUNCATE)');
  const { furyDbPath } = await import('../../lib/furyHome');
  const dest = join(TEMP_HOME, `copy-${++copyN}.db`);
  copyFileSync(furyDbPath(), dest);
  return dest;
}

afterAll(async () => {
  try { const { getDb } = await import('../../lib/db'); (await getDb()).close(); } catch { /* ignore */ }
  try { rmSync(TEMP_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('archive audit', () => {
  it('detects real inline images, not the word base64 in text', async () => {
    const { hasInlineImage } = await import('../../lib/archiveAudit');
    const img = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] } });
    const talk = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'use {"type":"base64"} here' }] } });
    expect(hasInlineImage(img)).toBe(true);
    expect(hasInlineImage(talk)).toBe(false);
  });

  it('a clean archive audits clean; damage and changed archive-only fingerprints show up in the diff', async () => {
    const { archiveSessionFromDisk } = await import('../../lib/transcriptArchiver');
    const { auditArchive, diffAudits } = await import('../../lib/archiveAudit');
    const { getDb } = await import('../../lib/db');
    resetSynthetic();
    await writeSession('live-1', toJsonl([...turn(1), ...turn(2)]));
    const gonePath = await writeSession('gone-1', toJsonl([...turn(3)]));
    await archiveSessionFromDisk('live-1', PROJECT);
    await archiveSessionFromDisk('gone-1', PROJECT);
    unlinkSync(gonePath); // gone-1 is now archive-only

    const before = await auditArchive(await copyDb());
    expect(before.totals).toMatchObject({ sessions: 2, withFile: 1, archiveOnly: 1, withState: 2 });
    expect(before.database).toEqual({ integrityCheck: 'ok', ftsIntegrityCheck: 'ok' });
    expect(Object.keys(before.categories)).toEqual(['stateValid']);
    expect(Object.keys(before.fingerprints)).toEqual(['gone-1']);

    // Damage both sessions.
    const db = await getDb();
    await db.execute({ sql: 'DELETE FROM messages WHERE session_id = ? AND turn_index = 0', args: ['live-1'] });
    await db.execute({ sql: "UPDATE raw_jsonl SET content = content || ' ' WHERE session_id = ? AND line_number = 0", args: ['gone-1'] });

    const after = await auditArchive(await copyDb());
    expect(after.categories.messagesNotContiguous).toEqual(['live-1']);
    expect(after.categories.messageCountMismatch).toEqual(['live-1']);
    const d = diffAudits(before, after);
    expect(d.ok).toBe(false);
    expect(d.changedFingerprints).toEqual(['gone-1']);
    expect(d.newInCategory.messagesNotContiguous).toEqual(['live-1']);

    expect(diffAudits(before, before).ok).toBe(true);
  });
});
