/**
 * Jarvis's per-operator memory.
 *
 * Two pieces of the assistant's state are module-level because two places read
 * them — the voice shell and Settings → Jarvis: the approval queue (expensive
 * and destructive proposals held for confirmation) and the undo slot (the value
 * the last applied write replaced). Both are about *one signed-in person*.
 *
 * Left alone, they outlive a sign-out: the next operator to log in on the same
 * machine could put the previous operator's payment back on the card, or undo a
 * change they did not make and were never shown. Nothing that has not been
 * approved may look approved, and no one may approve on someone else's behalf,
 * so both are emptied whenever the signed-in user changes — including to
 * nobody at all.
 *
 * Deliberately not persisted: this is a working session, not history. What was
 * applied lives in the audit trail, which is keyed by actor.
 */
import { clearApprovals, clearConfirmation } from './voiceApprovals';
import { clearAppliedWrite } from './voiceUndo';

/** Forget everything the previous operator had pending. Safe to call often. */
export const clearOperatorMemory = (): void => {
  clearApprovals();
  clearConfirmation();
  clearAppliedWrite();
};
