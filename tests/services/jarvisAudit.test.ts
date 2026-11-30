import { describe, it, expect, beforeEach } from 'vitest';
import {
  __resetJarvisAuditForTests,
  clearJarvisAudit,
  getJarvisAuditLog,
  jarvisAuditChange,
  jarvisChangeAfter,
  jarvisChangeBefore,
  jarvisDurableAuditRow,
  recordJarvisAction,
  subscribeJarvisAudit,
} from '../../src/services/jarvisAudit';
import type { WriteCommand } from '../../src/services/voiceWrite';

/**
 * The audit trail is the record of what the AI did on the operator's behalf.
 * These tests pin the contract Settings → Jarvis Audit depends on:
 *   · every action lands in one shared live log, capped at the last 100;
 *   · subscribers are told when it changes (the tab is a live view);
 *   · a write records the fields it replaced, not just "something happened";
 *   · writes without a snapshot still record the command itself.
 */

const cmd = (over: Partial<WriteCommand>): WriteCommand =>
  ({ kind: 'setCaseStatus', amount: 0, clinicHint: '', method: 'cash', ...over } as WriteCommand);

const source = {
  cases: [
    { case_number: 'DS-0001', status: 'in_progress', priority: 'normal', archived_at: null },
    { case_number: 'DS-0002', status: 'ready', priority: 'urgent', archived_at: '2026-01-01T00:00:00.000Z' },
  ],
  labs: [
    { id: 'lab-1', name: 'Mir Dental', phone: '0300-1234567', doctor_name: 'Dr. Mir' },
    { id: 'lab-2', name: 'City Smiles', phone: '0321-9999999', doctor_name: 'Dr. Ali' },
  ],
};

beforeEach(() => {
  __resetJarvisAuditForTests();
});

describe('jarvis audit log', () => {
  it('records who did what, with risk and confirmation', () => {
    recordJarvisAction({
      userId: 'user-1',
      action: 'read',
      target: 'billing',
      before: null,
      after: null,
      risk: 'read',
      confirmed: true,
    });

    const [entry] = getJarvisAuditLog();
    expect(entry.userId).toBe('user-1');
    expect(entry.action).toBe('read');
    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('keeps only the last 100 actions', () => {
    for (let i = 0; i < 130; i += 1) {
      recordJarvisAction({
        userId: null,
        action: `action-${i}`,
        target: null,
        before: null,
        after: null,
        risk: 'read',
        confirmed: true,
      });
    }

    const log = getJarvisAuditLog();
    expect(log).toHaveLength(100);
    expect(log[0].action).toBe('action-30');
    expect(log[99].action).toBe('action-129');
  });

  it('notifies subscribers and stops after unsubscribe', () => {
    let calls = 0;
    const unsubscribe = subscribeJarvisAudit(() => { calls += 1; });
    recordJarvisAction({ userId: 'u', action: 'read', target: null, before: null, after: null, risk: 'read', confirmed: true });
    expect(calls).toBe(1);
    unsubscribe();
    recordJarvisAction({ userId: 'u', action: 'read', target: null, before: null, after: null, risk: 'read', confirmed: true });
    expect(calls).toBe(1);
  });

  it('clears the log', () => {
    recordJarvisAction({ userId: 'u', action: 'read', target: null, before: null, after: null, risk: 'read', confirmed: true });
    clearJarvisAudit();
    expect(getJarvisAuditLog()).toEqual([]);
  });
});

describe('durable audit rows', () => {
  const row = (over: Partial<Parameters<typeof jarvisDurableAuditRow>[0]>) =>
    jarvisDurableAuditRow({
      actor: 'Dr. Test',
      action: 'setCaseStatus',
      target: 'DS-0001',
      before: { case: 'DS-0001', status: 'ready' },
      after: { case: 'DS-0001', status: 'delivered' },
      risk: 'write',
      confirmed: true,
      ...over,
    });

  it('carries who, what, before/after and the confirmation in one row', () => {
    const entry = row({});
    expect(entry.actor).toBe('Dr. Test');
    expect(entry.action).toBe('JARVIS_WRITE_CONFIRMED');
    expect(entry.entity_type).toBe('jarvis_ai');
    expect(entry.entity_id).toBe('DS-0001');
    expect(entry.old_state).toEqual({ case: 'DS-0001', status: 'ready' });
    expect(entry.new_state).toEqual({ case: 'DS-0001', status: 'delivered' });
    expect(entry.notes).toContain('confirmed=true');
  });

  it('marks a proposal as unconfirmed instead of claiming an approval', () => {
    const entry = row({ confirmed: false });
    expect(entry.action).toBe('JARVIS_WRITE_PROPOSED');
    expect(entry.notes).toContain('confirmed=false');
  });

  it('records an approved write that failed as FAILED, never as applied', () => {
    const entry = row({ outcome: 'failed', error: 'Requires the "case:edit" permission.' });
    expect(entry.action).toBe('JARVIS_WRITE_FAILED');
    expect(entry.old_state).toEqual({ case: 'DS-0001', status: 'ready' });
    // Nothing was written, so there is no new state to claim.
    expect(entry.new_state).toBeNull();
    expect(entry.notes).toContain('confirmed=true');
    expect(entry.notes).toContain('outcome=failed');
    expect(entry.notes).toContain('case:edit');
  });

  it('separates destructive writes from ordinary ones', () => {
    const entry = row({ risk: 'destructive', action: 'purgeCase' });
    expect(entry.action).toBe('JARVIS_DESTRUCTIVE_CONFIRMED');
    expect(entry.reason).toBe('Jarvis destructive');
    expect(entry.notes).toContain('action=purgeCase');
  });

  it('falls back to a session id when the write has no target', () => {
    expect(row({ target: null }).entity_id).toBe('jarvis');
    expect(row({ target: null }).entity_ref).toBeUndefined();
  });
});

describe('write snapshots', () => {
  it('captures the status a case is moving away from, and the one it moves to', () => {
    const change = jarvisAuditChange(cmd({ caseNumber: 'DS-0001', targetStatus: 'delivered' }), source);
    expect(change.before).toEqual({ case: 'DS-0001', status: 'in_progress' });
    expect(change.after).toEqual({ case: 'DS-0001', status: 'delivered' });
  });

  it('matches a case number loosely and by case', () => {
    expect(jarvisChangeBefore(cmd({ caseNumber: 'ds-0002', targetStatus: 'qc' }), source))
      .toEqual({ case: 'DS-0002', status: 'ready' });
  });

  it('captures the clinic field an edit replaces', () => {
    const change = jarvisAuditChange(
      cmd({ kind: 'updateClinicField', clinicHint: 'mir dental', field: 'phone', value: '0311-0000000' }),
      source,
    );
    expect(change.before).toEqual({ clinic: 'Mir Dental', field: 'phone', value: '0300-1234567' });
    expect(change.after).toEqual({ clinic: 'Mir Dental', field: 'phone', value: '0311-0000000' });
  });

  it('records the intent for a deletion instead of inventing a snapshot', () => {
    const purge = cmd({ kind: 'purgeCase', caseNumber: 'DS-0001' });
    expect(jarvisChangeBefore(purge, source)).toEqual({ case: 'DS-0001', status: 'in_progress' });
    expect(jarvisChangeAfter(purge, jarvisChangeBefore(purge, source))).toBe(purge);
  });

  it('falls back to the command when nothing was captured', () => {
    const payment = cmd({ kind: 'payment', clinicHint: 'Mir Dental', amount: 5000 });
    expect(jarvisChangeBefore(payment, source)).toBeNull();
    expect(jarvisChangeAfter(payment, null)).toBe(payment);
  });

  it('never guesses for an unknown case or clinic', () => {
    expect(jarvisChangeBefore(cmd({ caseNumber: 'DS-9999', targetStatus: 'qc' }), source)).toBeNull();
    expect(jarvisChangeBefore(cmd({ kind: 'updateClinicDoctor', clinicHint: 'Nobody' }), source)).toBeNull();
  });
});
