import { describe, it, expect } from 'vitest';
import { assertJournalBalanced, isJournalBalanced } from '../../src/services/financeDomain';
import type { JournalLine } from '../../src/types';

/**
 * ML-16. `assertJournalBalanced` promised enforcement and returned a boolean
 * that every journal builder ignored: a future unbalanced builder would have
 * shipped silently. The enforced form must throw; the inspector UI keeps the
 * boolean predicate under its own name.
 */

const line = (debit: number, credit: number): JournalLine => ({
  id: `l-${debit}-${credit}`,
  account_code: '1100',
  account_name: 'Accounts Receivable',
  account_type: 'asset',
  debit,
  credit,
});

describe('assertJournalBalanced enforces the double-entry invariant', () => {
  it('throws when debits and credits differ', () => {
    expect(() => assertJournalBalanced([line(5000, 0), line(0, 4760)])).toThrow(/unbalanced/i);
  });

  it('throws on a non-finite side instead of treating it as balanced', () => {
    expect(() => assertJournalBalanced([line(NaN, 0), line(0, NaN)])).toThrow(/unbalanced/i);
  });

  it('accepts a balanced set', () => {
    expect(() => assertJournalBalanced([line(5000, 0), line(0, 5000)])).not.toThrow();
  });

  it('keeps a boolean predicate for the journal inspector', () => {
    expect(isJournalBalanced([line(5000, 0), line(0, 4760)])).toBe(false);
    expect(isJournalBalanced([line(5000, 0), line(0, 5000)])).toBe(true);
  });
});
