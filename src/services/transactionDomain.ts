import type {
  Invoice,
  AdvancePayment,
  PaymentRecord,
  PaymentAllocation,
  PaymentAttachment,
  AccountAdjustment,
  AuditEvent,
} from '../types';
import { advanceRemaining, deriveInvoiceStatus, formatPKR, requireMoney } from './financeDomain';
import { maxDocumentSeq } from './ledgerDomain';
import { getNowStamp } from '../utils/dateUtils';

/**
 * Transaction domain — pure builders for the V2 cashier command flows
 * extracted from AppContext (audit F2 continuation). The hook wires them to
 * state; every rule about *what* a posted transaction looks like lives here.
 * No React, no state, no DB.
 */

/** Monotonic counter inside the id: two events minted in the same millisecond
 *  (one handler builds several) must never share an id, because syncCore
 *  dedupes `audit_events` by id and would silently drop the second line. */
let auditSequence = 0;

/** One collision-free audit id per event. */
export const nextAuditId = (): string => {
  auditSequence = (auditSequence + 1) % 1_000_000;
  return `aud-${Date.now()}-${auditSequence}-${Math.random().toString(36).slice(2, 8)}`;
};

/** The one shape for audit events posted by the transaction flows. */
export const buildAuditEvent = (
  event: Omit<AuditEvent, 'id' | 'timestamp'>,
  identity?: { id?: string; at?: string },
): AuditEvent => ({
  id: identity?.id ?? nextAuditId(),
  timestamp: identity?.at ?? getNowStamp(),
  ...event,
});

const nowStamp = (): string => getNowStamp();

/** Status a fresh payment takes, given the cashier's verification flag. */
export const derivePaymentStatusV2 = (
  isVerified: boolean | undefined,
  method: 'cash' | 'bank' | 'cheque' | 'advance',
): 'reconciled' | 'posted' | 'pending_verification' =>
  isVerified ? 'reconciled' : method === 'cash' ? 'posted' : 'pending_verification';

// ─────────────────────────────────────────────── record transaction (V2)

export interface PreparedTransaction {
  payment: PaymentRecord;
  /** Per-invoice payment slices to prepend inside the invoice updater. */
  invoiceSlices: { invoiceId: string; amount: number; payment: PaymentRecord }[];
  allocations: PaymentAllocation[];
  unappliedAmount: number;
  totalAllocated: number;
  paymentNumber: string;
  receiptNumber: string;
  /** Remainder advance to persist when the caller asked to save it. */
  remainderAdvance: AdvancePayment | null;
  /** Reconciliation item when the method was bank/cheque, else null. */
  reconciliationItem: {
    id: string;
    payment_id: string;
    reference_number: string;
    method: string;
    amount: number;
    date: string;
    lab_id: string;
    lab_name: string;
    invoice_id?: string;
    invoice_number?: string;
    status: 'verified' | 'suggested_match';
    notes: string;
    proof_url?: string;
    verified_at?: string;
    verified_by?: string;
  } | null;
  auditEvent: AuditEvent;
}

/**
 * Every allocation target must be a real, unique, live invoice of the clinic
 * whose money is being spent.
 *
 * These targets are caller input - the cashier modal, a Jarvis tool call, a
 * restored backup - and the service used to trust all of it: only the SUM was
 * compared with the payment. An allocation to another clinic's invoice marked
 * that clinic paid while the receipt and journal were written against this
 * one; a duplicate allocation applied only its first slice (the invoice
 * lookup finds one) while the journal credited both; a negative amount
 * inflated the unapplied remainder. The UI caps are a convenience, not the
 * invariant.
 */
export const validateAllocationTargets = (
  allocations: { invoiceId: string; amount: number }[],
  invoices: Invoice[],
  clinicId: string,
): void => {
  const seen = new Set<string>();
  allocations.forEach((alloc, index) => {
    const label = `Allocation ${index + 1}`;
    if (!alloc || !alloc.invoiceId) {
      throw new Error(`${label} does not name an invoice.`);
    }
    if (seen.has(alloc.invoiceId)) {
      throw new Error(`${label} targets invoice ${alloc.invoiceId} more than once.`);
    }
    seen.add(alloc.invoiceId);
    requireMoney(alloc.amount, `${label} amount`);
    const invoice = invoices.find((i) => i.id === alloc.invoiceId);
    if (!invoice) {
      throw new Error(`${label} targets an invoice that does not exist.`);
    }
    if (clinicId && invoice.lab_id !== clinicId) {
      throw new Error(`${label} targets an invoice from another clinic.`);
    }
    if (invoice.status_v2 === 'voided') {
      throw new Error(`${label} targets a voided invoice.`);
    }
  });
};

/**
 * Builds every record a `recordTransactionV2` command must persist. Throws on
 * the over-allocation invariant (a payment can never be allocated beyond what
 * was received) — callers surface that error to the UI.
 */
export const prepareTransaction = (input: {
  command: {
    clinicId: string;
    amount: number;
    method: 'cash' | 'bank' | 'cheque' | 'advance';
    date: string;
    referenceNumber?: string;
    notes?: string;
    attachments?: PaymentAttachment[];
    allocations: { invoiceId: string; amount: number }[];
    saveRemainingAsAdvance?: boolean;
    isVerified?: boolean;
  };
  invoices: Invoice[];
  /** Every existing payment number — the PAY- sequence continues past the max, never a count. */
  existingPaymentNumbers: string[];
  /** Every existing advance number (the unapplied remainder may become one). */
  existingAdvanceNumbers: string[];
  /** Every existing receipt number (payments + advances) so REC- stays monotonic. */
  existingReceiptNumbers: string[];
  labName: string;
  actor: string;
  paymentId: string;
}): PreparedTransaction => {
  const { command, invoices, existingPaymentNumbers, existingAdvanceNumbers, existingReceiptNumbers, labName, actor, paymentId } = input;
  /* The Clinic Credit Wallet is not a cash channel. Settling an invoice with
     held advance credit goes through `applyAdvanceCreditV2`, which deducts the
     wallet FIFO and posts the 0/0 memo. Recorded as a receipt it marked the
     invoice paid without spending any credit (and debited Cash for money that
     was never received), so the same credit could be spent twice. */
  if (command.method === 'advance') {
    throw new Error(
      'Clinic Credit Wallet cannot be recorded as a payment. Apply the credit from the invoice drawer (Apply clinic advance credit).'
    );
  }
  /* Money must belong to a clinic. The picker is marked required, but nothing
     enforced it, so a receipt could post against an empty clinic id. */
  if (!command.clinicId) {
    throw new Error('Select the clinic this money belongs to before recording it.');
  }
  const nowStr = nowStamp();
  const currentYear = new Date().getFullYear();
  /* Money enters here: a non-finite or negative amount is refused before a
     single document is numbered, and every allocation target is checked
     against the clinic's live invoices. */
  const amount = requireMoney(command.amount, 'Payment amount');
  validateAllocationTargets(command.allocations, invoices, command.clinicId);
  /* Max-scan, not count: deletions, reversals and legacy 4-digit numbers must
     never let the sequence hand out a number that already exists (a single
     duplicate aborts the whole SQLite sync transaction). */
  const seq = maxDocumentSeq(existingPaymentNumbers, 'PAY') + 1;
  const paymentNumber = `PAY-${currentYear}-${String(seq).padStart(4, '0')}`;
  const receiptNumber = `REC-${currentYear}-${String(maxDocumentSeq(existingReceiptNumbers, 'REC') + 1).padStart(4, '0')}`;

  const totalAllocated = command.allocations.reduce((sum, a) => sum + a.amount, 0);

  /* Money invariant: a payment can never be allocated beyond what was
     actually received. Callers validate first (the record modal blocks it
     and explains why); this is the last-line guard. */
  if (totalAllocated > amount + 0.001) {
    throw new Error(
      `Payment allocation error: PKR ${totalAllocated.toLocaleString()} allocated from a payment of PKR ${amount.toLocaleString()}.`
    );
  }

  const unappliedAmount = Math.max(0, amount - totalAllocated);

  /* The journal credits CUSTOMER_ADVANCES for whatever is not allocated, so
     an unapplied remainder that is not saved as an advance exists only as a
     liability with no document behind it: it can never be spent, refunded or
     reconciled. The payment and the advance document have to be decided
     together, never one without the other. */
  if (unappliedAmount > 0 && command.saveRemainingAsAdvance !== true) {
    throw new Error(
      `PKR ${unappliedAmount.toLocaleString()} of this payment is not applied to any invoice. ` +
      'Allocate it to an invoice, or keep it as clinic advance credit (save it to the wallet).'
    );
  }

  const allocations: PaymentAllocation[] = command.allocations.map((alloc, idx) => {
    const targetInv = invoices.find((i) => i.id === alloc.invoiceId);
    return {
      id: `alloc-${Date.now()}-${idx}`,
      source_type: 'payment',
      source_id: paymentId,
      source_ref: paymentNumber,
      invoice_id: alloc.invoiceId,
      invoice_number: targetInv?.invoice_number || 'INV',
      amount: alloc.amount,
      allocated_at: nowStr,
      allocated_by: actor,
      notes: command.notes
    };
  });

  const primaryInvoice = command.allocations.length > 0
    ? invoices.find((i) => i.id === command.allocations[0].invoiceId)
    : null;

  const payment: PaymentRecord = {
    id: paymentId,
    payment_number: paymentNumber,
    receipt_number: receiptNumber,
    invoice_id: primaryInvoice?.id || '',
    invoice_number: primaryInvoice?.invoice_number || (allocations.length > 1 ? 'Multi-Invoice' : 'Advance/Unapplied'),
    case_id: primaryInvoice?.case_id,
    case_number: primaryInvoice?.case_number,
    lab_id: command.clinicId,
    lab_name: labName,
    amount,
    payment_method: command.method,
    payment_date: command.date || nowStr.split(' ')[0],
    reference_number: command.referenceNumber,
    notes: command.notes,
    recorded_by: actor,
    created_at: nowStr,
    attachments: command.attachments || [],
    payment_type: command.allocations.length > 0 ? 'invoice_payment' : 'advance_payment',
    status: derivePaymentStatusV2(command.isVerified, command.method),
    allocations,
    unapplied_amount: unappliedAmount
  };

  /* One cash receipt can hit several invoices; every stored slice needs its own
     payments.payment_number or the UNIQUE index aborts the whole sync
     transaction. The canonical number stays on the payment (and on a
     single-invoice slice); extra slices get a deterministic -1/-2 suffix. */
  const invoiceSlices = command.allocations.map((alloc, idx) => {
    const inv = invoices.find((i) => i.id === alloc.invoiceId);
    return {
      invoiceId: alloc.invoiceId,
      amount: alloc.amount,
      payment: {
        ...payment,
        id: `pay-slice-${Date.now()}-${alloc.invoiceId}`,
        payment_number: command.allocations.length > 1 ? `${paymentNumber}-${idx + 1}` : paymentNumber,
        invoice_id: alloc.invoiceId,
        invoice_number: inv?.invoice_number,
        amount: alloc.amount
      }
    };
  });

  // Unapplied cash becomes clinic credit ONLY when the caller explicitly
  // asked for it. Never inferred: an unapplied remainder must not turn a
  // partial payment into an advance deposit behind the cashier's back.
  const remainderAdvance: AdvancePayment | null =
    unappliedAmount > 0 && command.saveRemainingAsAdvance === true
      ? {
          id: `adv-rem-${Date.now()}`,
          payment_number: `ADV-${currentYear}-${String(maxDocumentSeq(existingAdvanceNumbers, 'ADV') + 1).padStart(4, '0')}`,
          receipt_number: receiptNumber,
          lab_id: command.clinicId,
          lab_name: labName,
          amount: unappliedAmount,
          allocated_amount: 0,
          remaining_amount: unappliedAmount,
          payment_method: command.method,
          payment_date: command.date || nowStr.split(' ')[0],
          reference_number: command.referenceNumber || paymentNumber,
          notes: `Unapplied remainder from payment ${paymentNumber}`,
          recorded_by: actor,
          created_at: nowStr,
          status: 'available'
        }
      : null;

  const reconciliationItem =
    command.method === 'bank' || command.method === 'cheque'
      ? {
          id: `rec-${Date.now()}`,
          payment_id: paymentId,
          reference_number: command.referenceNumber || paymentNumber,
          method: command.method,
          amount,
          date: command.date || nowStr.split(' ')[0],
          lab_id: command.clinicId,
          lab_name: labName,
          invoice_id: primaryInvoice?.id,
          invoice_number: primaryInvoice?.invoice_number,
          status: (command.isVerified ? 'verified' : 'suggested_match') as 'verified' | 'suggested_match',
          notes: `Payment ${paymentNumber} recorded via ${command.method.toUpperCase()}`,
          proof_url: command.attachments && command.attachments[0] ? command.attachments[0].file_url : undefined,
          verified_at: command.isVerified ? nowStr : undefined,
          verified_by: command.isVerified ? actor : undefined
        }
      : null;

  const auditEvent = buildAuditEvent({
    actor,
    action: 'PAYMENT_COLLECTED',
    entity_type: 'payment',
    entity_id: paymentId,
    entity_ref: paymentNumber,
    notes: `Collected ${formatPKR(amount)} from ${labName} via ${command.method.toUpperCase()}. Allocated: ${formatPKR(totalAllocated)}, Unapplied Credit: ${formatPKR(unappliedAmount)}.`
  });

  return {
    payment,
    invoiceSlices,
    allocations,
    unappliedAmount,
    totalAllocated,
    paymentNumber,
    receiptNumber,
    remainderAdvance,
    reconciliationItem,
    auditEvent
  };
};

/** The invoice-side update for one allocated payment slice. */
export const applyPaymentToInvoice = (
  inv: Invoice,
  slice: PaymentRecord,
  newPaid: number,
): Invoice => {
  const newStatus = deriveInvoiceStatus(inv.final_amount, newPaid, inv.due_date, inv.credit_notes_total || 0);
  return {
    ...inv,
    amount_paid: newPaid,
    payment_status: newPaid >= inv.final_amount ? 'paid' : 'partial',
    status_v2: newStatus,
    payments: [slice, ...(inv.payments || [])]
  };
};

// ────────────────────────────────────────────── advance deposit (V2)

export const prepareAdvanceDeposit = (input: {
  command: {
    clinicId: string;
    amount: number;
    method: 'cash' | 'bank' | 'cheque';
    date?: string;
    referenceNumber?: string;
    notes?: string;
    attachments?: PaymentAttachment[];
    isVerified?: boolean;
  };
  existingAdvanceNumbers: string[];
  existingReceiptNumbers: string[];
  labName: string;
  actor: string;
  advanceId: string;
}): { advance: AdvancePayment; receiptNumber: string; reconciliationItem: PreparedTransaction['reconciliationItem']; auditEvent: AuditEvent } => {
  const { command, existingAdvanceNumbers, existingReceiptNumbers, labName, actor, advanceId } = input;
  const nowStr = nowStamp();
  const currentYear = new Date().getFullYear();
  const amount = requireMoney(command.amount, 'Advance deposit amount');
  const seq = maxDocumentSeq(existingAdvanceNumbers, 'ADV') + 1;
  const advNum = `ADV-${currentYear}-${String(seq).padStart(4, '0')}`;
  const receiptNumber = `REC-${currentYear}-${String(maxDocumentSeq(existingReceiptNumbers, 'REC') + 1).padStart(4, '0')}`;

  const advance: AdvancePayment = {
    id: advanceId,
    payment_number: advNum,
    receipt_number: receiptNumber,
    lab_id: command.clinicId,
    lab_name: labName,
    amount,
    allocated_amount: 0,
    remaining_amount: amount,
    payment_method: command.method,
    payment_date: command.date || nowStr.split(' ')[0],
    reference_number: command.referenceNumber,
    notes: command.notes,
    recorded_by: actor,
    created_at: nowStr,
    attachments: command.attachments || [],
    status: 'available'
  };

  const reconciliationItem =
    command.method === 'bank' || command.method === 'cheque'
      ? {
          id: `rec-${Date.now()}`,
          payment_id: advanceId,
          reference_number: command.referenceNumber || advNum,
          method: command.method,
          amount,
          date: command.date || nowStr.split(' ')[0],
          lab_id: command.clinicId,
          lab_name: labName,
          status: (command.isVerified ? 'verified' : 'suggested_match') as 'verified' | 'suggested_match',
          notes: `Advance deposit ${advNum} received via ${command.method.toUpperCase()}`,
          proof_url: command.attachments && command.attachments[0] ? command.attachments[0].file_url : undefined,
          verified_at: command.isVerified ? nowStr : undefined,
          verified_by: command.isVerified ? actor : undefined
        }
      : null;

  const auditEvent = buildAuditEvent({
    actor,
    action: 'ADVANCE_DEPOSIT_RECORDED',
    entity_type: 'advance_payment',
    entity_id: advanceId,
    entity_ref: advNum,
    notes: `Recorded advance deposit of ${formatPKR(amount)} from ${labName} via ${command.method.toUpperCase()}. Available in clinic credit wallet.`
  });

  return { advance, receiptNumber, reconciliationItem, auditEvent };
};

// ────────────────────────────────────────────── advance credit (V2)

/**
 * True when a payment row is an application of held advance credit, not new
 * cash.
 *
 * The deposit was the cash; applying it against an invoice posts a 0/0 memo.
 * Every money total has to skip it or the same rupees are counted twice (the
 * daily report summed both the deposit and its application). One helper, so
 * the register, the report and the exports cannot disagree about which rows
 * are memos.
 */
export const isAdvanceAllocation = (payment: {
  payment_method?: string;
  payment_type?: string;
}): boolean =>
  payment.payment_method === 'advance' || payment.payment_type === 'advance_allocation';

export const buildAdvanceAllocationPayment = (input: {
  invoice: Invoice;
  amount: number;
  usedAdvanceRefs: string[];
  notes?: string;
  actor: string;
  nowStr: string;
}): PaymentRecord => {
  const { invoice, amount, usedAdvanceRefs, notes, actor, nowStr } = input;
  return {
    id: `pay-adv-${Date.now()}`,
    payment_number: `PAY-ADV-${Date.now().toString(36).toUpperCase()}`,
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number,
    case_id: invoice.case_id,
    case_number: invoice.case_number,
    lab_id: invoice.lab_id,
    lab_name: invoice.lab_name,
    amount,
    payment_method: 'advance',
    payment_date: nowStr.split(' ')[0],
    reference_number: usedAdvanceRefs.join(', '),
    notes: notes ? `${notes} (Applied from: ${usedAdvanceRefs.join(', ')})` : `Applied from advance deposit ${usedAdvanceRefs.join(', ')}`,
    recorded_by: actor,
    created_at: nowStr,
    payment_type: 'advance_allocation',
    status: 'posted'
  };
};

/** FIFO deduction across a clinic's available advances. Pure: returns the next advance list + refs used. */
export const allocateAdvancesFifo = (
  advances: AdvancePayment[],
  clinicId: string,
  needed: number,
): { advances: AdvancePayment[]; usedRefs: string[]; used: { id: string; payment_number: string; amount: number }[]; applied: number } => {
  let unallocatedNeeded = Number.isFinite(needed) ? Math.max(0, needed) : 0;
  const requested = unallocatedNeeded;

  /* The register is stored newest-first, but credit is consumed oldest-first:
     the oldest money is the money an old unpaid invoice is most likely
     missing. Rows with no usable amount are skipped, never turned into NaN. */
  const eligible = advances
    .map((adv, index) => ({ adv, index, remaining: advanceRemaining(adv) }))
    .filter((row) => row.adv.lab_id === clinicId && row.remaining > 0)
    .sort((a, b) => {
      const aDay = a.adv.payment_date || a.adv.created_at || '';
      const bDay = b.adv.payment_date || b.adv.created_at || '';
      return aDay.localeCompare(bDay) || a.index - b.index;
    });

  const usedRefs: string[] = [];
  const used: { id: string; payment_number: string; amount: number }[] = [];
  const takeById = new Map<string, number>();
  for (const row of eligible) {
    if (unallocatedNeeded <= 0) break;
    const take = Math.min(row.remaining, unallocatedNeeded);
    unallocatedNeeded -= take;
    takeById.set(row.adv.id, take);
    usedRefs.push(row.adv.payment_number);
    used.push({ id: row.adv.id, payment_number: row.adv.payment_number, amount: take });
  }

  const next = advances.map((adv) => {
    const take = takeById.get(adv.id) || 0;
    const safeRemaining = advanceRemaining(adv);
    // Heal legacy/non-finite rows even when nothing is taken from them: a NaN
    // left in the wallet poisons every later total.
    const broken = !Number.isFinite(adv.remaining_amount) || !Number.isFinite(adv.allocated_amount);
    if (!take && !broken) return adv;
    const allocated = Number.isFinite(adv.allocated_amount) ? adv.allocated_amount : 0;
    const remainingAmount = Math.max(0, safeRemaining - take);
    return {
      ...adv,
      allocated_amount: allocated + take,
      remaining_amount: remainingAmount,
      status: take > 0
        ? ((remainingAmount <= 0 ? 'fully_allocated' : 'partially_allocated') as AdvancePayment['status'])
        : adv.status,
    };
  });

  return { advances: next, usedRefs, used, applied: requested - unallocatedNeeded };
};

/** Invoice update when advance credit is applied to it. */
export const applyAdvanceToInvoice = (inv: Invoice, toApply: number, slice: PaymentRecord): Invoice => {
  const newPaid = (inv.amount_paid || 0) + toApply;
  const newStatus = deriveInvoiceStatus(inv.final_amount, newPaid, inv.due_date, inv.credit_notes_total || 0);
  return {
    ...inv,
    amount_paid: newPaid,
    payment_status: newPaid >= inv.final_amount ? 'paid' : 'partial',
    status_v2: newStatus,
    payments: [slice, ...(inv.payments || [])]
  };
};

/** How much advance credit a clinic can still spend. */
export const availableAdvanceCredit = (advances: AdvancePayment[], clinicId: string): number =>
  advances
    .filter((a) => a.lab_id === clinicId && a.remaining_amount > 0)
    .reduce((sum, a) => sum + a.remaining_amount, 0);

// ────────────────────────────────────────────── credit note (V2)

export const buildCreditNoteAdjustment = (input: {
  command: {
    clinicId: string;
    invoiceId: string;
    amount: number;
reasonCode: string;
    reasonText: string;
    approvedBy?: string;
    /** Justification reference the cashier typed (cheque no., txn id, …). */
    referenceNumber?: string;
    /** Free-text note the cashier typed alongside the reason. */
    notes?: string;
    /** Proof-of-payment images attached to the credit note. */
    attachments?: PaymentAttachment[];
    /** Business (adjustment) date - defaults to today when omitted. */
    date?: string;
  };
  invoice: Invoice | undefined;
  /** Every existing adjustment number — the CR- sequence continues past the max, never a count. */
  existingAdjustmentNumbers: string[];
  labName: string;
  actor: string;
  adjustmentId: string;
}): { adjustment: AccountAdjustment; auditEvent: AuditEvent } => {
  const { command, invoice, existingAdjustmentNumbers, labName, actor, adjustmentId } = input;
  const nowStr = nowStamp();
  const currentYear = new Date().getFullYear();
  const crNum = `CR-${currentYear}-${String(maxDocumentSeq(existingAdjustmentNumbers, 'CR') + 1).padStart(4, '0')}`;

  const adjustment: AccountAdjustment = {
    id: adjustmentId,
    adjustment_number: crNum,
    credit_note_number: crNum,
    lab_id: command.clinicId,
    lab_name: labName,
    type: command.reasonCode === 'bad_debt' ? 'write_off' : 'credit_note',
    amount: command.amount,
    reason: `[${command.reasonCode.toUpperCase()}] ${command.reasonText}`,
    date: command.date || nowStr.split(' ')[0],
    invoice_id: command.invoiceId,
    invoice_number: invoice?.invoice_number,
    /* The reference, the cashier's note and any proof image used to be
       collected by the form and then dropped on the floor for credit notes —
       the field is right here on the type and simply was not assigned. A credit
       note is the one adjustment a clinic will most often ask about later, so
       losing its justification is the worst place to lose it. */
    reference_number: command.referenceNumber || undefined,
    notes: command.notes || undefined,
    attachments: command.attachments?.length ? command.attachments : undefined,
    recorded_by: actor,
    approved_by: command.approvedBy || (actor !== 'Manager' ? actor : 'Lab Director'),
    created_at: nowStr,
    status: 'posted'
  };

  const auditEvent = buildAuditEvent({
    actor,
    action: 'CREDIT_NOTE_ISSUED',
    entity_type: 'credit_note',
    entity_id: adjustmentId,
    entity_ref: crNum,
    reason: command.reasonText,
    notes: `Issued credit note ${crNum} of ${formatPKR(command.amount)} for invoice ${invoice?.invoice_number || 'N/A'}. Reason: ${command.reasonCode} - ${command.reasonText}`
  });

  return { adjustment, auditEvent };
};

/**
 * Invoice update when a credit note lands on it.
 *
 * The clamp is the domain invariant, not a UI nicety: total credits can never
 * exceed the invoice total. `issueCreditNoteV2` already caps at the call site,
 * but this function is exported and the invariant has to hold for every caller,
 * not just the one that remembered. Without it an over-credit drives the
 * balance negative and the `>=` below force-marks the invoice `paid`.
 */
export const applyCreditNoteToInvoice = (inv: Invoice, amount: number): Invoice => {
  const newCr = Math.min((inv.credit_notes_total || 0) + amount, inv.final_amount || 0);
  const newStatus = deriveInvoiceStatus(inv.final_amount, inv.amount_paid || 0, inv.due_date, newCr);
  return {
    ...inv,
    credit_notes_total: newCr,
    status_v2: newStatus,
    payment_status: (inv.amount_paid || 0) >= (inv.final_amount - newCr) ? 'paid' : inv.payment_status,
  };
};

/** Invoice update when a credit note is reversed (credit restored). */
export const reverseCreditNoteOnInvoice = (inv: Invoice, amount: number): Invoice => {
  const newCr = Math.max(0, (inv.credit_notes_total || 0) - amount);
  const newStatus = deriveInvoiceStatus(inv.final_amount, inv.amount_paid || 0, inv.due_date, newCr);
  return {
    ...inv,
    credit_notes_total: newCr,
    status_v2: newStatus
  };
};

// ────────────────────────────────────────────── payment entry corrections

/**
 * Invoice update after its stored payments change — an entry edited or deleted.
 *
 * The paid total is always RECOMPUTED from the payments that remain, never
 * nudged by a delta: an adjustment that drifts from the rows it is supposed to
 * sum is the one error the invoice drawer, the statement and the receivables
 * report would all disagree about.
 */
export const recomputeInvoiceFromPayments = (
  inv: Invoice,
  updatedPayments: PaymentRecord[],
): Invoice => {
  const activePaid = updatedPayments.reduce((sum, p) => sum + p.amount, 0);
  const newStatus = deriveInvoiceStatus(inv.final_amount, activePaid, inv.due_date, inv.credit_notes_total || 0);
  return {
    ...inv,
    amount_paid: activePaid,
    payment_status: activePaid >= inv.final_amount ? 'paid' : (activePaid > 0 ? 'partial' : 'unpaid'),
    status_v2: newStatus,
    payments: updatedPayments
  };
};

// ────────────────────────────────────────────── reconciliation (V2)

export const buildReconciliationUpdate = (
  item: { notes?: string },
  matchNotes: string | undefined,
  actor: string,
  at: string,
): { status: 'verified'; verified_at: string; verified_by: string; notes: string } => ({
  status: 'verified',
  verified_at: at,
  verified_by: actor,
  notes: matchNotes ? `${item.notes || ''} | Reconciled: ${matchNotes}` : item.notes || ''
});
