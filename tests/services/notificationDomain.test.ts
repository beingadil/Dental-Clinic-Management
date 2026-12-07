import { describe, it, expect } from 'vitest';
import { pruneResolvedAlerts } from '../../src/services/notificationDomain';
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

const noContext = { liveCaseIds: new Set<string>(), chaseableInvoiceIds: new Set<string>() };

describe('pruneResolvedAlerts', () => {
  it("drops a paid invoice's reminders and keeps the ones still owed", () => {
    const prev = [
      note({ id: 'notif-unpaid-i1', invoice_id: 'i1' }),
      note({ id: 'notif-unpaid-i2', invoice_id: 'i2' }),
      note({ id: 'notif-escalation-i1-3', invoice_id: 'i1' }),
    ];

    const next = pruneResolvedAlerts(prev, { ...noContext, chaseableInvoiceIds: new Set(['i2']) });

    expect(next.map((n) => n.id)).toEqual(['notif-unpaid-i2']);
  });

  it("drops a delivered case's overdue alert", () => {
    const prev = [
      note({ id: 'notif-overdue-c1', case_id: 'c1' }),
      note({ id: 'notif-overdue-c2', case_id: 'c2' }),
    ];

    const next = pruneResolvedAlerts(prev, { ...noContext, liveCaseIds: new Set(['c2']) });

    expect(next.map((n) => n.id)).toEqual(['notif-overdue-c2']);
  });

  it('never touches alerts a person created', () => {
    const prev = [
      note({ id: 'notif-custom-1' }),
      note({ id: 'manual-abc', type: 'status_change' }),
    ];

    expect(pruneResolvedAlerts(prev, noContext)).toBe(prev);
  });

  it('returns the same array when nothing changed, so no pointless sync runs', () => {
    const prev = [note({ id: 'notif-unpaid-i1', invoice_id: 'i1' })];

    expect(
      pruneResolvedAlerts(prev, { ...noContext, chaseableInvoiceIds: new Set(['i1']) }),
    ).toBe(prev);
  });

  it('caps read history but keeps every unread row', () => {
    const unread = Array.from({ length: 3 }, (_, i) => note({ id: `u${i}` }));
    const read = Array.from({ length: 10 }, (_, i) => note({ id: `r${i}`, is_read: true }));

    const next = pruneResolvedAlerts([...unread, ...read], { ...noContext, max: 5 });

    expect(next).toHaveLength(5);
    expect(next.filter((n) => !n.is_read)).toHaveLength(3);
    // The newest read rows fill the rest; the list is newest-first.
    expect(next.filter((n) => n.is_read).map((n) => n.id)).toEqual(['r0', 'r1']);
  });
});
