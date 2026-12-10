/**
 * Recognizes the CLI's version-gate rejection for a model newer than the
 * bundled Claude Code, e.g.:
 *
 *   "Claude Code 2.1.281 does not support this model; version 2.1.290 or newer
 *    is required. Run 'claude update', or update the Claude desktop app, then
 *    try again."
 *
 * This is an environment problem (the @anthropic-ai/claude-agent-sdk pin is
 * stale), not a bad model id — so the caller keeps the user's pick persisted
 * for a retry after upgrade rather than rolling it back.
 */
const CLI_TOO_OLD_RE = /does not support this model;?\s*version\s+[\d.]+\s+or newer is required/i;

export function isCliTooOldForModel(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return CLI_TOO_OLD_RE.test(msg);
}
