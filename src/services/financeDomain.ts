import { 
  Invoice, 
  PaymentRecord, 
  AdvancePayment, 
  AccountAdjustment, 
  JournalEntry, 
  JournalLine, 
  PaymentAllocation,
  InvoiceStatusV2
} from '../types';
import { getTodayStr, getNowStamp } from '../utils/dateUtils';

export const ACCOUNT_CODES = {
  CASH_BANK: { code: '1010', name: 'Cash & Bank Clearing', type: 'asset' as const },
  ACCOUNTS_RECEIVABLE: { code: '1100', name: 'Accounts Receivable (Dental Clinics)', type: 'asset' as const },
  CUSTOMER_ADVANCES: { code: '2100', name: 'Clinic Advance Deposits (Unapplied Credit)', type: 'liability' as const },
  LAB_REVENUE: { code: '4010', name: 'Dental Prosthetics Revenue', type: 'revenue' as const },
  ADJUSTMENTS_WAIVERS: { code: '4090', name: 'Discounts, Waivers & Credit Notes', type: 'expense' as const },
  BAD_DEBT: { code: '6050', name: 'Bad Debt Write-Off', type: 'expense' as const },
  REFUND_CLEARING: { code: '2110', name: 'Refunds Payable', type: 'liability' as const }
};

export const formatPKR = (amount: number): string => {
  /* Two decimals ONLY when the amount carries paisa. Rounding every figure to
     the rupee made a statement's printed rows fail to add up to its printed
     closing - each row was rounded on its own - and disagreed with the same
     statement's PDF, which prints 2dp. Whole-rupee figures stay clean. */
  const safe = isNaN(amount) ? 0 : Math.round((amount + Number.EPSILON) * 100) / 100;
  const hasPaisa = Math.abs(safe - Math.round(safe)) >= 0.005;
  return `PKR ${safe.toLocaleString('en-US', hasPaisa ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : undefined)}`;
};

/**
 * A receipt's typed reference as ONE label: `Ref: TX-9911`.
 *
 * The cashier is free to type the label themselves, and enough of them type
 * "Ref. Kamalia ..." into the reference field that prefixing it blindly printed
 * "Ref: Ref. Kamalia ..." on the ledger row. The leading ref word is dropped and
 * a single `Ref:` is put back, so the row never says it twice.
 *
 * Only a real separator after the word counts: a reference that merely STARTS
 * with those letters ("Refund-1234") is left untouched.
 */
export const paymentReferenceLabel = (raw?: string): string => {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const unlabelled = value.replace(/^ref(?:erence)?(?:\s*[:.\-\u2013\u2014]\s*|\s+)/i, '').trim();
  return unlabelled ? `Ref: ${unlabelled}` : '';
};

/**
 * WHAT A CLINIC STILL OWES ON AN INVOICE.
 *
 * One function, because this used to be written out at seventeen sites in two
 * incompatible forms and the two forms had already drifted apart:
 *
 *     final_amount - amount_paid                          (16 sites)
 *     final_amount - amount_paid - credit_notes_total     (17 sites)
 *
 * Both were live. The credit-netting form was right — it is what
 * `useTransactionCommands` charges against, so it is the number the payment
 * engine will actually accept. The plain form is what the invoice register,
 * the dashboard's Outstanding KPI and the printed statement showed, so after a
 * credit note was issued the register overstated what was owed, the KPI
 * overstated it, the CSV export overstated it, and "Bulk mark paid" posted a
 * DIFFERENT amount from the row it was clicked on.
 *
 * A credit note is money the lab gave back. Leaving it out of the balance is
 * not a display inconsistency; it is a wrong number in the one place an
 * operator decides who to chase for money.
 *
 * Clamped at zero: an over-credited invoice owes nothing, not a negative
 * amount that would read as a payable in the operator's favour.
 */
export const invoiceBalanceDue = (invoice: {
  final_amount?: number;
  amount_paid?: number;
  credit_notes_total?: number;
}): number =>
  Math.max(
    0,
    (invoice.final_amount || 0) - (invoice.amount_paid || 0) - (invoice.credit_notes_total || 0),
  );

/**
 * The advance's unapplied credit, tolerating rows written before the
 * remaining_amount column existed (amount - allocated is the legacy truth).
 * One fallback for every reader, so the wallet cannot disagree with itself.
 */
export const advanceRemaining = (advance: {
  remaining_amount?: number;
  amount?: number;
  allocated_amount?: number;
}): number => {
  const raw =
    typeof advance.remaining_amount === 'number' && Number.isFinite(advance.remaining_amount)
      ? advance.remaining_amount
      : (advance.amount || 0) - (advance.allocated_amount || 0);
  return Number.isFinite(raw) ? Math.max(0, roundMoney(raw)) : 0;
};

/**
 * WHERE AN INVOICE STANDS — settled, partly received, or untouched.
 *
 * One rule, derived from the balance above, because this question is asked on
 * the General Ledger badge, the invoice register, the printed invoice, the
 * header's invoice pill, the sidebar's unpaid count and the reminder sweeps.
 * Each of those used to answer it from the stored `payment_status`, which
 * drifts the moment a credit note or a corrected payment moves the money
 * without rewriting the denormalised column — so the ledger could call an
 * invoice settled while the register beside it called the same invoice owed.
 *
 * Both the decision AND the words are shared: the ledger badge, the register
 * chip and the printed invoice all say Paid / Partial / Unpaid, so an
 * operator comparing a screen with the paper reads the same three words.
 * (The printed invoice used to say "Full" and the register "Part paid" for
 * the very same invoice.)
 */
export type InvoiceSettlementState = 'paid' | 'partial' | 'unpaid';

/** The words every settlement surface prints for those three states. */
export const SETTLEMENT_LABEL: Record<InvoiceSettlementState, 'Paid' | 'Partial' | 'Unpaid'> = {
  paid: 'Paid',
  partial: 'Partial',
  unpaid: 'Unpaid',
};

/** The three-state decision, on a balance and the money received so far. */
export const settlementStateFrom = (
  balance: number,
  paid: number,
): InvoiceSettlementState => {
  if (balance <= 0) return 'paid';
  return paid > 0 ? 'partial' : 'unpaid';
};

export const invoiceSettlementStatus = (invoice: {
  final_amount?: number;
  amount_paid?: number;
  credit_notes_total?: number;
}): InvoiceSettlementState => settlementStateFrom(invoiceBalanceDue(invoice), invoice.amount_paid || 0);

/**
 * What a PARTLY paid invoice still has to receive: its shortfall, or 0.
 *
 * The statement prints both figures in the amount cell for such an invoice —
 * the full total struck through and this one beside it — so the true total
 * stays on the paper (the rows still add up to "invoices this period") while
 * the clinic can see what is actually still coming.
 *
 * One predicate because the sheet prints these two figures and the paginator
 * prices the cell they print in. A settled invoice is left out (nothing is
 * still to receive) and so is an untouched one (its total is the whole
 * story, and no struck figure would be true).
 */
export const partlyPaidAmount = (invoice: {
  final_amount?: number;
  amount_paid?: number;
  credit_notes_total?: number;
}): number => {
  const due = invoiceBalanceDue(invoice);
  return due > 0 && (invoice.amount_paid || 0) > 0 ? due : 0;
};

/**
 * The settlement PILL printed UNDER a ledger row's case capsule — the paper's
 * form of the on-screen Paid / Partial / Unpaid chip.
 *
 * The pill states the settlement and NOTHING else. It used to spell the
 * outstanding amount into the strip under the capsule (`Partial · PKR 8,000
 * outstanding`), which repeated a figure the money columns already answer and
 * made a printed statement read like a dunning letter; the screen has always
 * shown just the word. One shape, so the paper cannot drift from the preview.
 *
 * Kept out of the React badge because the PDF is built away from the page, and
 * kept here because the words are SETTLEMENT_LABEL's: a statement and the
 * screen it was exported from must never name the same invoice differently.
 */
export interface SettlementPill {
  status: InvoiceSettlementState;
  /** `Paid` / `Partial` / `Unpaid` — the pill's word, printed upper-case. */
  label: string;
  /** `Paid on 06-Oct-2026`, shown beside the pill once the money is in full. */
  paidOnLabel?: string;
}

export const settlementPill = (
  status: InvoiceSettlementState,
  paidOnLabel?: string,
): SettlementPill => ({
  status,
  label: SETTLEMENT_LABEL[status],
  /* A date only means something when the invoice is actually settled — a
     part-paid invoice gets its pill and no date. */
  paidOnLabel: status === 'paid' ? paidOnLabel : undefined,
});

export const generateId = (prefix: string): string => {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}`;
};

/**
 * Has money actually been received against this invoice?
 *
 * Reads the payment rows rather than `amount_paid`, which is a stored total
 * that can drift from them. A payment row exists only while the money is
 * really there: deleting a voucher deletes the row, so the invoice falls back
 * to unpaid on its own. There is no "reversed but still present" state — that
 * flag is gone, and with it the ledger rows that used to survive a reversal.
 */
export const hasLivePayment = (invoice: { payments?: unknown[] }): boolean =>
  (invoice.payments || []).length > 0;

/**
 * One journal side, summed WITHOUT coercion: a missing value is 0, but a
 * NaN/Infinity is kept as NaN so the check can refuse it. `(l.debit || 0)`
 * turned a NaN line into zero and declared the journal balanced.
 */
const sumJournalSide = (lines: JournalLine[], side: 'debit' | 'credit'): number =>
  lines.reduce((sum, line) => {
    const value = line[side];
    if (value === undefined || value === null) return sum;
    return sum + (Number.isFinite(value) ? value : NaN);
  }, 0);

/**
 * Does this set of journal lines balance (Sum of Debits === Sum of Credits)?
 *
 * The boolean PREDICATE, for the journal inspector: a posting on screen can
 * legitimately be unbalanced while it is being read, and the banner has to
 * report that. Everything that WRITES a journal uses `assertJournalBalanced`.
 */
export const isJournalBalanced = (lines: JournalLine[]): boolean => {
  const totalDebits = sumJournalSide(lines, 'debit');
  const totalCredits = sumJournalSide(lines, 'credit');
  return (
    Number.isFinite(totalDebits) &&
    Number.isFinite(totalCredits) &&
    Math.abs(totalDebits - totalCredits) < 0.01
  );
};

/**
 * Validate that journal lines strictly balance, and THROW when they do not.
 *
 * A journal that does not balance is a bug in the caller, and persisting it
 * corrupts every balance computed from it later. It used to return a boolean
 * that all five journal builders ignored, so the name promised enforcement
 * and delivered a no-op: an unbalanced builder would have shipped silently.
 */
export const assertJournalBalanced = (lines: JournalLine[]): void => {
  if (isJournalBalanced(lines)) return;
  const debit = sumJournalSide(lines, 'debit');
  const credit = sumJournalSide(lines, 'credit');
  throw new Error(`Unbalanced journal: debits ${debit} ≠ credits ${credit}`);
};

/** Former name of `assertJournalBalanced`; kept for existing builder calls. */
export const assertBalancedOrThrow = (lines: JournalLine[]): void =>
  assertJournalBalanced(lines);

/**
 * Round a money value to 2 decimal places (half-away-from-zero, not IEEE
 * banker's rounding). THE single money-rounding policy for the app: PKR has
 * no circulating subunit, so every money boundary (totals, payments,
 * journals, reports) goes through this instead of ad-hoc float arithmetic —
 * it kills the 0.30000000000000004-class drift that REAL storage accumulates.
 */
export const roundMoney = (amount: number): number => {
  if (!Number.isFinite(amount)) return 0;
  return Math.round((amount + Number.EPSILON) * 100) / 100;
};

/**
 * A money value at a COMMAND boundary: finite and positive, or refused.
 *
 * `roundMoney` is deliberately tolerant because display code must render
 * whatever is stored. A command is different: a NaN or negative amount is a
 * caller bug, and coercing it to zero (or letting it through) writes a receipt
 * for nothing, a journal that cannot balance, or a month snapshot frozen as 0.
 * Throwing here means the bad value stops before any document exists.
 */
export const requireMoney = (amount: number, label = 'Amount'): number => {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new Error(`${label} must be a finite amount.`);
  }
  if (amount <= 0) {
    throw new Error(`${label} must be greater than zero.`);
  }
  return roundMoney(amount);
};

/**
 * Derive authoritative invoice status based on charges, payments, and credit notes
 */
export const deriveInvoiceStatus = (
  finalAmount: number,
  amountPaid: number,
  dueDate: string,
  creditNotes = 0,
  isDisputed = false,
  isVoided = false
): InvoiceStatusV2 => {
  if (isVoided) return 'voided';
  if (isDisputed) return 'disputed';

  const effectiveNet = Math.max(0, finalAmount - creditNotes);
  const balance = Math.max(0, effectiveNet - amountPaid);

  if (balance <= 0) return 'paid';
  if (amountPaid > 0) return 'partially_paid';

  // Check if overdue
  if (dueDate) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const due = new Date(dueDate);
    due.setHours(0, 0, 0, 0);
    if (due < today) return 'overdue';
  }

  return 'open';
};

/**
 * The narration an invoice's issuance journal carries.
 *
 * Exported because the caption is re-derived whenever the invoice's product
 * label is corrected: the journal is the audit trail, and a caption naming a
 * product the invoice no longer charges would contradict the document it
 * describes. One formatter, both writers.
 */
export const invoiceJournalDescription = (
  invoice: Pick<Invoice, 'invoice_number' | 'case_type_name' | 'case_number'>
): string =>
  `Billing invoice ${invoice.invoice_number} for ${invoice.case_type_name} (${invoice.case_number})`;

/**
 * Build balanced journal for an Invoice issuance
 */
export const buildInvoiceJournal = (
  invoice: Invoice,
  creator = 'System'
): JournalEntry => {
  const lines: JournalLine[] = [
    {
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.code,
      account_name: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.name,
      account_type: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.type,
      debit: invoice.final_amount,
      credit: 0
    },
    {
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.LAB_REVENUE.code,
      account_name: ACCOUNT_CODES.LAB_REVENUE.name,
      account_type: ACCOUNT_CODES.LAB_REVENUE.type,
      debit: 0,
      credit: invoice.final_amount
    }
  ];

  assertBalancedOrThrow(lines);

  return {
    id: generateId('jrn'),
    journal_number: `JRN-INV-${invoice.invoice_number.replace(/[^0-9]/g, '') || `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`}`,
    date: invoice.created_at || getTodayStr(),
    event_type: 'invoice_issued',
    reference_type: 'invoice',
    reference_id: invoice.id,
    reference_number: invoice.invoice_number,
    lab_id: invoice.lab_id,
    lab_name: invoice.lab_name,
    case_id: invoice.case_id,
    case_number: invoice.case_number,
    description: invoiceJournalDescription(invoice),
    lines,
    created_at: getNowStamp(),
    created_by: creator
  };
};

/**
 * Build balanced journal for a Payment collection (with optional split allocations & unapplied advance credit remainder)
 */
export const buildPaymentJournal = (
  payment: PaymentRecord,
  allocations: PaymentAllocation[],
  unappliedAmount: number,
  creator = 'Cashier',
  /** Relational case context — pass the invoice's case, never parsed text. */
  caseRef?: { case_id?: string; case_number?: string }
): JournalEntry => {
  const totalAllocated = allocations.reduce((sum, a) => sum + a.amount, 0);
  const methodLabel = (payment.payment_method || 'bank').toUpperCase();

  const lines: JournalLine[] = [
    // 1. Debit Cash/Bank for the full received amount
    {
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.CASH_BANK.code,
      account_name: `${ACCOUNT_CODES.CASH_BANK.name} (${methodLabel})`,
      account_type: ACCOUNT_CODES.CASH_BANK.type,
      debit: payment.amount,
      credit: 0
    }
  ];

  // 2. Credit Accounts Receivable for allocated portions
  if (totalAllocated > 0) {
    lines.push({
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.code,
      account_name: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.name,
      account_type: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.type,
      debit: 0,
      credit: totalAllocated
    });
  }

  // 3. Credit Customer Advances for unapplied excess remainder
  /* The money must land somewhere: whatever was received and not allocated to
     an invoice is clinic advance credit, whether or not the caller remembered
     to state the remainder. Passing 0 here with nothing allocated used to post
     a cash debit with no credit at all (the imbalance the builder now refuses). */
  const advanceCredit =
    unappliedAmount > 0 ? unappliedAmount : Math.max(0, payment.amount - totalAllocated);
  if (advanceCredit > 0) {
    lines.push({
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.CUSTOMER_ADVANCES.code,
      account_name: ACCOUNT_CODES.CUSTOMER_ADVANCES.name,
      account_type: ACCOUNT_CODES.CUSTOMER_ADVANCES.type,
      debit: 0,
      credit: advanceCredit
    });
  }

  assertBalancedOrThrow(lines);

  return {
    id: generateId('jrn'),
    journal_number: `JRN-PAY-${payment.payment_number?.replace(/[^0-9]/g, '') || `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`}`,
    date: payment.payment_date || getTodayStr(),
    event_type: 'payment_received',
    reference_type: 'payment',
    reference_id: payment.id,
    reference_number: payment.payment_number || 'PAY',
    lab_id: payment.lab_id || '',
    lab_name: payment.lab_name || '',
    case_id: payment.case_id || caseRef?.case_id,
    case_number: payment.case_number || caseRef?.case_number,
    description: `Payment received ${payment.payment_number} via ${methodLabel}${allocations.length ? ` applied to ${allocations.map(a => a.invoice_number).join(', ')}` : ''}${unappliedAmount > 0 ? ` (+${formatPKR(unappliedAmount)} unapplied advance)` : ''}`,
    lines,
    created_at: getNowStamp(),
    created_by: creator
  };
};

/**
 * Build balanced journal for an Advance Deposit
 */
export const buildAdvanceDepositJournal = (
  advance: AdvancePayment,
  creator = 'Cashier'
): JournalEntry => {
  const methodLabel = advance.payment_method.toUpperCase();
  const lines: JournalLine[] = [
    {
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.CASH_BANK.code,
      account_name: `${ACCOUNT_CODES.CASH_BANK.name} (${methodLabel})`,
      account_type: ACCOUNT_CODES.CASH_BANK.type,
      debit: advance.amount,
      credit: 0
    },
    {
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.CUSTOMER_ADVANCES.code,
      account_name: ACCOUNT_CODES.CUSTOMER_ADVANCES.name,
      account_type: ACCOUNT_CODES.CUSTOMER_ADVANCES.type,
      debit: 0,
      credit: advance.amount
    }
  ];

  assertBalancedOrThrow(lines);

  return {
    id: generateId('jrn'),
    journal_number: `JRN-ADV-${advance.payment_number.replace(/[^0-9]/g, '') || `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`}`,
    date: advance.payment_date || getTodayStr(),
    event_type: 'advance_deposited',
    reference_type: 'advance_payment',
    reference_id: advance.id,
    reference_number: advance.payment_number,
    lab_id: advance.lab_id,
    lab_name: advance.lab_name,
    // A deposit is a clinic-level event: genuinely no case relationship yet.
    description: `Advance deposit ${advance.payment_number} received from ${advance.lab_name} via ${methodLabel}`,
    lines,
    created_at: getNowStamp(),
    created_by: creator
  };
};

/**
 * Build balanced journal for applying advance credit to an invoice
 */
export const buildApplyAdvanceJournal = (
  advanceRef: string,
  invoice: Invoice,
  amount: number,
  creator = 'Staff'
): JournalEntry => {
  const lines: JournalLine[] = [
    {
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.CUSTOMER_ADVANCES.code,
      account_name: ACCOUNT_CODES.CUSTOMER_ADVANCES.name,
      account_type: ACCOUNT_CODES.CUSTOMER_ADVANCES.type,
      debit: amount,
      credit: 0
    },
    {
      id: generateId('jline'),
      account_code: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.code,
      account_name: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.name,
      account_type: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.type,
      debit: 0,
      credit: amount
    }
  ];

  assertBalancedOrThrow(lines);

  return {
    id: generateId('jrn'),
    journal_number: `JRN-ALLOC-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    date: getTodayStr(),
    event_type: 'advance_applied',
    reference_type: 'advance_allocation',
    reference_id: invoice.id,
    reference_number: invoice.invoice_number,
    lab_id: invoice.lab_id,
    lab_name: invoice.lab_name,
    case_id: invoice.case_id,
    case_number: invoice.case_number,
    description: `Applied advance credit (${advanceRef}) of ${formatPKR(amount)} to invoice ${invoice.invoice_number}`,
    lines,
    created_at: getNowStamp(),
    created_by: creator
  };
};

/**
 * Build balanced journal for Credit Note / Write-off / Adjustment
 */
export const buildAdjustmentJournal = (
  adj: AccountAdjustment,
  creator = 'Manager'
): JournalEntry => {
  const isCredit = adj.type === 'credit_note' || adj.type === 'write_off';
  const isRefund = adj.type === 'refund';

  let lines: JournalLine[] = [];

  if (isCredit) {
    const account = adj.type === 'write_off' ? ACCOUNT_CODES.BAD_DEBT : ACCOUNT_CODES.ADJUSTMENTS_WAIVERS;
    lines = [
      {
        id: generateId('jline'),
        account_code: account.code,
        account_name: account.name,
        account_type: account.type,
        debit: adj.amount,
        credit: 0
      },
      {
        id: generateId('jline'),
        account_code: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.code,
        account_name: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.name,
        account_type: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.type,
        debit: 0,
        credit: adj.amount
      }
    ];
  } else if (isRefund) {
    lines = [
      {
        id: generateId('jline'),
        account_code: ACCOUNT_CODES.CUSTOMER_ADVANCES.code,
        account_name: ACCOUNT_CODES.CUSTOMER_ADVANCES.name,
        account_type: ACCOUNT_CODES.CUSTOMER_ADVANCES.type,
        debit: adj.amount,
        credit: 0
      },
      {
        id: generateId('jline'),
        account_code: ACCOUNT_CODES.CASH_BANK.code,
        account_name: ACCOUNT_CODES.CASH_BANK.name,
        account_type: ACCOUNT_CODES.CASH_BANK.type,
        debit: 0,
        credit: adj.amount
      }
    ];
  } else {
    // Debit Adjustment (e.g. rush surcharge or courier debit)
    lines = [
      {
        id: generateId('jline'),
        account_code: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.code,
        account_name: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.name,
        account_type: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.type,
        debit: adj.amount,
        credit: 0
      },
      {
        id: generateId('jline'),
        account_code: ACCOUNT_CODES.LAB_REVENUE.code,
        account_name: ACCOUNT_CODES.LAB_REVENUE.name,
        account_type: ACCOUNT_CODES.LAB_REVENUE.type,
        debit: 0,
        credit: adj.amount
      }
    ];
  }

  assertBalancedOrThrow(lines);

  return {
    id: generateId('jrn'),
    journal_number: `JRN-ADJ-${adj.adjustment_number.replace(/[^0-9]/g, '') || `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`}`,
    date: adj.date || getTodayStr(),
    event_type: adj.type,
    reference_type: 'adjustment',
    reference_id: adj.id,
    reference_number: adj.adjustment_number,
    lab_id: adj.lab_id,
    lab_name: adj.lab_name,
    // Case context flows through the adjustment's invoice when present.
    case_id: adj.case_id,
    case_number: adj.case_number,
    description: `${adj.type.replace('_', ' ').toUpperCase()}: ${adj.reason}`,
    lines,
    created_at: getNowStamp(),
    created_by: creator
  };
};
