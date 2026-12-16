import type { AdvancePayment, Invoice, PaymentRecord } from '../types';
import { receiptNumberOf } from './ledgerDomain';

/**
 * One RECEIPT can be several stored documents.
 *
 * `recordTransactionV2` writes one payment slice per invoice and, when the
 * cashier asked to keep the unapplied remainder, an advance deposit. They are
 * two tables and two voucher numbers (`PAY-…`, `ADV-…`), but ONE piece of paper
 * handed to the clinic, and `receipt_number` (`REC-…`) is the identity they
 * share. This module rebuilds that receipt from the stored rows so the voucher
 * list and the General Ledger can show one row per receipt and expand it into
 * its postings.
 *
 * Pure derivation: it reads the same documents and never changes what posted.
 */

export type ReceiptLineDirection = 'credit' | 'debit' | 'memo';

export interface ReceiptLine {
  id: string;
  /** 'invoice' = money against an invoice, 'advance' = held on account,
      'allocation' = a 0/0 memo drawing down existing credit. */
  kind: 'invoice' | 'advance' | 'allocation';
  label: string;
  detail?: string;
  /** Positive magnitude of the posting. */
  amount: number;
  direction: ReceiptLineDirection;
}

export interface ReceiptVoucher {
  /** Receipt identity: the shared receipt number, or the voucher base. */
  key: string;
  receiptNumber?: string;
  voucherNumber: string;
  date: string;
  labId: string;
  labName: string;
  slices: PaymentRecord[];
  advances: AdvancePayment[];
  lines: ReceiptLine[];
  /** Cash actually received on this receipt (non-advance slices + deposits). */
  netReceived: number;
}

export interface ReceiptIndex {
  vouchers: ReceiptVoucher[];
  /** payment record id / payment number → receipt key. */
  keyByPaymentId: Map<string, string>;
  /** advance id / advance number → receipt key (only advances linked to a receipt). */
  keyByAdvanceId: Map<string, string>;
}

/**
 * Group the invoice payments and advance deposits of a clinic into receipts.
 *
 * Advance deposits are only folded into a receipt that already has a payment
 * row: a standalone advance keeps its own row elsewhere, and this list must not
 * gain a second surface for it.
 */
export const buildReceiptIndex = (input: {
  invoices?: Invoice[];
  advancePayments?: AdvancePayment[];
}): ReceiptIndex => {
  const { invoices = [], advancePayments = [] } = input;
  const byKey = new Map<string, ReceiptVoucher>();
  const keyByPaymentId = new Map<string, string>();
  const keyByAdvanceId = new Map<string, string>();

  for (const inv of invoices || []) {
    for (const p of inv.payments || []) {
      const base = receiptNumberOf(p.payment_number || '');
      const key = p.receipt_number || base || p.id;
      let voucher = byKey.get(key);
      if (!voucher) {
        voucher = {
          key,
          receiptNumber: p.receipt_number,
          voucherNumber: base || p.payment_number || p.id,
          date: p.payment_date || '',
          labId: p.lab_id || inv.lab_id || '',
          labName: p.lab_name || inv.lab_name || '',
          slices: [],
          advances: [],
          lines: [],
          netReceived: 0,
        };
        byKey.set(key, voucher);
      }
      if (p.receipt_number && !voucher.receiptNumber) voucher.receiptNumber = p.receipt_number;
      if (!voucher.date && p.payment_date) voucher.date = p.payment_date;
      voucher.slices.push(p);
      keyByPaymentId.set(p.id, key);
      if (p.payment_number) keyByPaymentId.set(p.payment_number, key);
    }
  }

  for (const adv of advancePayments || []) {
    const key = adv.receipt_number;
    if (!key) continue;
    const voucher = byKey.get(key);
    if (!voucher) continue;
    voucher.advances.push(adv);
    keyByAdvanceId.set(adv.id, key);
    if (adv.payment_number) keyByAdvanceId.set(adv.payment_number, key);
  }

  for (const voucher of byKey.values()) {
    for (const slice of voucher.slices) {
      /* `payment_method: 'advance'` is a draw-down of credit that posted
         earlier: a 0/0 memo here, never new cash received. */
      const isAdvanceMemo = slice.payment_method === 'advance';
      voucher.lines.push({
        id: slice.id,
        kind: isAdvanceMemo ? 'allocation' : 'invoice',
        label: slice.invoice_number || 'Invoice',
        amount: slice.amount || 0,
        direction: isAdvanceMemo ? 'memo' : 'credit',
      });
    }
    for (const adv of voucher.advances) {
      voucher.lines.push({
        id: adv.id,
        kind: 'advance',
        label: 'Advance credit',
        detail: adv.payment_number,
        amount: adv.amount || 0,
        direction: 'credit',
      });
    }
    voucher.netReceived = voucher.lines
      .filter((line) => line.direction !== 'memo')
      .reduce((sum, line) => sum + line.amount, 0);
  }

  return { vouchers: [...byKey.values()], keyByPaymentId, keyByAdvanceId };
};

/** `+1`, `−5,000 Dr` or `0 · memo` — one wording for both voucher surfaces. */
export const formatVoucherAmount = (amount: number, direction: ReceiptLineDirection): string => {
  const value = Math.abs(amount || 0).toLocaleString('en-US');
  if (direction === 'memo') return amount ? `${value} · memo` : '0 · memo';
  return direction === 'debit' ? `−${value} Dr` : `+${value}`;
};
