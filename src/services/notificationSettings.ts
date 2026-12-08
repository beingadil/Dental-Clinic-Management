import { notificationConfigRepo } from '../db/repos';
import { INITIAL_NOTIFICATION_CONFIG } from '../data/initialData';
import type { NotificationConfig } from '../types';
import type { EscalationRule } from './notificationDomain';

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
    return {
      ...INITIAL_NOTIFICATION_CONFIG,
      ...stored,
      overdue_frequencies: Array.isArray(stored.overdue_frequencies)
        ? stored.overdue_frequencies
        : INITIAL_NOTIFICATION_CONFIG.overdue_frequencies,
      payment_frequencies: Array.isArray(stored.payment_frequencies)
        ? stored.payment_frequencies
        : INITIAL_NOTIFICATION_CONFIG.payment_frequencies,
    };
  } catch {
    return { ...INITIAL_NOTIFICATION_CONFIG };
  }
}

export function saveNotificationConfig(config: NotificationConfig): void {
  notificationConfigRepo.set(config);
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
