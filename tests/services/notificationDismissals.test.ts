import { describe, it, expect, vi, beforeEach } from 'vitest';

const meta = vi.hoisted(() => ({ store: new Map<string, string>() }));
vi.mock('../../src/db/repos', () => ({
  appMetaRepo: {
    get: (key: string) => meta.store.get(key),
    set: (key: string, value: string) => void meta.store.set(key, value),
  },
}));

import {
  DISMISSED_ALERTS_META_KEY,
  collectDismissedFromNotifications,
  isMachineAlertId,
  loadDismissedAlertIds,
  pruneResolvedDismissals,
  saveDismissedAlertIds,
  withoutDismissedAlerts,
} from '../../src/services/notificationDismissals';
import type { AppNotification } from '../../src/types';

const note = (over: Partial<AppNotification>): AppNotification =>
  ({
    id: 'n1',
    type: 'system',
    title: 't',
    message: 'm',
    is_read: false,
    is_archived: false,
    created_at: '2026-12-01 09:00',
    ...over,
  }) as AppNotification;

beforeEach(() => {
  meta.store.clear();
});

describe('dismissed alert memory', () => {
  it('recognises only the generated alert families', () => {
    expect(isMachineAlertId('notif-overdue-c1')).toBe(true);
    expect(isMachineAlertId('notif-unpaid-i1')).toBe(true);
    expect(isMachineAlertId('notif-escalation-i1-7')).toBe(true);
    expect(isMachineAlertId('notif-custom-1')).toBe(false);
    expect(isMachineAlertId('notif-12345')).toBe(false);
    expect(isMachineAlertId(undefined)).toBe(false);
  });

  it('persists and reloads the ids, ignoring malformed entries', () => {
    saveDismissedAlertIds(['notif-overdue-c1', 'manual-1', 'notif-unpaid-i2']);
    const loaded = loadDismissedAlertIds();
    expect([...loaded].sort()).toEqual(['notif-overdue-c1', 'notif-unpaid-i2']);

    meta.store.set(DISMISSED_ALERTS_META_KEY, '{not json');
    expect(loadDismissedAlertIds().size).toBe(0);
  });

  it('remembers machine alerts that were read, archived or pruned from history', () => {
    const dismissed = new Set<string>();
    const changed = collectDismissedFromNotifications(dismissed, [
      note({ id: 'notif-overdue-c1', is_archived: true }),
      note({ id: 'notif-unpaid-i1', is_read: true }),
      note({ id: 'notif-unpaid-i2' }),
      note({ id: 'notif-custom-1', is_archived: true }),
    ]);
    expect(changed).toBe(true);
    expect([...dismissed].sort()).toEqual(['notif-overdue-c1', 'notif-unpaid-i1']);
    expect(collectDismissedFromNotifications(dismissed, [note({ id: 'notif-overdue-c1', is_archived: true })])).toBe(false);
  });

  it('filters a regenerated sweep batch by the dismissed ids', () => {
    const alerts = [
      note({ id: 'notif-overdue-c1' }),
      note({ id: 'notif-unpaid-i1' }),
      note({ id: 'notif-unpaid-i2' }),
    ];
    expect(withoutDismissedAlerts(alerts, new Set(['notif-overdue-c1'])).map((a) => a.id)).toEqual([
      'notif-unpaid-i1',
      'notif-unpaid-i2',
    ]);
  });

  it('drops entries when the case or invoice is resolved', () => {
    const dismissed = new Set([
      'notif-overdue-c1',
      'notif-overdue-c2',
      'notif-unpaid-i1',
      'notif-unpaid-i2',
      'notif-escalation-i1-7',
    ]);
    const changed = pruneResolvedDismissals(dismissed, {
      liveCaseIds: new Set(['c1']),
      chaseableInvoiceIds: new Set(['i2']),
    });
    expect(changed).toBe(true);
    expect([...dismissed].sort()).toEqual(['notif-overdue-c1', 'notif-unpaid-i2']);
  });

  it('returns unchanged when nothing is resolved', () => {
    const dismissed = new Set(['notif-overdue-c1']);
    const changed = pruneResolvedDismissals(dismissed, {
      liveCaseIds: new Set(['c1']),
      chaseableInvoiceIds: new Set(),
    });
    expect(changed).toBe(false);
    expect(dismissed.size).toBe(1);
  });
});
