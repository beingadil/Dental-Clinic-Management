// @vitest-environment jsdom
/**
 * D-03 · The Revenue & Collections split bar must be a part-to-whole.
 *
 * Overdue is a SUBSET of outstanding (an invoice past its due date is still
 * owed). Drawing Collected + Outstanding + Overdue as three adjacent segments
 * counted the late money twice, so the widths summed to 200-300% and every
 * segment was silently squeezed. The selector is tested directly because the
 * bug is arithmetic, not markup.
 */
import { describe, it, expect } from 'vitest';
import { computeCollectionSplit, type RevenueSummary } from '../../src/components/dashboard/dashboardMetrics';

const revenue = (over: Partial<RevenueSummary> = {}): RevenueSummary => ({
  from: '2026-12-01',
  to: '2026-12-31',
  billed: 0,
  collected: 0,
  outstanding: 0,
  overdue: 0,
  collectedPct: null,
  outstandingPct: null,
  overduePct: null,
  series: [],
  momPct: null,
  ...over,
});

describe('computeCollectionSplit', () => {
  it('counts overdue inside outstanding instead of adding it on top', () => {
    const split = computeCollectionSplit(
      revenue({ billed: 10000, collected: 10000, outstanding: 10000, overdue: 4000 }),
    );
    // The non-overdue balance is what is left after removing the late part.
    expect(split.open).toBe(6000);
    expect(split.overdue).toBe(4000);
    // The whole is the disjoint parts, never collected + outstanding + overdue.
    expect(split.total).toBe(20000);
  });

  it('returns shares that are clamped and sum to one', () => {
    const split = computeCollectionSplit(
      revenue({ billed: 10000, collected: 10000, outstanding: 10000, overdue: 4000 }),
    );
    expect(split.collectedShare).toBeCloseTo(0.5, 5);
    expect(split.openShare).toBeCloseTo(0.3, 5);
    expect(split.overdueShare).toBeCloseTo(0.2, 5);
    expect(split.collectedShare + split.openShare + split.overdueShare).toBeCloseTo(1, 5);
  });

  it('reports an empty split as zeros rather than dividing by zero', () => {
    const split = computeCollectionSplit(revenue());
    expect(split.total).toBe(0);
    expect(split.collectedShare).toBe(0);
    expect(split.openShare).toBe(0);
    expect(split.overdueShare).toBe(0);
  });
});
