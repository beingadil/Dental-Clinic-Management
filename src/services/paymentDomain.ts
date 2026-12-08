import type { Invoice, PaymentRecord, PaymentAllocation } from '../types';
import { getNowStamp } from '../utils/dateUtils';

/**
 * Payment domain — the single home for payment-posting business rules that
 * used to live inline in AppContext call sites (audit finding F3: three
 * near-identical record-payment flows). Pure functions only: no React, no DB.
 */

/** Authoritative payment-status derivation is inlined in each write path and
 *  was duplicated here; see the note above. */
export interface BuildPaymentSideEffectsInput {
  payment: PaymentRecord;
  invoice: Invoice;
  actor: string;
}

/** The standard single-invoice allocation shape (shared by every entry point). */
export const buildInvoiceAllocation = ({ payment, invoice, actor }: BuildPaymentSideEffectsInput): PaymentAllocation => ({
  id: `alloc-${payment.id}`,
  source_type: 'payment',
  source_id: payment.id,
  source_ref: payment.payment_number || '',
  invoice_id: invoice.id,
  invoice_number: invoice.invoice_number,
  amount: payment.amount,
  allocated_at: payment.created_at || getNowStamp(),
  allocated_by: actor,
});
