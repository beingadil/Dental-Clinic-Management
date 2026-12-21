import { notificationConfigRepo } from '../db/repos';
import { INITIAL_NOTIFICATION_CONFIG } from '../data/initialData';
import type { NotificationConfig } from '../types';
import { normalizeCadence, type EscalationRule } from './notificationDomain';

/**
 * D1 — the single reader/writer for reminder settings.
 *
 * Both the Settings → Notifications tab and the app's reminder sweeps go
 * through here, so the cadence the admin ticks is exactly the cadence the
 * sweeping code reads (no second interpretation, no render-scope snapshot).
 * Every accessor is failure-tolerant: a missing table or unparsable row falls
 * back to the shipped defaults instead of taking the app down on boot.
 */

/** Reminder config, defaults included. */
export function loadNotificationConfig(): NotificationConfig {
  try {
    const stored = notificationConfigRepo.get() as NotificationConfig | undefined;
    if (!stored || typeof stored !== 'object') return { ...INITIAL_NOTIFICATION_CONFIG };
    /* Validate the cadence on the way IN as well as out (08-009): a row saved
       by an older build (or the voice writer) can carry ids the sweep does not
       understand, and an all-unknown list silently switched cadence filtering
       off. Unknown-only lists fall back to the shipped cadence; an empty list
       stays empty ("no cadence", the documented legacy behaviour). */
    const cadence = (value: unknown, fallback: string[]): string[] => {
      if (!Array.isArray(value)) return fallback;
      const normalized = normalizeCadence(value as string[]);
      return value.length > 0 && normalized.length === 0 ? fallback : normalized;
    };
    return {
      ...INITIAL_NOTIFICATION_CONFIG,
      ...stored,
      overdue_frequencies: cadence(stored.overdue_frequencies, INITIAL_NOTIFICATION_CONFIG.overdue_frequencies),
      payment_frequencies: cadence(stored.payment_frequencies, INITIAL_NOTIFICATION_CONFIG.payment_frequencies),
    };
  } catch {
    return { ...INITIAL_NOTIFICATION_CONFIG };
  }
}

export function saveNotificationConfig(config: NotificationConfig): void {
  notificationConfigRepo.set({
    ...config,
    // The write boundary is the validator: never store an id the sweep drops.
    overdue_frequencies: normalizeCadence(config.overdue_frequencies),
    payment_frequencies: normalizeCadence(config.payment_frequencies),
  });
}

/**
 * The Settings tab announces a cadence change on this event so the app's
 * reminder sweeps re-run immediately instead of waiting for the next
 * case/invoice edit to happen to trigger them.
 */
export const NOTIFICATION_CONFIG_CHANGED = 'dental:notification-config-changed';

export function announceNotificationConfigChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NOTIFICATION_CONFIG_CHANGED));
}

/**
 * The cadence a sweep should apply for a reminder kind, or `undefined` when it
 * has nothing to apply (which the builders read as "legacy: remind about every
 * item"). An empty list is deliberately treated as "no cadence" rather than
 * "never remind", so a half-edited config can never silence a sweep.
 */
export function readNotificationCadence(kind: 'overdue_cases' | 'pending_payment' = 'overdue_cases'): string[] | undefined {
  const config = loadNotificationConfig();
  const list = kind === 'pending_payment' ? config.payment_frequencies : config.overdue_frequencies;
  return Array.isArray(list) && list.length > 0 ? list : undefined;
}

/**
 * The escalation rule the third sweep applies.
 *
 * Read straight from the repo, like the cadences above, so the sweep never
 * depends on a render-scope snapshot going stale. These three settings were
 * saved and audited for their whole life and read by nobody — this is the only
 * thing that consults them.
 */
export function readEscalationRule(): EscalationRule {
  const c = loadNotificationConfig();
  return {
    enabled: c.enable_escalation !== false,
    thresholdDays: typeof c.escalation_threshold_days === 'number' ? c.escalation_threshold_days : 7,
    interval: typeof c.recurring_interval === 'string' ? c.recurring_interval : 'weekly',
  };
}
