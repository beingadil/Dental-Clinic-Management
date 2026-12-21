import { describe, it, expect } from 'vitest';
import { settlementOf } from '../../src/services/ledgerSettlement';

/**
 * ML-19. The "Paid on" pill is a dated claim an auditor reads. It must name
 * the day the invoice became settled - the last receipt that paid money, or
 * the credit application that closed the balance - never just the newest
 * receipt on file, and never a payment date that predates the credit which
 * actually settled the invoice.
 */

const receipt = (payment_date: string, amount: number) => ({ payment_date, amount });

const invoice = (
  over: Partial<Parameters<typeof settlementOf>[0]> = {},
): Parameters<typeof settlementOf>[0] => ({
  final_amount: 5000,
  amount_paid: 0,
  credit_notes_total: 0,
  payments: [],
  ...over,
});

describe('settlementOf dates the settlement, not the latest receipt', () => {
  it('takes the last paying receipt when cash settled the invoice', () => {
    const settlement = settlementOf(
      invoice({
        amount_paid: 5000,
        payments: [receipt('2026-01-05', 1000), receipt('2026-02-05', 4000)],
      }),
    );
    expect(settlement.paidOn).toBe('2026-02-05');
  });

  it('ignores a later receipt that paid nothing', () => {
    const settlement = settlementOf(
      invoice({
        amount_paid: 5000,
        payments: [receipt('2026-01-05', 5000), receipt('2026-02-05', 0)],
      }),
    );
    expect(settlement.paidOn).toBe('2026-01-05');
  });

  it('uses the credit application date when credit settled it afterwards', () => {
    const settlement = settlementOf(
      invoice({
        amount_paid: 3000,
        credit_notes_total: 2000,
        payments: [receipt('2026-01-05', 3000)],
        creditAllocations: [{ amount: 2000, allocated_at: '2026-03-01 10:00' }],
      }),
    );
    expect(settlement.paidOn).toBe('2026-03-01');
  });

  it('omits the date when a credit settled it and the credit date is unknown', () => {
    const settlement = settlementOf(
      invoice({
        amount_paid: 3000,
        credit_notes_total: 2000,
        payments: [receipt('2026-01-05', 3000)],
      }),
    );
    expect(settlement.paidOn).toBeUndefined();
  });

  it('dates a credit-only settlement from the credit application', () => {
    const settlement = settlementOf(
      invoice({
        credit_notes_total: 5000,
        creditAllocations: [{ amount: 5000, allocated_at: '2026-04-02 09:00' }],
      }),
    );
    expect(settlement.paidOn).toBe('2026-04-02');
  });

  it('reports no date while the invoice is still owed', () => {
    const settlement = settlementOf(
      invoice({ amount_paid: 1000, payments: [receipt('2026-01-05', 1000)] }),
    );
    expect(settlement.paidOn).toBeUndefined();
  });
});
