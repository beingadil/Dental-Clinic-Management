import { describe, it, expect, beforeEach } from 'vitest';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';
import { draftOutcomeText, makeDraft } from '../../src/services/voiceDraft';
import {
  APPROVAL_THRESHOLD_PKR, clearApprovals, enqueueApproval, listApprovals, needsApproval, settleApproval,
} from '../../src/services/voiceApprovals';
import { clearAppliedWrite, inverseOf, lastAppliedWrite, rememberAppliedWrite } from '../../src/services/voiceUndo';
import type { WriteCommand } from '../../src/services/voiceWrite';

const cmd = (patch: Partial<WriteCommand> & { kind: WriteCommand['kind'] }): WriteCommand => ({
  amount: 0, clinicHint: 'Mir Dental', method: 'bank', ...patch,
} as WriteCommand);

const run = async (id: string, ctx: unknown, args: Record<string, unknown>) => {
  const tool = VOICE_TOOLS.find((t) => t.id === id);
  expect(tool, `tool ${id} is registered`).toBeTruthy();
  return tool!.run(ctx as never, args);
};

beforeEach(() => {
  clearApprovals();
  clearAppliedWrite();
});

describe('undo — only where the domain allows a reversal', () => {
  it('reverses a case status to the value it replaced', () => {
    const move = cmd({ kind: 'setCaseStatus', caseNumber: 'DS-0001', targetStatus: 'delivered', clinicHint: 'DS-0001' });
    const inverse = inverseOf(move, { case: 'DS-0001', status: 'ready' });
    expect(inverse?.pending).toMatchObject({ kind: 'setCaseStatus', caseNumber: 'DS-0001', targetStatus: 'ready' });
  });

  it('restores a clinic field to its previous value', () => {
    const edit = cmd({ kind: 'updateClinicField', field: 'phone', value: '0300-1234567' });
    const inverse = inverseOf(edit, { clinic: 'Mir Dental', field: 'phone', value: '0300-0000000' });
    expect(inverse?.pending).toMatchObject({ kind: 'updateClinicField', field: 'phone', value: '0300-0000000' });
  });

  it('has no inverse for money, invoices or deletes', () => {
    expect(inverseOf(cmd({ kind: 'payment', amount: 5000 }), null)).toBeNull();
    expect(inverseOf(cmd({ kind: 'deleteCase', caseNumber: 'DS-0001' }), { case: 'DS-0001', status: 'ready' })).toBeNull();
  });

  it('remembers the last applied write and proposes its inverse through the gate', async () => {
    rememberAppliedWrite(
      cmd({ kind: 'casePriority', caseNumber: 'DS-0009', priority: 'urgent', clinicHint: 'DS-0009' }),
      { case: 'DS-0009', priority: 'normal' },
    );
    expect(lastAppliedWrite()?.cmd.kind).toBe('casePriority');
    const res = await run('undo_last', {}, {});
    expect(res).toMatchObject({ kind: 'action', risk: 'write' });
    expect((res as { pending: WriteCommand }).pending).toMatchObject({ kind: 'casePriority', priority: 'normal' });
  });

  it('says so plainly when there is nothing to undo', async () => {
    const res = await run('undo_last', {}, {});
    expect((res as { text: string }).text).toMatch(/Nothing to undo/);
  });

  it('refuses to pretend a payment can be undone', async () => {
    rememberAppliedWrite(cmd({ kind: 'payment', amount: 9000 }), null);
    const res = await run('undo_last', {}, {});
    expect(res).toMatchObject({ kind: 'read' });
    expect((res as { text: string }).text).toMatch(/cannot be reversed/);
  });
});

describe('approval queue — above the risk threshold', () => {
  it('holds big amounts and destructive proposals only', () => {
    expect(needsApproval(cmd({ kind: 'payment', amount: APPROVAL_THRESHOLD_PKR }), 'write')).toBe(true);
    expect(needsApproval(cmd({ kind: 'payment', amount: 1000 }), 'write')).toBe(false);
    expect(needsApproval(cmd({ kind: 'deleteCase', caseNumber: 'DS-1' }), 'destructive')).toBe(true);
  });

  it('does not queue the same proposal twice', () => {
    const entry = { summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write' as const, cmd: cmd({ kind: 'payment', amount: 60000 }) };
    enqueueApproval(entry);
    enqueueApproval(entry);
    expect(listApprovals()).toHaveLength(1);
  });

  it('lists a held proposal and hands it back to the confirmation card', async () => {
    enqueueApproval({ summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: cmd({ kind: 'payment', amount: 60000 }) });
    const listed = await run('pending_approvals', {}, {});
    expect((listed as { text: string }).text).toContain('Payment of PKR 60,000');
    const approved = await run('approve_queued', {}, { id: 'Mir Dental' });
    expect(approved).toMatchObject({ kind: 'action', risk: 'write' });
    // The proposal stays held until the gate resolves (J-24): a cancel keeps it.
    expect(listApprovals()).toHaveLength(1);
    settleApproval((approved as { pending: WriteCommand }).pending);
    expect(listApprovals()).toHaveLength(0);
  });
});

describe('multi-step drafts', () => {
  it('needs at least two steps', () => {
    expect(makeDraft([{ summary: 'one', pending: cmd({ kind: 'setCaseStatus', caseNumber: 'DS-1' }) }])).toBeNull();
  });

  it('reports each step and says how many never ran', () => {
    const text = draftOutcomeText([
      { summary: 'Move DS-0001 to ready', ok: true, error: null },
      { summary: 'Set DS-0001 urgent', ok: false, error: 'Requires the "case:edit" permission.' },
    ], 3);
    expect(text).toContain('1. ✓ Move DS-0001 to ready');
    expect(text).toContain('2. ✗');
    expect(text).toContain('1 step(s) not run');
  });
});

describe('dry run for bulk actions', () => {
  it('shows what a bulk status change would touch without proposing it', async () => {
    const ctx = { cases: [{ id: 'a', case_number: 'DS-0001' }, { id: 'b', case_number: 'DS-0002' }] };
    const res = await run('bulkCaseStatus', ctx, { caseNumbers: ['DS-0001', 'DS-0009'], targetStatus: 'ready', dryRun: true });
    expect(res).toMatchObject({ kind: 'read' });
    expect((res as { text: string }).text).toContain('DS-0001');
    expect((res as { text: string }).text).toContain('not found: DS-0009');
  });

  it('shows the invoices a settlement would mark paid, and changes nothing', async () => {
    const ctx = {
      invoices: [
        { invoice_number: 'INV-0042', lab_name: 'Mir Dental', final_amount: 5000, amount_paid: 0, payment_status: 'unpaid' },
      ],
    };
    const res = await run('markInvoicePaid', ctx, { invoiceNumbers: ['INV-0042'], dryRun: true });
    expect(res).toMatchObject({ kind: 'read' });
    expect((res as { text: string }).text).toContain('INV-0042');
  });
});
