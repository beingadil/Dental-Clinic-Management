import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Payout controls. A payout is the record of money handed to a partner, so it
 * may never exceed what was earned, a period may not be paid twice through
 * separate records, and a shortfall is topped up on the SAME record with both
 * amounts in the audit trail.
 */
const store = vi.hoisted(() => ({
  payouts: [] as any[],
  logs: [] as any[],
}));

vi.mock('../../src/db/repos', () => ({
  commissionPayoutsRepo: {
    all: () => store.payouts,
    byId: (id: string) => store.payouts.find((p) => p.id === id),
    byPersonPeriod: (personId: string, periodKey: string) =>
      store.payouts.find((p) => p.personId === personId && p.periodKey === periodKey),
    insert: (row: any) => {
      const stored = {
        ...row,
        id: `cp_${store.payouts.length + 1}`,
        createdAt: row.createdAt ?? '2026-10-10',
      };
      store.payouts.push(stored);
      return stored;
    },
    update: (id: string, patch: any) => {
      const i = store.payouts.findIndex((p) => p.id === id);
      if (i < 0) return undefined;
      store.payouts[i] = { ...store.payouts[i], ...patch };
      return store.payouts[i];
    },
    delete: (id: string) => {
      store.payouts = store.payouts.filter((p) => p.id !== id);
    },
  },
  auditRepo: {
    log: (event: any) => {
      store.logs.push(event);
      return event;
    },
  },
}));

import { recordPayout, topUpPayout, removePayout } from '../../src/services/commission';

const period = { key: '2026-10', label: 'Oct 2026', start: '2026-10-01', end: '2026-10-31' };

const input = (over: Record<string, unknown> = {}) => ({
  personId: 'per-1',
  personName: 'Imran',
  period,
  rate: 5,
  billed: 100000,
  collected: 40000,
  commission: 2000,
  amount: 2000,
  paidOn: '2026-11-02',
  actor: 'Mateen',
  ...over,
});

beforeEach(() => {
  store.payouts = [];
  store.logs = [];
});

describe('payout controls', () => {
  it('refuses a payout larger than the commission earned', () => {
    expect(() => recordPayout(input({ amount: 2001 }))).toThrow(/cannot exceed/i);
    expect(store.payouts).toHaveLength(0);
  });

  it('refuses a zero or negative payout', () => {
    expect(() => recordPayout(input({ amount: 0 }))).toThrow(/greater than zero/i);
    expect(() => recordPayout(input({ amount: -5 }))).toThrow(/greater than zero/i);
  });

  it('refuses a second record for the same partner-period', () => {
    recordPayout(input({ amount: 1500 }));
    expect(() => recordPayout(input({ amount: 500 }))).toThrow(/already has a payout/i);
    expect(store.payouts).toHaveLength(1);
  });

  it('tops up the shortfall on the same record and audits both amounts', () => {
    const first = recordPayout(input({ amount: 1500 }));
    const updated = topUpPayout({
      payout: first,
      additional: 500,
      paidOn: '2026-11-10',
      actor: 'Mateen',
      earned: 2000,
    });
    expect(updated.amount).toBe(2000);
    expect(store.payouts).toHaveLength(1);
    expect(store.logs.at(-1)).toMatchObject({
      action: 'commission.payout.topped_up',
      old_state: { amount: 1500 },
      new_state: { amount: 2000, additional: 500 },
    });
  });

  it('refuses a top-up past the commission earned', () => {
    const first = recordPayout(input({ amount: 1500 }));
    expect(() =>
      topUpPayout({ payout: first, additional: 501, paidOn: '2026-11-10', earned: 2000 }),
    ).toThrow(/cannot exceed/i);
    expect(store.payouts[0].amount).toBe(1500);
  });

  it('audits a reopen with the original amount', () => {
    const first = recordPayout(input({ amount: 2000 }));
    removePayout({ id: first.id, actor: 'Mateen', reason: 'wrong_partner' });
    expect(store.payouts).toHaveLength(0);
    expect(store.logs.at(-1)).toMatchObject({
      action: 'commission.payout.removed',
      old_state: { amount: 2000 },
      reason: 'wrong_partner',
    });
  });
});
