/**
 * Shared harness for the live-session "drive" specs — the costly E2Es that POST a
 * real turn to the SDK backend and assert against the on-disk JSONL / fury-logs
 * (inflight-partials-health, freshness-leaf, background-task-reassert).
 *
 * These all need the same scaffolding: a scratch project dir, PID-file reaping,
 * fury-log reading, and a full teardown that deletes the session and prunes its
 * disk traces. Kept here (a non-`.spec.ts` module, so Playwright's default
 * testMatch never collects it as a test — same convention as find-session.ts) so
 * the drives stay consistent instead of triplicating the boilerplate.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { findSessionJsonlDir } from '../../lib/sessionPaths';
import { projectPathToSlug } from '../../lib/utils';
import { furyLogsDir } from '../../lib/furyHome';

export const BASE_URL = 'http://localhost:3879';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Model every live drive runs on. These specs exercise Fury's plumbing (MCP
 * loading, liveness, transcripts) — not model quality — so they pin the
 * cheapest current model ($1/$5 per MTok) instead of whatever the CLI default
 * is (which drifts expensive). Notably NOT Sonnet 5: its per-token price is low
 * but it burns far more tokens per task. Override with FURY_TEST_MODEL (e.g.
 * claude-sonnet-4-6 if a drive ever needs more instruction-following, or '' to
 * fall through to the CLI default).
 */
export const TEST_MODEL = process.env.FURY_TEST_MODEL ?? 'claude-haiku-4-5';

/** The on-disk JSONL path for a session under a project cwd, or null if not created yet. */
export function jsonlPath(sessionId: string, project: string): string | null {
  const loc = findSessionJsonlDir(sessionId, project);
  return loc ? join(loc.dir, `${sessionId}.jsonl`) : null;
}

/** SIGKILL + unlink every ~/.claude/sessions PID file whose entry matches `match`. */
export function reapPidFiles(match: (entry: any) => boolean): void {
  const dir = join(homedir(), '.claude', 'sessions');
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const full = join(dir, f);
    try {
      const e = JSON.parse(readFileSync(full, 'utf8'));
      if (match(e) && typeof e.pid === 'number') {
        try { process.kill(e.pid, 'SIGKILL'); } catch { /* dead */ }
        try { rmSync(full); } catch { /* leave stale */ }
      }
    } catch { /* unreadable/foreign pid file — skip */ }
  }
}

/** All fury-log entries for a session, across daily files, in file order. */
export function furyLogLinesFor(sessionId: string): any[] {
  const dir = furyLogsDir();
  if (!existsSync(dir)) return [];
  const out: any[] = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const e = JSON.parse(line); if (e.sessionId === sessionId) out.push(e); } catch { /* partial */ }
    }
  }
  return out;
}

/** Wipe + recreate a scratch project dir, retrying the unlink (Windows can hold a lock). */
export async function resetProjectDir(project: string): Promise<void> {
  for (let i = 0; i < 6; i++) {
    try { rmSync(project, { recursive: true, force: true }); break; } catch { await sleep(500); }
  }
  mkdirSync(project, { recursive: true });
}

/**
 * POST a turn to the SDK backend. Returns the raw fetch Response.
 *
 * Pins TEST_MODEL on the session first (POST /api/claude-sdk/model records a
 * pending model for a not-yet-opened session; startQuery replays it — the same
 * mechanism the new-session wizard uses). Fails LOUDLY if the pin is rejected:
 * silently falling through to an expensive default is worse than a failed test.
 * Pass `model: null` to skip pinning (CLI default), or a string to override.
 */
export async function driveTurn(
  sessionId: string,
  project: string,
  prompt: string,
  opts: { model?: string | null } = {},
): Promise<Response> {
  const model = opts.model === undefined ? (TEST_MODEL || null) : opts.model;
  if (model) {
    const res = await fetch(`${BASE_URL}/api/claude-sdk/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, model }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`driveTurn: could not pin test model "${model}" on ${sessionId}: ${res.status} ${body}`);
    }
  }
  return fetch(`${BASE_URL}/api/claude-sdk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt, sessionId, projectPath: project }),
  });
}

/**
 * The ~/.claude/projects/<slug> dirs a session of `project` can live in: where
 * its JSONL is now (if it still exists), else the slug of the path and of its
 * realpath (a subst drive / symlink gives a different slug).
 */
function projectDirsFor(sessionId: string, project: string): string[] {
  const base = join(homedir(), '.claude', 'projects');
  const dirs = new Set<string>();
  const loc = findSessionJsonlDir(sessionId, project);
  if (loc) dirs.add(loc.dir);
  dirs.add(join(base, projectPathToSlug(project)));
  try { dirs.add(join(base, projectPathToSlug(realpathSync(project)))); } catch { /* scratch dir already gone */ }
  return [...dirs];
}

/**
 * Remove a session's on-disk folder `<projectDir>/<sessionId>/` — subagent
 * transcripts (`subagents/agent-*.jsonl`, several MB per run of a subagent
 * drive) and tool-result spill files — then the project dir itself once empty.
 */
function removeSessionFolders(sessionId: string, projectDirs: string[]): void {
  for (const dir of projectDirs) {
    try { rmSync(join(dir, sessionId), { recursive: true, force: true }); } catch { /* best effort */ }
    try { if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true }); } catch { /* best effort */ }
  }
}

/**
 * Full teardown for a driven session: delete via the API (kills the CLI, forgets
 * the session), then a disk fallback for the JSONL, the session's folder
 * (subagent transcripts), any leftover PID file, and the history.jsonl entries;
 * the ~/.claude/projects dir goes too once nothing is left in it. Safe to call
 * in afterAll with a possibly-null id.
 */
export async function cleanupSession(sessionId: string | null, project: string): Promise<void> {
  if (!sessionId) return;
  // Resolved BEFORE the API delete: the lookup finds the dir by the JSONL, which
  // the delete removes.
  const projectDirs = projectDirsFor(sessionId, project);
  try {
    await fetch(
      `${BASE_URL}/api/session?sessionId=${encodeURIComponent(sessionId)}&project=${encodeURIComponent(project)}`,
      { method: 'DELETE' },
    );
  } catch { /* server down — disk fallback below */ }
  try { const p = jsonlPath(sessionId, project); if (p) rmSync(p); } catch { /* best effort */ }
  reapPidFiles((e) => e.sessionId === sessionId);
  removeSessionFolders(sessionId, projectDirs);
  try {
    const hist = join(homedir(), '.claude', 'history.jsonl');
    if (existsSync(hist)) {
      const kept = readFileSync(hist, 'utf8').split('\n').filter((l) => !l.includes(sessionId));
      writeFileSync(hist, kept.join('\n'));
    }
  } catch { /* best effort */ }
}

/**
 * Wait until a session's turn (and any background work) has finished: two
 * consecutive /api/health readings of not-processing, not-background-active,
 * after `settleMs` (a just-POSTed turn may not report processing yet).
 */
export async function waitForIdle(sessionId: string, opts: { timeoutMs?: number; settleMs?: number } = {}): Promise<void> {
  const { timeoutMs = 180_000, settleMs = 2000 } = opts;
  await sleep(settleMs);
  const t0 = Date.now();
  let idleReadings = 0;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const h = await (await fetch(`${BASE_URL}/api/health?sessionId=${encodeURIComponent(sessionId)}`)).json();
      idleReadings = !h.isProcessing && !h.backgroundActive ? idleReadings + 1 : 0;
      if (idleReadings >= 2) return;
    } catch { idleReadings = 0; }
    await sleep(1000);
  }
  throw new Error(`waitForIdle: ${sessionId} still busy after ${timeoutMs}ms`);
}

/** Drive `prompts` as consecutive turns of one session, each to completion. */
export async function seedTurns(sessionId: string, project: string, prompts: string[]): Promise<void> {
  for (const prompt of prompts) {
    const res = await driveTurn(sessionId, project, prompt);
    if (!res.ok) throw new Error(`seedTurns: turn rejected (${res.status}): ${prompt.slice(0, 60)}`);
    await waitForIdle(sessionId);
  }
}
