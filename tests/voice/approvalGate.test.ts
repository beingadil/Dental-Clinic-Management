/**
 * J-24: `approve_queued` used to remove the held proposal from the approval
 * queue as it produced the action. If the operator then cancelled the gate, the
 * proposal was gone. The queue entry must survive until the gate actually
 * applies, and the applied write settles it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  __resetApprovalsForTests, enqueueApproval, listApprovals, requestConfirmation,
  settleApproval, takeConfirmation,
} from '../../src/services/voiceApprovals';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';
import type { WriteCommand } from '../../src/services/voiceWrite';

const cmd = (patch: Partial<WriteCommand> = {}): WriteCommand => ({
  kind: 'payment', amount: 60000, clinicHint: 'Mir Dental', method: 'bank', ...patch,
} as WriteCommand);

const run = async (id: string, args: Record<string, unknown>) => {
  const tool = VOICE_TOOLS.find((t) => t.id === id);
  expect(tool, `tool ${id} is registered`).toBeTruthy();
  return tool!.run({ user: null } as never, args);
};

beforeEach(() => __resetApprovalsForTests());

describe('held proposal → gate lifecycle', () => {
  it('approve_queued puts the proposal on the card without dropping it from the queue', async () => {
    enqueueApproval({ summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: cmd() });
    const approved = await run('approve_queued', { id: 'Mir Dental' });
    expect(approved).toMatchObject({ kind: 'action', risk: 'write' });
    // The gate has not resolved yet: cancelling it must not lose the proposal.
    expect(listApprovals()).toHaveLength(1);
    // The action carries the queue id so the shell can settle it on apply.
    expect((approved as { pending: WriteCommand }).pending.approvalId).toBeTruthy();
  });

  it('settling an applied write removes exactly that proposal', async () => {
    const first = enqueueApproval({ summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: cmd() })!;
    const second = enqueueApproval({ summary: 'Delete case DS-0002', risk: 'destructive', cmd: cmd({ kind: 'deleteCase', caseNumber: 'DS-0002', amount: 0 }) })!;
    settleApproval({ ...cmd(), approvalId: first.id });
    const left = listApprovals().map((a) => a.id);
    expect(left).toEqual([second.id]);
    expect(left).not.toContain(first.id);
  });

  it('settling a command that did not come from the queue is a no-op', () => {
    enqueueApproval({ summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: cmd() });
    settleApproval(cmd());
    expect(listApprovals()).toHaveLength(1);
  });

  it('a Settings handoff keeps the proposal held until the gate applies', () => {
    const entry = enqueueApproval({ summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: cmd() })!;
    requestConfirmation({ id: entry.id, summary: entry.summary, risk: entry.risk, cmd: entry.cmd });
    const taken = takeConfirmation();
    expect(taken?.cmd.approvalId).toBe(entry.id);
    expect(listApprovals()).toHaveLength(1);
    settleApproval(taken!.cmd);
    expect(listApprovals()).toHaveLength(0);
  });
});
