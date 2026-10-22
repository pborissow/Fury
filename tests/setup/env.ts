/**
 * Vitest setup file (vitest.config.ts → setupFiles). Runs in every test worker
 * BEFORE the test module is imported.
 *
 * furyHome() prefers process.env.FURY_HOME over homedir(), and furyDbPath()
 * prefers FURY_DB_PATH, so a developer with either exported in their shell would
 * otherwise run the unit tests — which archive, rewrite and delete rows —
 * against a REAL database. docs/ticket-transcript-rearchive-cost.md §7.3.
 *
 * Tests that need one of these set it themselves, after this runs. The backstop
 * is assertTestDbPath in lib/db.ts, which refuses any database outside the OS
 * temp dir under test.
 */
for (const key of ['FURY_HOME', 'FURY_DB_PATH', 'FURY_IMAGES_PATH', 'FURY_ARCHIVE_MODE', 'FURY_ARCHIVE_VERIFY_EVERY']) {
  delete process.env[key];
}
