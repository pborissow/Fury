/**
 * Session list toolbar: filtering, grouping and the small formatting helpers
 * behind the Cards / Compact / By project views
 * (docs/ticket-session-list-toolbar.md). Pure, unit-tested.
 */
import type { HistoryEntry } from './types';

export type SessionListView = 'cards' | 'compact' | 'grouped';
export const SESSION_LIST_VIEWS: readonly SessionListView[] = ['cards', 'compact', 'grouped'];

// ---- Filtering (§2) ----

/** The label a session displays: its custom label, else its first prompt, whitespace collapsed. */
export function displayLabel(entry: Pick<HistoryEntry, 'display' | 'metadata'>): string {
  const label = typeof entry.metadata?.label === 'string' && entry.metadata.label ? entry.metadata.label : entry.display;
  return (label ?? '').replace(/\s+/g, ' ').trim();
}

/** The query as matched: trimmed, lower-cased ('' = no filter). */
export function normalizeQuery(q: string): string {
  return q.trim().toLowerCase();
}

/** Case-insensitive substring match on the displayed label. An empty query matches everything. */
export function matchesQuery(entry: Pick<HistoryEntry, 'display' | 'metadata'>, q: string): boolean {
  const needle = normalizeQuery(q);
  return !needle || displayLabel(entry).toLowerCase().includes(needle);
}

/**
 * The [start, end) ranges of `text` that match `q` (case-insensitive,
 * non-overlapping, left to right). Plain substring search: regex
 * metacharacters in the query are literal.
 */
export function highlightRanges(text: string, q: string): [number, number][] {
  const needle = normalizeQuery(q);
  if (!needle) return [];
  const hay = text.toLowerCase();
  const out: [number, number][] = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
    out.push([i, i + needle.length]);
  }
  return out;
}

// ---- Grouping by project (§3.3) ----

const DRIVE_RE = /^([a-zA-Z]):/;

/**
 * A project path as a group key: separators unified to '/', trailing separator
 * dropped, and lower-cased for Windows paths (a drive letter or backslashes),
 * whose file system is case-insensitive.
 */
export function normalizeProjectKey(path: string): string {
  const windows = DRIVE_RE.test(path) || path.includes('\\');
  let p = path.replace(/[\\/]+/g, '/');
  if (p.length > 1 && p.endsWith('/') && !/^[a-zA-Z]:\/$/.test(p)) p = p.slice(0, -1);
  return windows ? p.toLowerCase() : p;
}

/**
 * A project's identity key from its RESOLVED path (links followed, see
 * lib/projectIdentity.ts): separators unified, trailing separator dropped, and
 * case-folded when the server's file system is case-insensitive (Windows,
 * macOS) — decided by the server's platform, not by the path's shape.
 */
export function projectKeyFromResolved(resolvedPath: string, caseInsensitive: boolean): string {
  let p = resolvedPath.replace(/[\\/]+/g, '/');
  if (p.length > 1 && p.endsWith('/') && !/^[a-zA-Z]:\/$/.test(p)) p = p.slice(0, -1);
  return caseInsensitive ? p.toLowerCase() : p;
}

/**
 * The key a session groups under: the server's `projectKey` (the resolved
 * path, so a junction / symlink and its target are ONE project), else the
 * normalized literal path (an older server, or an optimistic entry).
 */
export function entryProjectKey(entry: Pick<HistoryEntry, 'project' | 'projectKey'>): string {
  return entry.projectKey || normalizeProjectKey(entry.project || '');
}

function segmentsOf(path: string): string[] {
  return path.replace(/[\\/]+/g, '/').split('/').filter(Boolean);
}

function driveOf(path: string): string | null {
  const m = DRIVE_RE.exec(path);
  return m ? `${m[1].toUpperCase()}:` : null;
}

export interface SessionGroup<E extends HistoryEntry = HistoryEntry> {
  /** Normalized project path (normalizeProjectKey). */
  key: string;
  /** The project path as first seen (names the group). */
  path: string;
  /** Every spelling of the project's path in the group — more than one when
   *  it's reached through a link (for the tooltip). */
  paths: string[];
  /** Last path segment. */
  name: string;
  /** Disambiguation when another group has the same name: a drive ("C:") or
   *  parent folder(s) ("AB"); null when the name is unique. */
  hint: string | null;
  items: E[];
  /** Newest session timestamp in the group. */
  latestTs: number;
  /** Any session in the group is live. */
  live: boolean;
}

/**
 * For each of `paths` (all with the same folder name), the shortest hint that
 * tells it apart from the others: its drive letter when no other path shares
 * that drive, else its fewest parent folders that no other path ends with.
 */
function disambiguate(paths: string[]): (string | null)[] {
  const drives = paths.map(driveOf);
  const parents = paths.map(p => segmentsOf(p).slice(0, -1).map(s => s.toLowerCase())); // root first
  const display = paths.map(p => segmentsOf(p).slice(0, -1));
  return paths.map((path, i) => {
    const d = drives[i];
    if (d && drives.every((o, j) => j === i || o !== d)) return d;
    for (let depth = 1; depth <= parents[i].length; depth++) {
      const mine = parents[i].slice(-depth).join('/');
      if (parents.every((o, j) => j === i || o.slice(-depth).join('/') !== mine)) {
        return display[i].slice(-depth).join('/');
      }
    }
    return path; // nothing shorter tells it apart: the full path
  });
}

/**
 * Group sessions by normalized project path, in order of first appearance (the
 * list is newest-first, so groups come out by most recent activity and their
 * sessions newest-first).
 */
export function groupByProject<E extends HistoryEntry>(entries: E[], liveSessionIds?: ReadonlySet<string>): SessionGroup<E>[] {
  const byKey = new Map<string, SessionGroup<E>>();
  for (const e of entries) {
    const key = entryProjectKey(e);
    let g = byKey.get(key);
    if (!g) {
      const segs = segmentsOf(e.project || '');
      g = { key, path: e.project || '', paths: [], name: segs[segs.length - 1] ?? (e.project || '(no project)'), hint: null, items: [], latestTs: 0, live: false };
      byKey.set(key, g);
    }
    if (e.project && !g.paths.some(p => normalizeProjectKey(p) === normalizeProjectKey(e.project))) g.paths.push(e.project);
    g.items.push(e);
    g.latestTs = Math.max(g.latestTs, e.timestamp);
    if (e.sessionId && liveSessionIds?.has(e.sessionId)) g.live = true;
  }
  const groups = [...byKey.values()];
  const byName = new Map<string, SessionGroup<E>[]>();
  for (const g of groups) {
    const n = g.name.toLowerCase();
    byName.set(n, [...(byName.get(n) ?? []), g]);
  }
  for (const same of byName.values()) {
    if (same.length < 2) continue;
    const hints = disambiguate(same.map(g => g.path));
    same.forEach((g, i) => { g.hint = hints[i]; });
  }
  return groups;
}

/** The project tag a compact row shows: the group name, plus its hint when needed. */
export function projectTags(entries: HistoryEntry[]): Map<string, { name: string; hint: string | null }> {
  const out = new Map<string, { name: string; hint: string | null }>();
  for (const g of groupByProject(entries)) out.set(g.key, { name: g.name, hint: g.hint });
  return out;
}

// ---- Collapse (§3.3) ----

/**
 * A group's default state: collapsed — except the group holding the session
 * on screen, so the open (or just-sent) session stays visible. The user's own
 * toggles override this (persisted per group).
 */
export function defaultCollapsed(group: Pick<SessionGroup, 'items'>, ctx: { viewingId: string | null }): boolean {
  return !(ctx.viewingId && group.items.some(e => e.sessionId === ctx.viewingId));
}

/** Drop overrides for projects no longer in the list (only meaningful over the FULL list). */
export function pruneCollapsed(overrides: Record<string, boolean>, entries: HistoryEntry[]): Record<string, boolean> {
  const keys = new Set(entries.map(entryProjectKey));
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(overrides)) if (keys.has(k)) out[k] = v;
  return out;
}

// ---- Age (§3.2) ----

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Compact relative age: `now`, `20m`, `5h`, `2d`, `2mo`, `1y`. */
export function formatAge(ts: number, now: number): string {
  const d = Math.max(0, now - ts);
  if (d < MIN) return 'now';
  if (d < HOUR) return `${Math.floor(d / MIN)}m`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h`;
  if (d < 30 * DAY) return `${Math.floor(d / DAY)}d`;
  if (d < 365 * DAY) return `${Math.floor(d / (30 * DAY))}mo`;
  return `${Math.floor(d / (365 * DAY))}y`;
}
