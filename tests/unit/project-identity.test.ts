/**
 * Project identity for grouping (docs/ticket-session-list-toolbar.md §3.3):
 * a link and its target are ONE project. Uses a real link in a temp dir —
 * `symlinkSync(target, link, 'junction')` makes a junction on Windows (no admin
 * rights needed) and a directory symlink on Linux/macOS, so this one test
 * covers both families.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { projectKeyFor, withProjectKeys } from '../../lib/projectIdentity';
import { entryProjectKey, groupByProject, projectKeyFromResolved } from '../../lib/sessionListView';
import type { HistoryEntry } from '../../lib/types';

const ROOT = mkdtempSync(join(tmpdir(), 'fury-project-identity-'));
const TARGET = join(ROOT, 'real', 'Akula');
const LINK_PARENT = join(ROOT, 'linked');
mkdirSync(TARGET, { recursive: true });
symlinkSync(join(ROOT, 'real'), LINK_PARENT, 'junction');
const VIA_LINK = join(LINK_PARENT, 'Akula');

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe('projectKeyFor (real file system)', () => {
  it('gives a path reached through a link the same key as its target', async () => {
    expect(await projectKeyFor(VIA_LINK)).toBe(await projectKeyFor(TARGET));
  });

  it('keys a trailing separator like the path without it', async () => {
    expect(await projectKeyFor(TARGET + sep)).toBe(await projectKeyFor(TARGET));
  });

  it('falls back to the literal path when it no longer exists', async () => {
    const gone = join(ROOT, 'deleted', 'Project');
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
    expect(await projectKeyFor(gone)).toBe(projectKeyFromResolved(gone, caseInsensitive));
  });

  it('attaches keys so the list groups the two spellings as one project', async () => {
    const entries: HistoryEntry[] = [
      { sessionId: 'a', project: VIA_LINK, timestamp: 2, display: 'via link' },
      { sessionId: 'b', project: TARGET, timestamp: 1, display: 'via target' },
    ];
    const groups = groupByProject(await withProjectKeys(entries));
    expect(groups).toHaveLength(1);
    expect(groups[0].items.map(e => e.sessionId)).toEqual(['a', 'b']);
    expect(groups[0].hint).toBeNull();
    expect(groups[0].paths).toEqual([VIA_LINK, TARGET]);
  });
});

describe('project keys (pure)', () => {
  it('normalizes resolved paths, folding case only when asked', () => {
    expect(projectKeyFromResolved('U:\\Dev\\Fury\\', true)).toBe('u:/dev/fury');
    expect(projectKeyFromResolved('/Users/Me/Fury/', true)).toBe('/users/me/fury'); // macOS
    expect(projectKeyFromResolved('/home/Me/Fury/', false)).toBe('/home/Me/Fury'); // Linux
  });

  it('prefers the server key, else the normalized literal path', () => {
    expect(entryProjectKey({ project: 'C:\\X', projectKey: 'u:/x' })).toBe('u:/x');
    expect(entryProjectKey({ project: 'C:\\X\\' })).toBe('c:/x');
  });
});
