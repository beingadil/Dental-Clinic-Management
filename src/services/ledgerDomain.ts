import type {
  DentalCase,
  DentalLab,
  Invoice,
  AdvancePayment,
  AccountAdjustment,
  PaymentRecord,
  PaymentAttachment,
  LedgerEntry,
  LedgerEntryType,
  JournalEntry,
  LabFinancialSummary,
} from '../types';
import { businessTimestamp, getTodayStr } from '../utils/dateUtils';
import { invoiceSettlementStatus, paymentReferenceLabel } from './financeDomain';
import { startSpan, endSpan } from '../dev/perf';

/**
 * Ledger domain — pure financial views extracted from AppContext (audit
 * follow-up to F2): document-number generators, the per-clinic financial
 * summary, the flat payment collection, and the double-entry ledger engine.
 * Pure functions only: no React, no state, no DB. Same arithmetic, ordering
 * and id conventions as the inline implementations they replace.
 */

// ─────────────────────────────────────────────── document number generators

const maxMatch = (values: (string | undefined)[], pattern: RegExp): number => {
  let max = 0;
  for (const value of values) {
    const match = (value || '').match(pattern);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > max) max = num;
    }
  }
  return max;
};

/**
 * Highest sequence number across BOTH legacy (PAY-0009) and year-formatted
 * (PAY-2026-0009) document numbers. Slice/healed copies (PAY-2026-0009-2,
 * PAY-0012-1, …-D2) contribute their BASE sequence, so a split receipt's base
 * number is never re-issued. Counting rows instead of scanning is what made
 * the generator re-mint numbers that already existed and abort the whole sync.
 */
export const maxDocumentSeq = (numbers: (string | undefined)[], prefix: string): number => {
  // Year form first: PAY-0012-1 would otherwise read as year "0012" with
  // sequence 1 instead of base sequence 12 plus a slice suffix.
  const yearForm = new RegExp(`^${prefix}-\\d{4}-(\\d{4,})(?:-D?\\d+)?$`);
  const legacyForm = new RegExp(`^${prefix}-(\\d+)(?:-D?\\d+)?$`);
  let max = 0;
  for (const value of numbers) {
    const trimmed = (value || '').trim();
    const match = trimmed.match(yearForm) || trimmed.match(legacyForm);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > max) max = num;
    }
  }
  return max;
};

type MaybeNumbered = { case_number?: string; invoice_number?: string; payment_number?: string; adjustment_number?: string } | null | undefined;

/** Next case number DS-0001, based on the existing case list. */
export const nextCaseNumber = (cases: DentalCase[]): string => {
  const maxNum = maxMatch((cases || []).map((c) => (c as MaybeNumbered)?.case_number), /DS-(\d+)/);
  return `DS-${String(maxNum + 1).padStart(4, '0')}`;
};

/** Next invoice number INV-0001. `retiredNumbers` keeps voided invoice numbers
 *  retired, so a deleted invoice's number is never re-issued (audit F13). */
export const nextInvoiceNumber = (invoices: Invoice[], retiredNumbers: (string | undefined)[] = []): string => {
  const live = (invoices || []).map((i) => (i as MaybeNumbered)?.invoice_number);
  const maxNum = maxDocumentSeq([...live, ...retiredNumbers], 'INV');
  return `INV-${String(maxNum + 1).padStart(4, '0')}`;
};

/**
 * Next payment number PAY-0001, scanning the payments nested in invoices.
 * Mixed formats are handled: a year-formatted PAY-2026-0009 counts as sequence
 * 9 (the old /PAY-(\d+)/ read it as 2026 and handed out out-of-range numbers).
 */
export const nextPaymentNumber = (invoices: Invoice[]): string => {
  const flat: string[] = [];
  (invoices || []).forEach((inv) => (inv.payments || []).forEach((p) => flat.push(p.payment_number || '')));
  return `PAY-${String(maxDocumentSeq(flat, 'PAY') + 1).padStart(4, '0')}`;
};

/**
 * Returns the receipt/voucher base number for a stored payment number:
 * `PAY-2026-0007-2` → `PAY-2026-0007` (slice suffix stripped).
 * An unsliced independent payment like `PAY-2026-0110` is returned unchanged.
 *
 * Only strips the final part when a PAY/ADV voucher has exactly four
 * dash-parts (a slice suffix), never the year/sequence from an independent
 * payment, and never a four-part invoice number.
 *
 * Payment Receive and the General Ledger must agree on what counts as
 * "the same payment voucher", so this single shared function is used by
 * both instead of a duplicated local copy.
 */
export const receiptNumberOf = (paymentNumber?: string): string => {
  const value = paymentNumber || '';
  const parts = value.split('-');
  /* Slice suffixes are only added to PAY/ADV vouchers (PAY-2026-0005-1). An
     invoice number with four parts (INV-2026-0001) is not a slice. */
  const isSlice = parts.length === 4 && /^(PAY|ADV)$/i.test(parts[0]) && /^\d+$/.test(parts[3]);
  return isSlice ? parts.slice(0, -1).join('-') : value;
};

/**
 * Next advance number, continuing the highest SEQUENCE in use.
 *
 * The old `/ADV-(\d+)/` read the year of `ADV-2026-0005` as the sequence and
 * handed out `ADV-2027`. `maxDocumentSeq` reads both shapes as their sequence;
 * the output keeps the year shape once the ledger uses it, matching
 * `prepareAdvanceDeposit` (which mints `ADV-${year}-${seq}`).
 */
export const nextAdvanceNumber = (advances: AdvancePayment[]): string => {
  const numbers = (advances || []).map((a) => a?.payment_number);
  const next = String(maxDocumentSeq(numbers, 'ADV') + 1).padStart(4, '0');
  const yearForm = /^ADV-\d{4}-\d{4,}(?:-D?\d+)?$/;
  return numbers.some((n) => yearForm.test((n || '').trim()))
    ? `ADV-${new Date().getFullYear()}-${next}`
    : `ADV-${next}`;
};

/**
 * Next adjustment number, counted per type.
 *
 * Numbers exist in two shapes — legacy `CR-0001` and year-formatted
 * `CR-2026-0001` (credit notes mint those). `maxDocumentSeq` reads both as
 * their SEQUENCE; the old `/CR-(\d+)/` read the year as the sequence, so after
 * CR-2026-0001 the next credit note was numbered CR-2027. Once a list uses the
 * year shape, this keeps it, so a ledger never mixes formats for no reason.
 */
export const nextAdjustmentNumber = (
  /* Only type and number are read, so the DB backfill can feed raw rows
     straight in instead of duplicating the numbering rule with its own regex. */
  adjustments: { type: string; adjustment_number?: string }[],
  type: 'credit_note' | 'debit_adjustment' | 'refund',
): string => {
  const prefix = type === 'credit_note' ? 'CR' : (type === 'debit_adjustment' ? 'DR' : 'REF');
  const numbers = (adjustments || [])
    .filter((a) => a.type === type)
    .map((a) => a?.adjustment_number);
  const maxNum = maxDocumentSeq(numbers, prefix);
  const yearForm = new RegExp(`^${prefix}-\\d{4}-\\d{4,}(?:-D?\\d+)?$`);
  const next = String(maxNum + 1).padStart(4, '0');
  return numbers.some((n) => yearForm.test((n || '').trim()))
    ? `${prefix}-${new Date().getFullYear()}-${next}`
    : `${prefix}-${next}`;
};

/**
 * Give legacy adjustments the document number they never had.
 *
 * Rows created before numbering (or imported without one) printed a dash in
 * the ledger and the payments register, and could not be referenced. Each one
 * is numbered per type, continuing from the highest number already in use.
 * Returns a NEW array and the count assigned, so callers can skip a state
 * write when nothing changed.
 */
export const normaliseAdjustmentNumbers = (
  adjustments: AccountAdjustment[],
): { adjustments: AccountAdjustment[]; assigned: number } => {
  const working = [...(adjustments || [])];
  let assigned = 0;
  const normalised = working.map((adj) => {
    if ((adj.adjustment_number || '').trim()) return adj;
    const type =
      adj.type === 'debit_adjustment' ? 'debit_adjustment' : adj.type === 'refund' ? 'refund' : 'credit_note';
    const number = nextAdjustmentNumber(working, type);
    const filled: AccountAdjustment = {
      ...adj,
      adjustment_number: number,
      ...(adj.type === 'credit_note' && !(adj.credit_note_number || '').trim()
        ? { credit_note_number: number }
        : {}),
    };
    working.push(filled);
    assigned += 1;
    return filled;
  });
  return { adjustments: normalised, assigned };
};

/** The document prefix each adjustment type carries. */
const ADJUSTMENT_TYPES = ['credit_note', 'debit_adjustment', 'refund'] as const;
const adjustmentPrefix = (type: string): string =>
  type === 'debit_adjustment' ? 'DR' : type === 'refund' ? 'REF' : 'CR';

/** One planned voucher-number correction. */
export interface AdjustmentRenumberChange {
  id: string;
  lab_id: string;
  lab_name: string;
  type: AccountAdjustment['type'];
  date: string;
  amount: number;
  from: string;
  to: string;
}

/**
 * Plan the repair of legacy-shaped voucher numbers in a year-formatted ledger.
 *
 * The first backfill only understood `CR-0001`, so rows it numbered while the
 * clinic already printed `CR-2026-0001` restarted at `CR-0001`. This finds those
 * rows and continues the year series instead. It is deliberately a PLAN, not a
 * write: the caller shows every old → new pair and the user confirms before
 * anything is stored.
 *
 * Safety rules:
 * - Only a voucher type that ALREADY prints a year-formatted number is touched,
 *   so a ledger that has never used the year shape keeps its legacy numbering.
 * - Only `CR-0001`-shaped numbers are candidates; a number already in the year
 *   shape — and every other adjustment string — is never renumbered.
 * - New numbers continue above the highest sequence in use across BOTH shapes,
 *   and skip any string already held anywhere in the table, so the UNIQUE
 *   `adjustment_number` column cannot collide.
 * - Oldest first, id as tie-break, so two runs cannot produce different plans.
 */
export const planLegacyAdjustmentRenumbering = (
  adjustments: AccountAdjustment[],
): { changes: AdjustmentRenumberChange[] } => {
  const all = adjustments || [];
  const used = new Set(
    all.map((a) => (a.adjustment_number || '').trim()).filter(Boolean),
  );
  const year = new Date().getFullYear();
  const changes: AdjustmentRenumberChange[] = [];

  for (const type of ADJUSTMENT_TYPES) {
    const prefix = adjustmentPrefix(type);
    const ofType = all.filter((a) => a.type === type);
    const numbers = ofType.map((a) => (a.adjustment_number || '').trim());
    const yearShape = new RegExp(`^${prefix}-\\d{4}-\\d{4,}$`);
    const legacyShape = new RegExp(`^${prefix}-\\d{4}$`);

    /* No year-formatted voucher of this type means no format to continue. */
    if (!numbers.some((n) => yearShape.test(n))) continue;

    const candidates = ofType
      .filter((a) => legacyShape.test((a.adjustment_number || '').trim()))
      .sort(
        (a, b) =>
          String(a.created_at || a.date || '').localeCompare(String(b.created_at || b.date || '')) ||
          a.id.localeCompare(b.id),
      );
    if (!candidates.length) continue;

    let seq = maxDocumentSeq(numbers, prefix);
    for (const adj of candidates) {
      let to: string;
      do {
        seq += 1;
        to = `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
      } while (used.has(to));
      used.add(to);
      changes.push({
        id: adj.id,
        lab_id: adj.lab_id,
        lab_name: adj.lab_name,
        type: adj.type,
        date: adj.date || adj.created_at || '',
        amount: adj.amount || 0,
        from: (adj.adjustment_number || '').trim(),
        to,
      });
    }
  }

  return { changes };
};

/**
 * Carry a voucher renumbering into the journals that print it.
 *
 * A posted adjustment journal stores the voucher in `reference_number`, so
 * renumbering the adjustment alone leaves its journal (and anything reading the
 * journal) showing the retired serial. Only adjustment journals are touched,
 * and only their reference number: `journal_number` is the posting's own
 * identifier (JRN-…), not the voucher, so it stays stable like it does when an
 * adjustment's amount is corrected.
 */
export const applyAdjustmentRenumberingToJournals = (
  journals: JournalEntry[],
  changes: AdjustmentRenumberChange[],
): JournalEntry[] => {
  if (!changes.length) return journals;
  const byId = new Map(changes.map((c) => [c.id, c]));
  return (journals || []).map((journal) => {
    if (journal.reference_type !== 'adjustment') return journal;
    const change = byId.get(journal.reference_id);
    if (!change || journal.reference_number === change.to) return journal;
    return { ...journal, reference_number: change.to };
  });
};

/**
 * The voucher number of each clinic's opening balance, shared by every surface
 * that prints it — the ledger, Payment Receive and the payments report.
 *
 * The opening entry is derived from the clinic's `opening_balance` field, so
 * it never had a document number: the ledger printed the literal word
 * OPENING. Numbering clinics by creation order (id breaks ties) gives each a
 * stable OB-0001 … that all three surfaces print identically. Clinics with no
 * opening balance still consume their number, so later adding one never
 * renumbers an existing voucher.
 */
export const openingBalanceVouchers = (
  labs: Pick<DentalLab, 'id' | 'created_at'>[],
): Map<string, string> => {
  const ordered = [...(labs || [])].sort(
    (a, b) =>
      String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.id.localeCompare(b.id),
  );
  const map = new Map<string, string>();
  ordered.forEach((lab, idx) => map.set(lab.id, `OB-${String(idx + 1).padStart(4, '0')}`));
  return map;
};

// ────────────────────────────────────────────────────── payment collection

/**
 * Derived collection of all individual payment transactions across all
 * invoices, with invoice-level fields backfilled and newest-first ordering.
 */
export const collectAllPayments = (invoices: Invoice[]): PaymentRecord[] => {
  const list: PaymentRecord[] = [];
  (invoices || []).forEach((inv) => {
    (inv.payments || []).forEach((p, idx) => {
      list.push({
        ...p,
        payment_number: p.payment_number || `PAY-${String(idx + 1).padStart(4, '0')}`,
        invoice_number: p.invoice_number || inv.invoice_number,
        case_id: p.case_id || inv.case_id,
        case_number: p.case_number || inv.case_number,
        lab_id: p.lab_id || inv.lab_id,
        lab_name: p.lab_name || inv.lab_name,
        attachments: p.attachments || []
      });
    });
  });
  return list.sort((a, b) => new Date(b.payment_date).getTime() - new Date(a.payment_date).getTime());
};

// ─────────────────────────────────────────────────────── financial summary

/** Derived financial summary for one clinic/lab. */
export const buildLabFinancialSummary = (input: {
  labId: string;
  invoices: Invoice[];
  advancePayments: AdvancePayment[];
  accountAdjustments: AccountAdjustment[];
  /**
   * Clinics, for their opening balances. The opening balance is a debt the
   * clinic carried in before the system, so it adds to what is owed — the same
   * as an unpaid invoice and for the same reason.
   */
  labs?: Pick<DentalLab, 'id' | 'opening_balance' | 'opening_balance_type'>[];
}): LabFinancialSummary => {
  const { labId, invoices, advancePayments, accountAdjustments, labs } = input;

  /* Voided invoices are excluded here exactly as the ledger engine excludes
     them, so the summary and the rows it summarizes agree. */
  const labInvs = (invoices || []).filter((i) => i.lab_id === labId && i.status_v2 !== 'voided');
  const total_invoiced = labInvs.reduce((sum, inv) => sum + inv.final_amount, 0);
  const total_paid = labInvs.reduce((sum, inv) => sum + (inv.amount_paid || 0), 0);

  const clinicAdvances = (advancePayments || []).filter((a) => a.lab_id === labId);
  const total_advance_received = clinicAdvances.reduce((sum, a) => sum + a.amount, 0);
  /* `remaining_amount` is optional on older advance rows; without the
     fallback the whole summary became NaN for those clinics. */
  const advance_balance = clinicAdvances.reduce(
    (sum, a) =>
      sum +
      (typeof a.remaining_amount === 'number'
        ? a.remaining_amount
        : Math.max(0, (a.amount || 0) - (a.allocated_amount || 0))),
    0,
  );

  const clinicAdjs = (accountAdjustments || []).filter((a) => a.lab_id === labId);
  /* Write-offs reduce the receivable like a credit note, so they belong in the
     subtrahend below - leaving them out made the summary ignore them while the
     ledger rows posted them. */
  const total_credit_notes = clinicAdjs
    .filter((a) => a.type === 'credit_note' || a.type === 'write_off')
    .reduce((sum, a) => sum + a.amount, 0);
  const total_debit_adjustments = clinicAdjs.filter((a) => a.type === 'debit_adjustment' || a.type === 'refund').reduce((sum, a) => sum + a.amount, 0);

  /* The opening balance is money the clinic already owed (debit) or that we
     owed them (credit) before it was entered into the system. A debit adds to
     what is owed; a credit subtracts. It is read from the clinic rather than
     summed from rows so that editing the field moves the balance with it. */
  const openingLab = (labs || []).find((l) => l.id === labId);
  const openingAmt = openingLab?.opening_balance || 0;
  const openingIsCredit = openingLab?.opening_balance_type === 'credit';
  const opening_balance = openingIsCredit ? -openingAmt : openingAmt;

  const unpaidInvoiceAmount = Math.max(0, total_invoiced - total_paid);
  const net_balance = opening_balance + unpaidInvoiceAmount + total_debit_adjustments - advance_balance - total_credit_notes;
  const outstanding_balance = Math.max(0, net_balance);

  let payments_count = 0;
  labInvs.forEach((inv) => {
    payments_count += (inv.payments || []).length;
  });

  return {
    total_invoiced,
    total_paid,
    total_advance_received,
    advance_balance,
    total_credit_notes,
    total_debit_adjustments,
    opening_balance,
    outstanding_balance,
    net_balance,
    invoices_count: labInvs.length,
    /* Counted by the money, like every other surface: these three buckets sit
       beside `outstanding_balance`, which is already balance-derived, so
       reading them off `payment_status` could show "0 unpaid" next to a
       non-zero balance. */
    unpaid_invoices_count: labInvs.filter((i) => invoiceSettlementStatus(i) === 'unpaid').length,
    partial_invoices_count: labInvs.filter((i) => invoiceSettlementStatus(i) === 'partial').length,
    paid_invoices_count: labInvs.filter((i) => invoiceSettlementStatus(i) === 'paid').length,
    payments_count,
    advance_count: clinicAdvances.length
  };
};

// ─────────────────────────────────────────────── double-entry ledger engine

/**
 * Builds the comprehensive double-entry ledger: invoices post debits,
 * payments/advances/credit notes post credits, entries are ordered by true
 * posting instant, and a running outstanding balance is calculated oldest to
 * newest. Returns entries newest-first for the UI.
 */
const buildLedgerEntriesInner = (input: {
  invoices: Invoice[];
  advancePayments: AdvancePayment[];
  accountAdjustments: AccountAdjustment[];
  /**
   * Clinics, for their opening balances.
   *
   * Only `opening_balance`, `created_at` and `name` are read, but the whole list
   * is passed rather than a parallel array of balances so the caller already
   * holding it has nothing extra to assemble — and so the entry can be dated at
   * the clinic's own creation, which is what makes it sort ahead of every
   * invoice and land in the statement's opening balance.
   */
  labs?: Pick<DentalLab, 'id' | 'name' | 'opening_balance' | 'opening_balance_type' | 'created_at'>[];
  filterLabId?: string;
}): LedgerEntry[] => {
  const { invoices, advancePayments, accountAdjustments, labs, filterLabId } = input;
  try {
    type RawEvent = {
      date: string;
      timestamp: number;
      lab_id: string;
      lab_name: string;
      entry_type: LedgerEntryType;
      reference_id: string;
      reference_number: string;
      case_id?: string;
      case_number?: string;
      doctor_name?: string;
      description: string;
      debit: number;
      credit: number;
      payment_method?: PaymentRecord['payment_method'];
      attachments_count?: number;
      attachments?: PaymentAttachment[];
      notes?: string;
      recorded_by?: string;
      invoiceDetails?: { invoiceNumber?: string; patient?: string; procedure?: string; amount?: number }[];
    };

    const rawEvents: RawEvent[] = [];
    const targetInvoices = filterLabId ? (invoices || []).filter((i) => i.lab_id === filterLabId) : (invoices || []);
    const targetAdvances = filterLabId ? (advancePayments || []).filter((a) => a.lab_id === filterLabId) : (advancePayments || []);
    const targetAdjustments = filterLabId ? (accountAdjustments || []).filter((a) => a.lab_id === filterLabId) : (accountAdjustments || []);

    /* Voucher numbers for opening entries, computed from the full clinic list
       even when one clinic is requested, so a clinic's OB number is the same
       in its own ledger and in the all-clinics register. */
    const openingVouchers = openingBalanceVouchers(labs || []);

    /* 0. Opening balance -> Debit.

       Dated at the clinic's own creation so it sorts ahead of every invoice,
       which is what makes it land in the statement's opening balance rather
       than appearing as a transaction on the day the clinic was keyed in. It
       is derived from `DentalLab.opening_balance` rather than stored as a row,
       so editing the field re-posts this entry and the two can never drift. */
    (labs || []).forEach((lab) => {
      const opening = lab.opening_balance || 0;
      if (opening <= 0) return;
      if (filterLabId && lab.id !== filterLabId) return;
      const isCredit = lab.opening_balance_type === 'credit';
      const openDate = lab.created_at || getTodayStr();
      const openTime = businessTimestamp(openDate);
      rawEvents.push({
        date: openDate,
        timestamp: isNaN(openTime) ? 0 : openTime,
        lab_id: lab.id,
        lab_name: lab.name || 'Clinic',
        entry_type: 'opening_balance',
        reference_id: `opening-${lab.id}`,
        reference_number: openingVouchers.get(lab.id) || 'OPENING',
        description: isCredit ? 'Opening credit balance' : 'Opening balance',
        debit: isCredit ? 0 : opening,
        credit: isCredit ? opening : 0,
        notes: `Brought forward on ${openDate}`,
        recorded_by: 'System'
      });
    });

    /* Collect payment/advance-allocation slices here; they are merged below so a
       single multi-invoice voucher posts as ONE ledger entry (narration lists
       the invoices) instead of one entry per invoice slice. */
    const paymentRawEvents: RawEvent[] = [];

    // 1. Invoices -> Debit ...
    targetInvoices.forEach((inv) => {
      /* A voided invoice is nothing receivable - every other surface
         (statements, notifications, reconciliation, the void flow itself)
         already excludes it, and posting its full amount made the ledger
         the one place that still charged the clinic for it. The whole
         document is skipped, payments included, matching the void flow,
         which removes the row (and its payment slices) outright. */
      if (inv.status_v2 === 'voided') return;
      const invDate = inv.created_at || getTodayStr();
      // One clock for every event: local day/stamp parsing from dateUtils.
      // The old `new Date(...)` read a bare day as UTC midnight and a stamp as
      // local time, so a same-day payment could post before its invoice.
      const parsedTime = businessTimestamp(invDate);
      const invTime = isNaN(parsedTime) ? Date.now() : parsedTime;
      const invNum = inv.invoice_number || 'INV';
      const finalAmt = typeof inv.final_amount === 'number' ? inv.final_amount : (typeof inv.amount === 'number' ? inv.amount : 0);

      rawEvents.push({
        date: invDate,
        timestamp: invTime,
        lab_id: inv.lab_id || '',
        lab_name: inv.lab_name || 'Clinic',
        entry_type: 'invoice',
        reference_id: inv.id,
        reference_number: invNum,
        case_id: inv.case_id,
        case_number: inv.case_number,
        doctor_name: inv.doctor_name,
        description: `Invoice for ${inv.case_type_name || 'Restoration'} (${inv.case_number || 'Case'})`,
        debit: finalAmt,
        credit: 0,
        notes: (inv.discount || 0) > 0 ? `Subtotal PKR ${(inv.amount || 0).toLocaleString()} - Discount PKR ${(inv.discount || 0).toLocaleString()}` : undefined
      });

      // 2. Payments for this Invoice -> collected, merged later by voucher
      (inv.payments || []).forEach((p, pIdx) => {
        const isAdvanceAlloc = p.payment_method === 'advance' || p.payment_type === 'advance_allocation';
        const pDate = p.payment_date || invDate;
        const pParsedTime = businessTimestamp(pDate);
        const pBaseTime = isNaN(pParsedTime) ? invTime : pParsedTime;
        const methodStr = String(p.payment_method || 'bank').toUpperCase();

        paymentRawEvents.push({
          date: pDate,
          timestamp: pBaseTime + (pIdx + 1) * 1000,
          lab_id: p.lab_id || inv.lab_id || '',
          lab_name: p.lab_name || inv.lab_name || 'Clinic',
          entry_type: isAdvanceAlloc ? 'advance_allocation' : 'payment',
          reference_id: p.id || `pay-${pIdx}`,
          reference_number: p.payment_number || `PAY-${invNum.replace('INV-', '')}-${pIdx + 1}`,
          case_id: p.case_id || inv.case_id,
          case_number: p.case_number || inv.case_number,
          doctor_name: inv.doctor_name,
          /* Narration lists the invoice this slice pays; merged below into a
             comma-separated list for multi-invoice vouchers. */
          /* The typed reference belongs in `notes` (below), not repeated inside
             the narration as well — the ledger row used to print it twice. */
          description: isAdvanceAlloc
            ? `Advance credit applied to ${invNum}`
            : `Payment received for ${invNum} via ${methodStr}`,
          debit: 0,
          credit: isAdvanceAlloc ? 0 : (p.amount || 0),
          payment_method: p.payment_method,
          attachments_count: (p.attachments || []).length,
          attachments: p.attachments || [],
          /* The reference the cashier typed is kept BESIDE their note, not
             instead of it: both used to compete for `notes`, so a receipt with
             a note lost its reference on the way to the ledger. */
          notes: [p.notes, paymentReferenceLabel(p.reference_number)].filter(Boolean).join(' | ') || undefined,
          recorded_by: p.recorded_by,
          /* Stash the invoice context for narration merging. */
          _invNum: invNum,
          _methodStr: methodStr,
          _isAdvanceAlloc: isAdvanceAlloc,
          _reference_number_raw: p.reference_number,
          _patient: inv.patient_name || '',
          _procedure: inv.case_type_name || '',
        } as any);
      });
    });

    /* Merge payment slices that share a voucher (receipt base number) into a
       single ledger entry. The credit total is the sum of the slices, so the
       running balance is unchanged; only the row count drops. */
    const mergedPaymentEvents: RawEvent[] = [];
    const groups = new Map<string, RawEvent[]>();
    for (const ev of paymentRawEvents) {
      const base = receiptNumberOf((ev as any).reference_number || '');
      const key = `${ev.entry_type}|${ev.lab_id}|${base}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(ev);
    }
    for (const slices of groups.values()) {
      const invNums = slices.map((s) => (s as any)._invNum).filter(Boolean);
      const distinctInvoices = new Set(invNums);
      // A multi-invoice voucher is one that was recorded with multiple
      // allocations (its slice payment numbers carry a -1/-2 suffix). Such a
      // voucher always merges, even if invoice numbers are missing on slices.
      const isMultiInvoiceVoucher = slices.some(
        (s) => receiptNumberOf((s as any).reference_number || s.reference_number) !== ((s as any).reference_number || s.reference_number)
      );
      // Only merge when a single voucher actually covers MULTIPLE distinct
      // invoices (or is a recorded multi-invoice voucher). Single-invoice
      // payments keep one entry per slice, so a payment recorded against one
      // invoice is never collapsed with others.
      if (slices.length === 1 || (distinctInvoices.size <= 1 && !isMultiInvoiceVoucher)) {
        for (const ev of slices) {
          delete (ev as any)._invNum;
          delete (ev as any)._methodStr;
          delete (ev as any)._isAdvanceAlloc;
          delete (ev as any)._reference_number_raw;
          mergedPaymentEvents.push(ev);
        }
        continue;
      }
      // merge
      const first = slices[0];
      const isAdvanceAlloc = (first as any)._isAdvanceAlloc;
      const methodStr = (first as any)._methodStr;
      const totalCredit = slices.reduce((sum, s) => sum + (s.credit || 0), 0);
      const totalAttachments = slices.reduce((sum, s) => sum + (s.attachments_count || 0), 0);
      const mergedAttachments = slices.flatMap((s) => s.attachments || []);
      /* Every slice of one voucher was recorded from the same receipt, so its
         note and reference are identical on all of them. Joining them per
         slice printed the same "Ref: ..." once for every invoice the voucher
         paid — a five-invoice payment showed the reference five times. The
         notes are a SET: distinct notes only. */
      const mergedNotes =
        Array.from(new Set(slices.map((s) => s.notes).filter(Boolean))).join('; ') || undefined;
      const minTs = Math.min(...slices.map((s) => s.timestamp));
      const merged: RawEvent = {
        date: first.date,
        timestamp: minTs,
        lab_id: first.lab_id,
        lab_name: first.lab_name,
        entry_type: first.entry_type,
        reference_id: first.reference_id,
        reference_number: receiptNumberOf(first.reference_number || '') || first.reference_number,
        case_id: first.case_id,
        case_number: first.case_number,
        doctor_name: first.doctor_name,
        description: isAdvanceAlloc
          ? `Advance credit applied to ${invNums.join(', ')}`
          : `Payment received for ${invNums.join(', ')} via ${methodStr}`,
        debit: 0,
        credit: totalCredit,
        payment_method: first.payment_method,
        attachments_count: totalAttachments,
        attachments: mergedAttachments,
        notes: mergedNotes,
        recorded_by: first.recorded_by,
        invoiceDetails: slices.map((s) => ({
          invoiceNumber: (s as any)._invNum,
          patient: (s as any)._patient || undefined,
          procedure: (s as any)._procedure || undefined,
          amount: s.credit || 0,
        })),
      };
      mergedPaymentEvents.push(merged);
    }
    // Append merged payment events to rawEvents
    mergedPaymentEvents.forEach((e) => rawEvents.push(e));

    // 3. Advance Payments / Deposits received from Clinic -> Credit (Decreases Outstanding Receivable / Creates credit surplus)
    targetAdvances.forEach((adv, advIdx) => {
      const advDate = adv.payment_date || adv.created_at || getTodayStr();
      // Business date first: a backdated deposit must file at its payment
      // date, never at the later record/sync created_at.
      const parsedTime = businessTimestamp(advDate);
      const advTime = isNaN(parsedTime) ? Date.now() : parsedTime;
      const methodStr = String(adv.payment_method || 'cash').toUpperCase();
      const advAmt = adv.amount || 0;
      const remAmt = adv.remaining_amount !== undefined ? adv.remaining_amount : advAmt;
      const availPct = advAmt > 0 ? Math.round((remAmt / advAmt) * 100) : 0;

      rawEvents.push({
        date: advDate,
        timestamp: advTime + (advIdx + 1) * 500,
        lab_id: adv.lab_id || '',
        lab_name: adv.lab_name || 'Clinic',
        entry_type: 'advance_payment',
        reference_id: adv.id,
        reference_number: adv.payment_number || `ADV-${advIdx + 1}`,
        description: `Advance payment deposit received via ${methodStr}${remAmt < advAmt ? ` (${availPct}% available)` : ' (Unallocated)'}`,
        debit: 0,
        credit: advAmt,
        payment_method: adv.payment_method,
        attachments_count: (adv.attachments || []).length,
        attachments: adv.attachments || [],
        notes: [adv.notes, paymentReferenceLabel(adv.reference_number)].filter(Boolean).join(' | ') || undefined,
        recorded_by: adv.recorded_by
      });
    });

    // 4. Account Adjustments (Credit notes, Debit surcharges, Refunds)
    targetAdjustments.forEach((adj, adjIdx) => {
      /* A write-off is a CREDIT: the receivable is given up, exactly as the
         journal builder (financeDomain) and the invoice balance already treat
         it. It used to fall through to the debit branch and was described as
         a refund, so the General Ledger showed a clinic owing MORE after a
         bad debt was written off. */
      const isCreditNote = adj.type === 'credit_note' || adj.type === 'write_off';
      const isDebit = adj.type === 'debit_adjustment';
      const adjDate = adj.date || adj.created_at || getTodayStr();
      // Business date first: credit notes file at their adjustment date.
      const parsedTime = businessTimestamp(adjDate);
      const adjTime = isNaN(parsedTime) ? Date.now() : parsedTime;
      const adjAmt = adj.amount || 0;

      rawEvents.push({
        date: adjDate,
        timestamp: adjTime + (adjIdx + 1) * 300,
        lab_id: adj.lab_id || '',
        lab_name: adj.lab_name || 'Clinic',
        entry_type: adj.type,
        reference_id: adj.id,
        reference_number: adj.adjustment_number || `ADJ-${adjIdx + 1}`,
        description:
          adj.type === 'write_off'
            ? `Write-off: ${adj.reason || 'Bad debt'}`
            : isCreditNote
              ? `Credit Note: ${adj.reason || 'Discount'}`
              : isDebit
                ? `Debit Adjustment: ${adj.reason || 'Surcharge'}`
                : `Refund to Clinic: ${adj.reason || 'Refund'}`,
        debit: isCreditNote ? 0 : adjAmt,
        credit: isCreditNote ? adjAmt : 0,
        attachments_count: (adj.attachments || []).length,
        attachments: adj.attachments || [],
        notes: [adj.reason, paymentReferenceLabel(adj.reference_number)].filter(Boolean).join(' | ') || undefined,
        recorded_by: adj.recorded_by
      });
    });

    // Chronological sort: oldest to newest for calculating running balance
    rawEvents.sort((a, b) => {
      const timeA = typeof a.timestamp === 'number' && !isNaN(a.timestamp) ? a.timestamp : 0;
      const timeB = typeof b.timestamp === 'number' && !isNaN(b.timestamp) ? b.timestamp : 0;
      return timeA - timeB;
    });

    let runningBalance = 0;
    const ledger = rawEvents.map((evt, idx) => {
      runningBalance = runningBalance + evt.debit - evt.credit;
      return {
        id: `ledg-${idx}-${evt.reference_id}`,
        date: evt.date,
        lab_id: evt.lab_id,
        lab_name: evt.lab_name,
        entry_type: evt.entry_type,
        reference_id: evt.reference_id,
        reference_number: evt.reference_number,
        case_id: evt.case_id,
        case_number: evt.case_number,
        doctor_name: evt.doctor_name,
        description: evt.description,
        debit: evt.debit,
        credit: evt.credit,
        running_balance: runningBalance,
        posted_at: new Date(evt.timestamp).toISOString(),
        payment_method: evt.payment_method,
        attachments_count: evt.attachments_count,
        attachments: evt.attachments,
        notes: evt.notes,
        recorded_by: evt.recorded_by,
        invoiceDetails: evt.invoiceDetails,
      };
    });

    // Return entries in reverse-chronological order (newest first) for UI, while keeping the accurately calculated running_balance
    return ledger.reverse();
  } catch (err) {
    // Never map "exception" to "empty statement": one malformed row used to
    // blank the General Ledger, the monthly statement and month close, and
    // the operator read "no activity" for a clinic that has money on file.
    // The caller gets a named failure it can show instead.
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Ledger build failed: ${detail}`, { cause: err });
  }
};

export const buildLedgerEntries = (
  input: Parameters<typeof buildLedgerEntriesInner>[0],
): LedgerEntry[] => {
  const span = startSpan('buildLedgerEntries');
  try {
    return buildLedgerEntriesInner(input);
  } finally {
    endSpan(span, 'buildLedgerEntries');
  }
};
