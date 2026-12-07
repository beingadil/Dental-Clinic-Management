import type { AccountAdjustment, CreditNoteAllocation, Invoice } from '../types';
import { roundMoney } from './financeDomain';

/**
 * Which adjustments belong on which invoice row, and how much of each note has
 * actually been applied.
 *
 * The answer is stored, not guessed: every application writes a
 * `CreditNoteAllocation` on the note (adjustment → invoice, amount, when, by
 * whom). That record is the truth the cap is enforced against. It exists
 * because the old replay — inferring allocation from the invoices'
 * `credit_notes_total` — could hand the same note's money to a second note:
 * with two notes on one clinic, whichever the FIFO replay reached first
 * "owned" the invoice credit, so the other note still looked unapplied and
 * could be spent again.
 *
 * The replay is kept for ONE job: notes written by 2.30–2.31, which applied
 * credit FIFO before allocation records existed. Those invoices already carry
 * the credit, so reconstructing where it landed is the only way to reverse or
 * finish one of those old notes honestly. A note with any recorded allocation
 * is never replayed.
 */

export interface AttributedAdjustment {
  adjustment: AccountAdjustment;
  /** Portion of the document that lands on this invoice (display only). */
  amount: number;
  /** True when the invoice row is only the document's display home. */
  clinicLevel: boolean;
}

const oldestFirst = (a: Invoice, b: Invoice): number => {
  /* Booking day first, like invoiceOrder.businessDayOf: issue_date is
     rewritten to the delivery date on case edits, which reorders FIFO
     attribution against invoices it never touched. */
  const da = a.created_at || a.issue_date || '';
  const db = b.created_at || b.issue_date || '';
  if (da !== db) return da < db ? -1 : 1;
  return (a.invoice_number || '').localeCompare(b.invoice_number || '');
};

const push = (
  map: Map<string, AttributedAdjustment[]>,
  invoiceId: string,
  entry: AttributedAdjustment,
): void => {
  const list = map.get(invoiceId);
  if (list) list.push(entry);
  else map.set(invoiceId, [entry]);
};

/**
 * Has this note been through the allocation model at all?
 *
 * `undefined` is a legacy note: its application exists only in the invoice
 * totals and must still be replayed. `[]` is a reviewed note with nothing
 * applied — a real answer that must NOT fall back to inference.
 */
const hasAllocationRecord = (adjustment: AccountAdjustment): boolean =>
  Array.isArray(adjustment.allocations);

/** Value of a note its own records place on invoices. Zero for legacy notes. */
export const recordedCreditTotal = (
  adjustment: Pick<AccountAdjustment, 'allocations'>,
): number =>
  roundMoney(
    (adjustment.allocations || []).reduce((sum, allocation) => sum + (allocation.amount || 0), 0),
  );

export const attributeAdjustmentsToInvoices = (
  invoices: Invoice[],
  adjustments: AccountAdjustment[],
): Map<string, AttributedAdjustment[]> => {
  const result = new Map<string, AttributedAdjustment[]>();

  const byClinic = new Map<string, Invoice[]>();
  for (const inv of invoices) {
    const list = byClinic.get(inv.lab_id);
    if (list) list.push(inv);
    else byClinic.set(inv.lab_id, [inv]);
  }
  for (const list of byClinic.values()) list.sort(oldestFirst);

  const adjustmentsByClinic = new Map<string, AccountAdjustment[]>();
  for (const adj of adjustments) {
    const list = adjustmentsByClinic.get(adj.lab_id);
    if (list) list.push(adj);
    else adjustmentsByClinic.set(adj.lab_id, [adj]);
  }

  for (const [clinicId, clinicInvoices] of byClinic.entries()) {
    const clinicAdjustments = (adjustmentsByClinic.get(clinicId) || []).slice().sort((a, b) => {
      const da = a.date || a.created_at || '';
      const db = b.date || b.created_at || '';
      if (da !== db) return da < db ? -1 : 1;
      return (a.adjustment_number || '').localeCompare(b.adjustment_number || '');
    });

    // Head-room before any credit note lands: what the clinic was billed and
    // has not settled in cash.
    const capacity = new Map<string, number>();
    for (const inv of clinicInvoices) {
      capacity.set(
        inv.id,
        inv.status_v2 === 'voided'
          ? 0
          : Math.max(0, (inv.final_amount || 0) - (inv.amount_paid || 0)),
      );
    }

    // The invoice credits still looking for a note. Recorded allocations are
    // subtracted first so the legacy replay below can never re-attribute credit
    // that a note has already claimed.
    let creditPool = clinicInvoices.reduce(
      (sum, inv) =>
        sum +
        (inv.status_v2 === 'voided' ? 0 : Math.max(0, inv.credit_notes_total || 0)),
      0,
    );

    const legacyNotes: AccountAdjustment[] = [];

    for (const adj of clinicAdjustments) {
      const isCredit = adj.type === 'credit_note' || adj.type === 'write_off';
      const namedInvoice = adj.invoice_id
        ? clinicInvoices.find((inv) => inv.id === adj.invoice_id)
        : undefined;

      if (!isCredit) {
        // Surcharges/refunds are clinic documents; keep the named invoice if
        // there is one, otherwise park the row on the oldest invoice so the
        // billing screen can still manage it.
        const home = namedInvoice || clinicInvoices[0];
        if (home) push(result, home.id, { adjustment: adj, amount: adj.amount, clinicLevel: !namedInvoice });
        continue;
      }

      if (!hasAllocationRecord(adj)) {
        legacyNotes.push(adj);
        continue;
      }

      // Stored facts: show each application on the invoice it paid down.
      let recorded = 0;
      for (const allocation of adj.allocations || []) {
        const invoice = clinicInvoices.find((inv) => inv.id === allocation.invoice_id);
        if (!invoice) continue; // voided or deleted invoice — nothing to display on
        push(result, invoice.id, { adjustment: adj, amount: allocation.amount, clinicLevel: false });
        recorded += allocation.amount;
        capacity.set(invoice.id, Math.max(0, (capacity.get(invoice.id) || 0) - allocation.amount));
        creditPool = Math.max(0, creditPool - allocation.amount);
      }

      // The part of the note no invoice has taken yet is still a clinic-level
      // document, shown on its own home row rather than hidden.
      const remainder = roundMoney((adj.amount || 0) - recorded);
      if (remainder > 0) {
        const home = namedInvoice || clinicInvoices[clinicInvoices.length - 1];
        if (home) push(result, home.id, { adjustment: adj, amount: remainder, clinicLevel: true });
      }
    }

    // Legacy notes only: replay the FIFO application older builds performed.
    for (const adj of legacyNotes) {
      const namedInvoice = adj.invoice_id
        ? clinicInvoices.find((inv) => inv.id === adj.invoice_id)
        : undefined;
      const candidates = namedInvoice
        ? [namedInvoice, ...clinicInvoices.filter((inv) => inv.id !== namedInvoice.id)]
        : clinicInvoices;

      let remaining = adj.amount;
      for (const inv of candidates) {
        if (remaining <= 0 || creditPool <= 0) break;
        const room = Math.min(capacity.get(inv.id) || 0, creditPool);
        const take = Math.min(room, remaining);
        if (take > 0) {
          capacity.set(inv.id, (capacity.get(inv.id) || 0) - take);
          creditPool -= take;
          remaining -= take;
          push(result, inv.id, { adjustment: adj, amount: take, clinicLevel: false });
        }
      }

      if (remaining > 0) {
        const home = namedInvoice || clinicInvoices[clinicInvoices.length - 1];
        if (home) push(result, home.id, { adjustment: adj, amount: remaining, clinicLevel: true });
      }
    }
  }

  return result;
};

/**
 * How much of one adjustment is already reflected in invoice credits.
 *
 * Exact for any note this build touched — it sums the note's own allocation
 * records. Only a note with no records at all (written by 2.30–2.31) falls
 * back to the FIFO replay, which is the only surviving evidence of where its
 * credit went.
 */
export const attributedCreditTotal = (
  adjustmentId: string,
  invoices: Invoice[],
  adjustments: AccountAdjustment[],
): number => {
  const adjustment = adjustments.find((a) => a.id === adjustmentId);
  if (!adjustment) return 0;
  if (adjustment.type !== 'credit_note' && adjustment.type !== 'write_off') return 0;

  if (hasAllocationRecord(adjustment)) return recordedCreditTotal(adjustment);

  const clinicInvoices = invoices.filter((inv) => inv.lab_id === adjustment.lab_id);
  const clinicAdjustments = adjustments.filter((a) => a.lab_id === adjustment.lab_id);

  let total = 0;
  for (const rows of attributeAdjustmentsToInvoices(clinicInvoices, clinicAdjustments).values()) {
    for (const row of rows) {
      // `clinicLevel` rows are the display home for a document that did not
      // land on an invoice — counting them would unwind the whole note.
      if (row.adjustment.id === adjustmentId && !row.clinicLevel) total += row.amount;
    }
  }
  return roundMoney(total);
};

/**
 * The allocation records a legacy note's replay implies.
 *
 * Used once, the first time a 2.30–2.31 note is allocated through this build:
 * the inferred rows are written to the note so every later cap and reversal
 * reads a stored fact. Without this, a legacy note would keep its old invoice
 * credit but report itself wholly unapplied — the very double-spend this model
 * exists to stop.
 */
export const legacyAttributionRows = (
  adjustmentId: string,
  invoices: Invoice[],
  adjustments: AccountAdjustment[],
): CreditNoteAllocation[] => {
  const adjustment = adjustments.find((a) => a.id === adjustmentId);
  if (!adjustment || hasAllocationRecord(adjustment)) return [];

  const rows = attributeAdjustmentsToInvoices(
    invoices.filter((inv) => inv.lab_id === adjustment.lab_id),
    adjustments.filter((a) => a.lab_id === adjustment.lab_id),
  );

  const allocations: CreditNoteAllocation[] = [];
  for (const [invoiceId, list] of rows.entries()) {
    for (const row of list) {
      if (row.adjustment.id !== adjustmentId || row.clinicLevel) continue;
      const invoice = invoices.find((inv) => inv.id === invoiceId);
      allocations.push({
        id: `cna-legacy-${adjustmentId}-${invoiceId}-${allocations.length}`,
        invoice_id: invoiceId,
        invoice_number: invoice?.invoice_number,
        amount: roundMoney(row.amount),
        allocated_at: adjustment.created_at || adjustment.date,
        allocated_by: adjustment.recorded_by,
        notes: 'Reconstructed from the pre-2.32 FIFO application',
      });
    }
  }
  return allocations;
};
