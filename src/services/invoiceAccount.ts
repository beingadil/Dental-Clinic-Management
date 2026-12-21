import type {
  AccountAdjustment,
  AdvancePayment,
  DentalLab,
  Invoice,
  PaymentRecord,
} from '../types';
import { roundMoney } from './financeDomain';
import { isAdvanceAppliedPayment } from './monthlyStatement';
import { getTodayStr } from '../utils/dateUtils';

/**
 * The clinic's account position around one invoice, or for a statement period.
 *
 * An invoice is not just its own line: a clinic that has left an advance
 * deposit with us is in credit before the invoice is raised, and the invoice
 * has to say so or the printed closing balance reads as if the deposit never
 * existed. The same applies the other way round — a clinic carrying unpaid
 * earlier invoices does not owe only today's work.
 *
 * The arithmetic follows the ledger's sign convention:
 *   positive = the clinic owes us (Dr), negative = we owe the clinic (Cr).
 *
 * Two rules keep the printed statement reconcilable:
 *
 *  1. The opening balance is dated, never derived. It is every posting strictly
 *     before the period start, so a receipt banked inside the period can never
 *     be pulled backwards and printed as "opening credit". The old batch code
 *     built the opening by removing the selected invoices from TODAY'S net
 *     balance, which moved the closing correctly but invented an opening.
 *
 *  2. A receipt is posted once, when it is received. An advance deposit posts
 *     a credit when it is banked; applying it to an invoice is a 0/0 memo. So
 *     the receipt belongs in "Advance received this period" and the application
 *     is shown as a note that changes no figure.
 */
export interface InvoiceAccountPosition {
  /** Balance brought forward: every posting strictly before the period start. */
  openingBalance: number;
  /**
   * Advance already held at the period start and included INSIDE
   * `openingBalance`. Printed as a child line so the reader can see the deposit
   * without adding it a second time.
   */
  advanceDeposit: number;
  /** Advance credit applied to these invoices in the period (a 0/0 memo). */
  advanceApplied: number;
  /** Invoices raised in the period (or this invoice on a single invoice). */
  invoiceAmount: number;
  /** Cash / bank / cheque received in the period, excluding advance allocations. */
  cashPaid: number;
  /** Advance deposits received in the period. */
  advanceReceived: number;
  /** Credit notes posted in the period. */
  creditNotes: number;
  /** Debit adjustments / refunds posted in the period. */
  debitNotes: number;
  /** Opening + invoices − receipts − advances − credit notes + debit notes. */
  closingBalance: number;
  /**
   * Advance still unallocated at the period end. It is money held on account:
   * the balance may already be reduced by it (when it was received in the
   * period) but the invoices it could settle still show as unpaid.
   */
  unallocatedAdvance: number;
  /** The window this position was measured over; null for a single invoice. */
  period?: { from: string; to: string } | null;
  /**
   * True when the ticked invoices are narrower than the period's own.
   *
   * The block covers the invoices it prints: the invoice line is what they
   * were raised for, the receipts and notes are the postings against them, and
   * the closing balance is those rows added up. Opening is the clinic's
   * position brought forward. With every invoice of the period ticked the sum
   * is the General Ledger's closing balance, so the two agree in the default
   * case; a narrower statement says so in the footnote, because its closing
   * figure is then the printed invoices' position rather than the ledger's.
   */
  selectionLimited?: boolean;
}

export interface InvoiceAccountInput {
  invoice: Invoice;
  invoices?: Invoice[] | null;
  advancePayments?: AdvancePayment[] | null;
  accountAdjustments?: AccountAdjustment[] | null;
  labs?: Pick<DentalLab, 'id' | 'opening_balance' | 'opening_balance_type' | 'created_at'>[] | null;
}

export interface StatementAccountInput {
  /** The clinic the statement is for. */
  labId: string;
  /** Everything the clinic has, and the source of the period's postings. */
  invoices?: Invoice[] | null;
  /**
   * The invoices ticked to print. It narrows the invoice line only — the amount
   * this period and the advance applications against those invoices — so the
   * figure follows the tick boxes and the status tab. Opening, receipts and the
   * closing balance stay the clinic's period position (the General Ledger's
   * figure) whatever is ticked.
   */
  selectedInvoiceIds?: string[] | null;
  advancePayments?: AdvancePayment[] | null;
  accountAdjustments?: AccountAdjustment[] | null;
  labs?: Pick<DentalLab, 'id' | 'opening_balance' | 'opening_balance_type' | 'created_at'>[] | null;
  /** 'YYYY-MM-DD'. Empty means unbounded on that side. */
  period: { from: string; to: string };
}

// ─────────────────────────────────────────────────────────────── day helpers

const dayOf = (value?: string): string => {
  const match = (value || '').trim().match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : '';
};

const invoiceDayOf = (invoice: Invoice): string =>
  dayOf(invoice.created_at) || dayOf(invoice.issue_date) || getTodayStr();

const paymentDayOf = (payment: PaymentRecord, invoice: Invoice): string =>
  dayOf(payment.payment_date) || invoiceDayOf(invoice);

const advanceDayOf = (advance: AdvancePayment): string =>
  dayOf(advance.payment_date) || dayOf(advance.created_at) || getTodayStr();

const adjustmentDayOf = (adjustment: AccountAdjustment): string =>
  dayOf(adjustment.date) || dayOf(adjustment.created_at) || getTodayStr();

type LabPick = Pick<DentalLab, 'id' | 'opening_balance' | 'opening_balance_type' | 'created_at'>;

type Posting = {
  day: string;
  /** The ledger effect: debit increases what the clinic owes, credit reduces it. */
  debit: number;
  credit: number;
  type: 'opening' | 'invoice' | 'payment' | 'advance' | 'credit_note' | 'debit_note';
  invoiceId?: string;
  advanceId?: string;
};

/** Advance-allocation payments are 0/0 memos in the ledger. */
const isAllocation = (payment: PaymentRecord): boolean => isAdvanceAppliedPayment(payment);

/**
 * Every posting that can move a clinic's receivable, in the same shape and with
 * the same business dates as `buildLedgerEntries`.
 *
 * Kept local rather than calling the engine because the statement also needs
 * the *components* of each period movement (invoices, receipts, deposits,
 * notes) and a historical unallocated-advance figure — the engine publishes a
 * running balance, not that breakdown. The day rules are the engine's own:
 * invoices post at `created_at` (not the rewritten issue date), deposits and
 * payments at their business date, and an opening balance at the clinic's
 * creation so it lands before every invoice.
 */
const buildPostings = (input: {
  labId: string;
  invoices?: Invoice[] | null;
  advancePayments?: AdvancePayment[] | null;
  accountAdjustments?: AccountAdjustment[] | null;
  lab?: LabPick | null;
}): Posting[] => {
  const { labId, invoices, advancePayments, accountAdjustments, lab } = input;
  const postings: Posting[] = [];

  const opening = lab?.opening_balance || 0;
  if (opening > 0) {
    postings.push({
      /* A clinic's opening balance is money carried in BEFORE the system, so
         it belongs in every period's brought-forward figure. Dating it at
         `created_at` (as the ledger engine does) would make a statement that
         covers the clinic's first month print it as an unexplained movement
         with no line to show it. */
      day: '0000-01-01',
      debit: lab?.opening_balance_type === 'credit' ? 0 : opening,
      credit: lab?.opening_balance_type === 'credit' ? opening : 0,
      type: 'opening',
    });
  }

  (invoices || []).forEach((invoice) => {
    if (invoice.lab_id !== labId) return;
    postings.push({
      day: invoiceDayOf(invoice),
      debit: invoice.final_amount || 0,
      credit: 0,
      type: 'invoice',
      invoiceId: invoice.id,
    });
    (invoice.payments || []).forEach((payment) => {
      if (isAllocation(payment)) return; // the deposit already posted the credit
      postings.push({
        day: paymentDayOf(payment, invoice),
        debit: 0,
        credit: payment.amount || 0,
        type: 'payment',
        invoiceId: invoice.id,
      });
    });
  });

  (advancePayments || []).forEach((advance) => {
    if (advance.lab_id !== labId) return;
    postings.push({
      day: advanceDayOf(advance),
      debit: 0,
      credit: advance.amount || 0,
      type: 'advance',
      advanceId: advance.id,
    });
  });

  (accountAdjustments || []).forEach((adjustment) => {
    if (adjustment.lab_id !== labId) return;
    // A write-off is a credit (the receivable is given up), like the ledger
    // engine and the journal builder already treat it.
    const isCredit = adjustment.type === 'credit_note' || adjustment.type === 'write_off';
    postings.push({
      day: adjustmentDayOf(adjustment),
      debit: isCredit ? 0 : adjustment.amount || 0,
      credit: isCredit ? adjustment.amount || 0 : 0,
      type: isCredit ? 'credit_note' : 'debit_note',
      invoiceId: adjustment.invoice_id,
    });
  });

  return postings;
};

const effectOf = (posting: Posting): number => (posting.debit || 0) - (posting.credit || 0);

const sumPostings = (postings: Posting[], keep: (posting: Posting) => boolean): number =>
  roundMoney(postings.reduce((sum, posting) => (keep(posting) ? sum + effectOf(posting) : sum), 0));

const sumType = (
  postings: Posting[],
  type: Posting['type'],
  keep: (posting: Posting) => boolean = () => true,
): number =>
  roundMoney(
    postings.reduce(
      (sum, posting) =>
        posting.type === type && keep(posting) ? sum + (posting.debit || posting.credit || 0) : sum,
      0,
    ),
  );

/** Every advance application dated before (or up to) a day for ONE clinic. */
const advanceApplications = (
  labId: string,
  invoices: Invoice[] | null | undefined,
  keep: (day: string, payment: PaymentRecord) => boolean,
): number => {
  let total = 0;
  (invoices || []).forEach((invoice) => {
    if (invoice.lab_id !== labId) return;
    (invoice.payments || []).forEach((payment) => {
      if (!isAllocation(payment)) return;
      if (keep(paymentDayOf(payment, invoice), payment)) total += payment.amount || 0;
    });
  });
  return roundMoney(total);
};

/** Unallocated advance held at a date: deposits received − applications made. */
const advanceWallet = (input: {
  labId: string;
  invoices?: Invoice[] | null;
  advancePayments?: AdvancePayment[] | null;
  /** Include every posting up to and including this day; '' = no upper bound. */
  through?: string;
  /** Only postings strictly before this day; '' = no lower bound. */
  before?: string;
}): number => {
  const { labId, invoices, advancePayments, through = '', before = '' } = input;
  let received = 0;
  (advancePayments || []).forEach((advance) => {
    if (advance.lab_id !== labId) return;
    const day = advanceDayOf(advance);
    if (before && day >= before) return;
    if (through && day > through) return;
    received += advance.amount || 0;
  });
  const applied = advanceApplications(labId, invoices, (day) => {
    if (before && day >= before) return false;
    if (through && day > through) return false;
    return true;
  });
  return Math.max(0, roundMoney(received - applied));
};

const labOf = (labs: LabPick[] | null | undefined, labId: string): LabPick | null =>
  (labs || []).find((lab) => lab.id === labId) || null;

// ───────────────────────────────────────────────────────── single invoice

export const buildInvoiceAccountPosition = ({
  invoice,
  invoices,
  advancePayments,
  accountAdjustments,
  labs,
}: InvoiceAccountInput): InvoiceAccountPosition => {
  /* Booking day, not the printed issue date. `issue_date` is rewritten from a
     case's delivery date, so using it here would pull later invoices and
     advances into this invoice's opening balance. The ledger posts invoices at
     `created_at`; the account position has to use the same day. */
  const invoiceDay = invoiceDayOf(invoice);
  const postings = buildPostings({
    labId: invoice.lab_id,
    invoices,
    advancePayments,
    accountAdjustments,
    lab: labOf(labs, invoice.lab_id),
  });

  /* Opening = everything posted before the invoice day. Other invoices and
     notes dated on the same day are treated as already on the account (we
     cannot order two papers raised the same day), but RECEIPTS on the day are
     not: they are this period's money and are printed on their own line. That
     distinction is the bug the old block had — a same-day deposit was netted
     into the opening, so the sheet claimed the clinic was in credit before the
     invoice existed. */
  const sameDayCharges = roundMoney(
    postings.reduce((sum, posting) => {
      if (posting.day !== invoiceDay) return sum;
      if (posting.invoiceId === invoice.id) return sum;
      if (posting.type !== 'invoice' && posting.type !== 'credit_note' && posting.type !== 'debit_note') {
        return sum;
      }
      return sum + effectOf(posting);
    }, 0),
  );
  const opening = roundMoney(
    sumPostings(postings, (posting) => posting.day < invoiceDay) + sameDayCharges,
  );

  const invoiceAmount = roundMoney(invoice.final_amount || 0);

  /* Advance allocations to this invoice are memos: the deposit already posted
     the credit. The stored paid total is the invoice's truth, so only the
     advance slice is removed from cash. */
  const advanceApplied = advanceApplications(
    invoice.lab_id,
    [invoice],
    () => true,
  );
  const cashPaid = roundMoney(Math.max(0, (invoice.amount_paid || 0) - advanceApplied));

  /* The deposit behind an application is counted where it lives. One dated
     before the invoice day already sits inside the opening balance; one
     banked on or after it does not, so the applied part has to print as a
     receipt or the closing balance reads as if the invoice was never
     settled (the line items say Paid 5,000 / Balance 5,000 while the block
     closed on the full invoice). The wallet at the invoice day is the credit
     the opening already carries, so only what the applied amount cannot
     draw from it is new money. Same-day deposits keep their own line. */
  const walletAtStart = advanceWallet({
    labId: invoice.lab_id,
    invoices,
    advancePayments,
    before: invoiceDay,
  });
  const sameDayAdvance = sumType(
    postings,
    'advance',
    (posting) => posting.day === invoiceDay,
  );
  const advanceReceived = roundMoney(
    sameDayAdvance + Math.max(0, advanceApplied - walletAtStart - sameDayAdvance),
  );

  const tiedCredits = sumType(postings, 'credit_note', (posting) => posting.invoiceId === invoice.id);
  const tiedDebits = sumType(postings, 'debit_note', (posting) => posting.invoiceId === invoice.id);
  const creditNotes = roundMoney(invoice.credit_notes_total || tiedCredits);

  const closingBalance = roundMoney(
    opening + invoiceAmount - cashPaid - advanceReceived - creditNotes + tiedDebits,
  );

  /* Only the credit that is actually an advance deposit is labelled as such.
     A clinic can also be in credit from its own opening balance; that is still
     a credit opening, just not an advance. */
  const advanceDeposit =
    opening < 0 ? roundMoney(Math.min(-opening, walletAtStart)) : 0;

  /* What is still in the wallet right now. `remaining_amount` is the stored,
     authoritative figure; fall back to the dated walk only for clinics whose
     advance rows predate that column. */
  const clinicAdvances = (advancePayments || []).filter(
    (advance) => advance.lab_id === invoice.lab_id,
  );
  const storedWallet = roundMoney(
    clinicAdvances.reduce(
      (sum, advance) =>
        sum +
        (typeof advance.remaining_amount === 'number'
          ? advance.remaining_amount
          : Math.max(0, (advance.amount || 0) - (advance.allocated_amount || 0))),
      0,
    ),
  );

  return {
    openingBalance: opening,
    advanceDeposit,
    advanceApplied: roundMoney(advanceApplied),
    invoiceAmount,
    cashPaid,
    advanceReceived,
    creditNotes,
    debitNotes: tiedDebits,
    closingBalance,
    unallocatedAdvance: Math.max(
      0,
      roundMoney(
        clinicAdvances.length > 0
          ? storedWallet
          : advanceWallet({
              labId: invoice.lab_id,
              invoices,
              advancePayments,
            }),
      ),
    ),
    period: { from: invoiceDay, to: invoiceDay },
  };
};

// ───────────────────────────────────────────────────── statement period

/**
 * The account position printed above a statement's totals.
 *
 * One reading: the clinic's period position. `openingBalance` is the ledger
 * balance strictly before `from`, every movement line is a posting inside
 * `[from, to]`, and `closingBalance` is the ledger at `to` — the same balance
 * the General Ledger shows for that clinic and period.
 *
 * The block follows the tick boxes (`selectedInvoiceIds`), because a statement
 * is read as a document about the invoices it prints: untick December's
 * invoice and the closing balance has to move with it. So the invoice line is
 * those invoices' own charge, the receipts and notes lines are the postings
 * against them (plus receipts this period against invoices from before the
 * period, which no printed invoice can show), and the closing balance is those
 * rows added up. When the whole period is ticked nothing is excluded and the
 * sum is the General Ledger's closing balance for that clinic and period.
 */
export const buildStatementAccountPosition = ({
  labId,
  invoices,
  selectedInvoiceIds,
  advancePayments,
  accountAdjustments,
  labs,
  period,
}: StatementAccountInput): InvoiceAccountPosition => {
  const from = dayOf(period?.from);
  const to = dayOf(period?.to);

  const selectedSet =
    selectedInvoiceIds && selectedInvoiceIds.length > 0
      ? new Set(selectedInvoiceIds)
      : null;

  const postings = buildPostings({
    labId,
    invoices,
    advancePayments,
    accountAdjustments,
    lab: labOf(labs, labId),
  });

  const inPeriod = (posting: Posting) =>
    (!from || posting.day >= from) && (!to || posting.day <= to);

  /* An unbounded start means "the whole account history": nothing is brought
     forward from before the beginning EXCEPT the clinic's pre-system opening
     balance, which is dated 0000-01-01 for exactly this reason. Treating every
     posting as opening as well (the old `!from || …` test) made the opening
     equal the closing and then counted the period's invoices a second time in
     the movement lines. */
  const openingBalance = from
    ? sumPostings(postings, (posting) => posting.day < from)
    : sumPostings(postings, (posting) => posting.type === 'opening');

  /* The invoice line is what the printed invoices were RAISED for, not what is
     left on them. It used to print the outstanding figure with the receipts
     netted inside it, which left no line to explain a partly paid reference —
     and when only some invoices were ticked the numbers stopped adding up:
     the block printed a narrowed invoice line beside a full-period closing
     balance. Gross invoices + receipts + notes = closing is the arithmetic a
     reader can check by eye, and with every invoice ticked the result is still
     the ledger's own balance.

     Only the PERIOD'S own money counts. A receipt banked after `to` belongs to
     a later statement, and an advance allocation is a 0/0 memo (the deposit
     posted its credit when it was received). */
  const selection = (invoiceId?: string) =>
    selectedSet === null || selectedSet.has(invoiceId || '');
  const periodInvoiceRows = (invoices || []).filter((inv) => {
    if (inv.lab_id !== labId) return false;
    const day = invoiceDayOf(inv);
    if (from && day < from) return false;
    if (to && day > to) return false;
    return true;
  });
  const selectedInvoiceRows = periodInvoiceRows.filter((inv) => selection(inv.id));
  const untickedInvoiceRows = periodInvoiceRows.filter((inv) => !selection(inv.id));
  const receiptsOnInvoice = (inv: Invoice) =>
    roundMoney(
      (inv.payments || []).reduce((sum, payment) => {
        if (isAllocation(payment)) return sum;
        const day = paymentDayOf(payment, inv);
        if (from && day < from) return sum;
        if (to && day > to) return sum;
        return sum + (payment.amount || 0);
      }, 0),
    );
  /* Notes per invoice, summed ONCE: the unticked rows below ask for one
     invoice at a time, so rescanning every posting per invoice would make the
     statement O(invoices x postings). Each invoice's total is rounded exactly
     as the old per-invoice scan was. */
  const notesByInvoice = (type: Posting['type']) => {
    const totals = new Map<string, number>();
    postings.forEach((posting) => {
      if (posting.type !== type || posting.invoiceId === undefined || !inPeriod(posting)) {
        return;
      }
      totals.set(
        posting.invoiceId,
        (totals.get(posting.invoiceId) || 0) + (posting.debit || posting.credit || 0),
      );
    });
    totals.forEach((total, invoiceId) => totals.set(invoiceId, roundMoney(total)));
    return totals;
  };
  const creditNotesPerInvoice = notesByInvoice('credit_note');
  const debitNotesPerInvoice = notesByInvoice('debit_note');
  const creditNotesOnInvoice = (inv: Invoice) => creditNotesPerInvoice.get(inv.id) || 0;
  const debitNotesOnInvoice = (inv: Invoice) => debitNotesPerInvoice.get(inv.id) || 0;
  const sumOf = (rows: Invoice[], of: (inv: Invoice) => number) =>
    roundMoney(rows.reduce((sum, inv) => sum + of(inv), 0));

  const invoiceAmount = sumOf(selectedInvoiceRows, (inv) => inv.final_amount || 0);

  /* Receipts and notes are everything this period posted against the account,
     LESS the postings that belong to an invoice the statement does not print.
     Unticking an invoice therefore takes its charge, its receipts and its
     notes off the sheet together, and the closing moves by its own
     contribution. A receipt against an invoice from BEFORE the period stays:
     no printed invoice can account for it, and dropping it would hide money
     the clinic actually paid this month. */
  const cashPaid = roundMoney(
    sumType(postings, 'payment', inPeriod) -
      sumOf(untickedInvoiceRows, receiptsOnInvoice),
  );
  const advanceReceived = sumType(postings, 'advance', inPeriod);
  const creditNotes = roundMoney(
    sumType(postings, 'credit_note', inPeriod) -
      sumOf(untickedInvoiceRows, creditNotesOnInvoice),
  );
  const debitNotes = roundMoney(
    sumType(postings, 'debit_note', inPeriod) -
      sumOf(untickedInvoiceRows, debitNotesOnInvoice),
  );

  /* The closing is the block's own arithmetic - opening + invoices - receipts
     - advances - credit notes + debit notes - so the printed rows always add
     up to the printed closing, whatever is ticked. */
  const closingBalance = roundMoney(
    openingBalance +
      invoiceAmount -
      cashPaid -
      advanceReceived -
      creditNotes +
      debitNotes,
  );

  /* Applications are 0/0 memos, but the reader still needs to know how much of
     the period's invoices was settled from an earlier deposit. */
  const advanceApplied = advanceApplications(
    labId,
    selectedSet
      ? (invoices || []).filter((inv) => selectedSet.has(inv.id))
      : invoices,
    (day) => {
      if (from && day < from) return false;
      if (to && day > to) return false;
      return true;
    },
  );

  const walletAtStart = from
    ? advanceWallet({ labId, invoices, advancePayments, before: from })
    : 0;
  const advanceDeposit =
    openingBalance < 0
      ? roundMoney(Math.min(-openingBalance, walletAtStart))
      : 0;

  const unallocatedAdvance = advanceWallet({
    labId,
    invoices,
    advancePayments,
    through: to || '',
  });

  /* The tick boxes and the status tab choose which invoices the statement
     covers, so its closing balance is those invoices' position. Say so on the
     paper only when the run is genuinely narrower than the period's invoices —
     an All Time run that ticked everything prints no footnote. */
  const selectionLimited =
    selectedSet !== null &&
    (invoices || [])
      .filter((inv) => inv.lab_id === labId)
      .some((inv) => {
        const day = invoiceDayOf(inv);
        const inPeriod = (!from || day >= from) && (!to || day <= to);
        return inPeriod && !selectedSet.has(inv.id);
      });

  return {
    openingBalance,
    advanceDeposit,
    advanceApplied,
    invoiceAmount,
    cashPaid,
    advanceReceived,
    creditNotes,
    debitNotes,
    closingBalance,
    unallocatedAdvance,
    period: { from, to },
    selectionLimited,
  };
};
