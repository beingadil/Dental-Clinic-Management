import { describe, it, expect } from 'vitest';
import { buildLedgerEntries } from '../../src/services/ledgerDomain';
import type { Invoice, PaymentRecord } from '../../src/types';

/**
 * ML-10: `posted_at` mixed two clocks.
 *
 * `created_at` is a LOCAL `YYYY-MM-DD HH:mm` stamp while `payment_date` is a
 * bare `YYYY-MM-DD` day. `new Date('2026-10-05')` reads a bare day as UTC
 * midnight (05:00 in PKT), five hours before a same-day `10:00` stamp, so a
 * same-day payment sorted BEFORE the invoice it settles and the ledger
 * printed a negative running balance on the way to zero.
 */

const invWith = (over: Partial<Invoice> = {}): Invoice =>
  ({
    id: over.id || 'inv-1',
    invoice_number: 'INV-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    amount: 100,
    discount: 0,
    final_amount: 100,
    amount_paid: 0,
    payment_status: 'unpaid',
    status_v2: 'open',
    payments: [],
    created_at: '2026-09-01',
    ...over,
  }) as Invoice;

const payWith = (over: Partial<PaymentRecord>): PaymentRecord =>
  ({
    id: 'pay-1',
    amount: 40,
    payment_method: 'cash',
    payment_date: '2026-09-05',
    created_at: '2026-09-05 10:00',
    ...over,
  }) as PaymentRecord;

describe('buildLedgerEntries keeps one clock (ML-10)', () => {
  it('files a same-day date-only payment AFTER its timed invoice, with no negative running balance', () => {
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({
          final_amount: 5000,
          amount_paid: 5000,
          created_at: '2026-10-05 10:00',
          payments: [payWith({ amount: 5000, payment_date: '2026-10-05' })],
        }),
      ],
      advancePayments: [],
      accountAdjustments: [],
    });

    // Newest first: the payment is the latest posting, the invoice the one it
    // settles. Before the fix the payment parsed five hours earlier and came
    // out FIRST (oldest), which is the inversion under test.
    expect(ledger.map((e) => e.entry_type)).toEqual(['payment', 'invoice']);

    const invoice = ledger.find((e) => e.entry_type === 'invoice')!;
    const payment = ledger.find((e) => e.entry_type === 'payment')!;
    expect(invoice.running_balance).toBe(5000);
    expect(payment.running_balance).toBe(0);
    expect(ledger.every((e) => e.running_balance >= 0)).toBe(true);
  });

  it('still orders two timed events by their time of day', () => {
    const ledger = buildLedgerEntries({
      invoices: [invWith({ final_amount: 100, created_at: '2026-10-05 09:00' })],
      advancePayments: [],
      accountAdjustments: [
        {
          id: 'adj-1',
          adjustment_number: 'CR-0001',
          lab_id: 'lab-1',
          lab_name: 'Clinic One',
          type: 'credit_note',
          amount: 20,
          reason: 'goodwill',
          date: '2026-10-05 11:00',
          recorded_by: 'Manager',
          created_at: '2026-10-05 11:00',
          status: 'posted',
        },
      ],
    });

    // Chronological: invoice 09:00 then credit note 11:00; newest first out.
    expect(ledger.map((e) => e.entry_type)).toEqual(['credit_note', 'invoice']);
  });

  it('keeps an invoice ahead of its same-day date-only payment even when both are date-only', () => {
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({
          final_amount: 100,
          amount_paid: 40,
          created_at: '2026-10-05',
          payments: [payWith({ amount: 40, payment_date: '2026-10-05' })],
        }),
      ],
      advancePayments: [],
      accountAdjustments: [],
    });

    expect(ledger.map((e) => e.entry_type)).toEqual(['payment', 'invoice']);
    expect(ledger.every((e) => e.running_balance >= 0)).toBe(true);
  });
});
