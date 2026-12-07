import { describe, it, expect } from 'vitest';
import {
  ALL_TIME_MONTH,
  buildMonthlyStatements,
  formatMonthLabel,
  windowMonthlyStatements,
  rangeStatement,
  rangeMonthKey,
} from '../../src/services/monthlyStatement';
import { buildLabFinancialSummary, buildLedgerEntries } from '../../src/services/ledgerDomain';
import { roundMoney } from '../../src/services/financeDomain';
import type { Invoice, PaymentRecord, AdvancePayment, AccountAdjustment } from '../../src/types';

/**
 * Monthly statement math.
 *
 * These tests pin the corrections the old report got wrong, so a future
 * refactor cannot quietly reintroduce them:
 *   - a payment belongs to the month the CASH moved, not the invoice's month
 *   - advances reduce the receivable when banked and are neutral when applied
 *   - each month's closing balance is the next month's opening
 *   - the newest closing balance equals the authoritative lab summary
 */

const pay = (over: Partial<PaymentRecord> & { amount: number; payment_date: string }): PaymentRecord => ({
  id: over.id || 'pay-1',
  invoice_id: 'inv-1',
  payment_method: 'bank',
  recorded_by: 'Tester',
  ...over,
});

const invoice = (
  over: Partial<Invoice> & { id: string; final_amount: number; created_at: string }
): Invoice => ({
  invoice_number: `INV-${over.id}`,
  case_id: `case-${over.id}`,
  case_number: `DS-${over.id}`,
  lab_id: 'lab-1',
  lab_name: 'Al-Noor Clinic',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr. Aslam',
  discount: 0,
  amount_paid: 0,
  payment_status: 'unpaid',
  due_date: over.created_at.slice(0, 10),
  payments: [],
  ...over,
  amount: over.amount ?? over.final_amount,
  final_amount: over.final_amount,
  created_at: over.created_at,
});

/* Al-Noor Clinic across two months:
     Feb: invoice 40,000, advance banked 10,000 (5,000 left unspent)
     Mar: invoice 25,000, 15,000 bank payment against Feb's invoice,
          5,000 of the Feb advance applied to Mar's invoice, 3,000 credit note */
const INVOICES: Invoice[] = [
  invoice({
    id: 'feb',
    created_at: '2026-02-05 10:00',
    final_amount: 40000,
    amount_paid: 15000,
    payments: [pay({ id: 'p-bank', amount: 15000, payment_date: '2026-03-04' })],
  }),
  invoice({
    id: 'mar',
    created_at: '2026-03-02 10:00',
    final_amount: 25000,
    amount_paid: 5000,
    payments: [
      pay({
        id: 'p-adv',
        amount: 5000,
        payment_date: '2026-03-10',
        payment_method: 'advance',
        payment_type: 'advance_allocation',
        advance_payment_id: 'adv-1',
      }),
    ],
  }),
];

const ADVANCES: AdvancePayment[] = [
  {
    id: 'adv-1',
    payment_number: 'ADV-0001',
    lab_id: 'lab-1',
    lab_name: 'Al-Noor Clinic',
    amount: 10000,
    allocated_amount: 5000,
    remaining_amount: 5000,
    payment_method: 'bank',
    payment_date: '2026-02-20',
    recorded_by: 'Tester',
    created_at: '2026-02-20 14:00',
  },
];

const ADJUSTMENTS: AccountAdjustment[] = [
  {
    id: 'adj-1',
    adjustment_number: 'CR-0001',
    lab_id: 'lab-1',
    lab_name: 'Al-Noor Clinic',
    type: 'credit_note',
    amount: 3000,
    reason: 'Shade mismatch',
    date: '2026-03-15',
    recorded_by: 'Tester',
    created_at: '2026-03-15 16:00',
  },
];

const blocks = buildMonthlyStatements({
  invoices: INVOICES,
  advancePayments: ADVANCES,
  accountAdjustments: ADJUSTMENTS,
});
/* Newest month first, the order every report tab in this app uses. */
const march = blocks[0];
const february = blocks[1];
const row = (b: typeof blocks[number], labId = 'lab-1') => b.rows.find((r) => r.lab_id === labId)!;

describe('buildMonthlyStatements', () => {
  it('returns one block per calendar month, newest first', () => {
    expect(blocks.map((b) => b.month)).toEqual(['2026-03', '2026-02']);
  });

  it('files a collection in the month the money (or credit) landed, not the invoice month', () => {
    // March: 15,000 cash + 3,000 credit note — the ledger's Credit column.
    expect(row(march).collected).toBe(18000);
    // February: the 10,000 advance deposit banked — a credit on the ledger.
    expect(row(february).collected).toBe(10000);
  });

  it('never double-counts an applied advance: it is Advance Used, never a second credit', () => {
    expect(row(march).advance_applied).toBe(5000);
    // Collected is the ledger's Credit column — the 5,000 application is a
    // 0/0 memo there, so only the 15,000 bank credit shows, once.
    expect(row(march).collected).toBe(18000);
    // The deposit was the credit, banked in February.
    expect(row(february).collected).toBe(10000);
    expect(row(february).advance_received).toBe(10000);
  });

  it('matches the General Ledger Credit column exactly, clinic by clinic-month', () => {
    // THE CONTRACT the report exists for: for every clinic-month the
    // statement's `collected` equals the sum of every credit entry the
    // ledger engine posts for that clinic in that month.
    const ledger = buildLedgerEntries({ invoices: INVOICES, advancePayments: ADVANCES, accountAdjustments: ADJUSTMENTS });
    const creditsByClinicMonth = new Map<string, number>();
    ledger.forEach((e) => {
      const key = `${e.date.slice(0, 7)}|${e.lab_id}`;
      creditsByClinicMonth.set(key, (creditsByClinicMonth.get(key) || 0) + (e.credit || 0));
    });
    blocks.forEach((b) => b.rows.forEach((r) => {
      const credits = creditsByClinicMonth.get(`${b.month}|${r.lab_id}`) || 0;
      expect(roundMoney(r.collected)).toBe(roundMoney(credits));
    }));
  });

  it('tracks the unallocated advance wallet across months', () => {
    expect(row(february).advance_credit).toBe(10000);
    expect(row(march).advance_credit).toBe(5000);
  });

  it('bills each invoice in its own month and counts the cases', () => {
    expect(row(february).billed).toBe(40000);
    expect(row(february).cases_billed).toBe(1);
    expect(row(march).billed).toBe(25000);
    expect(row(march).cases_billed).toBe(1);
  });

  it('credits the credit note in its own month', () => {
    expect(row(march).credit_notes).toBe(3000);
    expect(row(february).credit_notes).toBe(0);
  });

  it('carries each closing balance into the next opening balance', () => {
    // Feb: 40,000 billed − 10,000 advance banked.
    expect(row(february).opening_balance).toBe(0);
    expect(row(february).closing_balance).toBe(30000);

    // Mar: 30,000 opening + 25,000 billed − 20,000 collected
    //      + 5,000 advance applied − 3,000 credit note.
    expect(row(march).opening_balance).toBe(30000);
    expect(row(march).closing_balance).toBe(37000);
  });

  it('carries a credit balance as a negative figure, never clamped to zero', () => {
    const credited = buildMonthlyStatements({
      invoices: [invoice({ id: 'x', created_at: '2026-01-05 10:00', final_amount: 5000 })],
      advancePayments: [{ ...ADVANCES[0], payment_date: '2026-01-06', created_at: '2026-01-06 10:00' }],
      accountAdjustments: [],
    });
    const r = credited[0].rows[0];
    expect(r.closing_balance).toBe(-5000); // in credit
    expect(r.advance_credit).toBe(10000);
  });

  it('reconciles the newest closing balance with the authoritative lab summary', () => {
    const summary = buildLabFinancialSummary({
      labId: 'lab-1',
      invoices: INVOICES,
      advancePayments: ADVANCES,
      accountAdjustments: ADJUSTMENTS,
    });
    expect(row(march).closing_balance).toBe(summary.net_balance);
    expect(row(march).advance_credit).toBe(summary.advance_balance);
  });

  it('mirrors the ledger engine exactly, including voided invoices and write-offs', () => {
    const noiseInvoices = [
      ...INVOICES,
      invoice({
        id: 'void',
        created_at: '2026-04-01 10:00',
        final_amount: 99000,
        status_v2: 'voided' as const,
      }),
    ];
    const noiseAdjustments: AccountAdjustment[] = [
      ...ADJUSTMENTS,
      {
        ...ADJUSTMENTS[0],
        id: 'adj-wo',
        adjustment_number: 'ADJ-0002',
        type: 'write_off' as const,
        amount: 50000,
        date: '2026-04-02',
      },
    ];
    const blocksWithNoise = buildMonthlyStatements({
      invoices: noiseInvoices,
      advancePayments: [],
      accountAdjustments: noiseAdjustments,
    });
    const april = blocksWithNoise.find((b) => b.month === '2026-04');
    expect(april).toBeDefined();
    // The General Ledger is the source of truth; the statement must close
    // where the ledger's own running balance ends for the same period.
    const ledger = buildLedgerEntries({
      invoices: noiseInvoices,
      advancePayments: [],
      accountAdjustments: noiseAdjustments,
    });
    const aprilLedgerClose = [...ledger]
      .reverse()
      .filter((e) => e.date.slice(0, 7) === '2026-04')
      .at(-1)!.running_balance;
    expect(row(april!).closing_balance).toBe(aprilLedgerClose);
  });

  it("carries a clinic's opening balance into the statement (the Dr Saad case)", () => {
    // 41,000 brought forward plus 15,000 billed this month. The statement
    // used to read 15,000 because it never saw the clinic's opening entry;
    // riding the ledger engine it closes where the ledger closes: 56,000 Dr.
    const lamps = [
      {
        id: 'lab-saad',
        name: 'Dr Saad ( Oramed )',
        opening_balance: 41000,
        opening_balance_type: 'debit' as const,
        created_at: '2026-10-19 09:00',
      },
    ];
    const saadInvoices = [
      invoice({
        id: 'za',
        lab_id: 'lab-saad',
        lab_name: 'Dr Saad ( Oramed )',
        created_at: '2026-10-19 10:00',
        final_amount: 10000,
      }),
      invoice({
        id: 'zb',
        lab_id: 'lab-saad',
        lab_name: 'Dr Saad ( Oramed )',
        created_at: '2026-10-19 11:00',
        final_amount: 5000,
      }),
    ];
    const oct = buildMonthlyStatements({
      invoices: saadInvoices,
      advancePayments: [],
      accountAdjustments: [],
      labs: lamps,
    }).find((b) => b.month === '2026-10')!;
    // The 41,000 is a brought-forward OPENING, not a period movement - it used
    // to print under Debit Adj. because the opening entry is dated inside the
    // window (the clinic's created_at).
    expect(row(oct, 'lab-saad').opening_balance).toBe(41000);
    expect(row(oct, 'lab-saad').debit_adjustments).toBe(0);
    expect(row(oct, 'lab-saad').billed).toBe(15000);
    // The exact general ledger closing balance, not the month's activity.
    expect(row(oct, 'lab-saad').closing_balance).toBe(56000);
  });

  it('falls back to the current month for records with a malformed date', () => {
    const [newest] = buildMonthlyStatements({
      invoices: [invoice({ id: 'bad', created_at: 'not-a-date', final_amount: 1000 })],
      advancePayments: [],
      accountAdjustments: [],
    });
    expect(newest.month).toMatch(/^\d{4}-\d{2}$/);
    expect(newest.rows[0].billed).toBe(1000);
  });

  it('totals every column across the clinics of a month', () => {
    expect(march.totals).toMatchObject({
      clinics: 1,
      cases_billed: 1,
      billed: 25000,
      collected: 18000,
      advance_received: 0,
      advance_applied: 5000,
      credit_notes: 3000,
      opening_balance: 30000,
      closing_balance: 37000,
      advance_credit: 5000,
    });
  });

  it('handles an empty ledger without throwing', () => {
    expect(
      buildMonthlyStatements({ invoices: [], advancePayments: [], accountAdjustments: [] })
    ).toEqual([]);
  });
});

describe('windowMonthlyStatements', () => {
  const clinics = [
    { id: 'lab-1', name: 'Al-Noor Clinic' },
    { id: 'lab-2', name: 'Beta Dental' },
  ];

  it('collapses All Time into ONE statement instead of a card per month', () => {
    /* The report used to print every month the history touched when the
       window was cleared: September held opening balances only, November was
       mostly zeroes, and the month with the actual trade was buried between
       them. All Time is a position, so it is one table. */
    const allTime = windowMonthlyStatements(blocks, { from: '', to: '', clinics });

    expect(allTime).toHaveLength(1);
    const [all] = allTime;
    expect(all.month).toBe(ALL_TIME_MONTH);
    expect(formatMonthLabel(all.month)).toBe('All Time');

    const alNoor = row(all);
    // Flows add up across the archive …
    expect(alNoor.cases_billed).toBe(2);
    expect(alNoor.billed).toBe(65000);
    expect(alNoor.collected).toBe(28000); // Feb 10,000 advance + Mar 18,000
    expect(alNoor.advance_received).toBe(10000);
    expect(alNoor.advance_applied).toBe(5000);
    expect(alNoor.credit_notes).toBe(3000);
    // … while the balances stay positions: first opening, last closing.
    expect(alNoor.opening_balance).toBe(0);
    expect(alNoor.closing_balance).toBe(row(march).closing_balance);
    expect(alNoor.advance_credit).toBe(row(march).advance_credit);
  });

  it('keeps every clinic in scope, even one with no movement at all', () => {
    const [all] = windowMonthlyStatements(blocks, {
      from: '',
      to: '',
      clinics: [...clinics, { id: 'lab-3', name: 'Quiet Dental' }],
    });
    const quiet = row(all, 'lab-3');
    expect(quiet.billed).toBe(0);
    expect(quiet.closing_balance).toBe(0);
  });

  it('still prints a real window month by month, newest first', () => {
    const windowed = windowMonthlyStatements(blocks, {
      from: '2026-02-01',
      to: '2026-03-31',
      clinics,
    });
    expect(windowed.map((b) => b.month)).toEqual(['2026-03', '2026-02']);
  });
});

describe('formatMonthLabel', () => {
  it('renders a human month label', () => {
    expect(formatMonthLabel('2026-03')).toBe('March 2026');
    expect(formatMonthLabel('2026-01')).toBe('January 2026');
  });

  it('names the consolidated block All Time rather than a month', () => {
    expect(formatMonthLabel(ALL_TIME_MONTH)).toBe('All Time');
  });

  it('reads a day window back as the two dates it covers', () => {
    expect(formatMonthLabel(rangeMonthKey('2026-11-07', '2026-11-30'))).toBe(
      'Nov 7, 2026 — Nov 30, 2026'
    );
  });
});

/**
 * A day window — "7 Nov → today" — is the case the month statement could not
 * answer: a month bucket cannot be split back into days, so the window is
 * walked from the ledger itself.
 */
describe('rangeStatement', () => {
  const scope = [{ id: 'lab-1', name: 'Al-Noor Clinic' }];
  const input = {
    invoices: INVOICES,
    advancePayments: ADVANCES,
    accountAdjustments: ADJUSTMENTS,
  };
  const build = (from: string, to: string, clinics = scope, exclude?: string[]) =>
    rangeStatement(input, { from, to, clinics, exclude });

  it('counts only the cases and receipts dated inside the window', () => {
    const [row] = build('2026-03-05', '2026-03-31')[0].rows;
    /* The 25,000 invoice (2 Mar) and the 15,000 settlement (4 Mar) both fall
       before the window; only the 3,000 credit note (15 Mar) moved inside it. */
    expect(row.cases_billed).toBe(0);
    expect(row.billed).toBe(0);
    expect(row.collected).toBe(3000);
  });

  it('opens at the balance every posting before the first date leaves', () => {
    const [row] = build('2026-03-05', '2026-03-31')[0].rows;
    // 40,000 invoice - 10,000 advance + 25,000 invoice - 15,000 settlement.
    expect(row.opening_balance).toBe(40000);
    expect(row.closing_balance).toBe(37000);
  });

  it('keeps the advance wallet in step with the window', () => {
    const [row] = build('2026-03-05', '2026-03-31')[0].rows;
    // 10,000 deposited before the window, 5,000 of it applied inside (10 Mar).
    expect(row.advance_applied).toBe(5000);
    expect(row.advance_credit).toBe(5000);
  });

  it('agrees with the month statement when the window is a whole month', () => {
    const [block] = build('2026-03-01', '2026-03-31');
    const marchRow = march.rows.find((r) => r.lab_id === 'lab-1')!;
    expect(block.totals.cases_billed).toBe(marchRow.cases_billed);
    expect(block.totals.billed).toBe(marchRow.billed);
    expect(block.totals.collected).toBe(marchRow.collected);
    expect(block.totals.opening_balance).toBe(marchRow.opening_balance);
    expect(block.totals.closing_balance).toBe(marchRow.closing_balance);
  });

  it('keeps a silent clinic as a zero row and drops the excluded ones', () => {
    const rows = build('2026-03-05', '2026-03-31', [
      ...scope,
      { id: 'lab-2', name: 'Second Clinic' },
    ])[0].rows;
    const second = rows.find((r) => r.lab_id === 'lab-2')!;
    expect(second.billed).toBe(0);
    expect(second.opening_balance).toBe(0);

    expect(build('2026-03-05', '2026-03-31', scope, ['lab-1'])).toEqual([]);
  });

  it('has no statement when the window is unbounded on both sides', () => {
    expect(build('', '')).toEqual([]);
  });
});
