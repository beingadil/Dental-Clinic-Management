import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  planAdjustmentCreated,
  planAdjustmentUpdated,
  planAdjustmentDeleted,
} from '../../src/services/adjustmentDomain';
import type { AccountAdjustment, JournalEntry } from '../../src/types';

/**
 * ML-13: generic adjustments (credit note / debit / refund) were recorded,
 * edited and deleted with no journal entry and no audit trail. Refunds are
 * cash out; deleting the document erased the only trace.
 *
 * The posting plan is the domain half that AppContext consumes: it returns the
 * journal to post, the row to keep (with the journal stamped), and the audit
 * events for the action.
 */

const adjWith = (over: Partial<AccountAdjustment> = {}): AccountAdjustment =>
  ({
    id: 'adj-1',
    adjustment_number: 'CR-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    type: 'credit_note',
    amount: 20,
    reason: 'goodwill',
    date: '2026-09-03',
    status: 'posted',
    recorded_by: 'Manager',
    created_at: '2026-09-03 09:00',
    ...over,
  }) as AccountAdjustment;

const debitTotal = (journal: JournalEntry) => journal.lines.reduce((sum, l) => sum + l.debit, 0);
const creditTotal = (journal: JournalEntry) => journal.lines.reduce((sum, l) => sum + l.credit, 0);

describe('generic adjustment posting plan (ML-13)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('records a refund with a balanced journal and an audit row', () => {
    const refund = adjWith({ id: 'adj-ref', type: 'refund', amount: 5000, adjustment_number: 'REF-0001' });

    const plan = planAdjustmentCreated({ adjustment: refund, actor: 'Manager', at: '2026-10-05 10:00' });

    expect(plan.journal).not.toBeNull();
    expect(plan.journal).toMatchObject({
      reference_type: 'adjustment',
      reference_id: 'adj-ref',
      reference_number: 'REF-0001',
    });
    expect(debitTotal(plan.journal!)).toBe(5000);
    expect(creditTotal(plan.journal!)).toBe(5000);
    // The stored row carries the journal so delete/update can find it again.
    expect(plan.adjustment?.journal_id).toBe(plan.journal!.id);
    expect(plan.auditEvents).toHaveLength(1);
    expect(plan.auditEvents[0]).toMatchObject({
      action: 'ADJUSTMENT_RECORDED',
      entity_type: 'account_adjustment',
      entity_id: 'adj-ref',
      entity_ref: 'REF-0001',
      timestamp: '2026-10-05 10:00',
    });
    expect(plan.auditEvents[0].new_state).toMatchObject({ amount: 5000, type: 'refund' });
  });

  it('rewrites the existing journal in place and audits old → new on update', () => {
    const before = adjWith({ id: 'adj-1', amount: 5000, journal_id: 'jrn-old' });
    const after = { ...before, amount: 3000, reason: 'corrected amount' };

    const plan = planAdjustmentUpdated({ before, after, actor: 'Manager', at: '2026-10-05 11:00' });

    expect(plan.journal?.id).toBe('jrn-old');
    expect(debitTotal(plan.journal!)).toBe(3000);
    expect(creditTotal(plan.journal!)).toBe(3000);
    expect(plan.adjustment?.journal_id).toBe('jrn-old');
    expect(plan.auditEvents[0]).toMatchObject({
      action: 'ADJUSTMENT_UPDATED',
      entity_id: 'adj-1',
      old_state: { amount: 5000 },
      new_state: { amount: 3000 },
    });
  });

  it('keeps the audit row after the document is deleted', () => {
    const adjustment = adjWith({ id: 'adj-1', amount: 700, journal_id: 'jrn-1' });

    const plan = planAdjustmentDeleted({ adjustment, actor: 'Manager', at: '2026-10-05 12:00' });

    expect(plan.adjustment).toBeNull();
    expect(plan.journal).toBeNull();
    expect(plan.removeJournalId).toBe('jrn-1');
    expect(plan.auditEvents[0]).toMatchObject({
      action: 'ADJUSTMENT_DELETED',
      entity_type: 'account_adjustment',
      entity_id: 'adj-1',
      old_state: { amount: 700 },
    });
  });

  it('mints distinct audit ids for events planned in one handler', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    const created = planAdjustmentCreated({ adjustment: adjWith({ id: 'a1' }), actor: 'Manager' });
    const deleted = planAdjustmentDeleted({ adjustment: adjWith({ id: 'a2' }), actor: 'Manager' });
    expect(created.auditEvents[0].id).not.toBe(deleted.auditEvents[0].id);
  });
});
