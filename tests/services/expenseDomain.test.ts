import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The expense register is money out: its rules are tested as arithmetic and
 * idempotency, not through the screen. The recurring materialisation in
 * particular must be safe to run on every visit.
 */
const store = vi.hoisted(() => ({
  expenses: [] as any[],
  categories: [
    { id: 'expcat-rent', name: 'Rent', isSystem: true, createdAt: '2026-01-01' },
    { id: 'expcat-commission', name: 'Commission', isSystem: true, createdAt: '2026-01-01' },
  ] as any[],
  logs: [] as any[],
  seq: 0,
}));

vi.mock('../../src/db/repos', () => {
  const expensesRepo = {
    all: () => [...store.expenses].sort((a, b) => b.date.localeCompare(a.date)),
    byId: (id: string) => store.expenses.find((e) => e.id === id),
    byCommissionPayout: (id: string) => store.expenses.find((e) => e.commissionPayoutId === id),
    insert: (e: any) => {
      const row = { ...e, id: `exp-${++store.seq}`, createdAt: '2026-10-01', updatedAt: null };
      store.expenses.push(row);
      return row;
    },
    update: (id: string, patch: any) => {
      const i = store.expenses.findIndex((e) => e.id === id);
      if (i < 0) return undefined;
      store.expenses[i] = { ...store.expenses[i], ...patch };
      return store.expenses[i];
    },
    delete: (id: string) => {
      store.expenses = store.expenses.filter((e) => e.id !== id);
    },
  };
  const expenseCategoriesRepo = {
    all: () => store.categories,
    byId: (id: string) => store.categories.find((c) => c.id === id),
    byName: (name: string) => store.categories.find((c) => c.name.toLowerCase() === name.toLowerCase()),
    insert: () => 'expcat-new',
    rename: () => undefined,
    delete: () => undefined,
  };
  return {
    expensesRepo,
    expenseCategoriesRepo,
    auditRepo: { log: (e: any) => { store.logs.push(e); return e; } },
    commissionPayoutsRepo: { all: () => [], byId: () => undefined, byPersonPeriod: () => undefined, insert: () => undefined, update: () => undefined, delete: () => undefined },
  };
});

import {
  saveExpense,
  deleteExpense,
  recordCommissionExpense,
  removeCommissionExpense,
  expenseSummaryByMonth,
  collectedByMonth,
  profitByMonth,
  materializeRecurring,
  groupPaymentVouchers,
} from '../../src/services/expenseDomain';

beforeEach(() => {
  store.expenses = [];
  store.logs = [];
  store.seq = 0;
});

const expense = (over: Record<string, unknown> = {}) => ({
  date: '2026-10-05',
  categoryId: 'expcat-rent',
  description: 'October rent',
  amount: 50000,
  ...over,
});

describe('expense register', () => {
  it('rejects a missing date, description or amount', () => {
    expect(() => saveExpense(expense({ date: '' }) as any)).toThrow(/date/i);
    expect(() => saveExpense(expense({ description: '  ' }) as any)).toThrow(/describe/i);
    expect(() => saveExpense(expense({ amount: 0 }) as any)).toThrow(/greater than zero/i);
    expect(store.expenses).toHaveLength(0);
  });

  it('records and audits an expense, resolving the category name', () => {
    const row = saveExpense(expense(), 'Mateen');
    expect(row.categoryName).toBe('Rent');
    expect(row.amount).toBe(50000);
    expect(store.logs.at(-1)).toMatchObject({
      action: 'expense.recorded',
      actor: 'Mateen',
      new_state: { amount: 50000, category: 'Rent' },
    });
  });

  it('audits an edit with the before and after values', () => {
    const row = saveExpense(expense(), 'Mateen');
    saveExpense({ ...expense({ amount: 55000 }), id: row.id } as any, 'Mateen');
    expect(store.logs.at(-1)).toMatchObject({
      action: 'expense.updated',
      old_state: { amount: 50000 },
      new_state: { amount: 55000 },
    });
  });

  it('deletes a plain expense but refuses one that came from a payout', () => {
    const plain = saveExpense(expense(), 'Mateen');
    const linked = recordCommissionExpense({
      payoutId: 'cp-1', amount: 2000, date: '2026-10-31', partnerName: 'Imran', periodLabel: 'Oct 2026',
    })!;
    expect(() => deleteExpense(linked.id, 'Mateen')).toThrow(/commission payout/i);
    expect(deleteExpense(plain.id, 'Mateen')).toBe(true);
    expect(store.expenses.map((e) => e.id)).toContain(linked.id);
  });

  it('keeps who was paid and carries it onto monthly repeats', () => {
    const origin = saveExpense(
      expense({ date: '2026-08-15', recurring: 'monthly', paidTo: '  Zirconia Traders  ' }),
      'T',
    );
    expect(origin.paidTo).toBe('Zirconia Traders');
    materializeRecurring(store.expenses, new Date(2026, 9, 20));
    const repeats = store.expenses.filter((e: any) => e.recurringFromId === origin.id);
    expect(repeats.length).toBeGreaterThan(0);
    expect(repeats.every((e: any) => e.paidTo === 'Zirconia Traders')).toBe(true);
  });

  it('names the partner as the payee of a commission expense', () => {
    const row = recordCommissionExpense({
      payoutId: 'cp-2', amount: 500, date: '2026-10-31', partnerName: 'Imran', periodLabel: 'Oct 2026',
    })!;
    expect(row.paidTo).toBe('Imran');
  });

  it('writes one commission expense per payout and updates it on a top-up', () => {
    const first = recordCommissionExpense({
      payoutId: 'cp-9', amount: 1000, date: '2026-10-31', partnerName: 'Imran', periodLabel: 'Oct 2026',
    })!;
    const second = recordCommissionExpense({
      payoutId: 'cp-9', amount: 1500, date: '2026-11-02', partnerName: 'Imran', periodLabel: 'Oct 2026',
    })!;
    expect(store.expenses).toHaveLength(1);
    expect(first.id).toBe(second.id);
    expect(second.amount).toBe(1500);
    removeCommissionExpense('cp-9', 'Mateen');
    expect(store.expenses).toHaveLength(0);
  });
});

describe('expense reporting', () => {
  it('groups by month with category subtotals', () => {
    saveExpense(expense({ date: '2026-10-05', amount: 100 }), 'T');
    saveExpense(expense({ date: '2026-10-20', amount: 200 }), 'T');
    saveExpense(expense({ date: '2026-09-02', amount: 50 }), 'T');
    const months = expenseSummaryByMonth(store.expenses);
    expect(months.map((m) => m.month)).toEqual(['2026-10', '2026-09']);
    expect(months[0].total).toBe(300);
    expect(months[0].byCategory).toEqual([{ category: 'Rent', amount: 300 }]);
  });

  it('counts advance deposits and refunds in collected, ignoring allocations', () => {
    const collected = collectedByMonth({
      payments: [
        { amount: 1000, payment_date: '2026-10-03', payment_type: 'invoice_payment' },
        { amount: 700, payment_date: '2026-10-04', payment_type: 'advance_allocation' },
      ],
      advances: [{ amount: 500, payment_date: '2026-10-05' }],
      refunds: [{ type: 'refund', amount: 200, date: '2026-10-06' }],
    });
    expect(collected.get('2026-10')).toBe(1300); // 1000 + 500 - 200
  });

  it('computes profit as collected minus expenses per month', () => {
    saveExpense(expense({ date: '2026-10-05', amount: 300 }), 'T');
    const collected = new Map([['2026-10', 1000]]);
    expect(profitByMonth(store.expenses, collected)).toEqual([
      { month: '2026-10', collected: 1000, expenses: 300, profit: 700 },
    ]);
  });

  it('groups a multi-invoice voucher into ONE cash-book line', () => {
    const rows = groupPaymentVouchers([
      { id: 'p1', amount: 4000, payment_number: 'PV-0007', payment_date: '2026-10-03', payment_method: 'bank', invoice_number: 'INV-0001', lab_id: 'lab-1', lab_name: 'Bright Smiles' },
      { id: 'p2', amount: 6000, payment_number: 'PV-0007', payment_date: '2026-10-03', payment_method: 'bank', invoice_number: 'INV-0002', lab_id: 'lab-1', lab_name: 'Bright Smiles' },
      /* A 0/0 memo is not cash and never gets a line. */
      { id: 'p3', amount: 0, payment_number: 'PV-0008', payment_date: '2026-10-03', payment_method: 'advance', payment_type: 'advance_allocation', lab_id: 'lab-1' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].voucher).toBe('PV-0007');
    expect(rows[0].inAmt).toBe(10000);
    expect(rows[0].narration).toContain('2 invoices');
    expect(rows[0].narration).toContain('INV-0001');
  });

  it('does not merge different vouchers or different clinics', () => {
    const rows = groupPaymentVouchers([
      { id: 'p1', amount: 100, payment_number: 'PV-1', payment_date: '2026-10-03', payment_method: 'cash', lab_id: 'lab-1' },
      { id: 'p2', amount: 200, payment_number: 'PV-2', payment_date: '2026-10-03', payment_method: 'cash', lab_id: 'lab-1' },
      { id: 'p3', amount: 300, payment_number: 'PV-1', payment_date: '2026-10-03', payment_method: 'cash', lab_id: 'lab-2' },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows.reduce((s, r) => s + r.inAmt, 0)).toBe(600);
  });

  it('materialises each monthly repeat exactly once', () => {
    const origin = saveExpense(expense({ date: '2026-08-15', recurring: 'monthly' }), 'T');
    const today = new Date(2026, 9, 20); // 20 Oct 2026
    const firstRun = materializeRecurring(store.expenses, today);
    expect(firstRun.map((e) => e.date)).toEqual(['2026-09-15', '2026-10-15']);
    const secondRun = materializeRecurring(store.expenses, today);
    expect(secondRun).toHaveLength(0);
    expect(store.expenses.filter((e) => e.recurringFromId === origin.id)).toHaveLength(2);
  });
});
