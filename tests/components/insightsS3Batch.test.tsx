// @vitest-environment jsdom
/**
 * S3 batch on the Insight board: D-16 (day heat zero state), I-09 (invoiced
 * average denominator), I-10 (clearing the date range).
 */
import { describe, it, expect, afterEach, vi, beforeAll } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { DayHeatStrip } from '../../src/components/insights/widgets/DayHeatStrip';
import { InvoicedMetric } from '../../src/components/insights/widgets/KpiCards';
import { InsightsView } from '../../src/components/insights/InsightsView';
import type { DayHeat, KpiMetrics } from '../../src/services/insightsDomain';

/* Recharts' ResponsiveContainer observes its box; jsdom has no ResizeObserver. */
beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

vi.mock('../../src/context/AppContext', () => {
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const value = {
      cases: [
        {
          id: 'c1', case_number: 'DS-0001', lab_id: 'l1', lab_name: 'Cedar', case_type_id: 'ct1',
          case_type_name: 'Crown', doctor_name: 'Dr A', selected_teeth: [], delivery_date: day,
          priority: 'normal', price: 1000, discount: 0, final_price: 1000, status: 'received',
          created_at: day, updated_at: day, history: [],
        },
      ],
      invoices: [
        {
          id: 'i1', invoice_number: 'INV-0001', case_id: 'c1', case_number: 'DS-0001', lab_id: 'l1',
          lab_name: 'Cedar', case_type_name: 'Crown', doctor_name: 'Dr A', amount: 1000, discount: 0,
          final_amount: 1000, amount_paid: 0, payment_status: 'unpaid', due_date: day,
          created_at: day, payments: [],
        },
      ],
      allPayments: [],
      labs: [{ id: 'l1', name: 'Cedar' }],
      caseTypes: [{ id: 'ct1', name: 'Crown' }],
  };
  return {
    useAppData: () => value,
    useAppCases: () => value,
    useAppBilling: () => value,
    useAppLabs: () => value,
    useAppNotifications: () => value,
    useAppAudit: () => value,
    useAppCascade: () => value,
    useAppSettings: () => value,
  };
});

afterEach(cleanup);

const LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const heat = (counts: number[]): DayHeat => ({
  days: LABELS.map((label, dow) => ({ dow, label, count: counts[dow] ?? 0 })),
  total: counts.reduce((s, n) => s + n, 0),
});

const bars = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('.insight-day-bar')) as HTMLElement[];

describe('D-16 · day heat zero state', () => {
  it('marks no peak, draws no bars and says so when the period is empty', () => {
    const { container } = render(<DayHeatStrip heat={heat([0, 0, 0, 0, 0, 0, 0])} />);

    // Sunday is not a "peak" when nothing was received.
    expect(container.querySelector('.insight-day-bar--peak')).toBeNull();
    expect(screen.queryByText(/Peak/)).toBeNull();
    // A zero day gets a zero bar, not a visible stub.
    for (const bar of bars(container)) {
      expect(parseFloat(bar.style.height || '0')).toBe(0);
    }
    expect(screen.getByText(/no cases received/i)).toBeTruthy();
  });

  it('still marks the real peak and scales the bars against it', () => {
    const { container } = render(<DayHeatStrip heat={heat([0, 3, 1, 0, 0, 0, 0])} />);
    const [sun, mon, tue] = bars(container);

    expect(container.querySelector('.insight-day-bar--peak')).toBe(mon);
    expect(parseFloat(sun.style.height)).toBe(0);
    expect(parseFloat(mon.style.height)).toBe(84);
    expect(parseFloat(tue.style.height)).toBe(28);
    expect(screen.queryByText(/no cases received/i)).toBeNull();
  });
});

const kpi = (over: Partial<KpiMetrics>): KpiMetrics => ({
  invoiced: 0,
  collected: 0,
  outstanding: 0,
  cases: 0,
  invoicedPrev: 0,
  collectedPrev: 0,
  outstandingPrev: 0,
  casesPrev: 0,
  invoiceCount: 0,
  ...over,
});

describe('I-09 · invoiced average', () => {
  it('divides by the invoices in the period, not by cases received', () => {
    // One invoice for 10,000 while ten cases were received: the invoice
    // average is 10,000. Dividing by cases invented 1,000 per case.
    render(
      <InvoicedMetric
        metrics={kpi({ invoiced: 10000, cases: 10, invoiceCount: 1 })}
        collectionRate={50}
        compare={false}
      />,
    );
    expect(screen.getByText(/avg invoice PKR 10,000/)).toBeTruthy();
  });

  it('shows no average when there is no invoice to average', () => {
    render(
      <InvoicedMetric metrics={kpi({ invoiced: 0, cases: 3, invoiceCount: 0 })} collectionRate={0} compare={false} />,
    );
    expect(screen.queryByText(/avg/)).toBeNull();
  });
});

describe('I-10 · clearing the date range', () => {
  it('returns the board to All time instead of keeping the old window', () => {
    render(<InsightsView />);
    const eyebrow = () => screen.getByText(/^Insight ·/).textContent ?? '';

    // The board opens on this month.
    expect(eyebrow()).not.toContain('All time');

    fireEvent.click(screen.getByRole('button', { name: /clear date range/i }));

    // DatePickerRange emits ('','') for Clear and for the All Time preset;
    // the handler kept the previous values with `f || fromDate`.
    expect(eyebrow()).toContain('All time');
  });
});
