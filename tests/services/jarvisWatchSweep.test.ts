/**
 * The inbox side of a watch rule.
 *
 * `AppContext`'s sweep is an effect, so the part worth testing — which alerts a
 * sweep raises — lives in `watchRuleNotifications`. What matters is that a
 * tripped rule speaks exactly once a day (the id is rule + day, so a re-render
 * or a second sweep is a no-op), an untripped rule stays quiet, and the rules
 * themselves persist in the app's settings repo rather than a browser store.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

/* Hoisted so the mock factory can see it — a plain top-level const is not
   initialized yet when vi.mock runs. */
const { settings, settingsRepo } = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  return {
    settings: store,
    settingsRepo: {
      get: (namespace: string, key: string) => store.get(`${namespace}.${key}`),
      set: (namespace: string, key: string, value: unknown) => {
        store.set(`${namespace}.${key}`, value);
      },
    },
  };
});

vi.mock('../../src/db/repos', () => ({ settingsRepo }));

import { addWatchRule, loadWatchRules, watchRuleNotifications, __resetWatchForTests } from '../../src/services/jarvisWatch';
import { prependUniqueNotifications } from '../../src/services/notificationDomain';

const TODAY = '2026-12-01';
const TOMORROW = '2026-12-02';
const lab = { id: 'lab-1', name: 'Mir Dental' };

const invoice = (id: string, final: number, paid: number) => ({
  id,
  invoice_number: id,
  case_id: `case-${id}`,
  case_number: 'DS-0001',
  lab_id: lab.id,
  lab_name: lab.name,
  case_type_name: 'Crown',
  doctor_name: 'Dr Ahmed',
  amount: final,
  discount: 0,
  final_amount: final,
  amount_paid: paid,
  payment_status: paid >= final ? 'paid' : 'unpaid',
  due_date: '2026-11-28',
  issue_date: '2026-11-05',
  created_at: '2026-11-05T09:00:00.000Z',
  payments: [],
}) as never;

const facts = { labs: [lab], invoices: [invoice('INV-1', 90000, 20000)], cases: [] };

beforeEach(() => {
  settings.clear();
  __resetWatchForTests();
});

describe('watch sweep', () => {
  it('raises exactly one notification per tripped rule per day', () => {
    const tripped = addWatchRule({ clinic: 'Mir Dental', metric: 'balance', direction: 'above', threshold: 50000 });
    addWatchRule({ clinic: 'Mir Dental', metric: 'balance', direction: 'above', threshold: 1000000 });

    const first = watchRuleNotifications(loadWatchRules(), facts, TODAY);
    expect(first).toHaveLength(1);
    expect(first[0].id).toBe(`notif-jarvis-watch-${tripped.id}-${TODAY}`);
    expect(first[0].message).toContain('now PKR 70,000');

    // A second sweep the same day is a no-op: same id, prepend dedupes.
    const once = prependUniqueNotifications([], first);
    const again = prependUniqueNotifications(once, watchRuleNotifications(loadWatchRules(), facts, TODAY));
    expect(again).toHaveLength(1);
    expect(again[0].id).toBe(first[0].id);

    // The next day is a fresh alert, not silence.
    const nextDay = prependUniqueNotifications(once, watchRuleNotifications(loadWatchRules(), facts, TOMORROW));
    expect(nextDay).toHaveLength(2);
  });

  it('raises nothing while the rule is not tripped', () => {
    addWatchRule({ clinic: 'Mir Dental', metric: 'balance', direction: 'above', threshold: 1000000 });
    expect(watchRuleNotifications(loadWatchRules(), facts, TODAY)).toEqual([]);
  });

  it('raises nothing when a rule cannot be measured', () => {
    addWatchRule({ clinic: 'Mir Dental', metric: 'qc_pass_rate', direction: 'below', threshold: 90 });
    expect(watchRuleNotifications(loadWatchRules(), facts, TODAY)).toEqual([]);
  });

  it('persists rules in the app settings repo, not a browser store', () => {
    addWatchRule({ clinic: 'Mir Dental', metric: 'overdue_cases', direction: 'above', threshold: 5 });
    const stored = settings.get('jarvis.watch_rules');
    expect(Array.isArray(stored)).toBe(true);
    expect(stored as unknown[]).toHaveLength(1);
    expect(loadWatchRules()).toHaveLength(1);
  });
});
