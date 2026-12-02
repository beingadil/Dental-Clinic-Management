import { describe, it, expect } from 'vitest';
import {
  collectUnlinkedCredits,
  creditReconciliationSummary,
  openInvoicesFor,
} from '../../src/services/creditReconciliation';
import {
  attributedCreditTotal,
  legacyAttributionRows,
} from '../../src/services/adjustmentAttribution';
import type { AccountAdjustment, AdvancePayment, Invoice } from '../../src/types';

const invoiceWith = (over: Partial<Invoice> = {}): Invoice =>
  ({
    id: 'inv-1',
    invoice_number: 'INV-0001',
    case_id: 'case-1',
    case_number: 'DS-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr. Tariq',
    amount: 10000,
    discount: 0,
    final_amount: 10000,
    amount_paid: 0,
    payment_status: 'unpaid',
    issue_date: '2026-10-05',
    due_date: '2026-10-20',
    created_at: '2026-10-05',
    payments: [],
    ...over,
  }) as Invoice;

const advanceWith = (over: Partial<AdvancePayment> = {}): AdvancePayment =>
  ({
    id: 'adv-1',
    payment_number: 'ADV-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    amount: 5000,
    allocated_amount: 0,
    remaining_amount: 5000,
    payment_method: 'cash',
    payment_date: '2026-10-01',
    created_at: '2026-10-01 09:00',
    recorded_by: 'Staff',
    ...over,
  }) as AdvancePayment;

const creditNoteWith = (over: Partial<AccountAdjustment> = {}): AccountAdjustment =>
  ({
    id: 'adj-1',
    adjustment_number: 'CR-2026-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    type: 'credit_note',
    amount: 3000,
    reason: 'Shade remake',
    date: '2026-10-02',
    recorded_by: 'Manager',
    created_at: '2026-10-02 10:00',
    ...over,
  }) as AccountAdjustment;

describe('collectUnlinkedCredits', () => {
  it('lists the unapplied slice of an advance and ignores fully allocated or foreign ones', () => {
    const credits = collectUnlinkedCredits({
      labId: 'lab-1',
      advancePayments: [
        advanceWith({ id: 'adv-part', payment_number: 'ADV-0001', amount: 5000, remaining_amount: 2000, allocated_amount: 3000, payment_date: '2026-10-01' }),
        advanceWith({ id: 'adv-used', payment_number: 'ADV-0002', amount: 4000, remaining_amount: 0, allocated_amount: 4000 }),
        advanceWith({ id: 'adv-other', payment_number: 'ADV-0003', lab_id: 'lab-2', remaining_amount: 900 }),
      ],
      invoices: [],
      accountAdjustments: [],
    });

    expect(credits).toHaveLength(1);
    expect(credits[0]).toMatchObject({
      id: 'adv-part',
      kind: 'advance',
      reference: 'ADV-0001',
      amount: 5000,
      unapplied: 2000,
    });
  });

  it('reports a current-build credit note as wholly unapplied', () => {
    const credits = collectUnlinkedCredits({
      labId: 'lab-1',
      advancePayments: [],
      invoices: [invoiceWith()],
      accountAdjustments: [creditNoteWith({ amount: 3000 })],
    });

    expect(credits).toHaveLength(1);
    expect(credits[0].unapplied).toBe(3000);
  });

  it('reports only the surplus of a legacy note already replayed onto invoices', () => {
    const credits = collectUnlinkedCredits({
      labId: 'lab-1',
      advancePayments: [],
      invoices: [invoiceWith({ credit_notes_total: 3000 })],
      accountAdjustments: [creditNoteWith({ amount: 5000 })],
    });

    expect(credits).toHaveLength(1);
    expect(credits[0].unapplied).toBe(2000);
  });

  it('orders the oldest document first', () => {
    const credits = collectUnlinkedCredits({
      labId: 'lab-1',
      advancePayments: [advanceWith({ id: 'adv-late', payment_number: 'ADV-0009', payment_date: '2026-10-20' })],
      invoices: [],
      accountAdjustments: [creditNoteWith({ date: '2026-10-02' })],
    });

    expect(credits.map((c) => c.kind)).toEqual(['credit_note', 'advance']);
  });
});

describe('credit-note allocation records', () => {
  it('caps each note against its own records, not a FIFO replay', () => {
    /* The older note is deliberately NOT the one the replay would pay first:
       a shared invoice credit total cannot tell the two notes apart, which is
       exactly how the same money used to be spendable twice. */
    const invoices = [invoiceWith({ id: 'inv-1', credit_notes_total: 15000 })];
    const newer = creditNoteWith({
      id: 'adj-a',
      date: '2026-10-10',
      amount: 10000,
      allocations: [
        { id: 'a1', invoice_id: 'inv-1', amount: 10000, allocated_at: '2026-10-10' },
      ],
    });
    const older = creditNoteWith({
      id: 'adj-b',
      date: '2026-10-01',
      amount: 10000,
      allocations: [
        { id: 'b1', invoice_id: 'inv-1', amount: 5000, allocated_at: '2026-10-01' },
      ],
    });

    expect(attributedCreditTotal('adj-a', invoices, [newer, older])).toBe(10000);
    expect(attributedCreditTotal('adj-b', invoices, [newer, older])).toBe(5000);

    const credits = collectUnlinkedCredits({
      labId: 'lab-1',
      advancePayments: [],
      invoices,
      accountAdjustments: [newer, older],
    });
    expect(credits.map((credit) => [credit.id, credit.unapplied])).toEqual([['adj-b', 5000]]);
  });

  it('treats an empty record as reviewed-and-unapplied, not as legacy', () => {
    const note = creditNoteWith({ id: 'adj-1', amount: 3000, allocations: [] });
    expect(attributedCreditTotal('adj-1', [invoiceWith({ credit_notes_total: 3000 })], [note])).toBe(0);
    expect(legacyAttributionRows('adj-1', [invoiceWith()], [note])).toEqual([]);
  });

  it('reconstructs a legacy note’s application once, so it can then be capped exactly', () => {
    const invoices = [invoiceWith({ credit_notes_total: 3000 })];
    const note = creditNoteWith({ id: 'adj-legacy', amount: 5000 });
    const seeded = legacyAttributionRows('adj-legacy', invoices, [note]);

    expect(attributedCreditTotal('adj-legacy', invoices, [note])).toBe(3000);
    expect(seeded).toHaveLength(1);
    expect(seeded[0]).toMatchObject({ invoice_id: 'inv-1', amount: 3000 });
  });
});

describe('openInvoicesFor', () => {
  it('keeps only unpaid, non-voided invoices and orders them oldest first', () => {
    const open = openInvoicesFor(
      [
        invoiceWith({ id: 'inv-late', invoice_number: 'INV-0915', issue_date: '2026-10-20', created_at: '2026-10-20' }),
        invoiceWith({ id: 'inv-paid', invoice_number: 'INV-0002', amount_paid: 10000 }),
        invoiceWith({ id: 'inv-void', invoice_number: 'INV-0003', status_v2: 'voided' }),
        invoiceWith({ id: 'inv-early', invoice_number: 'INV-0871', issue_date: '2026-10-02', created_at: '2026-10-02', amount_paid: 3500 }),
      ],
      'lab-1',
    );

    expect(open.map((inv) => inv.id)).toEqual(['inv-early', 'inv-late']);
    expect(open[0].balance).toBe(6500);
  });
});

describe('creditReconciliationSummary', () => {
  it('measures held credit against open invoices', () => {
    const credits = collectUnlinkedCredits({
      labId: 'lab-1',
      advancePayments: [advanceWith({ amount: 77100, remaining_amount: 77100 })],
      invoices: [],
      accountAdjustments: [],
    });
    const open = openInvoicesFor(
      [
        invoiceWith({ id: 'inv-1', final_amount: 11000 }),
        invoiceWith({ id: 'inv-2', final_amount: 11000 }),
        invoiceWith({ id: 'inv-3', final_amount: 11000 }),
        invoiceWith({ id: 'inv-4', final_amount: 6500, payment_status: 'partial' }),
      ],
      'lab-1',
    );

    expect(creditReconciliationSummary(credits, open)).toEqual({
      unapplied: 77100,
      openInvoices: 39500,
      difference: 37600,
      credits: 1,
      openCount: 4,
    });
  });
});
