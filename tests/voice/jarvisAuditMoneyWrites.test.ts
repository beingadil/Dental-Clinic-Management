/**
 * AI audit trail: joinable traces and money before/after (audit J-08).
 *
 * A confirmation used to mint a fresh trace id, so the CONFIRMED row could
 * never be joined to the PROPOSED row it approved. And a money write had no
 * snapshot: old_state was null and new_state was the whole WriteCommand.
 * These pin the contract: one trace per request, a real before/after for
 * money, and no raw command ever stored as a state.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  jarvisChangeAfter,
  jarvisChangeBefore,
  jarvisDurableAuditRow,
  type JarvisChangeSource,
} from '../../src/services/jarvisAudit';
import type { WriteCommand } from '../../src/services/voiceWrite';

const cmd = (over: Partial<WriteCommand>): WriteCommand =>
  ({ kind: 'payment', amount: 0, clinicHint: '', method: 'cash', ...over } as WriteCommand);

const source: JarvisChangeSource = {
  labs: [{ id: 'lab-1', name: 'Mir Dental' }],
  invoices: [
    { id: 'inv-1', invoice_number: 'INV-001', lab_id: 'lab-1', final_amount: 70000, amount_paid: 20000, credit_notes_total: 0 },
    { id: 'inv-2', invoice_number: 'INV-002', lab_id: 'lab-1', final_amount: 30000, amount_paid: 0, credit_notes_total: 5000 },
    { id: 'inv-3', invoice_number: 'INV-003', lab_id: 'lab-2', final_amount: 9000, amount_paid: 0 },
  ],
  advances: [{ id: 'adv-1', lab_id: 'lab-1', amount: 10000, allocated_amount: 0, remaining_amount: 10000 }],
  payments: [{ id: 'pay-1', receipt_number: 'PAY-001', amount: 5000, clinic_id: 'lab-1' }],
  adjustments: [{ id: 'adj-1', lab_id: 'lab-1', adjustment_number: 'ADJ-001', amount: 2000 }],
};

describe('money writes capture the state they replace', () => {
  it('a payment snapshots the open invoice balances it will consume', () => {
    const before = jarvisChangeBefore(cmd({ amount: 40000, clinicHint: 'Mir Dental' }), source) as any;
    expect(before).not.toBeNull();
    expect(before.clinic).toBe('Mir Dental');
    expect(before.openInvoices).toEqual([
      { invoice: 'INV-001', balance: 50000 },
      { invoice: 'INV-002', balance: 25000 },
    ]);
  });

  it('never guesses a payment snapshot without invoice data', () => {
    expect(jarvisChangeBefore(cmd({ amount: 40000, clinicHint: 'Mir Dental' }), { labs: source.labs })).toBeNull();
  });

  it('an advance snapshots the clinic wallet', () => {
    const before = jarvisChangeBefore(cmd({ kind: 'advance', amount: 3000, clinicHint: 'Mir Dental' }), source) as any;
    expect(before.clinic).toBe('Mir Dental');
    expect(before.walletBefore).toBe(10000);
  });

  it('a payment delete/update snapshots the receipt it touches', () => {
    const deleted = jarvisChangeBefore(cmd({ kind: 'deletePayment', receiptNumber: 'pay-001' }), source) as any;
    expect(deleted.receipt).toBe('PAY-001');
    expect(deleted.amount).toBe(5000);
    const updated = jarvisChangeBefore(cmd({ kind: 'updatePayment', receiptNumber: 'PAY-001', newAmount: 7000 }), source) as any;
    expect(updated.amount).toBe(5000);
  });

  it('an adjustment snapshots the account position', () => {
    const before = jarvisChangeBefore(cmd({ kind: 'recordAdjustment', adjustmentType: 'credit_note', amount: 1500, clinicHint: 'Mir Dental' }), source) as any;
    expect(before.clinic).toBe('Mir Dental');
    expect(before.adjustmentTotal).toBe(2000);
  });

  it('the after of a money write carries the outcome, not the command', () => {
    const payment = cmd({ amount: 40000, clinicHint: 'Mir Dental' });
    const after = jarvisChangeAfter(payment, jarvisChangeBefore(payment, source)) as any;
    expect(after).not.toBe(payment);
    expect(after.paid).toBe(40000);
    expect(after.method).toBeUndefined();
    expect(after.clinicHint).toBeUndefined();
  });
});

describe('the durable row never stores a raw command as a state', () => {
  const row = (over: Partial<Parameters<typeof jarvisDurableAuditRow>[0]>) =>
    jarvisDurableAuditRow({
      actor: 'Dr. Test',
      action: 'payment',
      target: 'Mir Dental',
      before: { clinic: 'Mir Dental', openInvoices: [{ invoice: 'INV-001', balance: 50000 }] },
      after: { receiptNumber: 'RCPT-9', amount: 40000 },
      risk: 'write',
      confirmed: true,
      ...over,
    });

  it('records the receipt as the new state', () => {
    const entry = row({});
    expect(entry.old_state).toEqual({ clinic: 'Mir Dental', openInvoices: [{ invoice: 'INV-001', balance: 50000 }] });
    expect(entry.new_state).toEqual({ receiptNumber: 'RCPT-9', amount: 40000 });
  });

  it('summarizes a command instead of dumping it into new_state', () => {
    const command = cmd({ amount: 5000, clinicHint: 'Mir Dental', method: 'bank', caseNumber: 'DS-0001' });
    const entry = row({ after: command });
    expect(entry.new_state).not.toBe(command);
    const text = JSON.stringify(entry.new_state);
    expect(text).not.toContain('clinicHint');
    expect(text).not.toContain('"method"');
    expect(entry.new_state).toMatchObject({ kind: 'payment', amount: 5000, clinic: 'Mir Dental' });
  });
});

describe('one trace id per request', () => {
  const shell = readFileSync(
    fileURLToPath(new URL('../../src/components/voice/VoiceShell.tsx', import.meta.url)),
    'utf8',
  );

  it('mints a new trace only for a fresh request, not for a gate confirmation', () => {
    expect(shell).toMatch(/if \(!pendingRef\.current && !pendingDraftRef\.current\) turnTrace\.current = newTraceId\(\);/);
    // …and never unconditionally at the top of submitTurn.
    const submitTurnStart = shell.indexOf('const submitTurn = async');
    const head = shell.slice(submitTurnStart, submitTurnStart + 500);
    expect(head).not.toMatch(/^\s*turnTrace\.current = newTraceId\(\);/m);
  });

  it('adopts the planner trace so proposal and confirmation share it', () => {
    expect(shell).toMatch(/turnTrace\.current = result\.traceId \|\| turnTrace\.current/);
  });
});
