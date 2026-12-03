import { describe, it, expect } from 'vitest';
import {
  nextCaseNumber,
  nextInvoiceNumber,
  nextPaymentNumber,
  nextAdvanceNumber,
  nextAdjustmentNumber,
  normaliseAdjustmentNumbers,
  planLegacyAdjustmentRenumbering,
  applyAdjustmentRenumberingToJournals,
  openingBalanceVouchers,
  collectAllPayments,
  buildLabFinancialSummary,
  buildLedgerEntries,
} from '../../src/services/ledgerDomain';
import type {
  DentalCase,
  Invoice,
  AdvancePayment,
  AccountAdjustment,
  PaymentRecord,
  JournalEntry,
} from '../../src/types';

const caseWith = (id: string, num?: string) =>
  ({ id, case_number: num, status: 'received' }) as unknown as DentalCase;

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

const advWith = (over: Partial<AdvancePayment>): AdvancePayment =>
  ({
    id: 'adv-1',
    payment_number: 'ADV-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    amount: 200,
    allocated_amount: 0,
    remaining_amount: 200,
    payment_method: 'cash',
    status: 'available',
    created_at: '2026-09-02 09:00',
    ...over,
  }) as AdvancePayment;

const adjWith = (over: Partial<AccountAdjustment>): AccountAdjustment =>
  ({
    id: 'adj-1',
    adjustment_number: 'CR-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    type: 'credit_note',
    amount: 20,
    reason: 'goodwill',
    status: 'posted',
    created_at: '2026-09-03 09:00',
    ...over,
  }) as unknown as AccountAdjustment;

describe('document number generators', () => {
  it('returns the first number when lists are empty', () => {
    expect(nextCaseNumber([])).toBe('DS-0001');
    expect(nextInvoiceNumber([])).toBe('INV-0001');
    expect(nextPaymentNumber([])).toBe('PAY-0001');
    expect(nextAdvanceNumber([])).toBe('ADV-0001');
    expect(nextAdjustmentNumber([], 'credit_note')).toBe('CR-0001');
  });

  it('increments past the highest existing number', () => {
    expect(nextCaseNumber([caseWith('c1', 'DS-0007')])).toBe('DS-0008');
    expect(nextInvoiceNumber([invWith({ invoice_number: 'INV-0041' })])).toBe('INV-0042');
    expect(
      nextPaymentNumber([invWith({ payments: [payWith({ payment_number: 'PAY-0009' })] })]),
    ).toBe('PAY-0010');
    expect(nextAdvanceNumber([advWith({ payment_number: 'ADV-0003' })])).toBe('ADV-0004');
  });

  it('counts adjustment numbers per type', () => {
    const adjs = [
      adjWith({ adjustment_number: 'CR-0002' }),
      adjWith({ id: 'adj-2', type: 'debit_adjustment', adjustment_number: 'DR-0005' }),
    ];
    expect(nextAdjustmentNumber(adjs, 'credit_note')).toBe('CR-0003');
    expect(nextAdjustmentNumber(adjs, 'debit_adjustment')).toBe('DR-0006');
    expect(nextAdjustmentNumber(adjs, 'refund')).toBe('REF-0001');
  });
});

describe('planLegacyAdjustmentRenumbering', () => {
  const YEAR = new Date().getFullYear();

  it('continues the year format for legacy-shaped vouchers only', () => {
    const adjs = [
      adjWith({ id: 'adj-year', adjustment_number: `CR-${YEAR}-0007` }),
      adjWith({ id: 'adj-legacy', adjustment_number: 'CR-0001' }),
      adjWith({ id: 'adj-year-old', adjustment_number: 'CR-2025-0003' }),
      // A type with no year-formatted voucher keeps its legacy number.
      adjWith({ id: 'adj-dr', type: 'debit_adjustment', adjustment_number: 'DR-0001' }),
    ];

    const { changes } = planLegacyAdjustmentRenumbering(adjs);

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      id: 'adj-legacy',
      from: 'CR-0001',
      to: `CR-${YEAR}-0008`,
    });
  });

  it('numbers several legacy rows oldest first, without repeating a number', () => {
    const adjs = [
      adjWith({ id: 'adj-newer', adjustment_number: 'CR-0002', created_at: '2025-12-02 10:00' }),
      adjWith({ id: 'adj-older', adjustment_number: 'CR-0001', created_at: '2025-12-01 10:00' }),
      adjWith({ id: 'adj-year', adjustment_number: `CR-${YEAR}-0007` }),
    ];

    const { changes } = planLegacyAdjustmentRenumbering(adjs);
    expect(changes.map((c) => [c.id, c.to])).toEqual([
      ['adj-older', `CR-${YEAR}-0008`],
      ['adj-newer', `CR-${YEAR}-0009`],
    ]);

    // The applied result carries no duplicate number and the plan is then empty.
    const applied = adjs.map((adj) => {
      const change = changes.find((c) => c.id === adj.id);
      return change ? { ...adj, adjustment_number: change.to } : adj;
    });
    const numbers = applied.map((adj) => adj.adjustment_number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(planLegacyAdjustmentRenumbering(applied).changes).toEqual([]);
  });

  it('leaves a ledger that has never used the year format alone', () => {
    const { changes } = planLegacyAdjustmentRenumbering([
      adjWith({ adjustment_number: 'CR-0001' }),
      adjWith({ id: 'adj-2', adjustment_number: 'CR-0002' }),
    ]);
    expect(changes).toEqual([]);
  });

  it('allocates above every sequence in use, in either shape', () => {
    const { changes } = planLegacyAdjustmentRenumbering([
      adjWith({ id: 'adj-legacy', adjustment_number: 'CR-0001' }),
      adjWith({ id: 'adj-year', adjustment_number: `CR-${YEAR}-0009` }),
    ]);
    expect(changes[0].to).toBe(`CR-${YEAR}-0010`);
  });
});

describe('applyAdjustmentRenumberingToJournals', () => {
  const journal = (over: Partial<JournalEntry> = {}): JournalEntry => ({
    id: 'jrn-1',
    journal_number: 'JRN-ADJ-0001',
    date: '2026-01-01',
    event_type: 'credit_note',
    reference_type: 'adjustment',
    reference_id: 'adj-legacy',
    reference_number: 'CR-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    description: 'CREDIT NOTE: goodwill',
    lines: [],
    created_at: '2026-01-01 10:00',
    created_by: 'Manager',
    ...over,
  });
  const change = {
    id: 'adj-legacy',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    type: 'credit_note' as const,
    date: '2025-12-01',
    amount: 20,
    from: 'CR-0001',
    to: 'CR-2026-0008',
  };

  it('updates the adjustment journal reference and keeps its journal number', () => {
    const [out] = applyAdjustmentRenumberingToJournals([journal()], [change]);
    expect(out.reference_number).toBe('CR-2026-0008');
    expect(out.journal_number).toBe('JRN-ADJ-0001');
    expect(out.id).toBe('jrn-1');
  });

  it('leaves journals for other documents alone', () => {
    const payment = journal({
      id: 'jrn-pay',
      journal_number: 'JRN-PAY-0004',
      reference_type: 'payment',
      reference_id: 'adj-legacy',
      reference_number: 'PAY-0004',
    });
    const [out] = applyAdjustmentRenumberingToJournals([payment], [change]);
    expect(out).toBe(payment);
  });
});

describe('collectAllPayments', () => {
  it('flattens payments across invoices, backfills invoice fields, newest first', () => {
    const result = collectAllPayments([
      invWith({
        id: 'inv-1',
        invoice_number: 'INV-0001',
        case_id: 'c1',
        case_number: 'DS-0001',
        payments: [payWith({ id: 'p1', payment_date: '2026-09-05' })],
      }),
      invWith({
        id: 'inv-2',
        invoice_number: 'INV-0002',
        case_id: 'c2',
        case_number: 'DS-0002',
        payments: [payWith({ id: 'p2', payment_date: '2026-09-10' })],
      }),
    ]);

    expect(result.map((p) => p.id)).toEqual(['p2', 'p1']);
    expect(result[0].invoice_number).toBe('INV-0002');
    expect(result[0].case_number).toBe('DS-0002');
    expect(result[0].lab_name).toBe('Clinic One');
  });
});

describe('buildLabFinancialSummary', () => {
  it('computes totals, advance balance and outstanding for one clinic', () => {
    const summary = buildLabFinancialSummary({
      labId: 'lab-1',
      invoices: [
        invWith({ final_amount: 100, amount_paid: 40, payment_status: 'partial', payments: [payWith({ id: 'p1' })] }),
        invWith({ id: 'inv-2', invoice_number: 'INV-0002', final_amount: 50, amount_paid: 50, payment_status: 'paid', payments: [payWith({ id: 'p2', amount: 50 })] }),
      ],
      advancePayments: [advWith({ amount: 30, remaining_amount: 10 })],
      accountAdjustments: [
        adjWith({ amount: 20, type: 'credit_note' }),
        adjWith({ id: 'adj-2', amount: 5, type: 'debit_adjustment', adjustment_number: 'DR-0001' }),
      ],
    });

    expect(summary.total_invoiced).toBe(150);
    expect(summary.total_paid).toBe(90);
    expect(summary.total_advance_received).toBe(30);
    expect(summary.advance_balance).toBe(10);
    expect(summary.total_credit_notes).toBe(20);
    expect(summary.total_debit_adjustments).toBe(5);
    // net = max(0, 150-90) + 5 - 10 - 20 = 35
    expect(summary.net_balance).toBe(35);
    expect(summary.outstanding_balance).toBe(35);
    expect(summary.invoices_count).toBe(2);
    expect(summary.partial_invoices_count).toBe(1);
    expect(summary.paid_invoices_count).toBe(1);
    expect(summary.payments_count).toBe(2);
    expect(summary.advance_count).toBe(1);
  });
});

describe('buildLedgerEntries', () => {
  it('files invoices by their created_at (business) date, not insertion order', () => {
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({ id: 'inv-new', invoice_number: 'INV-0002', created_at: '2026-09-28' }),
        invWith({ id: 'inv-old', invoice_number: 'INV-0001', created_at: '2026-09-01' }),
      ],
      advancePayments: [],
      accountAdjustments: [],
    });
    // Newest first: the backdated entry files LAST (bottom of the ledger),
    // behind newer transactions — never as the latest row.
    expect(ledger.map((e) => e.reference_number)).toEqual(['INV-0002', 'INV-0001']);
    expect(ledger[0].date.slice(0, 10)).toBe('2026-09-28');
    expect(ledger[1].date.slice(0, 10)).toBe('2026-09-01');
    // Running balance still accrues chronologically under the hood
    expect(ledger[0].running_balance).toBe(200);
    expect(ledger[1].running_balance).toBe(100);
  });

  it('posts invoice debit, payment credit, and computes a running balance', () => {
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({
          final_amount: 100,
          created_at: '2026-09-01',
          payments: [payWith({ amount: 40, payment_date: '2026-09-05' })],
        }),
      ],
      advancePayments: [],
      accountAdjustments: [],
    });

    expect(ledger).toHaveLength(2);
    // newest first: payment is the last entry, returned first
    expect(ledger[0].entry_type).toBe('payment');
    expect(ledger[0].credit).toBe(40);
    expect(ledger[0].running_balance).toBe(60);
    expect(ledger[1].entry_type).toBe('invoice');
    expect(ledger[1].debit).toBe(100);
    expect(ledger[1].running_balance).toBe(100);
  });

  it('carries relational case_id/case_number from invoice and payments onto ledger rows', () => {
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({
          case_id: 'case-202',
          case_number: 'DS-202',
          final_amount: 100,
          created_at: '2026-09-01',
          payments: [payWith({ amount: 40, payment_date: '2026-09-05', case_id: 'case-202', case_number: 'DS-202' })],
        }),
      ],
      advancePayments: [],
      accountAdjustments: [],
    });
    for (const row of ledger) {
      expect(row.case_id).toBe('case-202');
      expect(row.case_number).toBe('DS-202');
    }
  });

  it('files advances and adjustments by their business date, not record time', () => {
    // Advance deposited 2026-09-01 but synced/created 2026-09-20 — must file
    // behind an adjustment recorded 2026-09-10 despite the later created_at.
    const ledger = buildLedgerEntries({
      invoices: [],
      advancePayments: [
        advWith({ payment_number: 'ADV-2026-0001', payment_date: '2026-09-01', created_at: '2026-09-20 10:00' }),
      ],
      accountAdjustments: [
        adjWith({ adjustment_number: 'CR-2026-0001', date: '2026-09-10', created_at: '2026-09-10 09:00' }),
      ],
    });
    // newest first: the 09-10 credit note is the latest row, the 09-01
    // advance deposits at the bottom — chronological business order.
    expect(ledger[0].reference_number).toBe('CR-2026-0001');
    expect(ledger[1].reference_number).toBe('ADV-2026-0001');
    expect(ledger[1].date.slice(0, 10)).toBe('2026-09-01');
  });

  it('files every entry kind by its business date, never its record time', () => {
    // Invoice 09-01 → payment 09-02 → advance deposit 09-05 (created 09-20)
    // → credit note 09-10 (created 09-10): chronological business order,
    // despite the advance's later created_at.
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({ invoice_number: 'INV-0001', final_amount: 100, created_at: '2026-09-01' }),
      ],
      advancePayments: [
        advWith({ payment_number: 'ADV-2026-0009', payment_date: '2026-09-05', created_at: '2026-09-20 10:00' }),
      ],
      accountAdjustments: [
        adjWith({ adjustment_number: 'CR-2026-0004', date: '2026-09-10', created_at: '2026-09-10 09:00' }),
      ],
    });
    expect(ledger.map((e) => e.reference_number)).toEqual(['CR-2026-0004', 'ADV-2026-0009', 'INV-0001']);
    expect(ledger.every((e) => e.date.slice(0, 10) <= '2026-09-10')).toBe(true);
  });

  it('falls back to the invoice’s case when a payment row lacks one', () => {
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({
          case_id: 'case-77',
          case_number: 'DS-077',
          final_amount: 100,
          created_at: '2026-09-01',
          payments: [payWith({ amount: 40, payment_date: '2026-09-05', case_id: undefined, case_number: undefined })],
        }),
      ],
      advancePayments: [],
      accountAdjustments: [],
    });
    const payRow = ledger.find((e) => e.entry_type === 'payment')!;
    expect(payRow.case_id).toBe('case-77');
    expect(payRow.case_number).toBe('DS-077');
  });

  it('treats advance allocations as memo rows (no credit) and deposits as credits', () => {
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({
          final_amount: 100,
          created_at: '2026-09-01',
          payments: [payWith({ payment_method: 'advance', payment_type: 'advance_allocation' })],
        }),
      ],
      advancePayments: [advWith({ amount: 200 })],
      accountAdjustments: [],
    });

    const alloc = ledger.find((e) => e.entry_type === 'advance_allocation');
    const deposit = ledger.find((e) => e.entry_type === 'advance_payment');
    expect(alloc).toBeDefined();
    expect(alloc!.credit).toBe(0);
    expect(deposit).toBeDefined();
    expect(deposit!.credit).toBe(200);
    // final balance: 100 debit - 200 credit = -100 (clinic credit surplus)
    expect(ledger[0].running_balance).toBe(-100);
  });

  it('posts credit notes as credits and debit adjustments as debits', () => {
    const ledger = buildLedgerEntries({
      invoices: [],
      advancePayments: [],
      accountAdjustments: [
        adjWith({ amount: 20, type: 'credit_note' }),
        adjWith({ id: 'adj-2', amount: 5, type: 'debit_adjustment', adjustment_number: 'DR-0001' }),
        adjWith({ id: 'adj-3', amount: 7, type: 'refund', adjustment_number: 'REF-0001' }),
      ],
    });

    const cr = ledger.find((e) => e.reference_number === 'CR-0001')!;
    const dr = ledger.find((e) => e.reference_number === 'DR-0001')!;
    const ref = ledger.find((e) => e.reference_number === 'REF-0001')!;
    expect(cr.credit).toBe(20);
    expect(dr.debit).toBe(5);
    expect(ref.debit).toBe(7);
  });

  it('filters to a single clinic when asked', () => {
    const ledger = buildLedgerEntries({
      invoices: [invWith({ lab_id: 'lab-1' }), invWith({ id: 'inv-2', invoice_number: 'INV-0002', lab_id: 'lab-2' })],
      advancePayments: [],
      accountAdjustments: [],
      filterLabId: 'lab-2',
    });
    expect(ledger).toHaveLength(1);
    expect(ledger[0].lab_id).toBe('lab-2');
  });

  it('mints an OB voucher for an opening balance instead of the word OPENING', () => {
    const ledger = buildLedgerEntries({
      invoices: [],
      advancePayments: [],
      accountAdjustments: [],
      labs: [
        { id: 'lab-1', name: 'Clinic One', opening_balance: 500, opening_balance_type: 'debit', created_at: '2026-01-01' },
      ],
    });

    const opening = ledger.find((e) => e.entry_type === 'opening_balance')!;
    expect(opening.reference_number).toBe('OB-0001');
    expect(opening.debit).toBe(500);
  });

  it('keeps a payment note and its typed reference together', () => {
    const ledger = buildLedgerEntries({
      invoices: [invWith({ payments: [payWith({ notes: 'Cheque drop', reference_number: 'TX-9911' })] })],
      advancePayments: [],
      accountAdjustments: [],
    });

    const payment = ledger.find((e) => e.entry_type === 'payment')!;
    expect(payment.notes).toContain('Cheque drop');
    expect(payment.notes).toContain('Ref: TX-9911');
  });

  it('prints a multi-invoice receipt’s reference once, not once per allocation', () => {
    /* One receipt, typed reference and all, split across two invoices — the
       merged ledger line repeated the reference for every slice it summed. */
    const typed = 'Ref. Kamalia Khaddar House Peyment Drop';
    const ledger = buildLedgerEntries({
      invoices: [
        invWith({
          id: 'inv-1',
          invoice_number: 'INV-0001',
          payments: [payWith({ id: 'p1', payment_number: 'PAY-2026-0100-1', amount: 60, reference_number: typed })],
        }),
        invWith({
          id: 'inv-2',
          invoice_number: 'INV-0002',
          payments: [payWith({ id: 'p2', payment_number: 'PAY-2026-0100-2', amount: 40, reference_number: typed })],
        }),
      ],
      advancePayments: [],
      accountAdjustments: [],
    });

    const payment = ledger.find((e) => e.entry_type === 'payment')!;
    expect(payment.reference_number).toBe('PAY-2026-0100');
    /* The cashier's own "Ref." is not labelled a second time, and the merged
       line carries the reference once. */
    expect(payment.notes).toBe('Ref: Kamalia Khaddar House Peyment Drop');
  });

  it('leaves a reference that merely starts with those letters alone', () => {
    const ledger = buildLedgerEntries({
      invoices: [invWith({ payments: [payWith({ reference_number: 'Refund-1234' })] })],
      advancePayments: [],
      accountAdjustments: [],
    });

    expect(ledger.find((e) => e.entry_type === 'payment')!.notes).toBe('Ref: Refund-1234');
  });
});

describe('adjustment numbers and opening vouchers', () => {
  it('counts the sequence of a year-formatted number, not its year', () => {
    const adjs = [adjWith({ adjustment_number: 'CR-2026-0004' })];
    expect(nextAdjustmentNumber(adjs, 'credit_note')).toBe(
      `CR-${new Date().getFullYear()}-0005`,
    );
  });

  it('numbers adjustments that arrived without a voucher number', () => {
    const { adjustments, assigned } = normaliseAdjustmentNumbers([
      adjWith({ adjustment_number: '' }),
      adjWith({ id: 'adj-2', adjustment_number: 'CR-0007' }),
    ]);

    expect(assigned).toBe(1);
    expect(adjustments[0].adjustment_number).toBe('CR-0008');
  });

  it('leaves numbered adjustments untouched', () => {
    const { adjustments, assigned } = normaliseAdjustmentNumbers([
      adjWith({ adjustment_number: 'CR-2026-0001' }),
    ]);
    expect(assigned).toBe(0);
    expect(adjustments[0].adjustment_number).toBe('CR-2026-0001');
  });

  it('gives each clinic a stable opening-balance voucher', () => {
    const vouchers = openingBalanceVouchers([
      { id: 'lab-b', created_at: '2026-02-01' },
      { id: 'lab-a', created_at: '2026-01-01' },
    ]);

    expect(vouchers.get('lab-a')).toBe('OB-0001');
    expect(vouchers.get('lab-b')).toBe('OB-0002');
  });
});
