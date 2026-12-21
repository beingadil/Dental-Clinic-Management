/**
 * Approval queue — phase 3's "anything above the risk threshold" rule.
 *
 * The gates themselves are unchanged: every write parks for an amber
 * confirmation and destructive ones still need the typed token. What this adds
 * is memory for the expensive proposals. A high-value (or destructive) write
 * that the operator replaces with a different sentence would otherwise
 * evaporate the moment they speak; here it is held so they can come back to it.
 *
 * Approving a queued proposal re-enters the ordinary gate, so nothing applies
 * without the same confirmation it would have needed the first time. The queue
 * is never a way around a gate — only a way back to one.
 *
 * In memory on purpose: this is the working set of *this signed-in operator*,
 * not history. `clearOperatorMemory` empties it on sign-out or a user switch,
 * because one person's unconfirmed payment is not the next person's proposal.
 * The durable record of what was applied is the audit trail.
 */
import { useSyncExternalStore } from 'react';
import type { WriteCommand } from './voiceWrite';

/** Writes at or above this much (PKR) are held instead of dropped. */
export const APPROVAL_THRESHOLD_PKR = 50_000;
export const MAX_APPROVALS = 12;

export interface QueuedApproval {
  id: string;
  at: string;
  summary: string;
  risk: 'write' | 'destructive';
  cmd: WriteCommand;
}

let queue: QueuedApproval[] = [];
let version = 0;
let listeners: Array<() => void> = [];

const emit = (): void => {
  version += 1;
  for (const listener of listeners) listener();
};

/** Settings → Jarvis re-renders when a proposal is held or taken back. */
export const subscribeApprovals = (listener: () => void): (() => void) => {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
};

/** A stable snapshot for `useSyncExternalStore` — the list itself is derived. */
export const getApprovalsVersion = (): number => version;

export const useApprovalsVersion = (): number =>
  useSyncExternalStore(subscribeApprovals, getApprovalsVersion, getApprovalsVersion);

/** Does this proposal deserve a place in the queue if it is left unconfirmed? */
export const needsApproval = (cmd: WriteCommand, risk: 'write' | 'destructive'): boolean =>
  risk === 'destructive' || Math.abs(Number(cmd.amount) || 0) >= APPROVAL_THRESHOLD_PKR;

/** Hold one proposal. The same proposal twice is still one entry. */
export const enqueueApproval = (entry: {
  summary: string;
  risk: 'write' | 'destructive';
  cmd: WriteCommand;
}): QueuedApproval | null => {
  const summary = (entry.summary || '').trim();
  if (!summary) return null;
  const duplicate = queue.find((q) => q.summary === summary && q.cmd.kind === entry.cmd.kind);
  if (duplicate) return duplicate;
  const stored: QueuedApproval = {
    id: `ap-${Date.now().toString(36)}-${queue.length}`,
    at: new Date().toISOString(),
    summary,
    risk: entry.risk,
    cmd: entry.cmd,
  };
  queue = [...queue, stored].slice(-MAX_APPROVALS);
  emit();
  return stored;
};

export const listApprovals = (): QueuedApproval[] => queue.slice();

/** Oldest first; `hint` matches an id or the summary words. */
export const findApproval = (hint?: string): QueuedApproval | null => {
  const wanted = (hint || '').trim().toLowerCase();
  if (!wanted) return queue[0] ?? null;
  return queue.find((q) => q.id === hint)
    || queue.find((q) => q.summary.toLowerCase().includes(wanted))
    || null;
};

export const removeApproval = (id: string): void => {
  const next = queue.filter((q) => q.id !== id);
  if (next.length === queue.length) return;
  queue = next;
  emit();
};

export const clearApprovals = (): void => {
  queue = [];
  emit();
};

/**
 * Settings → Jarvis hands a proposal back to the confirmation card here.
 *
 * The card lives in `VoiceShell`, which is mounted once for the signed-in
 * operator, so the panel does not need to reach into it: it asks for a
 * confirmation and the shell takes it. Nothing executes on the handoff — the
 * command lands on the same amber (or red) gate as everything else.
 */
export interface ConfirmationHandoff {
  id: string;
  summary: string;
  risk: 'write' | 'destructive';
  cmd: WriteCommand;
}

let handoff: ConfirmationHandoff | null = null;
let handoffListeners: Array<() => void> = [];

export const subscribeConfirmation = (listener: () => void): (() => void) => {
  handoffListeners = [...handoffListeners, listener];
  return () => {
    handoffListeners = handoffListeners.filter((l) => l !== listener);
  };
};

/** Put a held proposal (or the last reversible change) on the card. */
export const requestConfirmation = (next: ConfirmationHandoff): void => {
  handoff = next;
  for (const listener of handoffListeners) listener();
};

/** The shell takes it once. The proposal stays held until the gate applies
    (J-24): cancelling the card must not lose it. The command carries the queue
    id so the applied write can settle it with `settleApproval`. */
export const takeConfirmation = (): ConfirmationHandoff | null => {
  const taken = handoff;
  handoff = null;
  if (!taken) return null;
  return { ...taken, cmd: { ...taken.cmd, approvalId: taken.id } };
};

/** Remove a held proposal once its gate actually applied. A cancelled or
    replaced gate leaves it in the queue. */
export const settleApproval = (cmd: { approvalId?: string } | null | undefined): void => {
  if (cmd?.approvalId) removeApproval(cmd.approvalId);
};

export const clearConfirmation = (): void => {
  handoff = null;
};

/** Test-only: empty the queue between cases. */
export const __resetApprovalsForTests = (): void => {
  queue = [];
  handoff = null;
  listeners = [];
  handoffListeners = [];
  version = 0;
};
