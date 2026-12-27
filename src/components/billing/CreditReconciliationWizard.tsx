import React, { useMemo, useState } from 'react';
import {
  X,
  Scale,
  ArrowRightLeft,
  CalendarClock,
  ShieldCheck,
  AlertTriangle,
} from 'lucide-react';
import { useAppAuth, useAppActions, useAppToast, useAppBilling } from '../../context/AppContext';
import { formatPKR } from '../../services/financeDomain';
import { canPost } from '../../services/permissions';
import { formatDate } from '../../utils/dateUtils';
import {
  collectUnlinkedCredits,
  creditReconciliationSummary,
  openInvoicesFor,
  type UnlinkedCredit,
} from '../../services/creditReconciliation';

interface CreditReconciliationWizardProps {
  labId: string;
  clinicName: string;
  onClose: () => void;
}

type PanelMode = 'allocate' | 'redate';

/**
 * Reconciliation wizard for credit the invoice module cannot see.
 *
 * The General Ledger is a record of postings; an advance deposit posts its
 * credit the day it is banked, and a credit note recorded by this build posts
 * to the ledger only. Neither touches an invoice, so the closing balance can
 * read "in credit" while the invoice register still lists the work as Unpaid.
 *
 * This panel lists every document behind that gap — the clinic's unapplied
 * advances and credit-note surplus — and gives the operator the two honest
 * corrections:
 *
 *  - Allocate: tie the credit to an invoice (a 0/0 memo in the ledger, because
 *    the money was already posted when it arrived).
 *  - Re-date: move the receipt/credit to its real business date when it was
 *    entered against the wrong day.
 *
 * It never posts new money and never changes the closing balance silently.
 */
export const CreditReconciliationWizard: React.FC<CreditReconciliationWizardProps> = ({
  labId,
  clinicName,
  onClose,
}) => {
  const { user } = useAppAuth();
  const { invoices, advancePayments, accountAdjustments } = useAppBilling();
  const { applyAdvanceCreditV2, applyCreditNoteToInvoiceV2, updateAdvancePaymentV2, updateAccountAdjustment } = useAppActions();
  const { showToast } = useAppToast();

  const [activeId, setActiveId] = useState<string | null>(null);
  const [mode, setMode] = useState<PanelMode>('allocate');
  const [invoiceId, setInvoiceId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState('');
  const [error, setError] = useState<string | null>(null);

  const credits = useMemo(
    () =>
      collectUnlinkedCredits({
        labId,
        advancePayments,
        accountAdjustments,
        invoices,
      }),
    [labId, advancePayments, accountAdjustments, invoices],
  );
  const openInvoices = useMemo(() => openInvoicesFor(invoices, labId), [invoices, labId]);
  const summary = useMemo(
    () => creditReconciliationSummary(credits, openInvoices),
    [credits, openInvoices],
  );

  const canAllocate = (credit: UnlinkedCredit): boolean =>
    credit.kind === 'advance'
      ? canPost(user, 'advance:deposit')
      : canPost(user, 'credit:issue');

  const beginAllocate = (credit: UnlinkedCredit) => {
    const target = openInvoices[0];
    setActiveId(credit.id);
    setMode('allocate');
    setInvoiceId(target?.id || '');
    setAmount(
      target ? String(Math.min(credit.unapplied, target.balance)) : String(credit.unapplied),
    );
    setDate(credit.date);
    setError(null);
  };

  const beginRedate = (credit: UnlinkedCredit) => {
    setActiveId(credit.id);
    setMode('redate');
    setDate(credit.date);
    setError(null);
  };

  const cancelPanel = () => {
    setActiveId(null);
    setError(null);
  };

  const applyAllocation = (credit: UnlinkedCredit) => {
    if (!canAllocate(credit)) {
      setError('Your role cannot apply credit. Ask a manager or cashier to do this.');
      return;
    }
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setError('Enter an amount greater than zero.');
      return;
    }
    if (!invoiceId) {
      setError('Choose the invoice this credit pays down.');
      return;
    }

    /* The command caps at min(requested, credit left, invoice balance), so the
       operator must be told the capped figure - reporting the typed one said
       "5,000 allocated" when 2,000 was applied (BILL-21). */
    const target = openInvoices.find((inv) => inv.id === invoiceId);
    const applied = Math.max(0, Math.min(value, credit.unapplied, target?.balance ?? 0));
    if (applied <= 0) {
      setError('This invoice has no balance left for the credit.');
      return;
    }

    const ok =
      credit.kind === 'advance'
        ? applyAdvanceCreditV2({
            clinicId: labId,
            invoiceId,
            amount: applied,
            notes: `Allocated from the credit reconciliation wizard (${credit.reference})`,
          })
        : applyCreditNoteToInvoiceV2({
            clinicId: labId,
            adjustmentId: credit.id,
            invoiceId,
            amount: applied,
          });

    if (!ok) {
      setError(
        'Could not apply the credit. The invoice may have been settled, or the credit has already been used.',
      );
      return;
    }

    showToast(
      `${formatPKR(applied)} of ${credit.reference} allocated. The ledger closing balance is unchanged — the credit was already posted.`,
      'success',
    );
    setActiveId(null);
  };

  const applyRedate = (credit: UnlinkedCredit) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setError('Choose the document’s real business date.');
      return;
    }
    if (credit.kind === 'advance' && !canPost(user, 'advance:deposit')) {
      setError('Your role cannot re-date an advance deposit.');
      return;
    }
    if (credit.kind === 'credit_note' && !canPost(user, 'credit:issue')) {
      setError('Your role cannot re-date a credit note.');
      return;
    }

    const ok =
      credit.kind === 'advance'
        ? updateAdvancePaymentV2(credit.id, { payment_date: date })
        : updateAccountAdjustment(credit.id, { date });

    if (!ok) {
      setError('Could not move the document. Reopen the wizard and try again.');
      return;
    }

    showToast(
      `${credit.reference} moved to ${formatDate(date)}. Its journal moved with it.`,
      'success',
    );
    setActiveId(null);
  };

  return (
    <div className="fixed inset-0 z-[60] bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Credit reconciliation"
        className="bill-surface blm-pane ms-sheet rounded-2xl max-w-4xl w-full max-h-[90vh] flex flex-col"
      >
        <div className="flex items-start justify-between gap-3 border-b border-ds-line px-5 py-4">
          <div className="flex items-start gap-2.5">
            <Scale className="w-5 h-5 text-indigo-600 mt-0.5" />
            <div>
              <h3 className="font-bold text-base text-slate-900">Credit reconciliation</h3>
              <p className="text-[11px] text-slate-500">
                {clinicName} · receipts and credits that no invoice is claiming
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 cursor-pointer"
            aria-label="Close credit reconciliation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto px-5 py-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5">
              <span className="block text-[10px] font-bold uppercase tracking-wider text-amber-800">
                Credit not on any invoice
              </span>
              <span className="font-mono text-sm font-bold text-amber-900">
                {formatPKR(summary.unapplied)}
              </span>
              <span className="block text-[10px] text-amber-800">
                {summary.credits} document{summary.credits === 1 ? '' : 's'}
              </span>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5">
              <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-600">
                Open invoice balances
              </span>
              <span className="font-mono text-sm font-bold text-slate-900">
                {formatPKR(summary.openInvoices)}
              </span>
              <span className="block text-[10px] text-slate-500">
                {summary.openCount} invoice{summary.openCount === 1 ? '' : 's'}
              </span>
            </div>
            <div
              className={`rounded-xl border px-3 py-2.5 ${
                summary.difference > 0
                  ? 'border-indigo-200 bg-indigo-50'
                  : 'border-slate-200 bg-white'
              }`}
            >
              <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-600">
                Unexplained
              </span>
              <span className="font-mono text-sm font-bold text-slate-900">
                {formatPKR(summary.difference)}
              </span>
              <span className="block text-[10px] text-slate-500">
                {summary.difference > 0
                  ? 'credit the invoices cannot absorb'
                  : summary.difference < 0
                    ? 'still to be received'
                    : 'credit covers the invoices exactly'}
              </span>
            </div>
          </div>

          <p className="text-[11px] leading-relaxed text-slate-600">
            Allocating credit ties an existing receipt to an invoice. It does not post money
            again, so the ledger closing balance stays where it is — only the invoice balance
            moves. Re-dating moves the document and its journal to the day the money actually
            arrived.
          </p>

          {summary.difference > 0 && (
            <p className="flex items-start gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-[11px] leading-relaxed text-indigo-900">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Held credit exceeds the open invoices by {formatPKR(summary.difference)}. After
                allocating everything below, check whether an earlier invoice, a duplicate
                receipt or the clinic’s opening balance is still unlinked.
              </span>
            </p>
          )}

          {credits.length === 0 ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-8 text-center">
              <ShieldCheck className="mx-auto mb-2 w-7 h-7 text-emerald-600" />
              <p className="text-sm font-bold text-emerald-900">
                Every receipt and credit is tied to an invoice
              </p>
              <p className="text-xs text-emerald-800 mt-1">
                There is no held credit waiting for an allocation in this clinic.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-slate-50 text-[10px] font-bold uppercase tracking-wider text-slate-600">
                    <th className="px-3 py-2 text-left">Document</th>
                    <th className="px-3 py-2 text-left">Date</th>
                    <th className="px-3 py-2 text-right">Amount</th>
                    <th className="px-3 py-2 text-right">Not on an invoice</th>
                    <th className="px-3 py-2 text-right">Correct it</th>
                  </tr>
                </thead>
                <tbody>
                  {credits.map((credit) => {
                    const isActive = activeId === credit.id;
                    return (
                      <React.Fragment key={`${credit.kind}:${credit.id}`}>
                        <tr className="border-t border-slate-100 align-top">
                          <td className="px-3 py-2.5">
                            <span className="block font-mono text-[11px] font-bold text-slate-900">
                              {credit.reference}
                            </span>
                            <span
                              className={`mt-1 inline-block rounded border px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                                credit.kind === 'advance'
                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                  : 'border-amber-200 bg-amber-50 text-amber-800'
                              }`}
                            >
                              {credit.kind === 'advance' ? 'Advance receipt' : 'Credit note'}
                            </span>
                            {credit.method && (
                              <span className="ml-1.5 text-[10px] uppercase text-slate-500">
                                {credit.method}
                              </span>
                            )}
                            {credit.notes && (
                              <span className="mt-1 block max-w-[240px] break-words text-[10px] text-slate-500">
                                {credit.notes}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                            {credit.date ? formatDate(credit.date) : '—'}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-700 whitespace-nowrap">
                            {formatPKR(credit.amount)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono text-[11px] font-bold text-amber-800 whitespace-nowrap">
                            {formatPKR(credit.unapplied)}
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => beginAllocate(credit)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 py-1 text-[10px] font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                              >
                                <ArrowRightLeft className="w-3 h-3" />
                                Allocate
                              </button>
                              <button
                                type="button"
                                onClick={() => beginRedate(credit)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 py-1 text-[10px] font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                              >
                                <CalendarClock className="w-3 h-3" />
                                Re-date
                              </button>
                            </div>
                          </td>
                        </tr>

                        {isActive && (
                          <tr className="border-t border-slate-100 bg-slate-50/70">
                            <td colSpan={5} className="px-3 py-3">
                              {mode === 'allocate' ? (
                                <div className="space-y-2">
                                  <p className="text-[11px] font-semibold text-slate-700">
                                    Apply {credit.reference} to an invoice
                                  </p>
                                  {openInvoices.length === 0 ? (
                                    <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                                      This clinic has no open invoice to apply the credit to.
                                      Issue the invoice first, or re-date the document if it
                                      belongs to another period.
                                    </p>
                                  ) : (
                                    <>
                                      <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_130px_auto] gap-2">
                                        <label className="block">
                                          <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500">
                                            Invoice
                                          </span>
                                          <select
                                            value={invoiceId}
                                            onChange={(e) => {
                                              setInvoiceId(e.target.value);
                                              const target = openInvoices.find(
                                                (inv) => inv.id === e.target.value,
                                              );
                                              if (target) {
                                                setAmount(
                                                  String(
                                                    Math.min(credit.unapplied, target.balance),
                                                  ),
                                                );
                                              }
                                              setError(null);
                                            }}
                                            className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] text-slate-800 focus:border-indigo-600 focus:outline-none"
                                          >
                                            {openInvoices.map((invoice) => (
                                              <option key={invoice.id} value={invoice.id}>
                                                {invoice.invoiceNumber} · {formatDate(invoice.date)} ·{' '}
                                                {formatPKR(invoice.balance)} due
                                              </option>
                                            ))}
                                          </select>
                                        </label>
                                        <label className="block">
                                          <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500">
                                            Amount (PKR)
                                          </span>
                                          <input
                                            type="number"
                                            min="0"
                                            step="1"
                                            max={Math.min(
                                              credit.unapplied,
                                              openInvoices.find((inv) => inv.id === invoiceId)?.balance ??
                                                credit.unapplied,
                                            )}
                                            value={amount}
                                            onChange={(e) => {
                                              setAmount(e.target.value);
                                              setError(null);
                                            }}
                                            className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-mono text-[11px] text-slate-800 focus:border-indigo-600 focus:outline-none"
                                          />
                                        </label>
                                        <div className="flex items-end">
                                          <button
                                            type="button"
                                            onClick={() => applyAllocation(credit)}
                                            className="rounded-lg bg-amber-500 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-amber-700 cursor-pointer"
                                          >
                                            Apply credit
                                          </button>
                                        </div>
                                      </div>
                                      <p className="text-[10px] text-slate-500">
                                        Advance credit is taken oldest deposit first. The amount is
                                        capped at what the invoice still owes.
                                      </p>
                                    </>
                                  )}
                                  {error && (
                                    <p
                                      role="alert"
                                      className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700"
                                    >
                                      {error}
                                    </p>
                                  )}
                                  <button
                                    type="button"
                                    onClick={cancelPanel}
                                    className="text-[10px] font-bold text-slate-500 hover:text-slate-700 cursor-pointer"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <div className="space-y-2">
                                  <p className="text-[11px] font-semibold text-slate-700">
                                    Correct the business date of {credit.reference}
                                  </p>
                                  <div className="flex flex-wrap items-end gap-2">
                                    <label className="block">
                                      <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500">
                                        Date
                                      </span>
                                      <input
                                        type="date"
                                        value={date}
                                        onChange={(e) => {
                                          setDate(e.target.value);
                                          setError(null);
                                        }}
                                        className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] text-slate-800 focus:border-indigo-600 focus:outline-none"
                                      />
                                    </label>
                                    <button
                                      type="button"
                                      onClick={() => applyRedate(credit)}
                                      className="rounded-lg bg-amber-500 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-amber-700 cursor-pointer"
                                    >
                                      Move to this date
                                    </button>
                                    <button
                                      type="button"
                                      onClick={cancelPanel}
                                      className="text-[10px] font-bold text-slate-500 hover:text-slate-700 cursor-pointer"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                  <p className="text-[10px] text-slate-500">
                                    The receipt and its journal entry move together, so the period
                                    it falls in — and the closing balance it produces — changes
                                    with it.
                                  </p>
                                  {error && (
                                    <p
                                      role="alert"
                                      className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700"
                                    >
                                      {error}
                                    </p>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-ds-line px-5 py-3">
          <p className="text-[10px] text-slate-500">
            {formatPKR(summary.unapplied)} held · {formatPKR(summary.openInvoices)} open
          </p>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
