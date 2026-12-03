import { describe, it, expect } from 'vitest';
import { invoicesCopiedFromCase } from '../../src/services/invoiceCaseSync';
import type { Invoice } from '../../src/types';

/**
 * The guard that decides which invoices may follow a case edit.
 *
 * An invoice that carries the SAME product identity as its case (or none at
 * all — a legacy copy) is a snapshot and follows the case. An invoice that
 * names a DIFFERENT identity was deliberately billed for that product and must
 * be left alone, so the ledger's "Check procedure" warning keeps meaning
 * something.
 */
const invoice = (over: Partial<Invoice>): Invoice =>
  ({
    id: 'inv',
    invoice_number: 'INV-0001',
    case_id: 'case-1',
    case_number: 'DS-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic',
    case_type_name: 'Acrylic Denture',
    doctor_name: 'Dr Test',
    amount: 1000,
    discount: 0,
    final_amount: 1000,
    amount_paid: 0,
    payment_status: 'unpaid',
    due_date: '2026-12-20',
    created_at: '2026-12-01',
    payments: [],
    ...over,
  }) as Invoice;

describe('invoicesCopiedFromCase', () => {
  it('includes a legacy invoice with no product identity', () => {
    const copy = invoice({ id: 'inv-legacy', case_type_id: undefined });
    expect(invoicesCopiedFromCase([copy], 'case-1', 'ct-zirconia').map((i) => i.id)).toEqual(['inv-legacy']);
  });

  it('includes an invoice stamped with the case’s current identity (a renamed label)', () => {
    const renamed = invoice({ id: 'inv-renamed', case_type_id: 'ct-zirconia' });
    expect(invoicesCopiedFromCase([renamed], 'case-1', 'ct-zirconia').map((i) => i.id)).toEqual(['inv-renamed']);
  });

  it('excludes an invoice genuinely billed for a different product', () => {
    const genuine = invoice({ id: 'inv-genuine', case_type_id: 'ct-acrylic-denture' });
    expect(invoicesCopiedFromCase([genuine], 'case-1', 'ct-zirconia')).toEqual([]);
  });

  it('excludes invoices belonging to another case', () => {
    const other = invoice({ id: 'inv-other', case_id: 'case-2' });
    expect(invoicesCopiedFromCase([other], 'case-1', 'ct-zirconia')).toEqual([]);
  });
});
