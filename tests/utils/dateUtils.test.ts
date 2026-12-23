import { describe, it, expect } from 'vitest';
import { daysDiff, formatDate } from '../../src/utils/dateUtils';

/**
 * ADV-17: the date helpers guessed at anything that was not ISO.
 *
 * `formatDate` split on '-' before parsing, so a day-first `07-12-2026`
 * was read as year 7, month 12, day 2026 - normalized by Date into a 1913
 * day - and an impossible `2026-02-31` silently rolled over to 3 March.
 * `daysDiff` fed the raw text
 * to `new Date`, which reads `07-12-2026` as month-first July 12, and
 * returned NaN for anything it could not read - which every `> 0` / `< 0`
 * comparison then treats as "not late". A wrong day is worse than no day:
 * it looks authoritative.
 */
describe('formatDate', () => {
  it('formats an ISO day and a local stamp on that day', () => {
    expect(formatDate('2026-12-07')).toBe('Dec 7, 2026');
    expect(formatDate('2026-12-07 14:30')).toBe('Dec 7, 2026');
  });

  it('returns an ambiguous day-first date unchanged instead of inventing a year', () => {
    expect(formatDate('07-12-2026')).toBe('07-12-2026');
  });

  it('returns an impossible ISO day unchanged instead of rolling it over', () => {
    expect(formatDate('2026-02-31')).toBe('2026-02-31');
    expect(formatDate('2026-13-01')).toBe('2026-13-01');
  });

  it('still reads a year-first legacy date', () => {
    expect(formatDate('2026/10/05')).toBe('Oct 5, 2026');
  });

  it('returns N/A for empty input', () => {
    expect(formatDate('')).toBe('N/A');
    expect(formatDate(undefined)).toBe('N/A');
  });
});

describe('daysDiff', () => {
  it('counts whole calendar days', () => {
    expect(daysDiff('2026-12-10', '2026-12-07')).toBe(3);
    expect(daysDiff('2026-12-07', '2026-12-10')).toBe(-3);
  });

  it('ignores the time of day', () => {
    expect(daysDiff('2026-12-07 23:00', '2026-12-07 01:00')).toBe(0);
  });

  it('returns NaN for a date it cannot read, never a plausible number', () => {
    expect(Number.isNaN(daysDiff('07-12-2026', '2026-12-07'))).toBe(true);
    expect(Number.isNaN(daysDiff('not a date', '2026-12-07'))).toBe(true);
    expect(Number.isNaN(daysDiff('2026-02-31', '2026-02-01'))).toBe(true);
  });

  it('reads a year-first legacy date', () => {
    expect(daysDiff('2026/10/05', '2026/10/01')).toBe(4);
  });
});
