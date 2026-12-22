import { useRef } from 'react';
import {
  formatPKR,
  roundMoney,
  invoiceBalanceDue,
  advanceRemaining,
  deriveInvoiceStatus,
  buildPaymentJournal,
  buildAdvanceDepositJournal,
  buildApplyAdvanceJournal,
  buildAdjustmentJournal,
  requireMoney,
} from '../../services/financeDomain';
import { legacyAttributionRows } from '../../services/adjustmentAttribution';
import type {
  Invoice,
  AdvancePayment,
  AccountAdjustment,
  PaymentAllocation,
  PaymentRecord,
  JournalEntry,
  PaymentAttachment,
  ReconciliationItem,
  UserProfile,
  CreditNoteAllocation,
} from '../../types';
import { getNowStamp } from '../../utils/dateUtils';
import type { PaymentMethod } from '../../types';

/**
 * What may be changed on a payment that has already been recorded.
 *
 * Every field here is a correction to the same document — never a second
 * document — and each one is rebuilt into the receipt's journal so the register,
 * the ledger and the printed invoice cannot end up telling three stories.
 */
export interface PaymentPatch {
  amount?: number;
  payment_method?: PaymentMethod;
  payment_date?: string;
  reference_number?: string;
  notes?: string;
  /** Re-allocate across invoices. Reverses the old allocations and applies these. */
  allocations?: { invoiceId: string; amount: number }[];
}
import {
  buildAuditEvent,
  nextAuditId,
  prepareTransaction,
  applyPaymentToInvoice,
  prepareAdvanceDeposit,
  availableAdvanceCredit,
  allocateAdvancesFifo,
  buildAdvanceAllocationPayment,
  applyAdvanceToInvoice,
  buildCreditNoteAdjustment,
  applyCreditNoteToInvoice,
  recomputeInvoiceFromPayments,
  buildReconciliationUpdate,
} from '../../services/transactionDomain';
import { receiptNumberOf } from '../../services/ledgerDomain';
import { buildPaymentReceivedNotification, buildAdvanceDepositV2Notification } from '../../services/notificationDomain';
import { canPost, deniedTooltip } from '../../services/permissions';

/**
 * V2 cashier command flows (audit F2 continuation) — recordTransaction,
 * advance deposit, advance credit, credit note, payment-entry correction and
 * reconciliation. The business rules live in services/transactionDomain.ts
 * (pure) and the journal builders in financeDomain; this hook only sequences
 * state updates in the same order the inline AppContext implementations used.
 */
export function useTransactionCommands(deps: {
  labs: { id: string; name: string }[];
  invoices: Invoice[];
  setInvoices: React.Dispatch<React.SetStateAction<Invoice[]>>;
  advancePayments: AdvancePayment[];
  setAdvancePayments: React.Dispatch<React.SetStateAction<AdvancePayment[]>>;
  accountAdjustments: AccountAdjustment[];
  setAccountAdjustments: React.Dispatch<React.SetStateAction<AccountAdjustment[]>>;
  journalEntries: JournalEntry[];
  setJournalEntries: React.Dispatch<React.SetStateAction<JournalEntry[]>>;
  auditEvents: unknown;
  setAuditEvents: React.Dispatch<React.SetStateAction<any[]>>;
  reconciliationItems: ReconciliationItem[];
  setReconciliationItems: React.Dispatch<React.SetStateAction<ReconciliationItem[]>>;
  allPayments: PaymentRecord[];
  actorName: string;
  user?: UserProfile | null;
  pushNotifications: (n: any) => void;
  genId: (prefix: string) => string;
  saveVoucherToSystem: (v: any) => unknown;
}) {
  const {
    labs, invoices, setInvoices, advancePayments, setAdvancePayments,
    accountAdjustments, setAccountAdjustments, journalEntries, setJournalEntries,
    auditEvents: _auditEvents, setAuditEvents, reconciliationItems: _reconciliationItems,
    setReconciliationItems, allPayments, actorName, user, pushNotifications, genId,
    saveVoucherToSystem,
  } = deps;

  /* The wallet a command reads must include the commands batched BEFORE it in
     the same React commit. `advancePayments` is a render snapshot, so two
     applications in one turn each spent from the same balance and the second
     write restored what the first had spent (both invoices kept their credit).
     Every wallet write in this hook advances the ref synchronously; a render
     re-syncs it to the real state. */
  const advancePaymentsRef = useRef(advancePayments);
  advancePaymentsRef.current = advancePayments;

  /* Max-scan inputs for document numbering. Row counts were wrong twice over:
     deletePayment lowers allPayments.length, and one multi-invoice payment is
     counted once per slice — both re-issued numbers that already existed and
     aborted the whole SQLite sync. */
  const numberingInputs = {
    existingPaymentNumbers: allPayments.map((p) => p.payment_number || ''),
    existingAdvanceNumbers: advancePayments.map((a) => a.payment_number || ''),
    existingReceiptNumbers: [
      ...allPayments.map((p) => p.receipt_number || ''),
      ...advancePayments.map((a) => a.receipt_number || ''),
    ],
  };

  const denyPermission = (action: string, entityRef?: string) => {
    setAuditEvents((prev: any[]) => [
      buildAuditEvent({
        actor: actorName || 'System',
        action: 'rbac.denied',
        entity_type: 'permission',
        entity_id: action,
        entity_ref: entityRef ?? '',
        reason: 'insufficient_permission',
        notes: `Denied: ${action}`,
      }),
      ...prev,
    ]);
  };

  const recordTransactionV2 = (command: {
    clinicId: string;
    amount: number;
    method: 'cash' | 'bank' | 'cheque' | 'advance';
    date: string;
    referenceNumber?: string;
    notes?: string;
    attachments?: any[];
    allocations: { invoiceId: string; amount: number }[];
    saveRemainingAsAdvance?: boolean;
    isVerified?: boolean;
  }): { payment: PaymentRecord; receiptNumber: string; journal: JournalEntry } => {
    if (user && !canPost(user, 'payment:record')) {
      denyPermission('payment:record', command.clinicId);
      throw new Error(deniedTooltip);
    }
    const lab = labs.find((l) => l.id === command.clinicId);
    if (!lab) throw new Error('Select a clinic before recording this payment.');
    const labName = lab.name;
    const nowStr = getNowStamp();
    const paymentId = `pay-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    const prepared = prepareTransaction({
      command,
      invoices,
      ...numberingInputs,
      labName,
      actor: actorName || 'Cashier',
      paymentId,
    });

    // 1. Balanced journal entry — case context from the first allocated invoice
    // (relational; a multi-invoice payment keeps its primary case reference).
    // Built BEFORE the invoice update: React may run a setState updater eagerly
    // on dispatch, and the invoice copy must already carry the journal id.
    const journalCaseRef = prepared.allocations[0]
      ? (() => { const inv = invoices.find((i) => i.id === prepared.allocations[0].invoice_id); return inv ? { case_id: inv.case_id, case_number: inv.case_number } : undefined; })()
      : undefined;
    const journal = buildPaymentJournal(
      prepared.payment,
      prepared.allocations,
      prepared.unappliedAmount,
      actorName || 'Cashier',
      journalCaseRef,
    );
    prepared.payment.journal_id = journal.id;
    // SyncCore stores one payments row per invoice-nested slice: stamp the
    // journal on every slice so drawer/reversal lookups resolve them (F7).
    prepared.invoiceSlices.forEach((s) => { s.payment.journal_id = journal.id; });

    // 2. Update Invoices
    setInvoices((prev) =>
      prev.map((inv) => {
        const slice = prepared.invoiceSlices.find((s) => s.invoiceId === inv.id);
        if (!slice) return inv;
        const newPaid = (inv.amount_paid || 0) + slice.amount;
        return applyPaymentToInvoice(inv, { ...slice.payment, invoice_id: inv.id }, newPaid);
      }),
    );

    // 3. Unapplied cash becomes clinic credit ONLY when explicitly requested.
    if (prepared.remainderAdvance) {
      advancePaymentsRef.current = [prepared.remainderAdvance, ...advancePaymentsRef.current];
      setAdvancePayments((prev) => [prepared.remainderAdvance!, ...prev]);
    }

    setJournalEntries((prev) => [journal, ...prev]);

    // 4. Audit event
    setAuditEvents((prev) => [prepared.auditEvent, ...prev]);

    // 5. Reconciliation item for bank/cheque
    if (prepared.reconciliationItem) {
      const item = prepared.reconciliationItem as ReconciliationItem;
      setReconciliationItems((prev) => [item, ...prev]);

      /* The cashier's "Mark as verified / settled immediately" tick.
       *
       * `isVerified` was accepted on this command for its whole life and never
       * read: the reconciliation item was created and then left at `unmatched`
       * forever, so the Bank Statement Reconciliation panel showed every bank
       * and cheque payment as unreconciled no matter what the cashier asserted,
       * and the reconciliation report was permanently empty.
       *
       * Verified at POST time rather than as a separate step afterwards,
       * because that is what the checkbox says ("settled immediately") and
       * because a cashier confirming a deposit slip at the counter is the only
       * moment anyone has the slip in front of them. An UNticked box leaves the
       * item `unmatched`, which is the honest state for a payment that still
       * has to be checked against the statement.
       */
      if (command.isVerified) {
        setReconciliationItems((prev) =>
          prev.map((r) => (r.id === item.id ? { ...r, ...buildReconciliationUpdate(r, 'Verified at point of entry', actorName || 'Staff', nowStr) } : r)),
        );
        setAuditEvents((prev) => [
          {
            id: nextAuditId(),
            timestamp: nowStr,
            actor: actorName || 'Staff',
            action: 'RECONCILIATION_VERIFIED',
            entity_type: 'reconciliation',
            entity_id: item.id,
            entity_ref: item.reference_number || item.id,
            notes: `Reconciliation verified at payment entry for ${item.payment_id}.`,
          },
          ...prev,
        ]);
      }
    }

    // 6. In-app notification
    pushNotifications(
      buildPaymentReceivedNotification({
        id: genId('notif'),
        labId: command.clinicId,
        labName,
        amount: command.amount,
        method: command.method,
        receiptNum: prepared.receiptNumber,
        formatAmount: formatPKR,
        at: nowStr,
      }),
    );

    // Voucher trail
    const firstAllocInvoice = prepared.allocations[0]
      ? invoices.find((i) => i.id === prepared.allocations[0].invoice_id)
      : undefined;
    saveVoucherToSystem({
      voucher_number: prepared.paymentNumber,
      voucher_type: 'invoice',
      case_id: firstAllocInvoice?.case_id || '',
      case_number: firstAllocInvoice?.case_number || '',
      lab_name: labName,
      doctor_name: firstAllocInvoice?.doctor_name || '',
      patient_name: firstAllocInvoice?.patient_name || '',
      case_type_name: firstAllocInvoice?.case_type_name || '',
      amount: command.amount,
      notes: command.notes || `${command.method} payment received from ${labName}`,
    });

    return { payment: prepared.payment, receiptNumber: prepared.receiptNumber, journal };
  };

  const recordAdvanceDepositV2 = (command: {
    clinicId: string;
    amount: number;
    method: 'cash' | 'bank' | 'cheque';
    date?: string;
    referenceNumber?: string;
    notes?: string;
    attachments?: any[];
    isVerified?: boolean;
  }): { advance: AdvancePayment; receiptNumber: string; journal: JournalEntry } => {
    if (user && !canPost(user, 'advance:deposit')) {
      denyPermission('advance:deposit', command.clinicId);
      throw new Error(deniedTooltip);
    }
    const lab = labs.find((l) => l.id === command.clinicId);
    if (!lab) throw new Error('Select a clinic before recording this advance deposit.');
    const labName = lab.name;
    const nowStr = getNowStamp();
    const advanceId = `adv-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    const prepared = prepareAdvanceDeposit({
      command,
      ...numberingInputs,
      labName,
      actor: actorName || 'Cashier',
      advanceId,
    });

    const journal = buildAdvanceDepositJournal(prepared.advance, actorName || 'Cashier');
    prepared.advance.journal_id = journal.id;

    advancePaymentsRef.current = [prepared.advance, ...advancePaymentsRef.current];
    setAdvancePayments((prev) => [prepared.advance, ...prev]);
    setJournalEntries((prev) => [journal, ...prev]);
    setAuditEvents((prev) => [prepared.auditEvent, ...prev]);

    if (prepared.reconciliationItem) {
      const item = prepared.reconciliationItem as ReconciliationItem;
      setReconciliationItems((prev) => [item, ...prev]);

      // Same reasoning as recordTransactionV2: `isVerified` was accepted and
      // never read here either, so an advance deposit paid by bank or cheque
      // also sat permanently unreconciled.
      if (command.isVerified) {
        setReconciliationItems((prev) =>
          prev.map((r) => (r.id === item.id ? { ...r, ...buildReconciliationUpdate(r, 'Verified at point of entry', actorName || 'Cashier', nowStr) } : r)),
        );
        setAuditEvents((prev) => [
          {
            id: nextAuditId(),
            timestamp: nowStr,
            actor: actorName || 'Cashier',
            action: 'RECONCILIATION_VERIFIED',
            entity_type: 'reconciliation',
            entity_id: item.id,
            entity_ref: item.reference_number || item.id,
            notes: `Reconciliation verified at advance-deposit entry for ${item.payment_id}.`,
          },
          ...prev,
        ]);
      }
    }

    pushNotifications(
      buildAdvanceDepositV2Notification({
        id: genId('notif'),
        labId: command.clinicId,
        labName,
        amount: command.amount,
        advNum: prepared.advance.payment_number,
        receiptNum: prepared.receiptNumber,
        formatAmount: formatPKR,
        at: nowStr,
      }),
    );

    return { advance: prepared.advance, receiptNumber: prepared.receiptNumber, journal };
  };

  const applyAdvanceCreditV2 = (command: {
    clinicId: string;
    invoiceId: string;
    amount: number;
    notes?: string;
  }): boolean => {
    /* Applying clinic advance credit moves money against an invoice. It rides
       the same authority as recording an advance deposit; without this check
       a read-only role could draw a clinic's held advance down. */
    if (user && !canPost(user, 'advance:deposit')) {
      denyPermission('advance:deposit', command.invoiceId);
      return false;
    }
    if (!Number.isFinite(command.amount) || command.amount <= 0) return false;
    const inv = invoices.find((i) => i.id === command.invoiceId);
    if (!inv) return false;
    /* The wallet belongs to a clinic: paying another clinic's invoice from it
       would move money between clinics. The credit-note path already checked
       this; the advance path trusted the caller. */
    if (inv.lab_id !== command.clinicId) return false;
    if (inv.status_v2 === 'voided') return false;

    const remainingDue = invoiceBalanceDue(inv);
    if (remainingDue <= 0) return false;

    /* Read through the ref, never the render snapshot: a second application
       batched in the same commit must see the first one's deduction. */
    const wallet = advancePaymentsRef.current;
    const totalAvailable = availableAdvanceCredit(wallet, command.clinicId);
    if (totalAvailable <= 0) return false;

    const toApply = Math.min(command.amount, remainingDue, totalAvailable);
    if (toApply <= 0) return false;

    const nowStr = getNowStamp();
    const actor = actorName || 'Staff';

    // FIFO deduction across the clinic's available advances.
    const { advances: allocatedAdvances, usedRefs, used } = allocateAdvancesFifo(wallet, command.clinicId, toApply);

    // Invoice update
    const slice = buildAdvanceAllocationPayment({
      invoice: inv,
      amount: toApply,
      usedAdvanceRefs: usedRefs,
      notes: command.notes,
      actor,
      nowStr,
    });

    // Double-entry journal
    const journal = buildApplyAdvanceJournal(usedRefs.join(', '), inv, toApply, actor);
    slice.journal_id = journal.id;

    /* Link both sides of the application: the slice names its journal, and
       each drained advance carries an allocation record naming the slice.
       Without that record a later receipt deletion cannot know which credit
       to give back, and the wallet stays short forever. */
    const allocationRecord = (advanceId: string, amount: number) => ({
      id: `alloc-${slice.id}-${advanceId}`,
      source_type: 'advance' as const,
      source_id: slice.id,
      source_ref: slice.payment_number || '',
      invoice_id: inv.id,
      invoice_number: inv.invoice_number,
      amount,
      allocated_at: nowStr,
      allocated_by: actor,
    });
    const reserve = (prev: AdvancePayment[]): AdvancePayment[] => {
      if (prev === wallet) {
        return allocatedAdvances.map((adv) => {
          const take = used.find((u) => u.id === adv.id)?.amount || 0;
          if (!take) return adv;
          return { ...adv, allocations: [...(adv.allocations || []), allocationRecord(adv.id, take)] };
        });
      }
      /* The wallet moved between the read and the write (another command was
         queued first). Apply this reservation to the freshest list, clamped to
         what each row still holds - never replace the list with a snapshot. */
      return prev.map((adv) => {
        const take = used.find((u) => u.id === adv.id)?.amount || 0;
        if (!take) return adv;
        const actual = Math.min(take, advanceRemaining(adv));
        if (actual <= 0) return adv;
        const allocated = Number.isFinite(adv.allocated_amount) ? adv.allocated_amount : 0;
        const remainingAmount = Math.max(0, advanceRemaining(adv) - actual);
        return {
          ...adv,
          allocated_amount: allocated + actual,
          remaining_amount: remainingAmount,
          status: (remainingAmount <= 0 ? 'fully_allocated' : 'partially_allocated') as AdvancePayment['status'],
          allocations: [...(adv.allocations || []), allocationRecord(adv.id, actual)],
        };
      });
    };
    setAdvancePayments(reserve);
    advancePaymentsRef.current = allocatedAdvances;
    setInvoices((prev) => prev.map((item) => (item.id === inv.id ? applyAdvanceToInvoice(item, toApply, slice) : item)));

    setJournalEntries((prev) => [journal, ...prev]);

    // Audit event
    setAuditEvents((prev) => [
      {
        id: nextAuditId(),
        timestamp: nowStr,
        actor,
        action: 'ADVANCE_CREDIT_APPLIED',
        entity_type: 'invoice',
        entity_id: inv.id,
        entity_ref: inv.invoice_number,
        notes: `Applied ${formatPKR(toApply)} from advance (${usedRefs.join(', ')}) to invoice ${inv.invoice_number}.`,
      },
      ...prev,
    ]);

    return true;
  };

  /**
   * Apply a clinic-level credit note to one invoice.
   *
   * The note posted its credit to the ledger when it was issued; tying it to an
   * invoice is a 0/0 memo, exactly like applying advance credit. That is why the
   * invoice's `credit_notes_total` moves and no new journal is written — posting
   * a second credit here would take the clinic's balance down twice for one
   * document.
   *
   * The amount is capped twice: by what the note has left (its value minus the
   * portion the attribution replay already placed on invoices) and by what the
   * target invoice still owes. Over-applying either would flip an invoice to
   * Paid with credit it never received.
   */
  const applyCreditNoteToInvoiceV2 = (command: {
    clinicId: string;
    adjustmentId: string;
    invoiceId: string;
    amount: number;
  }): boolean => {
    if (user && !canPost(user, 'credit:issue')) {
      denyPermission('credit:issue', command.adjustmentId);
      return false;
    }

    const adjustment = accountAdjustments.find((a) => a.id === command.adjustmentId);
    if (!adjustment || adjustment.lab_id !== command.clinicId) return false;
    if (adjustment.type !== 'credit_note') return false;

    const invoice = invoices.find((i) => i.id === command.invoiceId);
    if (!invoice || invoice.lab_id !== command.clinicId) return false;
    if (invoice.status_v2 === 'voided') return false;

    /* The cap is the note's value minus what its own records say it already
       paid. A legacy note (2.30–2.31, no records) seeds those records from the
       FIFO replay on this first application, so its existing invoice credit is
       claimed once and never again. */
    const seededAllocations = Array.isArray(adjustment.allocations)
      ? adjustment.allocations
      : legacyAttributionRows(adjustment.id, invoices, accountAdjustments);
    const alreadyApplied = roundMoney(
      seededAllocations.reduce((sum, allocation) => sum + (allocation.amount || 0), 0),
    );
    const available = roundMoney(Math.max(0, (adjustment.amount || 0) - alreadyApplied));
    const toApply = roundMoney(
      Math.min(command.amount, available, invoiceBalanceDue(invoice)),
    );
    if (!(toApply > 0)) return false;

    const actor = actorName || 'Manager';
    const nowStr = getNowStamp();

    setInvoices((prev) =>
      prev.map((item) => {
        if (item.id !== invoice.id) return item;
        const nextCredits = roundMoney((item.credit_notes_total || 0) + toApply);
        const settled = (item.amount_paid || 0) >= (item.final_amount || 0) - nextCredits;
        return {
          ...item,
          credit_notes_total: nextCredits,
          status_v2: deriveInvoiceStatus(
            item.final_amount,
            item.amount_paid || 0,
            item.due_date,
            nextCredits,
          ),
          payment_status: settled ? 'paid' : item.amount_paid || nextCredits > 0 ? 'partial' : 'unpaid',
        };
      }),
    );

    /* Persist the application on the note. This record — not the invoice's
       credit total — is what a later allocation and a reversal read. */
    const allocation: CreditNoteAllocation = {
      id: `cna-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      amount: toApply,
      allocated_at: nowStr,
      allocated_by: actor,
    };
    setAccountAdjustments((prev) =>
      prev.map((a) =>
        a.id === adjustment.id
          ? {
              ...a,
              invoice_id: a.invoice_id ?? invoice.id,
              invoice_number: a.invoice_number ?? invoice.invoice_number,
              case_id: a.case_id ?? invoice.case_id,
              case_number: a.case_number ?? invoice.case_number,
              allocations: [...seededAllocations, allocation],
            }
          : a,
      ),
    );

    setAuditEvents((prev) => [
      {
        id: nextAuditId(),
        timestamp: nowStr,
        actor,
        action: 'CREDIT_NOTE_ALLOCATED',
        entity_type: 'adjustment',
        entity_id: adjustment.id,
        entity_ref: adjustment.adjustment_number,
        notes: `Applied ${formatPKR(toApply)} of credit note ${adjustment.adjustment_number} to invoice ${invoice.invoice_number}. The ledger closing balance is unchanged: the note already posted its credit.`,
      },
      ...prev,
    ]);

    return true;
  };

  /**
   * Correct an advance deposit's business date (or reference/note).
   *
   * The deposit's journal is rebuilt in place so the ledger moves it to the
   * corrected day: a receipt re-dated to the month it was actually banked must
   * not keep posting in the month it was typed in. No money changes.
   */
  const updateAdvancePaymentV2 = (
    id: string,
    patch: { payment_date?: string; reference_number?: string; notes?: string },
  ): boolean => {
    if (user && !canPost(user, 'advance:deposit')) {
      denyPermission('advance:deposit', id);
      return false;
    }
    const advance = advancePayments.find((a) => a.id === id);
    if (!advance) return false;

    const nextDate =
      patch.payment_date === undefined ? advance.payment_date : patch.payment_date.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) return false;

    const nextReference =
      patch.reference_number === undefined ? advance.reference_number : patch.reference_number;
    const nextNotes = patch.notes === undefined ? advance.notes : patch.notes;
    const unchanged =
      nextDate === advance.payment_date &&
      nextReference === advance.reference_number &&
      nextNotes === advance.notes;
    if (unchanged) return true;

    const updated: AdvancePayment = {
      ...advance,
      payment_date: nextDate,
      reference_number: nextReference,
      notes: nextNotes,
    };
    setAdvancePayments((prev) => prev.map((a) => (a.id === id ? updated : a)));

    const journal = advance.journal_id
      ? journalEntries.find((j) => j.id === advance.journal_id)
      : undefined;
    if (journal) {
      const rebuilt = buildAdvanceDepositJournal(updated, actorName || 'Cashier');
      setJournalEntries((prev) =>
        prev.map((j) =>
          j.id === journal.id
            ? { ...rebuilt, id: j.id, journal_number: j.journal_number, created_at: j.created_at }
            : j,
        ),
      );
    }

    setAuditEvents((prev) => [
      {
        id: nextAuditId(),
        timestamp: getNowStamp(),
        actor: actorName || 'Cashier',
        action: 'ADVANCE_CORRECTED',
        entity_type: 'advance_payment',
        entity_id: advance.id,
        entity_ref: advance.payment_number,
        old_state: {
          payment_date: advance.payment_date,
          reference_number: advance.reference_number,
        },
        new_state: { payment_date: nextDate, reference_number: nextReference },
        notes: `Advance deposit ${advance.payment_number} re-dated from ${advance.payment_date} to ${nextDate}. Its journal moved with it.`,
      },
      ...prev,
    ]);

    return true;
  };

  const issueCreditNoteV2 = (command: {
    clinicId: string;
    invoiceId: string;
    amount: number;
    reasonCode: string;
    reasonText: string;
    approvedBy?: string;
    referenceNumber?: string;
    notes?: string;
    attachments?: PaymentAttachment[];
    date?: string;
  }): AccountAdjustment => {
    /* A credit note takes money off the clinic's account. The voice shell and
       the UI gate it, but the service is the authority - and it must refuse
       before writing the adjustment, the invoice credit or the journal. */
    if (user && !canPost(user, 'credit:issue')) {
      denyPermission('credit:issue', command.invoiceId);
      throw new Error(deniedTooltip);
    }
    requireMoney(command.amount, 'Credit note amount');
    const lab = labs.find((l) => l.id === command.clinicId);
    const labName = lab ? lab.name : 'Dental Clinic';
    const inv = invoices.find((i) => i.id === command.invoiceId);

    /* A credit note can never exceed what the clinic still owes.
     *
     * There was no cap here, so a cashier could credit more than the invoice
     * was worth. That drove `final_amount - credit_notes_total` negative, and
     * `applyCreditNoteToInvoice` then force-set the invoice to `paid`. Because
     * every open-invoice list filters on `due > 0`, the invoice vanished from
     * the cashier's own queue — the money went out, the case closed itself, and
     * nothing on screen said either had happened.
     *
     * The cap is `min(requested, still owed)`, matching `applyAdvanceCreditV2`
     * directly above, so the two money paths behave the same way. The CLAMPED
     * amount is what gets written to the adjustment, the invoice, the journal
     * and the voucher — clamping only the invoice would leave the three other
     * records disagreeing about how much was credited. */
    const cappedAmount = inv ? Math.min(command.amount, invoiceBalanceDue(inv)) : command.amount;
    if (cappedAmount <= 0 || isNaN(cappedAmount)) {
      throw new Error('This invoice has nothing left to credit.');
    }
    const amount = cappedAmount;
    const effectiveCommand = { ...command, amount };

    const adjustmentId = `adj-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

    const prepared = buildCreditNoteAdjustment({
      command: effectiveCommand,
      invoice: inv,
      existingAdjustmentNumbers: accountAdjustments.map((a) => a.adjustment_number),
      labName,
      actor: actorName || 'Manager',
      adjustmentId,
    });

    /* The note was issued against this invoice, so the application is recorded
       with it. `credit_notes_total` stays the invoice-side cache of these
       records; the record is what a later edit or reversal reads. */
    if (inv) {
      prepared.adjustment.allocations = [
        {
          id: `cna-${adjustmentId}`,
          invoice_id: inv.id,
          invoice_number: inv.invoice_number,
          amount,
          allocated_at: prepared.adjustment.created_at || getNowStamp(),
          allocated_by: actorName || 'Manager',
        },
      ];
    }

    // Update target invoice
    if (inv) {
      setInvoices((prev) => prev.map((item) => (item.id === inv.id ? applyCreditNoteToInvoice(item, amount) : item)));
    }

    // Journal — carry the invoice's case into the adjustment + journal
    const journal = buildAdjustmentJournal(
      { ...prepared.adjustment, case_id: inv?.case_id, case_number: inv?.case_number },
      actorName || 'Manager'
    );
    prepared.adjustment.journal_id = journal.id;
    if (inv?.case_id) { prepared.adjustment.case_id = inv.case_id; prepared.adjustment.case_number = inv?.case_number; }

    setAccountAdjustments((prev) => [prepared.adjustment, ...prev]);
    setJournalEntries((prev) => [journal, ...prev]);

    // Voucher trail for credit notes
    saveVoucherToSystem({
      voucher_number: prepared.adjustment.credit_note_number || prepared.adjustment.adjustment_number,
      voucher_type: 'invoice',
      case_id: inv?.case_id || '',
      case_number: inv?.case_number || '',
      lab_name: labName,
      doctor_name: inv?.doctor_name || '',
      patient_name: inv?.patient_name || '',
      case_type_name: inv?.case_type_name || '',
      amount: amount,
      notes: command.reasonText || `Credit note issued on ${inv?.invoice_number || 'invoice'}`,
    });

    // Audit event
    setAuditEvents((prev) => [prepared.auditEvent, ...prev]);

    return prepared.adjustment;
  };

  /**
   * Delete a payment entry.
   *
   * Receipt-level, deliberately: one cash receipt that paid across several
   * invoices is stored as one row per invoice, so deleting a single row would
   * leave the rest of a receipt whose journal no longer matches it. Deleting
   * any row therefore deletes the whole receipt — its rows, its journal and its
   * reconciliation items — and every invoice it touched recomputes its paid
   * total from the payments that remain. The invoice itself is never touched;
   * voiding one is a separate action on the invoice table.
   */
  const deletePaymentV2 = (paymentId: string): boolean => {
    if (user && !canPost(user, 'payment:edit')) {
      denyPermission('payment:edit', paymentId);
      return false;
    }
    let target: PaymentRecord | null = null;
    for (const inv of invoices) {
      const found = (inv.payments || []).find((p) => p.id === paymentId || p.payment_number === paymentId);
      if (found) {
        target = found;
        break;
      }
    }
    if (!target) return false;

    const deleted = target;
    const receiptNumber = receiptNumberOf(deleted.payment_number);
    /* Every stored row of this receipt: the same base number, whichever slice
       the operator was looking at when they pressed Delete. */
    const isReceiptRow = (p: Pick<PaymentRecord, 'id' | 'payment_number'>): boolean =>
      p.id === deleted.id || (!!p.payment_number && receiptNumberOf(p.payment_number) === receiptNumber);

    const actor = actorName || 'Cashier';

    /* Everything this receipt wrote, gathered from the stored rows: the
       slices themselves, and the journals they posted. */
    const receiptRows = invoices.flatMap((inv) => (inv.payments || []).filter(isReceiptRow));
    const receiptRowIds = new Set(receiptRows.map((p) => p.id));
    const receiptJournalIds = new Set(
      receiptRows.map((p) => p.journal_id).filter((id): id is string => !!id),
    );
    const receiptRef = deleted.receipt_number || receiptNumber;

    /* The wallet is part of the receipt's footprint. Allocation records written
       when advance credit was applied name the slice they paid for; deleting
       the slice must give that credit back. Computed BEFORE setState so the
       updater stays pure (no side effects inside it). */
    const walletBefore = availableAdvanceCredit(advancePayments, deleted.lab_id || receiptRows[0]?.lab_id || '');
    const restoredToWallet = advancePayments.reduce((sum, adv) => {
      const mine = (adv.allocations || []).filter((a) => receiptRowIds.has(a.source_id));
      return sum + mine.reduce((s, a) => s + (a.amount || 0), 0);
    }, 0);

    setAdvancePayments((prev) =>
      prev
        .map((adv) => {
          const allocations = adv.allocations || [];
          const mine = allocations.filter((a) => receiptRowIds.has(a.source_id));
          if (!mine.length) return adv;
          const back = mine.reduce((sum, a) => sum + (a.amount || 0), 0);
          return {
            ...adv,
            remaining_amount: advanceRemaining(adv) + back,
            allocated_amount: Math.max(0, (adv.allocated_amount || 0) - back),
            status: 'available' as AdvancePayment['status'],
            allocations: allocations.filter((a) => !receiptRowIds.has(a.source_id)),
          };
        })
        /* The unapplied remainder was its own advance row, linked to the
           receipt that created it. An untouched one goes with the receipt; a
           spent one keeps its history. */
        .filter((adv) => {
          const isRemainder =
            !!adv.receipt_number && adv.receipt_number === receiptRef && /remainder/i.test(adv.notes || '');
          if (!isRemainder) return true;
          return advanceRemaining(adv) !== (adv.amount || 0);
        }),
    );

    setInvoices((prev) =>
      prev.map((inv) => {
        const payments = inv.payments || [];
        if (!payments.some(isReceiptRow)) return inv;
        return recomputeInvoiceFromPayments(inv, payments.filter((p) => !isReceiptRow(p)));
      }),
    );

    // The receipt's journal goes with it: a payment that no longer exists must
    // not keep debiting cash on the general ledger. An advance-application
    // journal is numbered by the INVOICE, so it is matched by the id stamped on
    // the slices as well.
    setJournalEntries((prev) =>
      prev.filter(
        (j) =>
          j.id !== deleted.journal_id &&
          !receiptJournalIds.has(j.id) &&
          j.reference_number !== receiptNumber,
      ),
    );

    /* A stale bank-reconciliation item would keep asking the operator to match
       cash that was deleted. Matched on the receipt's numbers — a reconciliation
       row stores the payment it was built from, not this slice's id. */
    const receiptRefs = new Set(
      [deleted.id, deleted.payment_number, deleted.receipt_number, deleted.reference_number, receiptNumber].filter(
        (ref): ref is string => !!ref,
      ),
    );
    setReconciliationItems((prev) => prev.filter((r) => !receiptRefs.has(r.payment_id) && !receiptRefs.has(r.reference_number)));

    setAuditEvents((prev) => [
      buildAuditEvent({
        actor,
        action: 'PAYMENT_DELETED',
        entity_type: 'payment',
        entity_id: deleted.id,
        entity_ref: receiptNumber,
        old_state: { amount: deleted.amount, method: deleted.payment_method, date: deleted.payment_date, advance_wallet: walletBefore },
        new_state: { advance_wallet: walletBefore + restoredToWallet },
        notes: `Deleted payment ${receiptNumber} (${formatPKR(deleted.amount)}) from ${deleted.lab_name || 'clinic'}. Balances were recomputed from the payments that remain.${restoredToWallet > 0 ? ` ${formatPKR(restoredToWallet)} of advance credit was returned to the wallet.` : ''}`,
      }),
      ...prev,
    ]);

    return true;
  };

  const updatePaymentV2 = (paymentId: string, patch: PaymentPatch): boolean => {
    if (user && !canPost(user, 'payment:edit')) {
      denyPermission('payment:edit', paymentId);
      return false;
    }
    /* The Clinic Credit Wallet is not a cash channel (ML-01 / BILL-01).
       Re-labelling a receipt as an advance allocation would journal cash that
       was never received and leave the wallet untouched, so the same credit
       could be spent twice. Refused before any state is written, for the same
       reason `prepareTransaction` refuses it on the create path: "Clinic Credit
       Wallet cannot be recorded as a payment. Apply the credit from the
       invoice drawer (Apply clinic advance credit)." */
    if (patch.payment_method === 'advance') return false;
    const next = patch.amount === undefined ? 0 : roundMoney(patch.amount);
    if (patch.amount !== undefined && (!Number.isFinite(next) || next <= 0)) return false;

    let target: PaymentRecord | null = null;
    let host: Invoice | null = null;
    for (const inv of invoices) {
      const found = (inv.payments || []).find((p) => p.id === paymentId || p.payment_number === paymentId);
      if (found) {
        target = found;
        host = inv;
        break;
      }
    }
    if (!target || !host) return false;

    const edited = target;
    const invoice = host;

    /* An advance-funded receipt cannot be corrected in place: its journal and
       the wallet rows were written by the credit application, and rebuilding
       one from the other strands the credit. Delete it (which reverses the
       whole footprint) or correct it in the credit workflow. */
    const advanceReceiptRef = receiptNumberOf(edited.payment_number || edited.id);
    const isAdvanceFunded =
      edited.payment_method === 'advance' ||
      edited.payment_type === 'advance_allocation' ||
      advancePayments.some(
        (a) => a.receipt_number === advanceReceiptRef && /remainder/i.test(a.notes || ''),
      );
    if (isAdvanceFunded) {
      setAuditEvents((prev) => [
        buildAuditEvent({
          actor: actorName || 'Cashier',
          action: 'PAYMENT_EDIT_REFUSED',
          entity_type: 'payment',
          entity_id: edited.id,
          entity_ref: edited.payment_number || advanceReceiptRef,
          notes: 'Advance-funded receipt cannot be edited in place; delete it and re-apply the credit.',
        }),
        ...prev,
      ]);
      return false;
    }

    /* Only the fields the caller named move. `amountOf` keeps the untouched
       amount so a method-only correction does not accidentally re-validate the
       invoice ceiling against a zero. */
    const amountOf = patch.amount === undefined ? roundMoney(edited.amount) : next;
    const applied: PaymentPatch = { ...patch, amount: amountOf };
    const nothingToDo =
      amountOf === roundMoney(edited.amount) &&
      (applied.payment_method === undefined || applied.payment_method === edited.payment_method) &&
      (applied.payment_date === undefined || applied.payment_date === edited.payment_date) &&
      (applied.reference_number === undefined || applied.reference_number === edited.reference_number) &&
      (applied.notes === undefined || applied.notes === edited.notes);
    if (nothingToDo) return true;

    const settledByOthers = (invoice.payments || [])
      .filter((p) => p.id !== edited.id)
      .reduce((sum, p) => sum + p.amount, 0);
    const invoiceCeiling = Math.max(0, invoice.final_amount - (invoice.credit_notes_total || 0));
    /* When re-allocating, validate per invoice instead (handled below); skip
       the single-invoice ceiling check. */
    if (!patch.allocations) {
      if (amountOf + settledByOthers > invoiceCeiling + 0.001) return false;
    } else {
      // validate total + per-invoice
      const totalNew = patch.allocations.reduce((s, a) => s + (a.amount || 0), 0);
      if (totalNew > amountOf + 0.001) return false;
      const baseNumber = receiptNumberOf(target.payment_number);
      const oldSlices = invoices.flatMap((inv) =>
        (inv.payments || []).filter((p) => receiptNumberOf(p.payment_number) === baseNumber),
      );
      /* Re-allocation targets are caller input too: an unknown, foreign,
         voided, duplicated or non-finite row would move money to the wrong
         clinic or apply once while the receipt says twice. Zero rows are
         dropped by the filter below, so they are skipped here. */
      const seenTargets = new Set<string>();
      const clinicId = edited.lab_id || invoice.lab_id;
      for (const alloc of patch.allocations) {
        if ((alloc.amount || 0) <= 0) continue;
        if (!Number.isFinite(alloc.amount) || !alloc.invoiceId || seenTargets.has(alloc.invoiceId)) return false;
        seenTargets.add(alloc.invoiceId);
        const inv = invoices.find((i) => i.id === alloc.invoiceId);
        if (!inv || inv.status_v2 === 'voided') return false;
        if (clinicId && inv.lab_id !== clinicId) return false;
        const oldAllocForInv = oldSlices.find((s) => s.invoice_id === inv.id)?.amount || 0;
        const maxAlloc = invoiceBalanceDue(inv) + oldAllocForInv;
        if ((alloc.amount || 0) > maxAlloc + 0.001) return false;
      }
    }

    const nowStr = getNowStamp();
    const actor = actorName || 'Cashier';
    const receiptNumber = receiptNumberOf(edited.payment_number);

    const baseNumber = receiptNumberOf(target.payment_number);

    setInvoices((prev) => {
      if (patch.allocations !== undefined) {
        // Reverse old slices
      let next = prev.map((inv) => {
        const slices = (inv.payments || []).filter((p) => receiptNumberOf(p.payment_number) === baseNumber);
        if (slices.length === 0) return inv;
        const remaining = (inv.payments || []).filter((p) => receiptNumberOf(p.payment_number) !== baseNumber);
        return recomputeInvoiceFromPayments(inv, remaining);
      });
      // Apply new allocations
      const allocsToApply = patch.allocations.filter((a) => (a.amount || 0) > 0);
      for (const alloc of allocsToApply) {
        const inv = next.find((i) => i.id === alloc.invoiceId);
        if (!inv) continue;
        const idx = allocsToApply.indexOf(alloc);
        const sliceNumber = allocsToApply.length > 1 ? `${baseNumber}-${idx + 1}` : baseNumber;
        const newSlice = {
          ...target,
          id: `pay-slice-${Date.now()}-${alloc.invoiceId}`,
          payment_number: sliceNumber,
          invoice_id: alloc.invoiceId,
          invoice_number: inv.invoice_number,
          amount: alloc.amount,
          payment_method: applied.payment_method ?? target.payment_method,
          payment_date: applied.payment_date ?? target.payment_date,
          reference_number: applied.reference_number ?? target.reference_number,
          notes: applied.notes ?? target.notes,
          allocations: undefined,
        } as PaymentRecord;
        next = next.map((i) => (i.id === inv.id ? recomputeInvoiceFromPayments(i, [...(i.payments || []), newSlice]) : i));
      }
      return next;
    }

    // Single-slice edit (amount/method/date/ref) — existing behavior.
    return prev.map((inv) => {
      const payments = inv.payments || [];
      if (!payments.some((p) => p.id === edited.id)) return inv;
      return recomputeInvoiceFromPayments(
        inv,
        payments.map((p) => (p.id === edited.id ? { ...p, amount: amountOf, payment_method: applied.payment_method ?? p.payment_method, payment_date: applied.payment_date ?? p.payment_date, reference_number: applied.reference_number ?? p.reference_number, notes: applied.notes ?? p.notes } : p)),
      );
    });
    });

    /* The rows the receipt has after this correction. Built once, outside the
       journal block, because the reconciliation item and the rebuilt journal
       must both describe the SAME corrected receipt. */
    let liveRows: PaymentRecord[];
    if (patch.allocations !== undefined) {
      const allocsToApply = patch.allocations.filter((a) => (a.amount || 0) > 0);
      liveRows = allocsToApply.map((alloc, idx) => {
        const inv = invoices.find((i) => i.id === alloc.invoiceId);
        return {
          ...target,
          id: `pay-slice-${Date.now()}-${alloc.invoiceId}`,
          payment_number: allocsToApply.length > 1 ? `${baseNumber}-${idx + 1}` : baseNumber,
          invoice_id: alloc.invoiceId,
          invoice_number: inv?.invoice_number || 'INV',
          amount: alloc.amount,
          payment_method: applied.payment_method ?? target.payment_method,
          payment_date: applied.payment_date ?? target.payment_date,
          reference_number: applied.reference_number ?? target.reference_number,
          notes: applied.notes ?? target.notes,
          allocations: undefined,
        } as PaymentRecord;
      });
    } else {
      liveRows = invoices
        .flatMap((inv) => inv.payments || [])
        .filter((p) => receiptNumberOf(p.payment_number) === receiptNumber)
        .map((p) => (p.id === edited.id ? { ...p, amount: amountOf, payment_method: applied.payment_method ?? p.payment_method, payment_date: applied.payment_date ?? p.payment_date, reference_number: applied.reference_number ?? p.reference_number, notes: applied.notes ?? p.notes } : p));
    }
    const correctedTotal = roundMoney(liveRows.reduce((sum, p) => sum + p.amount, 0));
    const previousTotal = roundMoney(
      invoices
        .flatMap((inv) => inv.payments || [])
        .filter((p) => receiptNumberOf(p.payment_number) === receiptNumber)
        .reduce((sum, p) => sum + p.amount, 0),
    );

    /* The bank-reconciliation row is part of the receipt's footprint: it was
       created from the old amount and date. Left alone it asks the operator to
       match a deposit that no longer exists (the delete path already removes
       its row), and a "verified" flag on the old figure is a false match. */
    const receiptRefs = new Set(
      [edited.id, edited.payment_number, edited.receipt_number, edited.reference_number, receiptNumber].filter(
        (ref): ref is string => !!ref,
      ),
    );
    const correctedDate = applied.payment_date ?? edited.payment_date;
    const amountMoved = correctedTotal !== previousTotal;
    const dateMoved = correctedDate !== edited.payment_date;
    if (amountMoved || dateMoved) {
      setReconciliationItems((prev) =>
        prev.map((r) => {
          if (!receiptRefs.has(r.payment_id) && !receiptRefs.has(r.reference_number)) return r;
          /* A match verified against the old figure cannot survive the
             correction: the statement line it was checked against is now a
             different amount or day. It goes back in the queue. */
          const reopened = r.status === 'verified' || r.status === 'matched';
          return {
            ...r,
            amount: correctedTotal,
            date: correctedDate || r.date,
            status: reopened ? 'suggested_match' : r.status,
            verified_at: reopened ? undefined : r.verified_at,
            verified_by: reopened ? undefined : r.verified_by,
          };
        }),
      );
    }

    const journal = journalEntries.find((j) => j.id === edited.journal_id);
    if (journal) {
      const allocations: PaymentAllocation[] = liveRows.map((p) => {
        const prior = (edited.allocations || []).find((a) => a.invoice_id === p.invoice_id);
        return {
          id: prior?.id ?? `alloc-${p.id}`,
          source_type: 'payment',
          source_id: edited.id,
          source_ref: edited.payment_number || receiptNumber,
          invoice_id: p.invoice_id || '',
          invoice_number: p.invoice_number || 'INV',
          amount: p.amount,
          allocated_at: prior?.allocated_at ?? p.created_at ?? nowStr,
          allocated_by: prior?.allocated_by ?? p.recorded_by ?? actor,
          notes: prior?.notes,
        };
      });
      /* The corrected receipt is the live rows, never the old slice's
         `unapplied_amount`: that field describes the receipt before this
         correction and survived every re-allocation, so re-adding it debited
         cash the clinic never received. Whatever the rows do not allocate is
         the only remainder the rebuilt journal may credit to advances. */
      const allocatedTotal = roundMoney(allocations.reduce((sum, a) => sum + a.amount, 0));
      const unapplied = Math.max(0, roundMoney(correctedTotal - allocatedTotal));
      /* The journal is rebuilt from the corrected row, so a changed method or
         date lands on the ledger too — cash-vs-bank is an account choice, not
         decoration, and a corrected voucher that still posted to the old account
         would make the ledger disagree with the register. */
      const rebuilt = buildPaymentJournal(
        { ...edited, amount: correctedTotal, payment_method: applied.payment_method ?? edited.payment_method, payment_date: applied.payment_date ?? edited.payment_date, reference_number: applied.reference_number ?? edited.reference_number, notes: applied.notes ?? edited.notes },
        allocations,
        unapplied,
        actor,
      );
      setJournalEntries((prev) =>
        prev.map((j) => (j.id === journal.id ? { ...rebuilt, id: journal.id, journal_number: journal.journal_number } : j)),
      );
    }

    /* One audit line per changed field, so a correction reads as what it was
       rather than as a single opaque "something changed". An amount change keeps
       its original action name: that string is long-standing vocabulary in the
       audit trail, and renaming it would silently reclassify every historical
       entry as something else. */
    const fieldNames: Record<keyof PaymentPatch, keyof PaymentRecord> = {
      amount: 'amount',
      payment_method: 'payment_method',
      payment_date: 'payment_date',
      reference_number: 'reference_number',
      notes: 'notes',
      allocations: 'allocations',
    };
    const changes = (Object.keys(applied) as (keyof PaymentPatch)[]).filter(
      (k) => k !== 'allocations' && applied[k] !== undefined && applied[k] !== (edited as never)[fieldNames[k]],
    );

    setAuditEvents((prev) => [
      ...changes.map((field) =>
        buildAuditEvent({
          actor,
          action: field === 'amount' ? 'PAYMENT_AMOUNT_CHANGED' : 'PAYMENT_CORRECTED',
          entity_type: 'payment',
          entity_id: edited.id,
          entity_ref: edited.payment_number || receiptNumber,
          old_state: { [field]: (edited as never)[fieldNames[field]] },
          new_state: { [field]: (applied as never)[field] },
          notes: `Payment ${edited.payment_number || receiptNumber}: ${String(field)} changed from ${String(
            (edited as never)[fieldNames[field]] ?? '(blank)',
          )} to ${String((applied as never)[field] ?? '(blank)')}. Ledger rebuilt to match.`,
        }),
      ),
      ...prev,
    ]);

    return true;
  };

  /**
   * Amount-only correction. Kept as the narrow entry point the register's inline
   * editor uses; it defers to `updatePaymentV2` so the two can never disagree
   * about how a correction propagates.
   */
  const updatePaymentAmountV2 = (paymentId: string, amount: number): boolean =>
    updatePaymentV2(paymentId, { amount });

  const reconcileItemV2 = (id: string, matchNotes?: string) => {
    const nowStr = getNowStamp();
    const actor = actorName || 'Auditor';

    setReconciliationItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...buildReconciliationUpdate(item, matchNotes, actor, nowStr) } : item)),
    );

    setAuditEvents((prev) => [
      {
        id: nextAuditId(),
        timestamp: nowStr,
        actor,
        action: 'RECONCILIATION_VERIFIED',
        entity_type: 'reconciliation',
        entity_id: id,
        entity_ref: id,
        notes: `Reconciliation verified for item ${id}. ${matchNotes || ''}`,
      },
      ...prev,
    ]);
  };

  const flagReconciliationExceptionV2 = (id: string, reason: string) => {
    const nowStr = getNowStamp();
    const actor = actorName || 'Auditor';

    setReconciliationItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, status: 'exception', exception_reason: reason } : item)),
    );

    setAuditEvents((prev) => [
      {
        id: nextAuditId(),
        timestamp: nowStr,
        actor,
        action: 'RECONCILIATION_EXCEPTION',
        entity_type: 'reconciliation',
        entity_id: id,
        entity_ref: id,
        reason,
        notes: `Reconciliation flagged as exception: ${reason}`,
      },
      ...prev,
    ]);
  };

  return {
    recordTransactionV2,
    recordAdvanceDepositV2,
    applyAdvanceCreditV2,
    applyCreditNoteToInvoiceV2,
    updateAdvancePaymentV2,
    issueCreditNoteV2,
    deletePaymentV2,
    updatePaymentAmountV2,
    updatePaymentV2,
    reconcileItemV2,
    flagReconciliationExceptionV2,
  };
}
