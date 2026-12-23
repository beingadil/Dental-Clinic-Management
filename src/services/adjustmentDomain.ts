import type { AccountAdjustment, AuditEvent, JournalEntry } from '../types';
import { buildAdjustmentJournal } from './financeDomain';
import { buildAuditEvent } from './transactionDomain';

/**
 * Adjustment posting domain — the journal and audit half of a generic
 * adjustment's lifecycle (credit note / debit adjustment / refund).
 *
 * The stored row alone is not the record: a refund is cash out and a credit
 * note moves the receivable, so every create, correction and delete has to
 * post a balanced journal and leave an audit line carrying old → new state.
 * These planners return exactly that, so the context only applies the plan.
 */

export interface AdjustmentPostingPlan {
  /** The row to store (journal id stamped on it), or null when it is gone. */
  adjustment: AccountAdjustment | null;
  /** Journal to post: add on create, rewrite in place on update, null on delete. */
  journal: JournalEntry | null;
  /** Journal the caller must remove from the ledger (delete). */
  removeJournalId?: string;
  /** Audit rows to prepend; ids are collision-free within one handler. */
  auditEvents: AuditEvent[];
}

const snapshot = (adj: AccountAdjustment) => ({
  adjustment_number: adj.adjustment_number,
  type: adj.type,
  amount: adj.amount,
  date: adj.date,
  reason: adj.reason,
  reference_number: adj.reference_number ?? null,
  invoice_id: adj.invoice_id ?? null,
  lab_id: adj.lab_id,
});

const describe = (adj: AccountAdjustment): string =>
  `${adj.type.replace('_', ' ')} ${adj.adjustment_number || adj.id} of ${(adj.amount || 0).toLocaleString()} for ${adj.lab_name}`;

/** Create: post the journal and audit the new document. */
export const planAdjustmentCreated = (input: {
  adjustment: AccountAdjustment;
  actor: string;
  at?: string;
}): AdjustmentPostingPlan => {
  const { adjustment, actor, at } = input;
  const journal = buildAdjustmentJournal(adjustment, actor);
  const stored: AccountAdjustment = { ...adjustment, journal_id: journal.id };
  const auditEvent = buildAuditEvent(
    {
      actor,
      action: 'ADJUSTMENT_RECORDED',
      entity_type: 'account_adjustment',
      entity_id: stored.id,
      entity_ref: stored.adjustment_number,
      new_state: snapshot(stored),
      notes: `Recorded ${describe(stored)}. Journal ${journal.journal_number} posted.`,
    },
    { at },
  );
  return { adjustment: stored, journal, auditEvents: [auditEvent] };
};

/** Correct: rewrite the journal in place and audit old → new. */
export const planAdjustmentUpdated = (input: {
  before: AccountAdjustment;
  after: AccountAdjustment;
  actor: string;
  at?: string;
}): AdjustmentPostingPlan => {
  const { before, after, actor, at } = input;
  const built = buildAdjustmentJournal(after, actor);
  /* Keep the posting's identity: a correction edits the entry, it does not
     retire one journal and mint another. */
  const journal: JournalEntry = before.journal_id ? { ...built, id: before.journal_id } : built;
  const stored: AccountAdjustment = { ...after, journal_id: journal.id };
  const auditEvent = buildAuditEvent(
    {
      actor,
      action: 'ADJUSTMENT_UPDATED',
      entity_type: 'account_adjustment',
      entity_id: stored.id,
      entity_ref: stored.adjustment_number,
      old_state: snapshot(before),
      new_state: snapshot(stored),
      notes: `Corrected ${describe(stored)}. Journal ${journal.journal_number} rebuilt in place.`,
    },
    { at },
  );
  return { adjustment: stored, journal, auditEvents: [auditEvent] };
};

/** Delete: remove the journal, keep the audit line after the document is gone. */
export const planAdjustmentDeleted = (input: {
  adjustment: AccountAdjustment;
  actor: string;
  at?: string;
}): AdjustmentPostingPlan => {
  const { adjustment, actor, at } = input;
  const auditEvent = buildAuditEvent(
    {
      actor,
      action: 'ADJUSTMENT_DELETED',
      entity_type: 'account_adjustment',
      entity_id: adjustment.id,
      entity_ref: adjustment.adjustment_number,
      old_state: snapshot(adjustment),
      notes: `Deleted ${describe(adjustment)}. The audit line is kept after the document.`,
    },
    { at },
  );
  return {
    adjustment: null,
    journal: null,
    removeJournalId: adjustment.journal_id,
    auditEvents: [auditEvent],
  };
};
