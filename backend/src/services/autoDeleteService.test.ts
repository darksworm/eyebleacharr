import { describe, it, expect } from 'vitest';
import { selectExpired, normalizeAutoDeleteConfig, AutoDeleteCandidate } from './autoDeleteService';

describe('normalizeAutoDeleteConfig', () => {
  const disabled = { enabled: false, afterDays: 30 };

  it('is disabled when nothing has been configured', () => {
    expect(normalizeAutoDeleteConfig(null)).toEqual(disabled);
  });

  it('keeps a valid configuration', () => {
    expect(normalizeAutoDeleteConfig({ enabled: true, afterDays: 7 })).toEqual({
      enabled: true,
      afterDays: 7,
    });
  });

  // A malformed retention window must never be read as "delete everything now"
  it.each([
    ['zero days', { enabled: true, afterDays: 0 }],
    ['negative days', { enabled: true, afterDays: -5 }],
    ['a non-numeric window', { enabled: true, afterDays: 'soon' }],
    ['a missing window', { enabled: true }],
    ['a fractional window', { enabled: true, afterDays: 1.5 }],
  ])('refuses to enable auto-delete with %s', (_label, raw) => {
    expect(normalizeAutoDeleteConfig(raw)).toEqual(disabled);
  });
});

describe('selectExpired', () => {
  const now = new Date('2026-08-31T12:00:00.000Z');

  const candidate = (overrides: Partial<AutoDeleteCandidate> = {}): AutoDeleteCandidate => ({
    id: 1,
    lastWatchedAt: '2026-01-01T12:00:00.000Z',
    isProtected: false,
    ...overrides,
  });

  it('selects nothing when nothing is tracked', () => {
    expect(selectExpired([], 30, now)).toEqual([]);
  });

  it('selects media watched longer ago than the retention window', () => {
    // Watched 2026-07-01, 61 days before now, well past a 30 day window
    const watched = candidate({ id: 7, lastWatchedAt: '2026-07-01T12:00:00.000Z' });

    expect(selectExpired([watched], 30, now)).toEqual([7]);
  });

  it('never selects protected media, however long ago it was watched', () => {
    const ancient = candidate({
      id: 7,
      lastWatchedAt: '2020-01-01T12:00:00.000Z',
      isProtected: true,
    });

    expect(selectExpired([ancient], 30, now)).toEqual([]);
  });

  it('selects media watched exactly the retention window ago', () => {
    // Exactly 30 days before now
    const exact = candidate({ id: 7, lastWatchedAt: '2026-08-01T12:00:00.000Z' });

    expect(selectExpired([exact], 30, now)).toEqual([7]);
  });

  it('keeps media still inside the retention window', () => {
    // 29 days before now, one day short
    const recent = candidate({ id: 7, lastWatchedAt: '2026-08-02T12:00:00.000Z' });

    expect(selectExpired([recent], 30, now)).toEqual([]);
  });

  it('keeps media with no watch date, since its age is unknown', () => {
    const undated = candidate({ id: 7, lastWatchedAt: null });

    expect(selectExpired([undated], 30, now)).toEqual([]);
  });

  it('selects only the expired members of a mixed set', () => {
    const items = [
      candidate({ id: 1, lastWatchedAt: '2026-01-01T12:00:00.000Z' }),
      candidate({ id: 2, lastWatchedAt: '2026-08-30T12:00:00.000Z' }),
      candidate({ id: 3, lastWatchedAt: '2020-01-01T12:00:00.000Z', isProtected: true }),
      candidate({ id: 4, lastWatchedAt: null }),
      candidate({ id: 5, lastWatchedAt: '2026-02-01T12:00:00.000Z' }),
    ];

    expect(selectExpired(items, 30, now)).toEqual([1, 5]);
  });
});
