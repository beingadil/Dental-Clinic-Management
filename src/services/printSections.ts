/**
 * The account summary is printed as a small set of tickable rows, not one
 * block. This module is the single place the row ids and their detail levels
 * are defined: the print renderer, the section catalog, the picker and the
 * stored-list migration all read from here so they cannot disagree.
 *
 * Kept dependency-free on purpose. The print code imports it, and several
 * test files mock the rest of the print settings service with a deliberately
 * small surface - an extra constant imported from that module would vanish
 * under their mocks and crash the renderer.
 *
 * `balanceSummary` is the retired id the first single-toggle version of the
 * setting used; stored lists carrying it are expanded onto these rows on
 * read, and legacy `creditNotes` / `debitNotes` ids collapse onto the one
 * `adjustments` row, so an operator's paper never changes silently.
 */
export const ACCOUNT_BALANCE_ROWS = [
  'openingBalance',
  'invoiceAmount',
  'cashPaid',
  'advanceReceived',
  /* Credit notes MINUS debit notes as one row: both correct the same
     balance, and two separate note lines read as two more things a clinic
     has to add up. */
  'adjustments',
  'netMovement',
  'closingBalance',
] as const;

export type AccountBalanceRow = (typeof ACCOUNT_BALANCE_ROWS)[number];

/** True for one of the account-summary row ids (retired ids are not). */
export const isAccountBalanceRow = (id: string): boolean =>
  (ACCOUNT_BALANCE_ROWS as readonly string[]).includes(id);

/**
 * How much of the account summary a document prints.
 *
 * - simple:   what this document was for, what was paid, what is due.
 * - standard: adds the balance brought forward, so a clinic with an earlier
 *             unpaid invoice sees why the closing is bigger than this bill.
 * - detailed: every row - advance received, note adjustments, net movement.
 */
export type AccountDetail = 'simple' | 'standard' | 'detailed';

/** The rows each level turns on, in catalog order. */
export const ACCOUNT_DETAIL_ROWS: Record<AccountDetail, AccountBalanceRow[]> = {
  simple: ['invoiceAmount', 'cashPaid', 'closingBalance'],
  standard: ['openingBalance', 'invoiceAmount', 'cashPaid', 'closingBalance'],
  detailed: [...ACCOUNT_BALANCE_ROWS],
};

/**
 * The level a row set represents, or null when no account row is on.
 *
 * A summary of the set, not a stored setting: the rows stay the single source
 * of truth for what prints, and choosing a level REWRITES them. A legacy list
 * with an unusual partial set reports the closest level.
 */
export function accountDetailOf(sections: string[]): AccountDetail | null {
  const on = ACCOUNT_BALANCE_ROWS.filter((id) => sections.includes(id));
  if (on.length === 0) return null;
  if (on.some((id) => id === 'advanceReceived' || id === 'adjustments' || id === 'netMovement')) {
    return 'detailed';
  }
  return on.includes('openingBalance') ? 'standard' : 'simple';
}

/**
 * Replace the account-summary rows in a section list with one level's set
 * (or remove them all for null). Everything else keeps its order, and the
 * account block lands where the old rows were so the list stays in document
 * order.
 */
export function applyAccountDetail(sections: string[], detail: AccountDetail | null): string[] {
  const rows: string[] = detail ? [...ACCOUNT_DETAIL_ROWS[detail]] : [];
  const at = sections.findIndex((id) => isAccountBalanceRow(id));
  const rest = sections.filter((id) => !isAccountBalanceRow(id));
  if (at < 0) return [...rest, ...rows];
  return [...rest.slice(0, at), ...rows, ...rest.slice(at)];
}
