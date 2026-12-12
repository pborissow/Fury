/**
 * Project identity for the session list's grouping
 * (docs/ticket-session-list-toolbar.md §3.3): two paths name the same project
 * when they resolve to the same directory.
 *
 * `realpath` follows every link on the way — a Windows junction or directory
 * symlink (`mklink /J`, `mklink /D`) as well as a Linux/macOS symlink — so
 * `C:\Users\me\Documents\X` reached through a junction and its target
 * `U:\me\Documents\X` share one key. (It does NOT unify a `subst` drive with
 * its source; nothing in Node does, see lib/sessionPaths.ts.)
 *
 * The key is case-folded when the platform's file system is case-insensitive
 * by default (Windows, macOS). A path that no longer exists keys on its
 * literal spelling. Lookups are cached briefly: the history list asks on every
 * refresh, and links rarely change.
 */
import { realpath } from 'fs/promises';
import { projectKeyFromResolved } from './sessionListView';

const TTL_MS = 60_000;
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

const cache = new Map<string, { key: string; at: number }>();

/** The identity key for `projectPath` (see the module comment). */
export async function projectKeyFor(projectPath: string, now = Date.now()): Promise<string> {
  const hit = cache.get(projectPath);
  if (hit && now - hit.at < TTL_MS) return hit.key;
  let resolved = projectPath;
  try {
    resolved = await realpath(projectPath);
  } catch {
    // Gone (or unreadable): its literal spelling is all there is.
  }
  const key = projectKeyFromResolved(resolved, CASE_INSENSITIVE);
  cache.set(projectPath, { key, at: now });
  if (cache.size > 2000) cache.clear(); // bounded; rebuilt on the next request
  return key;
}

/** Attach `projectKey` to each entry (one lookup per distinct project). */
export async function withProjectKeys<E extends { project: string }>(entries: E[]): Promise<(E & { projectKey?: string })[]> {
  const projects = [...new Set(entries.map(e => e.project).filter(Boolean))];
  const keys = new Map(await Promise.all(projects.map(async p => [p, await projectKeyFor(p)] as const)));
  return entries.map(e => (e.project ? { ...e, projectKey: keys.get(e.project) } : e));
}
