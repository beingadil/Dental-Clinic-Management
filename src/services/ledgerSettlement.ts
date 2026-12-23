import type { Invoice, PaymentRecord } from '../types';
import {
  invoiceBalanceDue,
  invoiceSettlementStatus,
  type InvoiceSettlementState,
} from './financeDomain';

export interface InvoiceSettlement {
  status: InvoiceSettlementState;
  /** `invoiceBalanceDue` — the same number the invoice table and the printed invoice read. */
  balance: number;
  /** Money received, as the invoice records it. */
  paid: number;
  /** Credit notes applied to the invoice. */
  credited: number;
  /**
   * The day the invoice became settled, when that day can be known. Never the
   * latest receipt date if something else settled it later.
   */
  paidOn?: string;
}

const day = (value?: string): string => String(value || '').slice(0, 10);

/** The newest real day in a list, ignoring blanks and malformed values. */
const latestDay = (values: (string | undefined)[]): string | undefined =>
  values
    .map(day)
    .filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))
    .sort()
    .pop();

/**
 * Invoice settlement for a General Ledger row.
 *
 * THE SAME RULE AS EVERY OTHER SURFACE, by construction: the balance is
 * `invoiceBalanceDue` (total minus received minus credit notes, clamped at
 * zero) and the status mirrors the printed invoice — settled, partly received,
 * or unpaid. A private arithmetic here would let the ledger call an invoice
 * Paid on a rule the invoice table does not use, so the two rows an operator
 * checks side by side could disagree.
 *
 * The stored `payment_status` is still not read: it drifts after a credit note
 * or a corrected payment, while the balance does not.
 *
 * `paidOn` dates the SETTLEMENT, not the newest document on file: the latest
 * paying receipt, or a later credit application that actually closed the
 * balance. A receipt that paid nothing does not date it, and when credit
 * settled the invoice but its application date is not on file, no date is
 * claimed at all rather than a payment date weeks earlier.
 */
export function settlementOf(
  invoice: Pick<Invoice, 'final_amount' | 'amount_paid' | 'credit_notes_total'> & {
    payments?: Pick<PaymentRecord, 'payment_date' | 'amount'>[];
    /** Credit-note applications against this invoice (a note's `allocations`). */
    creditAllocations?: { amount?: number; allocated_at?: string }[];
  },
): InvoiceSettlement {
  const balance = invoiceBalanceDue(invoice);
  const paid = invoice.amount_paid || 0;
  const credited = invoice.credit_notes_total || 0;
  const status = invoiceSettlementStatus(invoice);

  const paymentDays = (invoice.payments || [])
    .filter((p) => typeof p.amount !== 'number' || p.amount > 0)
    .map((p) => p.payment_date);
  const creditDays = (invoice.creditAllocations || [])
    .filter((a) => typeof a.amount !== 'number' || a.amount > 0)
    .map((a) => a.allocated_at);

  /* If credit contributed to settling it and no credit date is known, the
     settlement date cannot be known: the last receipt is not it. */
  const creditNeeded = credited > 0 && paid < (invoice.final_amount || 0);
  const paidOn =
    balance <= 0 && (!creditNeeded || creditDays.some(Boolean))
      ? latestDay([...paymentDays, ...creditDays])
      : undefined;

  return { status, balance, paid, credited, paidOn };
}
