import { describe, it, expect } from 'vitest';
import {
  buildOverdueAlerts,
  cadenceOffsets,
  normalizeCadence,
  pruneResolvedAlerts,
} from '../../src/services/notificationDomain';
import type { AppNotification, DentalCase } from '../../src/types';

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

  it('keeps only the newest escalation bucket per invoice (08-016)', () => {
    // Every escalation interval mints a new id (`…-esc-7`, `…-esc-14`, …) and
    // the older bucket stayed unread forever, so the unread set grew with time
    // on every unpaid invoice. A newer bucket supersedes the older one.
    const prev = [
      note({ id: 'notif-escalation-i1-5', invoice_id: 'i1', type: 'escalation' }),
      note({ id: 'notif-escalation-i1-4', invoice_id: 'i1', type: 'escalation' }),
      note({ id: 'notif-escalation-i1-3', invoice_id: 'i1', type: 'escalation' }),
      note({ id: 'notif-escalation-i2-4', invoice_id: 'i2', type: 'escalation' }),
    ];

    const next = pruneResolvedAlerts(prev, {
      ...noContext,
      chaseableInvoiceIds: new Set(['i1', 'i2']),
    });

    expect(next.map((n) => n.id)).toEqual(['notif-escalation-i1-5', 'notif-escalation-i2-4']);
  });

  it('bounds the table even when unread machine alerts exceed the cap (08-016)', () => {
    const machine = Array.from({ length: 10 }, (_, i) =>
      note({ id: `notif-unpaid-i${i}`, invoice_id: `i${i}` }),
    );
    const human = Array.from({ length: 2 }, (_, i) => note({ id: `manual-${i}` }));

    const next = pruneResolvedAlerts([...machine, ...human], {
      ...noContext,
      chaseableInvoiceIds: new Set(machine.map((n) => n.invoice_id!)),
      max: 5,
    });

    // Never more than the cap, but a person's unread message is never the row
    // that gets dropped: the newest machine alerts fill the budget around it.
    expect(next).toHaveLength(5);
    expect(next.filter((n) => n.id.startsWith('manual-'))).toHaveLength(2);
    expect(next.filter((n) => n.id.startsWith('notif-unpaid-')).map((n) => n.id)).toEqual([
      'notif-unpaid-i0',
      'notif-unpaid-i1',
      'notif-unpaid-i2',
    ]);
  });
});

describe('overdue sweep cadence (08-008)', () => {
  const mkCase = (over: Partial<DentalCase> = {}): DentalCase =>
    ({
      id: 'c1',
      case_number: 'DS-1',
      patient_name: 'Patient',
      doctor_name: 'Doctor',
      lab_id: 'l1',
      delivery_date: '2026-12-20',
      status: 'in_progress',
      ...over,
    }) as DentalCase;

  it('does not warn "overdue" before the due date, even with a 1-day-before cadence', () => {
    const alerts = buildOverdueAlerts(
      [mkCase()],
      '2026-12-19',
      () => 'notif-overdue-c1',
      ['1_day_before', 'on_due_date'],
    );
    expect(alerts).toEqual([]);
  });

  it('still warns on the due date and after it', () => {
    const cadence = ['1_day_before', 'on_due_date'];
    expect(buildOverdueAlerts([mkCase()], '2026-12-20', () => 'n', cadence)).toHaveLength(1);
    expect(buildOverdueAlerts([mkCase()], '2026-12-25', () => 'n', cadence)).toHaveLength(1);
  });
});

describe('cadence normalization (08-009)', () => {
  it('maps spoken variants onto the ids the sweep understands and drops junk', () => {
    expect(cadenceOffsets(['3 days after', '1_day_before', 'on_due_date'])).toEqual([-1, 0, 3]);
    expect(
      normalizeCadence(['3 days after', '1_day_before', 'on_due_date', 'every blue moon']),
    ).toEqual(['3_days_after', '1_day_before', 'on_due_date']);
    expect(normalizeCadence(['every blue moon'])).toEqual([]);
  });
});
