/**
 * Undo for the last applied write — phase 3, and only where the domain allows it.
 *
 * Financial history is append-only here: a payment, an invoice, an adjustment
 * or a delete has no reversal that is safe to run automatically, and calling
 * something an "undo" when it is not would be a lie. What *is* reversible is
 * the state the audit trail already snapshots — a case's status or priority, a
 * case's archive flag, one clinic field, the assigned doctor.
 *
 * The shell records each applied write with the value it replaced; `undo_last`
 * turns that into the exact inverse, which then goes through the same amber
 * gate as any other write. One slot only: the point is "undo that", not a
 * history of reversals.
 *
 * The slot belongs to the operator who made the change, so it is cleared on
 * sign-out and on a user switch (`clearOperatorMemory`).
 */
import { useSyncExternalStore } from 'react';
import type { WriteCommand } from './voiceWrite';

export interface AppliedWrite {
  at: string;
  cmd: WriteCommand;
  /** The snapshot from `jarvisChangeBefore` — the value the write replaced. */
  before: unknown;
}

let last: AppliedWrite | null = null;
let version = 0;
let listeners: Array<() => void> = [];

const emit = (): void => {
  version += 1;
  for (const listener of listeners) listener();
};

/** Settings → Jarvis re-renders when the reversible change changes. */
export const subscribeUndo = (listener: () => void): (() => void) => {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
};

export const getUndoVersion = (): number => version;

export const useUndoVersion = (): number =>
  useSyncExternalStore(subscribeUndo, getUndoVersion, getUndoVersion);

/** Called after a write actually applied. Replaces the previous slot. */
export const rememberAppliedWrite = (cmd: WriteCommand, before: unknown): void => {
  last = { at: new Date().toISOString(), cmd, before };
  emit();
};

/** The most recently applied write, or null. */
export const lastAppliedWrite = (): AppliedWrite | null => last;

export const clearAppliedWrite = (): void => {
  if (!last) return;
  last = null;
  emit();
};

/** Test-only: forget the recorded write between cases. */
export const __resetUndoForTests = (): void => {
  last = null;
  listeners = [];
  version = 0;
};

const known = (value: unknown): boolean => value !== null && value !== undefined;

const text = (value: unknown): string => (known(value) ? String(value) : '');

export interface InverseWrite {
  pending: WriteCommand;
  summary: string;
}

/**
 * The write that puts things back, or null when the domain has no safe reversal
 * (money, deletes, bulk or anything whose previous value was not captured).
 */
export const inverseOf = (cmd: WriteCommand, before: unknown): InverseWrite | null => {
  const prev = (before && typeof before === 'object' ? before : null) as Record<string, unknown> | null;
  if (!prev) return null;
  const base = { amount: 0, clinicHint: cmd.clinicHint, method: cmd.method };

  switch (cmd.kind) {
    case 'setCaseStatus': {
      const status = text(prev.status);
      if (!status || status === cmd.targetStatus) return null;
      return {
        pending: { ...base, kind: 'setCaseStatus', caseNumber: cmd.caseNumber, targetStatus: status },
        summary: `Put ${cmd.caseNumber} back to “${status}”`,
      };
    }
    case 'casePriority': {
      const priority = text(prev.priority);
      if (!priority || priority === cmd.priority) return null;
      return {
        pending: { ...base, kind: 'casePriority', caseNumber: cmd.caseNumber, priority },
        summary: `Put ${cmd.caseNumber} back to “${priority}” priority`,
      };
    }
    case 'archiveCase':
      return {
        pending: { ...base, kind: 'restoreCase', caseNumber: cmd.caseNumber, clinicHint: cmd.caseNumber || cmd.clinicHint },
        summary: `Restore ${cmd.caseNumber}`,
      };
    case 'restoreCase':
      return {
        pending: { ...base, kind: 'archiveCase', caseNumber: cmd.caseNumber, clinicHint: cmd.caseNumber || cmd.clinicHint },
        summary: `Archive ${cmd.caseNumber} again`,
      };
    case 'updateClinicField': {
      if (!cmd.field || !known(prev.value)) return null;
      return {
        pending: { ...base, kind: 'updateClinicField', field: cmd.field, value: text(prev.value) },
        summary: `Put ${cmd.field} for ${cmd.clinicHint} back to “${text(prev.value)}”`,
      };
    }
    case 'updateClinicDoctor': {
      if (!known(prev.doctor_name)) return null;
      return {
        pending: { ...base, kind: 'updateClinicDoctor', clinicHint: cmd.clinicHint, doctorName: text(prev.doctor_name) },
        summary: `Put the doctor for ${cmd.clinicHint} back to “${text(prev.doctor_name)}”`,
      };
    }
    default:
      return null;
  }
};

/** Short, honest description of a write that has no reversal. */
export const describeWrite = (cmd: WriteCommand): string =>
  `${cmd.kind.replace(/_/g, ' ')}${cmd.caseNumber ? ` ${cmd.caseNumber}` : cmd.clinicHint ? ` for ${cmd.clinicHint}` : ''}`;
