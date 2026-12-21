import { describe, it, expect } from 'vitest';
import { buildLedgerEntries } from '../../src/services/ledgerDomain';
import type { Invoice, PaymentRecord } from '../../src/types';

/**
 * ML-12: `buildLedgerEntries` wrapped the whole build in try/catch and
 * returned `[]` on any error. A single malformed row (a restored legacy
 * payment whose `payment_number` is a number, not a string) turned the
 * General Ledger, the monthly statement and month close into an empty book
 * instead of failing loudly.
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

describe('buildLedgerEntries fails loudly (ML-12)', () => {
  it('throws on a malformed payment row instead of returning an empty ledger', () => {
    expect(() =>
      buildLedgerEntries({
        // A restored legacy row: payment_number is a number, so the voucher
        // merge's `.split('-')` throws.
        invoices: [invWith({ payments: [payWith({ payment_number: 123 as unknown as string })] })],
        advancePayments: [],
        accountAdjustments: [],
      }),
    ).toThrow(/ledger/i);
  });

  it('still returns the book for well-formed rows', () => {
    const ledger = buildLedgerEntries({
      invoices: [invWith({ payments: [payWith({ payment_number: 'PAY-0001' })] })],
      advancePayments: [],
      accountAdjustments: [],
    });
    expect(ledger).toHaveLength(2);
  });
});
