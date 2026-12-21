import { describe, expect, it } from 'vitest';
import {
  buildCommission,
  buildMonthPeriods,
  buildPeriods,
  commissionPreview,
  periodKeyForDate,
  type CommissionPeriod,
} from '../../src/services/commission';
import type { ClinicAssignment, Person } from '../../src/services/persons';

/**
 * Commission maths is money, so it is tested as arithmetic rather than through
 * the UI: the tab renders whatever this returns, and a rounding or attribution
 * mistake here would silently overpay a partner.
 *
 * The two rules worth guarding:
 *   1. Commission follows CASH. Billed value is context, never the basis.
 *   2. A rupee is counted once. Advance credit is collected on deposit, so
 *      applying that credit to an invoice must not earn a second commission.
 */

const person = (over: Partial<Person> = {}): Person => ({
  id: 'per-1',
  name: 'Imran',
  contact: '0300',
  commissionRate: 5,
  rateScope: 'person',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  ...over,
});

const invoice = (over: Record<string, unknown> = {}) =>
  ({
    id: 'inv-1',
    invoice_number: 'INV-0001',
    lab_id: 'lab-1',
    lab_name: 'Alpha Clinic',
    final_amount: 100000,
    issue_date: '2026-10-02',
    created_at: '2026-10-02 09:00',
    ...over,
  }) as never;

const payment = (over: Record<string, unknown> = {}) =>
  ({
    id: 'pmt-1',
    lab_id: 'lab-1',
    lab_name: 'Alpha Clinic',
    amount: 40000,
    payment_date: '2026-10-03',
    payment_type: 'payment',
    ...over,
  }) as never;

const assignment = (personId: string | null, rateOverride: number | null = null): ClinicAssignment => ({
  personId,
  rateOverride,
});

const labs = [
  { id: 'lab-1', name: 'Alpha Clinic' },
  { id: 'lab-2', name: 'Beta Dental' },
] as never[];

const period: CommissionPeriod = {
  key: '2026-10',
  label: 'Oct 2026',
  start: '2026-09-06',
  end: '2026-10-05',
};

const run = (over: Partial<Parameters<typeof buildCommission>[0]> = {}) =>
  buildCommission({
    invoices: [],
    payments: [],
    refunds: [],
    labs,
    persons: [person()],
    assignments: { 'lab-1': assignment('per-1') } as Record<string, ClinicAssignment>,
    payouts: [],
    periods: [period],
    personFilter: 'all',
    ...over,
  })[0];

describe('buildPeriods', () => {
  it('ends the current period on this month\'s cutoff once the day has passed', () => {
    const periods = buildPeriods(5, 3, new Date(2026, 10, 28)); // 28 Nov 2026
    expect(periods.map((p) => p.label)).toEqual(['Oct 2026', 'Nov 2026', 'Dec 2026']);
    expect(periods[2]).toMatchObject({ start: '2026-11-06', end: '2026-12-05' });
  });

  it('stays on the previous period until the cutoff day arrives', () => {
    const periods = buildPeriods(5, 2, new Date(2026, 10, 2)); // 2 Nov, before the 5th
    expect(periods[1].end).toBe('2026-11-05');
    expect(periods[0].end).toBe('2026-10-05');
  });

  it('runs periods back to back with no gap and no overlap', () => {
    const periods = buildPeriods(28, 12, new Date(2026, 11, 31));
    for (let i = 1; i < periods.length; i++) {
      const previousEnd = new Date(`${periods[i - 1].end}T00:00:00`);
      previousEnd.setDate(previousEnd.getDate() + 1);
      const expected = `${previousEnd.getFullYear()}-${String(previousEnd.getMonth() + 1).padStart(2, '0')}-${String(
        previousEnd.getDate(),
      ).padStart(2, '0')}`;
      expect(periods[i].start).toBe(expected);
    }
  });

  it('clamps an out-of-range cutoff instead of producing a 31st of February', () => {
    const periods = buildPeriods(45, 6, new Date(2026, 1, 15));
    expect(periods.every((p) => Number(p.end.slice(8, 10)) === 28)).toBe(true);
    expect(buildPeriods(0, 1, new Date(2026, 1, 15))[0].end.endsWith('-01')).toBe(true);
  });
});

describe('buildMonthPeriods', () => {
  it('runs whole calendar months from the closings start through this month', () => {
    const periods = buildMonthPeriods('2026-09', new Date(2026, 10, 30));
    expect(periods.map((p) => p.key)).toEqual(['2026-09', '2026-10', '2026-11']);
    expect(periods[0]).toMatchObject({ start: '2026-09-01', end: '2026-09-30' });
    expect(periods[2]).toMatchObject({ start: '2026-11-01', end: '2026-11-30' });
  });

  it('never starts after the month being worked in', () => {
    const periods = buildMonthPeriods('2027-03', new Date(2026, 10, 30));
    expect(periods.map((p) => p.key)).toEqual(['2026-11']);
  });
});

describe('periodKeyForDate', () => {
  it('puts a date before the cutoff in the previous period', () => {
    expect(periodKeyForDate('2026-10-04', 5)).toBe('2026-09');
    expect(periodKeyForDate('2026-10-05', 5)).toBe('2026-10');
    expect(periodKeyForDate('2026-01-03', 5)).toBe('2025-12');
  });

  it('refuses a value that is not a date', () => {
    expect(periodKeyForDate('', 5)).toBeNull();
    expect(periodKeyForDate('nonsense', 5)).toBeNull();
  });
});

describe('buildCommission — what is paid on', () => {
  it('bills by issue date but pays commission on collected money only', () => {
    const block = run({ invoices: [invoice()], payments: [payment()] });
    const row = block.rows[0];
    expect(row.billed).toBe(100000);
    expect(row.collected).toBe(40000);
    expect(row.commission).toBe(2000); // 5% of 40,000 — never 5% of 100,000
  });

  it('counts an invoice with no payment as zero commission', () => {
    const block = run({ invoices: [invoice()] });
    expect(block.rows[0]).toMatchObject({ billed: 100000, collected: 0, commission: 0 });
    expect(block.totals.outstanding).toBe(0);
  });

  it('counts an advance deposit once, never its application', () => {
    const block = run({
      advances: [
        { id: 'adv-1', lab_id: 'lab-1', lab_name: 'Alpha Clinic', amount: 30000, payment_date: '2026-09-20', created_at: '2026-09-20' },
      ] as never[],
      payments: [
        payment({ id: 'app', amount: 30000, payment_date: '2026-10-01', payment_type: 'advance_allocation' }),
      ],
    });
    expect(block.rows[0].collected).toBe(30000);
  });

  it('counts a refund-typed receipt as money out and a credit note as no cash', () => {
    const block = run({
      payments: [
        payment({ id: 'a', amount: 10000 }),
        payment({ id: 'b', amount: 2000, payment_type: 'credit_note' }),
        payment({ id: 'c', amount: 1000, payment_type: 'refund' }),
      ],
    });
    expect(block.rows[0].collected).toBe(9000); // 10,000 - 1,000
  });

  it('does not bill a voided or draft invoice', () => {
    const block = run({
      invoices: [
        invoice({ id: 'v', status_v2: 'voided' }),
        invoice({ id: 'd', status_v2: 'draft' }),
        invoice({ id: 'o', status_v2: 'open', final_amount: 5000 }),
      ],
    });
    expect(block.rows[0]).toMatchObject({ cases: 1, billed: 5000 });
  });

  it('rounds once per partner-period, not per clinic', () => {
    const block = run({
      payments: [
        payment({ id: 'a', lab_id: 'lab-1', amount: 3333 }),
        payment({ id: 'b', lab_id: 'lab-2', amount: 3333 }),
      ],
      assignments: { 'lab-1': assignment('per-1'), 'lab-2': assignment('per-1') } as Record<string, ClinicAssignment>,
    });
    // 6,666 at 5% is 333.3 -> 333. Rounding each clinic first gave 334.
    expect(block.rows[0].commission).toBe(333);
  });

  it('uses the owner and rate in force at the period end, not today’s', () => {
    const block = run({
      payments: [payment({ amount: 10000 })],
      persons: [person(), person({ id: 'per-2', name: 'Sana', commissionRate: 10 })],
      assignments: { 'lab-1': assignment('per-1') } as Record<string, ClinicAssignment>,
      ownershipHistory: [
        { lab_id: 'lab-1', person_id: 'per-2', rate: 10, effective_from: '2026-09-01' },
        { lab_id: 'lab-1', person_id: 'per-1', rate: 5, effective_from: '2026-11-01' },
      ],
    });
    // The period ends 2026-10-05: Sana owns the clinic then, at 10%.
    const row = block.rows.find((r) => r.personId === 'per-2')!;
    expect(row.collected).toBe(10000);
    expect(row.commission).toBe(1000);
    expect(block.rows.some((r) => r.personId === 'per-1')).toBe(false);
  });

  it('subtracts refunds from collected money', () => {
    const block = run({
      payments: [payment({ amount: 40000 })],
      refunds: [
        { id: 'adj-1', lab_id: 'lab-1', lab_name: 'Alpha Clinic', type: 'refund', amount: 15000, date: '2026-10-02' } as never,
      ],
    });
    expect(block.rows[0].collected).toBe(25000);
    expect(block.rows[0].commission).toBe(1250);
  });

  it('ignores money and invoices outside the period', () => {
    const block = run({
      // Booking day (created_at) is what decides the period now, so an
      // outside-period invoice carries both dates outside it.
      invoices: [invoice({ issue_date: '2026-10-06', created_at: '2026-10-06 09:00' })],
      payments: [payment({ payment_date: '2026-10-05' }), payment({ id: 'late', payment_date: '2026-10-06' })],
    });
    expect(block.rows[0]).toMatchObject({ cases: 0, billed: 0, collected: 40000 });
  });

  it('uses the per-clinic override when the partner is scoped to clinics', () => {
    const block = run({
      persons: [person({ rateScope: 'clinic', commissionRate: 10 })],
      assignments: { 'lab-1': assignment('per-1', 2) } as Record<string, ClinicAssignment>,
      payments: [payment({ amount: 50000 })],
    });
    expect(block.rows[0].commission).toBe(1000); // 2%, not the 10% default
    expect(block.rows[0].rateLabel).toBe('per clinic');
  });

  it('rounds to whole rupees, not fractions of one', () => {
    const block = run({
      payments: [payment({ amount: 3333 })],
      persons: [person({ commissionRate: 3 })],
    });
    expect(block.rows[0].commission).toBe(Math.round((3333 * 3) / 100));
    expect(Number.isInteger(block.rows[0].commission)).toBe(true);
  });
});

describe('buildCommission — grouping and payouts', () => {
  it('groups every clinic of a partner into one row, and keeps unassigned clinics apart', () => {
    const block = run({
      payments: [payment({ amount: 10000 }), payment({ id: 'p2', lab_id: 'lab-2', amount: 20000 })],
      assignments: { 'lab-1': assignment('per-1') } as Record<string, ClinicAssignment>,
    });
    expect(block.rows).toHaveLength(2);
    const owned = block.rows.find((row) => row.personId === 'per-1')!;
    const unowned = block.rows.find((row) => row.personId === null)!;
    expect(owned).toMatchObject({ collected: 10000, commission: 500 });
    expect(unowned).toMatchObject({ personName: 'Unassigned clinics', collected: 20000, commission: 0 });
    expect(unowned.outstanding).toBe(0); // nobody to pay
  });

  it('subtracts a recorded payout from what is still owed', () => {
    const block = run({
      payments: [payment({ amount: 100000 })],
      payouts: [
        {
          id: 'cp-1',
          personId: 'per-1',
          periodKey: '2026-10',
          periodStart: period.start,
          periodEnd: period.end,
          billed: 0,
          collected: 100000,
          rate: 5,
          amount: 3000,
          paidOn: '2026-10-10',
          createdAt: '2026-10-10',
        },
      ],
    });
    expect(block.rows[0].commission).toBe(5000);
    expect(block.rows[0].payout?.amount).toBe(3000);
    expect(block.rows[0].outstanding).toBe(2000);
    expect(block.totals).toMatchObject({ paid: 3000, outstanding: 2000 });
  });

  it('filters to one partner without losing their clinic detail', () => {
    const block = run({
      persons: [person(), person({ id: 'per-2', name: 'Sana' })],
      assignments: { 'lab-1': assignment('per-1'), 'lab-2': assignment('per-2') } as Record<string, ClinicAssignment>,
      payments: [payment({ amount: 10000 }), payment({ id: 'p2', lab_id: 'lab-2', amount: 9000 })],
      personFilter: 'per-2',
    });
    expect(block.rows).toHaveLength(1);
    expect(block.rows[0]).toMatchObject({ personName: 'Sana', collected: 9000 });
  });
});

describe('statement commission preview (BILL-11)', () => {
  it('is computed on collected money, the same basis the payout uses', () => {
    // 100,000 billed but 20,000 collected at 5%: the partner is paid 1,000,
    // so the statement preview must say 1,000 - not 5,000.
    expect(commissionPreview([{ collected: 20000, rate: 5 }])).toBe(1000);
  });

  it('applies each clinic its own rate', () => {
    expect(
      commissionPreview([
        { collected: 10000, rate: 5 },
        { collected: 10000, rate: 10 },
      ]),
    ).toBe(1500);
  });
});
