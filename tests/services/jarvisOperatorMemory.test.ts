/**
 * Jarvis's pending memory belongs to one signed-in operator.
 *
 * The approval queue and the undo slot are module-level because both the voice
 * shell and Settings → Jarvis read them. That also meant they outlived a
 * sign-out, so the next person on the machine could put the previous operator's
 * payment back on the card, or undo a change they never saw. These pin the fix
 * and the wiring that drives it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { clearOperatorMemory } from '../../src/services/jarvisOperatorMemory';
import {
  __resetApprovalsForTests, enqueueApproval, listApprovals, requestConfirmation, takeConfirmation,
} from '../../src/services/voiceApprovals';
import { __resetUndoForTests, lastAppliedWrite, rememberAppliedWrite } from '../../src/services/voiceUndo';
import type { WriteCommand } from '../../src/services/voiceWrite';

const payment: WriteCommand = { kind: 'payment', amount: 60000, clinicHint: 'Mir Dental', method: 'bank' };

beforeEach(() => {
  __resetApprovalsForTests();
  __resetUndoForTests();
});

describe('clearOperatorMemory', () => {
  it('empties the approval queue, the undo slot and any handoff', () => {
    enqueueApproval({ summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: payment });
    rememberAppliedWrite(
      { kind: 'setCaseStatus', caseNumber: 'DS-0001', targetStatus: 'ready', amount: 0, clinicHint: 'DS-0001', method: 'bank' },
      { case: 'DS-0001', status: 'qc' },
    );
    requestConfirmation({ id: 'ap-1', summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: payment });

    expect(listApprovals()).toHaveLength(1);
    expect(lastAppliedWrite()).not.toBeNull();

    clearOperatorMemory();

    expect(listApprovals()).toHaveLength(0);
    expect(lastAppliedWrite()).toBeNull();
    expect(takeConfirmation()).toBeNull();
  });

  it('leaves nothing for the next operator even when called twice', () => {
    enqueueApproval({ summary: 'Payment of PKR 60,000 for Mir Dental', risk: 'write', cmd: payment });
    clearOperatorMemory();
    clearOperatorMemory();
    expect(listApprovals()).toHaveLength(0);
  });

  it('is driven by the signed-in user changing in AppContext', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../src/context/AppContext.tsx', import.meta.url)),
      'utf8',
    );
    expect(source).toContain("import { clearOperatorMemory } from '../services/jarvisOperatorMemory';");
    // Keyed on the user id, so both sign-out (id → null) and a switch (id → id) fire.
    expect(/const owner = user\?\.id \?\? null;[\s\S]{0,220}?clearOperatorMemory\(\);[\s\S]{0,60}?\}, \[user\?\.id\]\);/.test(source))
      .toBe(true);
  });
});
