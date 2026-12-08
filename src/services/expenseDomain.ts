import { expensesRepo, expenseCategoriesRepo, auditRepo, type Expense } from '../db/repos';
import { paymentFactor } from './commission';

/**
 * The expense register.
 *
 * Expenses are the money-out side of the books. Three shapes share one
 * register:
 *
 *  - lab-wide costs (rent, salaries, materials) - they reduce profit but
 *    never touch a clinic's balance;
 *  - clinic-tagged costs (courier for one clinic, extra material) - the
 *    General Ledger posts them against that clinic;
 *  - commission payouts - written automatically when a partner is paid, and
 *    linked 1:1 so the same money cannot be expensed twice.
 *
 * Every write is audited with the before/after values. The register is stored
 * in SQLite (migration 036), not in React state, so it survives a reload and a
 * backup without the collection sync being able to wipe it.
 */

export type { Expense };

export interface ExpenseCategory {
  id: string;
  name: string;
  isSystem: boolean;
  createdAt: string;
}

export interface ExpenseInput {
  id?: string;
  date: string;
  categoryId?: string | null;
  categoryName?: string | null;
  description: string;
  amount: number;
  paymentMethod?: string | null;
  clinicId?: string | null;
  clinicName?: string | null;
  notes?: string | null;
  receiptName?: string | null;
  receiptUrl?: string | null;
  recurring?: 'none' | 'monthly';
  commissionPayoutId?: string | null;
}

export const EXPENSE_METHODS = ['cash', 'bank', 'cheque', 'card', 'other'] as const;

/** Recipient size cap for a receipt kept inside the database (data URL). */
export const MAX_RECEIPT_BYTES = 1_500_000;

const dayOf = (value?: string | null): string => String(value || '').slice(0, 10);
const monthOf = (day: string): string => day.slice(0, 7);

const validate = (input: ExpenseInput): string | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || '')) return 'Choose the date the expense was paid.';
  if (!input.description || !input.description.trim()) return 'Describe the expense.';
  if (!Number.isFinite(input.amount) || input.amount <= 0) return 'The amount must be greater than zero.';
  if ((input.receiptUrl || '').length > MAX_RECEIPT_BYTES * 1.4) return 'The receipt file is too large (max 1.5 MB).';
  return null;
};

const snapshot = (e: Expense) => ({
  date: e.date,
  category: e.categoryName ?? null,
  description: e.description,
  amount: e.amount,
  clinic_id: e.clinicId ?? null,
  payment_method: e.paymentMethod ?? null,
  recurring: e.recurring,
});

const audit = (actor: string, action: string, id: string, ref: string, oldState?: unknown, newState?: unknown) => {
  try {
    auditRepo.log({
      actor,
      action,
      entity_type: 'expense',
      entity_id: id,
      entity_ref: ref,
      old_state: oldState,
      new_state: newState,
    });
  } catch {
    /* the write already happened; the trail must not undo it */
  }
};

export const loadExpenses = (): Expense[] => {
  try {
    return expensesRepo.all();
  } catch {
    return [];
  }
};

export const loadExpenseCategories = (): ExpenseCategory[] => {
  try {
    return expenseCategoriesRepo.all();
  } catch {
    return [];
  }
};

/** Insert or update one expense. Returns the stored row or throws a readable error. */
export const saveExpense = (input: ExpenseInput, actor = 'System'): Expense => {
  const problem = validate(input);
  if (problem) throw new Error(problem);
  const categoryName =
    input.categoryName ??
    (input.categoryId ? expenseCategoriesRepo.byId(input.categoryId)?.name ?? null : null);

  if (input.id) {
    const before = expensesRepo.byId(input.id);
    if (!before) throw new Error('That expense no longer exists.');
    const after = expensesRepo.update(input.id, {
      date: input.date,
      categoryId: input.categoryId ?? null,
      categoryName,
      description: input.description.trim(),
      amount: Math.round(input.amount * 100) / 100,
      paymentMethod: input.paymentMethod ?? null,
      clinicId: input.clinicId ?? null,
      clinicName: input.clinicName ?? null,
      notes: input.notes?.trim() || null,
      receiptName: input.receiptName ?? null,
      receiptUrl: input.receiptUrl ?? null,
      recurring: input.recurring ?? before.recurring,
    });
    if (!after) throw new Error('The expense could not be updated.');
    /* A monthly series stays linked: editing the origin carries the change to
       the months it generated from this month on. Past months are history and
       are never rewritten. */
    if (before.recurring === 'monthly' && !before.recurringFromId) {
      const currentMonth = new Date().toISOString().slice(0, 7);
      for (const child of expensesRepo.all().filter((e) => e.recurringFromId === before.id && e.date.slice(0, 7) >= currentMonth)) {
        expensesRepo.update(child.id, {
          description: after.description,
          categoryId: after.categoryId,
          categoryName: after.categoryName,
          amount: after.amount,
          paymentMethod: after.paymentMethod,
          clinicId: after.clinicId,
          clinicName: after.clinicName,
          notes: after.notes,
        });
      }
    }
    audit(actor, 'expense.updated', after.id, after.description, snapshot(before), snapshot(after));
    return after;
  }

  const created = expensesRepo.insert({
    date: input.date,
    categoryId: input.categoryId ?? null,
    categoryName,
    description: input.description.trim(),
    amount: Math.round(input.amount * 100) / 100,
    paymentMethod: input.paymentMethod ?? null,
    clinicId: input.clinicId ?? null,
    clinicName: input.clinicName ?? null,
    notes: input.notes?.trim() || null,
    receiptName: input.receiptName ?? null,
    receiptUrl: input.receiptUrl ?? null,
    recurring: input.recurring ?? 'none',
    commissionPayoutId: input.commissionPayoutId ?? null,
    createdBy: actor,
  });
  audit(actor, 'expense.recorded', created.id, created.description, undefined, snapshot(created));
  return created;
};

export const deleteExpense = (id: string, actor = 'System'): boolean => {
  const before = expensesRepo.byId(id);
  if (!before) return false;
  if (before.commissionPayoutId) {
    throw new Error('This expense came from a commission payout: reopen the payout instead.');
  }
  expensesRepo.delete(id);
  /* Deleting a series stops it going forward: its generated months from this
     one on are removed with it. Past months stay - they were real costs. */
  if (before.recurring === 'monthly' && !before.recurringFromId) {
    const currentMonth = new Date().toISOString().slice(0, 7);
    for (const child of expensesRepo.all().filter((e) => e.recurringFromId === before.id && e.date.slice(0, 7) >= currentMonth)) {
      expensesRepo.delete(child.id);
    }
  }
  audit(actor, 'expense.deleted', id, before.description, snapshot(before), undefined);
  return true;
};

/**
 * One expense per commission payout.
 *
 * Called from the payout write itself, so a payout made from any surface
 * carries its expense. Failure-tolerant on purpose: an old database without
 * the expense table must still be able to record what it paid.
 */
export const recordCommissionExpense = (input: {
  payoutId: string;
  amount: number;
  date: string;
  partnerName: string;
  periodLabel: string;
  actor?: string;
}): Expense | null => {
  try {
    const existing = expensesRepo.byCommissionPayout(input.payoutId);
    if (existing) {
      if (existing.amount === input.amount) return existing;
      const updated = expensesRepo.update(existing.id, { amount: input.amount });
      audit(input.actor ?? 'System', 'expense.updated', existing.id, existing.description,
        { amount: existing.amount }, { amount: input.amount });
      return updated ?? null;
    }
    const category = expenseCategoriesRepo.byName('Commission');
    const created = expensesRepo.insert({
      date: input.date,
      categoryId: category?.id ?? null,
      categoryName: category?.name ?? 'Commission',
      description: `Commission payout · ${input.partnerName} · ${input.periodLabel}`,
      amount: input.amount,
      paymentMethod: 'cash',
      commissionPayoutId: input.payoutId,
      createdBy: input.actor ?? 'System',
    });
    audit(input.actor ?? 'System', 'expense.recorded', created.id, created.description, undefined, snapshot(created));
    return created;
  } catch {
    return null;
  }
};

/** Remove the expense that belongs to a reopened payout. */
export const removeCommissionExpense = (payoutId: string, actor = 'System'): void => {
  try {
    const existing = expensesRepo.byCommissionPayout(payoutId);
    if (!existing) return;
    expensesRepo.delete(existing.id);
    audit(actor, 'expense.deleted', existing.id, existing.description, snapshot(existing), undefined);
  } catch {
    /* see recordCommissionExpense */
  }
};

export interface ExpenseMonthSummary {
  month: string;
  byCategory: { category: string; amount: number }[];
  total: number;
}

/** Expenses grouped by calendar month, newest first, with category subtotals. */
export const expenseSummaryByMonth = (expenses: Expense[]): ExpenseMonthSummary[] => {
  const months = new Map<string, Map<string, number>>();
  for (const e of expenses) {
    const day = dayOf(e.date);
    if (!day) continue;
    const month = monthOf(day);
    if (!months.has(month)) months.set(month, new Map());
    const bucket = months.get(month)!;
    const category = e.categoryName || 'Uncategorised';
    bucket.set(category, (bucket.get(category) || 0) + e.amount);
  }
  return [...months.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, bucket]) => ({
      month,
      byCategory: [...bucket.entries()]
        .map(([category, amount]) => ({ category, amount }))
        .sort((a, b) => b.amount - a.amount),
      total: [...bucket.values()].reduce((sum, amount) => sum + amount, 0),
    }));
};

/**
 * Cash the lab received per month, on the same basis as the commission
 * statement: invoice receipts and advance deposits, minus refunds, with
 * advance applications excluded (the deposit was already counted).
 */
export const collectedByMonth = (input: {
  payments: { amount: number; payment_date: string; payment_type?: string }[];
  advances?: { amount: number; payment_date?: string; created_at?: string }[];
  refunds?: { type: string; amount: number; date?: string; created_at?: string }[];
}): Map<string, number> => {
  const out = new Map<string, number>();
  const add = (day: string, amount: number) => {
    if (!day) return;
    const month = monthOf(dayOf(day));
    out.set(month, (out.get(month) || 0) + amount);
  };
  for (const p of input.payments) add(p.payment_date, p.amount * paymentFactor(p.payment_type));
  for (const a of input.advances || []) add(a.payment_date || a.created_at || '', a.amount);
  for (const r of input.refunds || []) {
    if (r.type === 'refund') add(r.date || r.created_at || '', -r.amount);
  }
  return out;
};

export interface ExpenseProfitRow {
  month: string;
  collected: number;
  expenses: number;
  profit: number;
}

/** Collected − expenses per month. A month appears when either side has money. */
export const profitByMonth = (
  expenses: Expense[],
  collected: Map<string, number>,
): ExpenseProfitRow[] => {
  const spent = new Map<string, number>();
  for (const e of expenses) {
    const month = monthOf(dayOf(e.date));
    if (!month) continue;
    spent.set(month, (spent.get(month) || 0) + e.amount);
  }
  const months = new Set([...collected.keys(), ...spent.keys()]);
  return [...months]
    .sort((a, b) => b.localeCompare(a))
    .map((month) => {
      const received = collected.get(month) || 0;
      const out = spent.get(month) || 0;
      return { month, collected: received, expenses: out, profit: received - out };
    });
};

/**
 * Create the due monthly repeats.
 *
 * Idempotent by construction: a repeat is only created for a month that has no
 * row yet, and every generated row points back at its origin
 * (`recurringFromId`), so running this on every visit can never duplicate one.
 * Only months up to today are materialised - a future rent row is not a fact.
 */
export const materializeRecurring = (expenses: Expense[], today = new Date()): Expense[] => {
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const origins = expenses.filter((e) => e.recurring === 'monthly' && !e.recurringFromId);
  const created: Expense[] = [];
  for (const origin of origins) {
    const startDay = dayOf(origin.date);
    if (!startDay) continue;
    const [sy, sm] = startDay.split('-').map(Number);
    if (!sy || !sm) continue;
    const existingMonths = new Set(
      expenses
        .filter((e) => e.recurringFromId === origin.id || e.id === origin.id)
        .map((e) => monthOf(dayOf(e.date))),
    );
    // Walk forward month by month from the origin, stopping at today.
    let y = sy;
    let m = sm;
    for (let guard = 0; guard < 120; guard++) {
      m += 1;
      if (m > 12) { m = 1; y += 1; }
      const key = `${y}-${String(m).padStart(2, '0')}`;
      if (key > monthOf(todayKey)) break;
      if (existingMonths.has(key)) continue;
      const lastDay = new Date(y, m, 0).getDate();
      const day = Math.min(Number(startDay.slice(8, 10)) || 1, lastDay);
      const date = `${key}-${String(day).padStart(2, '0')}`;
      if (date > todayKey) continue;
      try {
        const row = expensesRepo.insert({
          date,
          categoryId: origin.categoryId,
          categoryName: origin.categoryName,
          description: origin.description,
          amount: origin.amount,
          paymentMethod: origin.paymentMethod,
          clinicId: origin.clinicId,
          clinicName: origin.clinicName,
          notes: origin.notes,
          recurring: 'none',
          recurringFromId: origin.id,
          createdBy: origin.createdBy || 'System',
        });
        created.push(row);
      } catch {
        // A failing repeat must not stop the register from opening.
      }
      existingMonths.add(key);
    }
  }
  return created;
};
