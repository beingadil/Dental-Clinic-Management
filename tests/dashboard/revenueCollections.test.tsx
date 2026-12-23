// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import { RevenueCollections } from '../../src/components/dashboard/dashboard-panels';
import type { RevenueSummary } from '../../src/components/dashboard/dashboardMetrics';

/**
 * Billing and collection are independent: a month can collect money against
 * old invoices while issuing no new ones. The panel must not hide the cash
 * just because nothing was billed.
 */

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

afterEach(cleanup);

describe('RevenueCollections', () => {
  it('shows collections when nothing was billed in the period', () => {
    render(
      <RevenueCollections
        revenue={revenue({ billed: 0, collected: 5000, series: [{ label: 'Dec 1', value: 5000 }] })}
        onInvoices={vi.fn()}
      />,
    );
    expect(screen.queryByText(/nothing billed/i)).toBeNull();
    expect(screen.getByText(/PKR 5,000/)).toBeTruthy();
  });

  it('shows the empty state only when there is no activity at all', () => {
    render(<RevenueCollections revenue={revenue()} onInvoices={vi.fn()} />);
    expect(screen.getByText(/nothing billed/i)).toBeTruthy();
  });

  it('draws the split bar as disjoint parts that never exceed the whole', () => {
    const { container } = render(
      <RevenueCollections
        revenue={revenue({
          billed: 10000,
          collected: 10000,
          outstanding: 10000,
          overdue: 4000,
          series: [{ label: 'Dec 1', value: 10000 }],
        })}
        onInvoices={vi.fn()}
      />,
    );
    const panel = container.querySelector('[data-purpose="revenue-collections"]')!;
    const widths = Array.from(panel.querySelectorAll('.dk-split-seg')).map((el) =>
      parseFloat((el as HTMLElement).style.width),
    );
    // Overdue is 40% of outstanding, so the three segments are 50 / 30 / 20 -
    // the old bar drew 100 / 100 / 40 and let CSS squeeze the overflow.
    expect(widths).toEqual([50, 30, 20]);
    expect(widths.reduce((s, w) => s + w, 0)).toBeLessThanOrEqual(100);
  });

  it('prints the collections delta with collections, not under the billed figure', () => {
    render(
      <RevenueCollections
        revenue={revenue({ billed: 10000, collected: 4000, momPct: -25, series: [{ label: 'Dec 1', value: 4000 }] })}
        onInvoices={vi.fn()}
      />,
    );
    // The delta describes collections, so it lives on the Collected row.
    const collectedRow = screen.getByText('Collected').closest('div')!;
    expect(within(collectedRow).getByText(/25%/)).toBeTruthy();
    // And nowhere else - in particular not beside the billed figure.
    expect(screen.getAllByText(/vs previous/i)).toHaveLength(1);
    const billedFigure = screen.getByText(/PKR 10,000/);
    expect(billedFigure.nextElementSibling?.textContent || '').not.toMatch(/vs previous/i);
  });
});
