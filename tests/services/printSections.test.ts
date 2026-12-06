import { describe, it, expect } from 'vitest';
import {
  ACCOUNT_BALANCE_ROWS,
  ACCOUNT_DETAIL_ROWS,
  accountDetailOf,
  applyAccountDetail,
  isAccountBalanceRow,
} from '../../src/services/printSections';

describe('account summary detail levels', () => {
  it('round-trips every level through the row list', () => {
    for (const level of ['simple', 'standard', 'detailed'] as const) {
      const sections = applyAccountDetail(['brand', 'closingBalance', 'footer'], level);
      expect(accountDetailOf(sections)).toBe(level);
    }
  });

  it('keeps the rest of the list and puts the rows where the old ones were', () => {
    expect(
      applyAccountDetail(['brand', 'openingBalance', 'closingBalance', 'footer'], 'simple'),
    ).toEqual(['brand', 'invoiceAmount', 'cashPaid', 'closingBalance', 'footer']);
  });

  it('removes every account row for null', () => {
    expect(applyAccountDetail(['brand', ...ACCOUNT_DETAIL_ROWS.detailed, 'footer'], null)).toEqual([
      'brand',
      'footer',
    ]);
  });

  it('reports null when no account row is on', () => {
    expect(accountDetailOf(['brand', 'footer'])).toBeNull();
  });

  it('keeps the cheaper levels inside the detailed one', () => {
    for (const level of ['simple', 'standard'] as const) {
      expect(ACCOUNT_DETAIL_ROWS[level].every((id) => ACCOUNT_DETAIL_ROWS.detailed.includes(id))).toBe(
        true,
      );
    }
  });

  it('names only real account rows', () => {
    for (const id of ACCOUNT_BALANCE_ROWS) expect(isAccountBalanceRow(id)).toBe(true);
    expect(isAccountBalanceRow('creditNotes')).toBe(false);
    expect(isAccountBalanceRow('debitNotes')).toBe(false);
    expect(isAccountBalanceRow('balanceSummary')).toBe(false);
  });
});
