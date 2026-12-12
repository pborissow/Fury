/**
 * Session list toolbar, the pure half (docs/ticket-session-list-toolbar.md §8):
 * label matching and highlighting, project grouping and its name
 * disambiguation, default collapse, age formatting.
 */
import { describe, it, expect } from 'vitest';
import {
  defaultCollapsed, displayLabel, formatAge, groupByProject, highlightRanges, matchesQuery,
  normalizeProjectKey, pruneCollapsed,
} from '../../lib/sessionListView';
import type { HistoryEntry } from '../../lib/types';

let n = 0;
const e = (project: string, timestamp: number, display = `s${n}`, label?: string): HistoryEntry => ({
  sessionId: `id-${n++}`, project, timestamp, display, ...(label ? { metadata: { label } } : {}),
});

describe('labels and matching', () => {
  it('uses the label, else the first prompt, with whitespace collapsed', () => {
    expect(displayLabel(e('/p', 0, 'first\n\n  prompt  here'))).toBe('first prompt here');
    expect(displayLabel(e('/p', 0, 'prompt', 'Fury  Scroll\tPlan'))).toBe('Fury Scroll Plan');
  });

  it('matches case-insensitively on the displayed label only', () => {
    const labelled = e('/p', 0, 'the fury prompt', 'Pool Exhaustion');
    expect(matchesQuery(labelled, 'fury')).toBe(false); // the prompt isn't what's shown
    expect(matchesQuery(labelled, '  POOL ')).toBe(true);
    expect(matchesQuery(e('/p', 0, 'line one\nline two'), 'one line')).toBe(true); // collapsed whitespace
    expect(matchesQuery(labelled, '')).toBe(true);
  });

  it('finds every highlight range, treating regex metacharacters literally', () => {
    expect(highlightRanges('Fury fury FURY', 'fury')).toEqual([[0, 4], [5, 9], [10, 14]]);
    expect(highlightRanges('a.b(c)*a.b', 'a.b')).toEqual([[0, 3], [7, 10]]);
    expect(highlightRanges('price $5 [x]', '$5 [')).toEqual([[6, 10]]);
    expect(highlightRanges('aaaa', 'aa')).toEqual([[0, 2], [2, 4]]);
    expect(highlightRanges('anything', '  ')).toEqual([]);
  });
});

describe('grouping', () => {
  it('normalizes paths: separators, trailing separator, Windows case', () => {
    expect(normalizeProjectKey('C:\\Users\\Me\\Fury\\')).toBe('c:/users/me/fury');
    expect(normalizeProjectKey('c:/users/me/fury')).toBe('c:/users/me/fury');
    expect(normalizeProjectKey('/home/Me/Fury/')).toBe('/home/Me/Fury'); // POSIX keeps case
    expect(normalizeProjectKey('/')).toBe('/');
  });

  it('groups the same project across path spellings, in order of first appearance', () => {
    const list = [
      e('U:\\dev\\Fury', 900), e('U:\\dev\\WebApp', 800), e('u:/dev/fury/', 700), e('U:\\dev\\WebApp', 600),
    ];
    const groups = groupByProject(list, new Set([list[3].sessionId!]));
    expect(groups.map(g => [g.name, g.items.length, g.latestTs, g.live])).toEqual([
      ['Fury', 2, 900, false],
      ['WebApp', 2, 800, true],
    ]);
  });

  it('tells same-name folders apart by drive', () => {
    const groups = groupByProject([e('C:\\src\\javaxt-core-test', 2), e('U:\\src\\javaxt-core-test', 1)]);
    expect(groups.map(g => [g.name, g.hint])).toEqual([['javaxt-core-test', 'C:'], ['javaxt-core-test', 'U:']]);
  });

  it('tells same-name folders apart by the fewest parent folders', () => {
    const groups = groupByProject([
      e('C:\\work\\AB\\EMR', 3), e('C:\\work\\ANMPT\\EMR', 2), e('C:\\x\\AB\\EMR', 1), e('C:\\y\\Solo', 0),
    ]);
    expect(groups.map(g => [g.name, g.hint])).toEqual([
      ['EMR', 'work/AB'], ['EMR', 'ANMPT'], ['EMR', 'x/AB'], ['Solo', null],
    ]);
  });

  it('picks the hint per group: a unique drive, else parent folders', () => {
    const groups = groupByProject([e('C:\\a\\EMR', 2), e('/home/b/EMR', 1)]);
    expect(groups.map(g => g.hint)).toEqual(['C:', 'b']);
  });

  it('counts per group under a filter', () => {
    const list = [e('/p/Fury', 3, 'fury bugs'), e('/p/Fury', 2, 'other'), e('/p/Web', 1, 'Fury web')];
    const groups = groupByProject(list.filter(x => matchesQuery(x, 'fury')));
    expect(groups.map(g => [g.name, g.items.length])).toEqual([['Fury', 1], ['Web', 1]]);
  });
});

describe('collapse', () => {
  it('starts collapsed, except the group holding the open session', () => {
    const g = { items: [e('/p', Date.now()), e('/p', 0)] };
    expect(defaultCollapsed(g, { viewingId: null })).toBe(true);
    expect(defaultCollapsed(g, { viewingId: 'not-here' })).toBe(true);
    expect(defaultCollapsed(g, { viewingId: g.items[1].sessionId! })).toBe(false);
  });

  it('prunes overrides for projects no longer listed', () => {
    expect(pruneCollapsed({ 'c:/a': true, 'c:/gone': false }, [e('C:\\a', 0)])).toEqual({ 'c:/a': true });
  });
});

describe('formatAge', () => {
  const MIN = 60_000, H = 60 * MIN, D = 24 * H;
  it.each([
    [30_000, 'now'], [MIN, '1m'], [59 * MIN, '59m'], [H, '1h'], [23 * H, '23h'],
    [D, '1d'], [29 * D, '29d'], [30 * D, '1mo'], [364 * D, '12mo'], [365 * D, '1y'], [-5000, 'now'],
  ])('%i ms → %s', (ago, label) => {
    expect(formatAge(1e12 - ago, 1e12)).toBe(label);
  });
});
