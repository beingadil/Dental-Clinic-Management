/**
 * S3 batch on the dashboard metrics: D-11 (overdue lateness qualifier).
 *
 * The qualifier is the only place the Needs Attention row says HOW late the
 * worst overdue case is; a sign error in the day difference silently turned it
 * into "never rendered".
 */
import { describe, it, expect } from 'vitest';
import {
  computeAttention,
  type MetricsInput,
} from '../../src/components/dashboard/dashboardMetrics';
import type { DentalCase } from '../../src/types';

const TODAY = '2026-10-03';

const makeCase = (over: Partial<DentalCase> = {}): DentalCase =>
  ({
    id: 'c1',
    case_number: 'DS-0001',
    lab_id: 'lab-1',
    lab_name: 'ABC Dental',
    case_type_id: 'ct-1',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr. Khan',
    selected_teeth: [11],
    delivery_date: TODAY,
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    status: 'received',
    created_at: `${TODAY} 09:00`,
    updated_at: `${TODAY} 09:00`,
    history: [],
    ...over,
  }) as DentalCase;

const base = (over: Partial<MetricsInput> = {}): MetricsInput => ({
  cases: [],
  invoices: [],
  payments: [],
  labs: [],
  todayStr: TODAY,
  ...over,
});

describe('D-11 · overdue lateness qualifier', () => {
  it('renders how many days late the worst overdue case is', () => {
    const rows = computeAttention(
      base({
        cases: [
          // Promised 28 Sep, today is 3 Oct → five days late.
          makeCase({ id: 'c1', case_number: 'DS-0001', status: 'in_progress', delivery_date: '2026-09-28' }),
          // Less late: the worst one must win.
          makeCase({ id: 'c2', case_number: 'DS-0002', status: 'in_progress', delivery_date: '2026-10-01' }),
        ],
      }),
    );
    const overdue = rows.find((r) => r.key === 'overdue')!;
    expect(overdue.count).toBe(2);
    expect(overdue.qualifier).toBe('5 days late');
  });

  it('uses the singular for a one-day slip', () => {
    const rows = computeAttention(
      base({ cases: [makeCase({ status: 'in_progress', delivery_date: '2026-10-02' })] }),
    );
    expect(rows.find((r) => r.key === 'overdue')!.qualifier).toBe('1 day late');
  });

  it('has no qualifier when nothing is overdue', () => {
    const rows = computeAttention(
      base({ cases: [makeCase({ status: 'in_progress', delivery_date: '2026-10-09' })] }),
    );
    expect(rows.find((r) => r.key === 'overdue')!.qualifier).toBeNull();
  });
});
