import type { AppNotification } from '../types';
import { appMetaRepo } from '../db/repos';

/**
 * Durable "already notified" memory for the machine-generated alert sweeps
 * (`notif-overdue-*`, `notif-unpaid-*`, `notif-escalation-*`).
 *
 * Clearing a notification archives it so the sweep skips its deterministic id.
 * History pruning (the in-app 200 cap and the database 500-row cap) later
 * removes the archived row, and the id disappears with it - so the next sweep
 * re-created the alert as new and unread. This set remembers the id in
 * `app_meta`, which the pruning does not touch. Entries are removed when the
 * cause is resolved (case delivered/cancelled, invoice paid/voided), so a
 * later re-open can alert again.
 */

export const DISMISSED_ALERTS_META_KEY = 'dismissed_alert_ids';
/** Hard ceiling; the set is normally bounded by the number of open items. */
export const MAX_DISMISSED_ALERTS = 5000;

const SWEEP_PREFIX = ['notif-overdue-', 'notif-unpaid-', 'notif-escalation-'] as const;
const OVERDUE_PREFIX = 'notif-overdue-';
const UNPAID_PREFIX = 'notif-unpaid-';

/** True for an id the reminder sweeps generate; human messages are never stored. */
export const isMachineAlertId = (id?: string | null): boolean =>
  !!id && SWEEP_PREFIX.some((prefix) => id.startsWith(prefix));

/** Load the persisted ids. A missing or damaged value reads as an empty set. */
export function loadDismissedAlertIds(): Set<string> {
  try {
    const raw = appMetaRepo.get(DISMISSED_ALERTS_META_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && isMachineAlertId(v)));
  } catch {
    return new Set();
  }
}

/** Persist the ids (best effort). Newest entries are kept when over the ceiling. */
export function saveDismissedAlertIds(ids: Iterable<string>): void {
  try {
    const list = [...ids].filter(isMachineAlertId).slice(-MAX_DISMISSED_ALERTS);
    appMetaRepo.set(DISMISSED_ALERTS_META_KEY, JSON.stringify(list));
  } catch {
    /* persistence is best effort; the in-memory set still filters this session */
  }
}

/**
 * Remember every machine alert that is already read or archived. A read or
 * cleared alert must not come back as new after pruning. Returns true when the
 * set changed (so the caller writes it once).
 */
export function collectDismissedFromNotifications(
  dismissed: Set<string>,
  notifications: AppNotification[] | null | undefined,
): boolean {
  let changed = false;
  for (const n of notifications || []) {
    if (!isMachineAlertId(n.id)) continue;
    if (n.is_archived || n.is_read || n.read) {
      if (!dismissed.has(n.id)) {
        dismissed.add(n.id);
        changed = true;
      }
    }
  }
  return changed;
}

/** The invoice id an unpaid/escalation alert id points at, or null. */
const invoiceIdOf = (id: string): string | null => {
  if (id.startsWith(UNPAID_PREFIX)) return id.slice(UNPAID_PREFIX.length);
  /* Escalation ids end with the interval bucket: `notif-escalation-<invId>-<bucket>`. */
  const m = /^notif-escalation-(.+)-(\d+)$/.exec(id);
  return m ? m[1] : null;
};

/**
 * Drop entries whose cause no longer exists: a delivered/cancelled case or a
 * paid/voided invoice. Keeps the memory bounded and lets a re-opened case or
 * re-issued invoice alert again. Returns true when the set changed.
 */
export function pruneResolvedDismissals(
  dismissed: Set<string>,
  ctx: { liveCaseIds: ReadonlySet<string>; chaseableInvoiceIds: ReadonlySet<string> },
): boolean {
  let changed = false;
  for (const id of [...dismissed]) {
    if (id === undefined) continue;
    if (id.startsWith(OVERDUE_PREFIX)) {
      const caseId = id.slice(OVERDUE_PREFIX.length);
      if (!ctx.liveCaseIds.has(caseId)) {
        dismissed.delete(id);
        changed = true;
      }
      continue;
    }
    const invoiceId = invoiceIdOf(id);
    if (invoiceId === null || !ctx.chaseableInvoiceIds.has(invoiceId)) {
      dismissed.delete(id);
      changed = true;
    }
  }
  return changed;
}

/** Remove dismissed ids from a freshly generated batch. */
export function withoutDismissedAlerts<T extends { id: string }>(
  alerts: T[],
  dismissed: ReadonlySet<string>,
): T[] {
  if (dismissed.size === 0) return alerts;
  return alerts.filter((a) => !dismissed.has(a.id));
}
