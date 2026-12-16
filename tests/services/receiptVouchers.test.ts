import { describe, it, expect } from 'vitest';
import type { AdvancePayment, Invoice, PaymentRecord } from '../../src/types';
import { buildReceiptIndex } from '../../src/services/receiptVouchers';

/**
 * One receipt, several stored documents: a payment slice against an invoice
 * plus the advance deposit the unapplied remainder became. `receipt_number`
 * is the identity they share, and the voucher list/GL must show them as ONE
 * receipt without changing a single posting.
 */
const payment: PaymentRecord = {
  id: 'pay-1',
  payment_number: 'PAY-2026-0007',
  receipt_number: 'REC-2026-0007',
  invoice_id: 'inv-1',
  invoice_number: 'INV-0042',
  lab_id: 'lab-1',
  lab_name: 'Ahmad Dental',
  amount: 1,
  payment_method: 'cash',
  payment_date: '2026-10-05',
  recorded_by: 'Cashier',
};

const advance: AdvancePayment = {
  id: 'adv-1',
  payment_number: 'ADV-2026-0001',
  receipt_number: 'REC-2026-0007',
  lab_id: 'lab-1',
  lab_name: 'Ahmad Dental',
  amount: 124999,
  allocated_amount: 0,
  remaining_amount: 124999,
  payment_method: 'cash',
  payment_date: '2026-10-05',
  recorded_by: 'Cashier',
  created_at: '2026-10-05 10:00',
};

const invoice = {
  id: 'inv-1',
  invoice_number: 'INV-0042',
  lab_id: 'lab-1',
  lab_name: 'Ahmad Dental',
  payments: [payment],
} as unknown as Invoice;

describe('receipt grouping', () => {
  it('folds the advance deposit of the same receipt into its one voucher', () => {
    const index = buildReceiptIndex({ invoices: [invoice], advancePayments: [advance] });

    expect(index.vouchers).toHaveLength(1);
    const voucher = index.vouchers[0];
    expect(voucher.voucherNumber).toBe('PAY-2026-0007');
    expect(voucher.receiptNumber).toBe('REC-2026-0007');
    // Rs 1 adjusted + Rs 124,999 held = the Rs 125,000 actually received.
    expect(voucher.netReceived).toBe(125000);
    expect(voucher.lines.map((l) => [l.label, l.amount])).toEqual([
      ['INV-0042', 1],
      ['Advance credit', 124999],
    ]);
    expect(index.keyByAdvanceId.get('adv-1')).toBe('REC-2026-0007');
  });

  it('never creates a row for a standalone advance deposit', () => {
    const standalone = { ...advance, id: 'adv-2', receipt_number: 'REC-2026-0009' };
    const index = buildReceiptIndex({ invoices: [invoice], advancePayments: [standalone] });

    expect(index.vouchers).toHaveLength(1);
    expect(index.vouchers[0].advances).toHaveLength(0);
    expect(index.keyByAdvanceId.has('adv-2')).toBe(false);
  });
});
