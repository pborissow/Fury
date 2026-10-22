/**
 * Archive audit CLI (docs/ticket-transcript-rearchive-cost.md §7.8). Read-only.
 *
 *   # 1. Snapshot the live database through a READ-ONLY connection (safe while
 *   #    the server runs; needs Python 3). Writes the copy and integrity-checks it.
 *   npx tsx tools/archive-audit.ts snapshot ~/.fury/backups/fury-20261009.db
 *
 *   # 2. Audit the COPY. Prints a summary; --out saves the JSON report.
 *   npx tsx tools/archive-audit.ts audit ~/.fury/backups/fury-20261009.db --out audit-before.json
 *
 *   # 3. After a stage change, snapshot + audit again, then diff. Exit code 1
 *   #    when a session entered a new mismatch category or an archive-only
 *   #    fingerprint changed.
 *   npx tsx tools/archive-audit.ts diff audit-before.json audit-after.json
 *
 * Refuses to audit the live database (the libsql client cannot open it
 * read-only, and the FTS integrity check is a write-form statement).
 * Prints session ids and counts only, never content (§7.4).
 */

import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, resolve } from 'path';
import { auditArchive, CATEGORY_DOCS, diffAudits, type AuditReport } from '../lib/archiveAudit';
import { furyDbPath } from '../lib/furyHome';

const expand = (p: string) => resolve(p.replace(/^~(?=$|[\\/])/, homedir()));
const canon = (p: string) => {
  try { return realpathSync(p).toLowerCase(); } catch { return resolve(p).toLowerCase(); }
};

function die(msg: string): never {
  console.error(msg);
  process.exit(2);
}

function refuseLive(path: string) {
  const live = new Set([furyDbPath(), resolve(homedir(), '.fury', 'fury.db'), resolve(homedir(), '.claude', 'fury.db')].map(canon));
  if (live.has(canon(path))) {
    die(`Refusing to touch the live database (${path}). Audit a copy made with:\n  npx tsx tools/archive-audit.ts snapshot <dest.db>`);
  }
}

function snapshot(dest: string) {
  const src = furyDbPath();
  if (!existsSync(src)) die(`No database at ${src}`);
  if (existsSync(dest)) die(`${dest} already exists; pick a new name.`);
  refuseLive(dest);
  mkdirSync(dirname(dest), { recursive: true });
  // Read-only URI connection + VACUUM INTO: includes WAL-resident commits, never
  // writes to the source. Verified safe alongside a running server (§7.2).
  const py = [
    'import sqlite3, sys',
    'src, dest = sys.argv[1], sys.argv[2]',
    "c = sqlite3.connect('file:' + src.replace('\\\\', '/') + '?mode=ro', uri=True)",
    'c.execute("VACUUM INTO ?", (dest,))',
    'c.close()',
    'd = sqlite3.connect(dest)',
    "print(d.execute('PRAGMA integrity_check').fetchone()[0])",
  ].join('\n');
  let out: string;
  try {
    out = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', py, src, dest], { encoding: 'utf-8' }).trim();
  } catch (err) {
    die(`Snapshot failed (needs Python 3 with sqlite3 ≥ 3.27): ${err instanceof Error ? err.message : err}\n` +
      `Manual alternative: sqlite3 'file:${src}?mode=ro' "VACUUM INTO '${dest}'"`);
  }
  console.log(`snapshot: ${src} → ${dest}`);
  console.log(`integrity_check: ${out}`);
  if (out !== 'ok') process.exit(1);
}

async function audit(dbPath: string, outPath?: string) {
  if (!existsSync(dbPath)) die(`No database at ${dbPath}`);
  refuseLive(dbPath);
  const report = await auditArchive(dbPath);
  const t = report.totals;
  console.log(`sessions ${t.sessions} (with file ${t.withFile}, archive-only ${t.archiveOnly}, with archive_state ${t.withState})`);
  console.log(`integrity_check: ${report.database.integrityCheck}`);
  console.log(`fts integrity-check: ${report.database.ftsIntegrityCheck}`);
  for (const [cat, ids] of Object.entries(report.categories).sort()) {
    console.log(`  ${cat.padEnd(22)} ${String(ids.length).padStart(5)}  ${CATEGORY_DOCS[cat] ?? ''}`);
  }
  if (outPath) {
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`report → ${outPath}`);
  }
}

function diff(aPath: string, bPath: string) {
  const a = JSON.parse(readFileSync(aPath, 'utf-8')) as AuditReport;
  const b = JSON.parse(readFileSync(bPath, 'utf-8')) as AuditReport;
  const d = diffAudits(a, b);
  console.log(JSON.stringify(d, null, 2));
  console.log(d.ok ? 'OK: no new mismatch categories, archive-only fingerprints unchanged.' : 'NOT OK — see above.');
  process.exit(d.ok ? 0 : 1);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const outIdx = rest.indexOf('--out');
  const out = outIdx >= 0 ? expand(rest[outIdx + 1] ?? die('--out needs a path')) : undefined;
  const args = rest.filter((_, i) => i !== outIdx && i !== outIdx + 1 || outIdx < 0);
  switch (cmd) {
    case 'snapshot': return snapshot(expand(args[0] ?? die('usage: snapshot <dest.db>')));
    case 'audit': return audit(expand(args[0] ?? die('usage: audit <copy.db> [--out report.json]')), out);
    case 'diff': return diff(expand(args[0] ?? die('usage: diff <before.json> <after.json>')), expand(args[1] ?? die('usage: diff <before.json> <after.json>')));
    default: die('usage: archive-audit.ts snapshot <dest.db> | audit <copy.db> [--out report.json] | diff <before.json> <after.json>');
  }
}

void main().catch(err => { console.error(err); process.exit(2); });
