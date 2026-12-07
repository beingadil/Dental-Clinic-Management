import type { AccountAdjustment, AdvancePayment, Invoice } from '../types';
import { attributedCreditTotal } from './adjustmentAttribution';
import { invoiceBalanceDue, roundMoney } from './financeDomain';

/**
 * Credit the clinic is holding that is not tied to an invoice.
 *
 * This is the reconciliation gap an operator sees as "the ledger is in credit
 * but the invoices are still unpaid": money arrived (an advance deposit, or a
 * credit note posted to the ledger only) and nothing in the invoice module
 * claims it. The wizard built on this module lists those documents so they can
 * be allocated or re-dated, instead of the operator guessing at the cause from
 * the closing balance.
 *
 * Two document types qualify:
 *
 *  - An advance deposit with credit left in its wallet (`remaining_amount`).
 *    The bank receipt posted its credit when it was banked; applying it to an
 *    invoice is a 0/0 memo, so the closing balance must stay put.
 *  - A credit note with an unapplied portion. Notes recorded by the current
 *    build never touch invoices, so their whole value is unapplied. Notes from
 *    2.30–2.31 were replayed FIFO across invoices and only their surplus is
 *    left; `attributedCreditTotal` is the same replay the invoice drawer uses.
 *
 * Nothing here mutates or invents money: `totalUnapplied` is the credit the
 * ledger already shows, and `openInvoices` is what the invoice module already
 * says is owed.
 */

export type UnlinkedCreditKind = 'advance' | 'credit_note';

export interface UnlinkedCredit {
  id: string;
  kind: UnlinkedCreditKind;
  /** Voucher number as printed: ADV-0007, CR-2026-0003. */
  reference: string;
  /** Business date of the document. */
  date: string;
  /** Value of the document. */
  amount: number;
  /** Portion still not reflected in any invoice. */
  unapplied: number;
  method?: string;
  notes?: string;
  recorded_by?: string;
  /** Set when an older note was tied to one invoice but kept a surplus. */
  invoiceId?: string;
}

export interface OpenInvoiceBalance {
  id: string;
  invoiceNumber: string;
  date: string;
  dueDate?: string;
  balance: number;
}

export interface CreditReconciliationInput {
  labId: string;
  advancePayments?: AdvancePayment[] | null;
  accountAdjustments?: AccountAdjustment[] | null;
  invoices?: Invoice[] | null;
}

export interface CreditReconciliationSummary {
  /** Total credit sitting outside any invoice. */
  unapplied: number;
  /** Total still owed on the clinic's non-voided invoices. */
  openInvoices: number;
  /** `unapplied − openInvoices`: the part the invoices cannot explain. */
  difference: number;
  credits: number;
  openCount: number;
}

const dayOf = (value?: string): string => String(value || '').slice(0, 10);

/** The advance's unapplied credit, tolerating rows written before the columns. */
const advanceRemaining = (advance: AdvancePayment): number =>
  roundMoney(
    typeof advance.remaining_amount === 'number'
      ? Math.max(0, advance.remaining_amount)
      : Math.max(0, (advance.amount || 0) - (advance.allocated_amount || 0)),
  );

/**
 * Every receipt/credit for this clinic that no invoice is claiming, oldest
 * first — the order the operator should work through them, because the oldest
 * money is the money an old unpaid invoice is most likely missing.
 */
export const collectUnlinkedCredits = ({
  labId,
  advancePayments,
  accountAdjustments,
  invoices,
}: CreditReconciliationInput): UnlinkedCredit[] => {
  const credits: UnlinkedCredit[] = [];

  for (const advance of advancePayments || []) {
    if (advance.lab_id !== labId) continue;
    const unapplied = Math.min(advanceRemaining(advance), advance.amount || 0);
    if (unapplied <= 0) continue;
    credits.push({
      id: advance.id,
      kind: 'advance',
      reference: advance.payment_number || advance.receipt_number || 'Advance deposit',
      date: dayOf(advance.payment_date) || dayOf(advance.created_at),
      amount: roundMoney(advance.amount || 0),
      unapplied: roundMoney(unapplied),
      method: advance.payment_method,
      notes: advance.notes,
      recorded_by: advance.recorded_by,
    });
  }

  for (const adjustment of accountAdjustments || []) {
    // Surcharges and refunds are not credit the clinic holds.
    if (adjustment.lab_id !== labId || adjustment.type !== 'credit_note') continue;
    const applied = attributedCreditTotal(adjustment.id, invoices || [], accountAdjustments || []);
    const unapplied = roundMoney(Math.max(0, (adjustment.amount || 0) - applied));
    if (unapplied <= 0) continue;
    credits.push({
      id: adjustment.id,
      kind: 'credit_note',
      reference:
        adjustment.credit_note_number || adjustment.adjustment_number || 'Credit note',
      date: dayOf(adjustment.date) || dayOf(adjustment.created_at),
      amount: roundMoney(adjustment.amount || 0),
      unapplied,
      notes: adjustment.reason,
      recorded_by: adjustment.recorded_by,
      invoiceId: adjustment.invoice_id,
    });
  }

  return credits.sort(
    (a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference),
  );
};

/**
 * The clinic's unpaid invoices, oldest first — the default target and the
 * waterfall order every other credit path already uses.
 */
export const openInvoicesFor = (
  invoices: Invoice[] | null | undefined,
  labId: string,
): OpenInvoiceBalance[] =>
  (invoices || [])
    .filter((invoice) => invoice.lab_id === labId && invoice.status_v2 !== 'voided')
    .map((invoice) => ({
      id: invoice.id,
      invoiceNumber: invoice.invoice_number,
      // Booking day first: issue_date is rewritten to the delivery date, which
      // would sort a September invoice after a November one.
      date: dayOf(invoice.created_at) || dayOf(invoice.issue_date),
      dueDate: invoice.due_date,
      balance: roundMoney(invoiceBalanceDue(invoice)),
    }))
    .filter((invoice) => invoice.balance > 0)
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) || a.invoiceNumber.localeCompare(b.invoiceNumber),
    );

/**
 * What the gap actually is, in three numbers the operator can check against
 * the ledger and the invoice register. A positive difference is held credit
 * the invoices cannot absorb; a negative one is money still to be received.
 */
export const creditReconciliationSummary = (
  credits: UnlinkedCredit[],
  openInvoices: OpenInvoiceBalance[],
): CreditReconciliationSummary => {
  const unapplied = roundMoney(credits.reduce((sum, credit) => sum + credit.unapplied, 0));
  const open = roundMoney(openInvoices.reduce((sum, invoice) => sum + invoice.balance, 0));
  return {
    unapplied,
    openInvoices: open,
    difference: roundMoney(unapplied - open),
    credits: credits.length,
    openCount: openInvoices.length,
  };
};
