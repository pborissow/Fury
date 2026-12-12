/**
 * Session list: a send moves its session to the top at once, and a history
 * refresh that raced the send (older server timestamp) doesn't undo it.
 */
import { describe, it, expect } from 'vitest';
import { applyPromotions, moveToTop, PROMOTION_TTL_MS } from '../../lib/historyOrder';
import type { HistoryEntry } from '../../lib/types';

const e = (sessionId: string, timestamp: number, label?: string): HistoryEntry => ({
  sessionId, timestamp, display: sessionId, project: '/p', ...(label ? { metadata: { label } } : {}),
});
const ids = (l: HistoryEntry[]) => l.map(x => x.sessionId);

describe('moveToTop', () => {
  const list = [e('a', 300), e('b', 200, 'kept'), e('c', 100)];

  it('moves an existing session up, keeping its fields', () => {
    const out = moveToTop(list, 'b', 1000);
    expect(ids(out)).toEqual(['b', 'a', 'c']);
    expect(out[0]).toMatchObject({ timestamp: 1000, metadata: { label: 'kept' } });
  });

  it('adds a new session from the fallback', () => {
    expect(ids(moveToTop(list, 'n', 1000, e('n', 1000)))).toEqual(['n', 'a', 'b', 'c']);
  });

  it('is a no-op for the session already on top', () => {
    expect(moveToTop(list, 'a', 200)).toBe(list);
  });
});

describe('applyPromotions', () => {
  it('re-applies a move the server response predates', () => {
    const promoted = new Map([['c', 1000]]);
    const out = applyPromotions([e('a', 300), e('b', 200), e('c', 100)], promoted, 1500);
    expect(ids(out)).toEqual(['c', 'a', 'b']);
    expect(promoted.has('c')).toBe(true);
  });

  it('drops the promotion once the server has caught up', () => {
    const promoted = new Map([['c', 1000]]);
    const server = [e('c', 1001), e('a', 300), e('b', 200)];
    expect(applyPromotions(server, promoted, 1500)).toBe(server);
    expect(promoted.size).toBe(0);
  });

  it('expires after the TTL', () => {
    const promoted = new Map([['c', 1000]]);
    const server = [e('a', 300), e('c', 100)];
    expect(applyPromotions(server, promoted, 1000 + PROMOTION_TTL_MS + 1)).toBe(server);
    expect(promoted.size).toBe(0);
  });

  it('puts the most recent send on top', () => {
    const promoted = new Map([['b', 2000], ['c', 1000]]);
    expect(ids(applyPromotions([e('a', 300), e('b', 200), e('c', 100)], promoted, 2500))).toEqual(['b', 'c', 'a']);
  });
});
