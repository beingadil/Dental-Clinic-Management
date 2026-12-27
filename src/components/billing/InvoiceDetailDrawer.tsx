import React, { useRef, useState } from 'react';
import { Drawer, InvoiceStatusBadge, DataTable } from '../common/ui';
import { useAppAuth, useAppActions, useAppCases, useAppBilling } from '../../context/AppContext';
import { canPost, deniedTooltip } from '../../services/permissions';
import { Invoice, JournalLine, PaymentRecord, AccountAdjustment } from '../../types';
import { formatPKR, deriveInvoiceStatus } from '../../services/financeDomain';
import { formatDoctorName } from '../../utils/doctorName';
import { caseDetailLines } from '../../services/ledgerCaseDetail';
import { availableAdvanceCredit } from '../../services/transactionDomain';
import type { AttributedAdjustment } from '../../services/adjustmentAttribution';
import { invoiceEntryDate } from '../../services/invoiceOrder';
import { receiptNumberOf } from '../../services/ledgerDomain';
import { 
  X, 
  FileText, 
  Building2, 
  User, 
  Scale, 
  Printer, 
  Plus, 
  ArrowDownLeft,  ShieldCheck,
  ChevronRight,
  Receipt,
  Trash2,
  Pencil,
  Wallet,
  Ban
} from 'lucide-react';

interface InvoiceDetailDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  invoice: Invoice | null;
  onOpenPaymentModal: (invoice: Invoice) => void;
  onOpenJournalModal: (referenceId: string) => void;
  onPrintInvoice: (invoice: Invoice) => void;
  /** View the official receipt for a payment. */
  onViewReceipt: (payment: PaymentRecord) => void;
  /** Correct a payment entry in place (the receipt edits its amount/notes). */
  onEditPayment?: (payment: PaymentRecord) => void;
  /** Delete a payment entry (its whole receipt). Never the invoice itself. */
  onDeletePayment: (payment: PaymentRecord) => void;
  /** Delete every slice of a grouped (multi-invoice) payment at once. */
  onDeletePaymentGroup?: (payments: PaymentRecord[]) => void;
  /** Correct an adjustment (credit note, surcharge, refund) in place. */
  onEditAdjustment?: (adjustment: AccountAdjustment) => void;
  /** Remove an adjustment and undo its invoice effect. */
  onDeleteAdjustment?: (adjustment: AccountAdjustment) => void;
  /** Adjustments attributed to this invoice, including clinic-level credit notes. */
  attributedAdjustments?: AttributedAdjustment[];
  /** Void the invoice document itself — an accounting action, not a correction. */
  onVoidInvoice?: (invoice: Invoice) => void;
  /** Whether the signed-in user may void an invoice. */
  canVoid?: boolean;
  /** Whether the signed-in user may edit/issue adjustments (any of credit/debit/refund). */
  canEditAdjustments?: boolean;
  /** Whether the signed-in user may delete adjustments. */
  canDeleteAdjustments?: boolean;
  /** Whether the signed-in user may record a payment (payment:record). */
  canRecordPayment?: boolean;
  /** Whether the signed-in user may correct or delete payment entries (payment:edit). */
  canEditPayments?: boolean;
}

export const InvoiceDetailDrawer: React.FC<InvoiceDetailDrawerProps> = ({
  isOpen,
  onClose,
  invoice,
  onOpenPaymentModal,
  onOpenJournalModal,
  onPrintInvoice,
  onViewReceipt,
  onEditPayment,
  onDeletePayment,
  onDeletePaymentGroup,
  onEditAdjustment,
  onDeleteAdjustment,
  attributedAdjustments,
  onVoidInvoice,
  canVoid,
  canEditAdjustments = true,
  canDeleteAdjustments = true,
  canRecordPayment = true,
  canEditPayments = true,
}) => {
  const { user } = useAppAuth();
  const { cases } = useAppCases();
const { accountAdjustments, journalEntries, advancePayments } = useAppBilling();
  const { applyAdvanceCreditV2 } = useAppActions();
  const [jvOpen, setJvOpen] = useState(false);
  const [deleteGroupConfirm, setDeleteGroupConfirm] = useState<PaymentRecord[] | null>(null);

  /* B7: quick-apply of unallocated clinic advance credit (folded in from the
     retired AccountsFinancialHome). Inline errors + synchronous latch, same
     discipline as RecordTransactionModal. */
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyAmount, setApplyAmount] = useState('');
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyDone, setApplyDone] = useState<string | null>(null);
  const applyLatchRef = useRef(false);

  // Escape, focus-in/out and Tab containment now come from the shared Drawer
  // primitive (V-19), which arbitrates against any dialog opened on top of it —
  // a local Escape listener here would also close the drawer when the user was
  // dismissing a nested modal.

  if (!isOpen || !invoice) return null;

  const linkedCase = cases.find((c) => c.id === invoice.case_id);
  /* Invoice-linked notes first, then the clinic-level notes FIFO attribution
     parked on this row. Deduplicate so a note is listed once. */
  const attributedForInvoice = attributedAdjustments || [];
  const creditNotes = [
    ...accountAdjustments.filter((a) => a.invoice_id === invoice.id),
    ...attributedForInvoice.map((entry) => entry.adjustment),
  ].filter((a, index, list) => list.findIndex((other) => other.id === a.id) === index);
  const attributedAmountFor = (id: string, fallback: number): number => {
    const entry = attributedForInvoice.find((e) => e.adjustment.id === id);
    return entry ? entry.amount : fallback;
  };
  const isClinicLevel = (id: string): boolean =>
    attributedForInvoice.find((e) => e.adjustment.id === id)?.clinicLevel === true;

  const totalPaid = invoice.amount_paid || 0;
  const totalCredits = invoice.credit_notes_total || 0;
  const netDue = Math.max(0, invoice.final_amount - totalPaid - totalCredits);

  const statusV2 = invoice.status_v2 || deriveInvoiceStatus(invoice.final_amount, totalPaid, invoice.due_date, totalCredits);
  const availableCredit = availableAdvanceCredit(advancePayments, invoice.lab_id);

  const handleApplyAdvance = () => {
    if (applyLatchRef.current) return;
    /* The drawer decides for itself, not on a hunch: a role without
       advance:deposit sees the same clear refusal the service gives. */
    if (user && !canPost(user, 'advance:deposit')) {
      setApplyError(deniedTooltip);
      return;
    }
    const amount = Number(applyAmount);
    if (!amount || amount <= 0 || isNaN(amount)) {
      setApplyError('Enter an amount greater than zero.');
      return;
    }
    if (amount > availableCredit) {
      setApplyError(`Only ${formatPKR(availableCredit)} of advance credit is available for this clinic.`);
      return;
    }
    if (amount > netDue) {
      setApplyError(`Amount exceeds the ${formatPKR(netDue)} still due on this invoice.`);
      return;
    }
    applyLatchRef.current = true;
    try {
      const ok = applyAdvanceCreditV2({
        clinicId: invoice.lab_id,
        invoiceId: invoice.id,
        amount,
        notes: 'Applied from clinic credit wallet'
      });
      if (!ok) {
        setApplyError('Could not apply the advance — the wallet or invoice changed. Reopen the drawer and retry.');
        return;
      }
      setApplyError(null);
      setApplyDone(`Applied ${formatPKR(amount)} of advance credit to ${invoice.invoice_number}.`);
      setApplyOpen(false);
      setApplyAmount('');
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Could not apply the advance credit.');
    } finally {
      applyLatchRef.current = false;
    }
  };

  // Journal entries linked to this invoice or any of its payments
  const linkedJournals = journalEntries.filter(
    (j) => j.reference_number === invoice.invoice_number || j.reference_id === invoice.id ||
      (invoice.payments || []).some((p) => p.id === j.reference_id || p.payment_number === j.reference_number
        || (p.payment_number || '').replace(/-D?\d+$/, '') === j.reference_number)
  );

  return (
    <Drawer
      open
      onClose={onClose}
      label={`Invoice ${invoice.invoice_number} details`}
      hideClose
      header={
        <>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600">
              <FileText className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-bold text-slate-900 font-mono">
                  {invoice.invoice_number}
                </h2>
                {/* V-18 — the canonical chip, so this status reads identically to
                    the invoice list and the register (overdue/voided included). */}
                <InvoiceStatusBadge status={statusV2} size="xs" />
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                {invoice.patient_name || 'Walk-in Patient'} · {invoice.case_type_name}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => onPrintInvoice(invoice)}
              className="p-2 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-200/60 transition-colors cursor-pointer"
              title="Print Official Invoice Statement"
              aria-label="Print official invoice statement"
            >
              <Printer className="w-4 h-4" />
            </button>
            {/* Voiding the invoice lives HERE, not on the table row. Deleting a
                payment is a correction and belongs on the voucher; cancelling
                the document itself is a rarer accounting action and is kept
                apart from it so neither is a stray click away. */}
            {onVoidInvoice && (
              <button
                onClick={() => onVoidInvoice(invoice)}
                disabled={!canVoid}
                className={`p-2 rounded-lg transition-colors ${
                  canVoid
                    ? 'text-ink-muted hover:text-ink-danger hover:bg-rose-50 cursor-pointer'
                    : 'text-slate-200 cursor-not-allowed'
                }`}
                title={canVoid ? 'Void this invoice document' : 'Void this invoice (admin only)'}
                aria-label={canVoid ? `Void invoice ${invoice.invoice_number}` : `Void invoice ${invoice.invoice_number} (admin only)`}
                aria-disabled={!canVoid}
              >
                <Ban className="w-4 h-4" />
              </button>
            )}
            <button
              onClick={onClose}
              className="p-2 rounded-lg text-ink-muted hover:text-slate-600 hover:bg-slate-200/60 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </>
      }
    >

        {/* Drawer Content */}
        <div className="bill-surface flex-1 overflow-y-auto p-6 space-y-6">
          {/* Clinic & Due Summary Card */}
          <div className="p-4 rounded-xl bg-slate-900 text-white shadow-sm flex items-center justify-between">
            <div>
              <span className="text-xs text-slate-300 font-medium uppercase tracking-wider block mb-1">
                Outstanding Balance Due
              </span>
              <span className="text-2xl font-bold font-mono text-white">
                {formatPKR(netDue)}
              </span>
              <div className="text-xs text-slate-300 mt-1 flex items-center gap-2">
                <Building2 className="w-3.5 h-3.5 text-slate-300" />
                <span>{invoice.lab_name}</span>
              </div>
            </div>

            <div className="text-right space-y-1">
              <div className="text-xs text-slate-300">Total Billed: <strong className="text-white font-mono">{formatPKR(invoice.final_amount)}</strong></div>
              <div className="text-xs text-emerald-400">Total Settled: <strong className="font-mono">{formatPKR(totalPaid)}</strong></div>
              {totalCredits > 0 && (
                <div className="text-xs text-amber-400">Credit Notes: <strong className="font-mono">{formatPKR(totalCredits)}</strong></div>
              )}
            </div>
          </div>

          {/* Bill-To — the person this invoice belongs to */}
          <div className="p-4 rounded-xl border border-slate-200 bg-white">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 block mb-1">Billed For Patient</span>
                <span className="text-base font-bold text-slate-900 truncate block">
                  {invoice.patient_name || linkedCase?.patient_name || 'Walk-in Patient'}
                </span>
                <div className="flex items-center gap-2 mt-1 text-xs text-slate-600 flex-wrap">
                  <span className="inline-flex items-center gap-1">
                    <User className="w-3.5 h-3.5 text-ink-muted" /> {formatDoctorName(invoice.doctor_name || linkedCase?.doctor_name)}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Building2 className="w-3.5 h-3.5 text-ink-muted" /> {invoice.lab_name}
                  </span>
                  {invoice.case_number && (
                    <span className="font-mono font-semibold text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-100">
                      {invoice.case_number}
                    </span>
                  )}
                </div>
              </div>
              {invoice.case_type_name && (
                <div className="text-right shrink-0">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 block mb-1">Procedure</span>
                  <span className="text-xs font-semibold text-slate-800">{invoice.case_type_name}</span>
                </div>
              )}
            </div>
          </div>

          {/* Key Dates & Reference Grid */}
          <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 p-3.5 rounded-lg border border-slate-200">
            <div>
              <span className="text-slate-500 block mb-0.5">Invoice Date</span>
              {/* The day it was booked. issue_date can carry the delivery
                  date from the old case-edit path. */}
              <span className="font-semibold text-slate-800">{invoiceEntryDate(invoice) || '—'}</span>
            </div>
            <div>
              <span className="text-slate-500 block mb-0.5">Due Date</span>
              <span className="font-semibold text-slate-800">{invoice.due_date || 'Due upon receipt'}</span>
            </div>
          </div>

          {/* Linked Dental Case Metadata */}
          {linkedCase && (
            <div className="p-4 rounded-lg border border-slate-200 bg-white space-y-3">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                  <FileText className="w-4 h-4 text-slate-500" />
                  Clinical Case Information
                </span>
                <span className="font-mono text-xs font-semibold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-100">
                  {linkedCase.case_number}
                </span>
              </div>

              {/* Same rows as the ledger's case block, from the same formatter,
                  so the invoice and the statement cannot drift apart. Empty
                  values drop out rather than printing a placeholder. */}
              <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
                {caseDetailLines(linkedCase).map((d) => (
                  <div key={d.label} className="min-w-0">
                    <span className="text-slate-500 block">{d.label}</span>
                    <span
                      className={
                        d.label === 'Teeth'
                          ? 'font-semibold text-slate-900 font-mono truncate block'
                          : 'font-semibold text-slate-900 truncate block'
                      }
                    >
                      {d.value}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Settlement / Payments Timeline */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <ArrowDownLeft className="w-4 h-4 text-ink-success" />
                Payment Allocations & Receipts ({(invoice.payments || []).length})
              </h3>
              {netDue > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenPaymentModal(invoice)}
                  disabled={!canRecordPayment}
                  title={canRecordPayment ? 'Record a payment against this invoice' : deniedTooltip}
                  className="px-2.5 py-1 text-xs font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 rounded-md border border-emerald-200 flex items-center gap-1 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-emerald-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Collect Payment
                </button>
              )}
            </div>

            {/* Advance wallet credit: apply to this invoice without posting cash */}
            {netDue > 0 && availableCredit > 0 && (
              <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 space-y-2">
                <button
                  type="button"
                  onClick={() => {
                    setApplyOpen((v) => !v);
                    setApplyError(null);
                  }}
                  aria-expanded={applyOpen}
                  className="text-xs font-semibold text-indigo-800 hover:text-indigo-900 flex items-center gap-1.5"
                >
                  <Wallet className="w-3.5 h-3.5" />
                  Apply clinic advance credit ({formatPKR(availableCredit)} available)
                </button>

                {applyOpen && (
                  <form
                    className="flex flex-wrap items-end gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleApplyAdvance();
                    }}
                  >
                    <label className="text-[11px] font-semibold text-indigo-900 flex flex-col gap-1">
                      Amount to apply (PKR)
                      <input
                        type="number"
                        min={1}
                        step="0.01"
                        value={applyAmount}
                        onChange={(e) => {
                          setApplyAmount(e.target.value);
                          setApplyError(null);
                        }}
                        aria-invalid={!!applyError}
                        className="w-40 px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-indigo-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </label>
                    <button
                      type="submit"
                      className="px-3 py-1.5 ds-glass-pill text-xs font-semibold transition-colors"
                    >
                      Apply Advance
                    </button>
                    <p className="text-[11px] text-indigo-900/80 basis-full">
                      Settles this invoice from the clinic wallet, oldest advance first. No cash movement is posted.
                    </p>
                  </form>
                )}

                {applyError && (
                  <p role="alert" className="text-[11px] font-semibold text-rose-700">
                    {applyError}
                  </p>
                )}
                {applyDone && !applyError && (
                  <p role="status" className="text-[11px] font-semibold text-emerald-700">
                    {applyDone}
                  </p>
                )}
              </div>
            )}

            {(!invoice.payments || invoice.payments.length === 0) ? (
              <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 text-center text-xs text-slate-500">
                No payments have been applied to this invoice yet.
              </div>
            ) : (
              <div className="space-y-2">
                {(() => {
                  // A single payment that spans several invoices is stored as one
                  // canonical row per invoice slice (PAY-2026-0001-1, -2, ...).
                  // Group them back into ONE voucher entry per payment so the
                  // operator sees one receipt, not two of the same entry.
                  const groups = new Map<string, PaymentRecord[]>();
                  for (const p of invoice.payments) {
                    const base = receiptNumberOf(p.payment_number || p.id);
                    if (!groups.has(base)) groups.set(base, []);
                    groups.get(base)!.push(p);
                  }
                  return Array.from(groups.entries()).map(([base, slices]) => {
                    const total = slices.reduce((s, p) => s + (p.amount || 0), 0);
                    const primary = slices[0];
                    // The canonical voucher number is the payment number without
                    // the per-invoice slice suffix.
                    const canonical = { ...primary, payment_number: base, amount: total };
                    return (
                      <div
                        key={base}
                        className="p-3 rounded-lg border text-xs bg-white border-slate-200"
                      >
                        <div className="flex items-center justify-between">
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-bold text-slate-900">{base}</span>
                              <span className="px-1.5 py-0.5 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 uppercase">
                                {primary.payment_method}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500 flex items-center gap-2">
                              <span>{primary.payment_date}</span>
                              {primary.reference_number && <span>• Ref: {primary.reference_number}</span>}
                              <span>• Recorded by: {primary.recorded_by}</span>
                            </div>
                            {slices.length > 1 && (
                              <div className="text-[11px] text-slate-500">
                                Adjusted {slices.length} invoice{slices.length === 1 ? '' : 's'} of this voucher.
                              </div>
                            )}
                            {/* The advance deposit the same receipt kept: one
                                piece of paper, two stored documents. It is a
                                memo here, never added to this invoice's paid
                                total. */}
                            {(advancePayments || [])
                              .filter((a) => !!primary.receipt_number && a.receipt_number === primary.receipt_number)
                              .map((a) => (
                                <div key={a.id} className="text-[11px] text-slate-500 flex items-center gap-2">
                                  <span className="font-semibold text-slate-600">Advance credit</span>
                                  <span className="font-mono text-emerald-700">{formatPKR(a.amount || 0)}</span>
                                  <span className="text-slate-400">{a.payment_number}</span>
                                </div>
                              ))}
                          </div>

                          <div className="flex items-center gap-3">
                            <span className="font-mono font-bold text-sm text-emerald-700">
                              {formatPKR(total)}
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => onViewReceipt(canonical)}
                                className="p-1.5 rounded-lg text-slate-500 hover:text-indigo-600 hover:bg-slate-100 transition-colors"
                                title="View Official Receipt" aria-label="View official receipt"
                              >
                                <Receipt className="w-4 h-4" />
                              </button>
                              {onEditPayment && (
                                <button
                                  type="button"
                                  onClick={() => onEditPayment(primary)}
                                  disabled={!canEditPayments}
                                  title={canEditPayments ? 'Edit Payment Entry' : deniedTooltip}
                                  aria-label={`Edit payment ${base}`}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-slate-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-400"
                                >
                                  <Pencil className="w-4 h-4" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setDeleteGroupConfirm(slices)}
                                disabled={!canEditPayments}
                                title={canEditPayments ? 'Delete Payment Entry' : deniedTooltip}
                                aria-label={`Delete payment ${base}`}
                                className="p-1.5 rounded-lg text-rose-600 hover:text-rose-700 hover:bg-rose-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                        </div>
                        {deleteGroupConfirm === slices && (
                          <div className="mt-2 pt-2 border-t border-rose-200 flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-rose-700">
                              Delete {base} ({slices.length} slice{slices.length === 1 ? '' : 's'})? Balances restore.
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => { setDeleteGroupConfirm(null); }}
                                className="px-2 py-1 text-[11px] font-bold text-slate-600 hover:bg-slate-100 rounded"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (onDeletePaymentGroup) onDeletePaymentGroup(slices);
                                  else slices.forEach((p) => onDeletePayment(p));
                                  setDeleteGroupConfirm(null);
                                }}
                                className="px-2 py-1 text-[11px] font-bold text-white bg-rose-600 hover:bg-rose-700 rounded"
                              >
                                Delete
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  });
                })()}
              </div>
            )}
          </div>

          {/* System Ledger Entry (JV) — collapsed by default */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/60">
            <button
              type="button"
              onClick={() => setJvOpen((v) => !v)}
              className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-semibold text-slate-600 hover:text-slate-900 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-1.5">
                <Scale className="w-4 h-4 text-ink-muted" />
                System Ledger Entry (Journal Voucher)
                {linkedJournals.length > 0 && (
                  <span className="px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 text-[11px] font-bold">{linkedJournals.length}</span>
                )}
              </span>
              <ChevronRight className={`w-4 h-4 transition-transform ${jvOpen ? 'rotate-90' : ''}`} />
            </button>
            {jvOpen && (
              <div className="px-4 pb-3.5 space-y-2">
                {linkedJournals.length === 0 ? (
                  <p className="text-[11px] text-slate-500 italic">No journal entries recorded for this invoice yet.</p>
                ) : (
                  linkedJournals.map((j) => (
                    <div key={j.id} className="bg-white rounded-lg border border-slate-200 p-3">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="font-mono text-xs font-bold text-slate-800">{j.journal_number}</span>
                        <button
                          type="button"
                          onClick={() => onOpenJournalModal(invoice.invoice_number)}
                          className="text-[11px] font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer"
                        >
                          Open in Ledger
                        </button>
                      </div>
                      <div className="text-[11px] text-slate-500 mb-2">{j.date} · {j.description}</div>
                      {/* Shared primitive owns the header row, the row hover and
                          the scroll wrapper. This nested ledger was flush
                          (no horizontal padding, tighter rows than the default),
                          so both are carried on each column. */}
                      <DataTable<JournalLine>
                        data={j.lines}
                        rowKey={(l) => l.id}
                        columns={[
                          {
                            header: 'Account',
                            className: 'py-1 px-0 text-slate-700',
                            render: (l) => <>{l.account_code} · {l.account_name}</>,
                          },
                          {
                            header: 'Debit',
                            align: 'right',
                            className: 'py-1 px-0 font-mono text-slate-700',
                            render: (l) => <>{l.debit ? formatPKR(l.debit) : '—'}</>,
                          },
                          {
                            header: 'Credit',
                            align: 'right',
                            className: 'py-1 px-0 font-mono text-slate-700',
                            render: (l) => <>{l.credit ? formatPKR(l.credit) : '—'}</>,
                          },
                        ]}
                      />
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Credit Notes & Adjustments */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-ink-warning" />
                Adjustments on this Invoice ({creditNotes.length})
              </h3>
              {/* The "Issue Credit Note" button is gone. Issuing a credit note is a
                  write-off decision, not a collection, and the operator removed it
                  from the recorder. Notes already issued still list here and still
                  net off the balance. */}
            </div>

            {creditNotes.length === 0 ? (
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-center text-xs text-slate-500">
                No credit notes, surcharges or refunds are attributed to this invoice.
              </div>
            ) : (
              <div className="space-y-2">
                {creditNotes.map((cn) => {
                  const amount = attributedAmountFor(cn.id, cn.amount);
                  return (
                  <div key={cn.id} className="p-3 rounded-lg bg-amber-50/50 border border-amber-200 text-xs flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold text-amber-900">{cn.adjustment_number}</span>
                        <span className="px-1.5 py-0.5 rounded text-[11px] font-semibold bg-amber-100 text-amber-800 uppercase">
                          {cn.type}
                        </span>
                        {isClinicLevel(cn.id) && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-200/60 text-amber-900 uppercase">
                            clinic-level
                          </span>
                        )}
                        <span className="text-[11px] text-amber-700">{cn.date}</span>
                      </div>
                      <p className="text-[11px] text-amber-800 mt-0.5">{cn.reason}</p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="font-mono font-bold text-sm text-amber-700">
                        {cn.type === 'debit_adjustment' ? '+' : '-'}
                        {formatPKR(amount)}
                      </span>
                      {onEditAdjustment && (
                        <button
                          type="button"
                          disabled={!canEditAdjustments}
                          onClick={() => canEditAdjustments && onEditAdjustment(cn)}
                          className="p-1 text-amber-700 hover:text-indigo-600 hover:bg-indigo-50 rounded cursor-pointer disabled:text-slate-300 disabled:hover:bg-transparent disabled:cursor-not-allowed"
                          title={canEditAdjustments ? `Edit adjustment ${cn.adjustment_number}` : 'Editing adjustments requires credit/debit/refund issuance'}
                          aria-label={`Edit adjustment ${cn.adjustment_number}`}
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {onDeleteAdjustment && (
                        <button
                          type="button"
                          disabled={!canDeleteAdjustments}
                          onClick={() => canDeleteAdjustments && onDeleteAdjustment(cn)}
                          className="p-1 text-amber-700 hover:text-ink-danger hover:bg-rose-50 rounded cursor-pointer disabled:text-slate-300 disabled:hover:bg-transparent disabled:cursor-not-allowed"
                          title={canDeleteAdjustments ? `Delete adjustment ${cn.adjustment_number}` : 'Deleting adjustments requires the payment-edit permission'}
                          aria-label={`Delete adjustment ${cn.adjustment_number}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Drawer Bottom Actions */}
        <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
          <button
            type="button"
            onClick={() => onPrintInvoice(invoice)}
            className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg flex items-center gap-2 shadow-2xs transition-colors"
          >
            <Printer className="w-4 h-4 text-slate-500" />
            Print Official Invoice
          </button>

          <div className="flex items-center gap-2">
            {netDue > 0 && (
              <button
                type="button"
                onClick={() => onOpenPaymentModal(invoice)}
                disabled={!canRecordPayment}
                title={canRecordPayment ? 'Record a payment against this invoice' : deniedTooltip}
                className="px-4 py-2 text-xs font-semibold ds-glass-pill flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <ArrowDownLeft className="w-4 h-4" />
                Collect Payment
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-200 hover:bg-slate-300 rounded-lg transition-colors"
            >
              Close
            </button>
          </div>
        </div>
    </Drawer>
  );
};
