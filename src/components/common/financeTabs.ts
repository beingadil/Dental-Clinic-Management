/**
 * Finance tab ownership — the one place the finance tab strips are declared.
 *
 * Why this is a module and not two inline arrays: the read-only money tabs
 * (Clinic Accounts, General Ledger, Audit Trail) were migrated out of Billing
 * into Analytics & Reports and then came back — a second tab strip claiming the
 * same three ids and rendering the same three surfaces. Nothing failed, because
 * a duplicated tab is not a type error, not a test failure and not a warning;
 * it is just a surface that quietly exists twice and drifts.
 *
 * So the declarations were pulled up here, and the mistake is now loud in two
 * independent ways:
 *
 *   1. Each view's ids are a hand-written union (`BillingTab`, `ReportsTab`) and
 *      its array is typed with that union. Adding an id the view may not own is
 *      a COMPILE error — e.g. `{ id: 'clinic_accounts', … }` in BILLING_TABS
 *      does not build.
 *   2. `OWNERSHIP_IS_DISJOINT` is a type-level assertion that the unions do not
 *      overlap, so no id can be claimed by both views even if both unions are
 *      edited at once.
 *
 *   Together with the coverage assertions in tests/components/financeTabOwnership.test.ts,
 *   a view's union and its array are pinned to exactly the same set: the array
 *   may not carry an id the union forbids (`satisfies` above), and the union may
 *   not permit an id the array never declares (the `Exclude` assertions in the
 *   guard). A union member that nothing renders — a tab you can never reach —
 *   therefore cannot be introduced quietly.
 *
 * The unions are written out by hand on purpose. Deriving them from the arrays
 * (`typeof BILLING_TABS[number]['id']`) would make adding an id to an array
 * always legal, which is the opposite of the guarantee wanted here.
 */
import {
  BarChart3,
  BookOpen,
  FileSpreadsheet,
  FileText,
  HandCoins,
  Users,
  Wallet,
} from 'lucide-react';
import type { TabItem } from './ui';

/**
 * Money in: the operational register, in two surfaces.
 *
 * `invoices` is the vouchers table — what each clinic paid, and which invoices a
 * receipt adjusted. `credit_debit` is the other money documents: credit notes,
 * debit adjustments, refunds and opening balances. They are clinic-level, so
 * they have no invoice row to live on, and as a second table under the vouchers
 * a lone credit note read like a footnote to the payments. The operator asked
 * for them as their own tab, which is what this is.
 *
 * The union is written out by hand and pinned against the array by
 * tests/components/financeTabOwnership.test.ts, so an id the array does not
 * declare cannot be added back quietly.
 */
export type BillingTab = 'invoices' | 'credit_debit';

/** Money out, looked back on: business intelligence and the read-only books. */
/**
 * The read-only books that remain.
 *
 * Overview, Clinic Accounts and Audit Trail were removed by the operator. The
 * union narrows with the array, and tests/components/financeTabOwnership.test.ts
 * pins the two together, so neither can be half-updated - which is exactly what
 * caught this removal on its first attempt.
 *
 * The audit trail is not lost data: audit events are still recorded and still
 * reachable through the journal inspector. It is no longer a separate screen.
 */
export type ReportsTab =
  | 'general_ledger'
  | 'statements'
  | 'insights'
  | 'payments'
  | 'partner_commission';

/**
 * The sidebar entry the Reports group opens on.
 *
 * `analytics` is the id the Audit Checker role is routed to on login, and the
 * rail keeps it for the first tab rather than renaming the landing view under
 * the role that depends on it. The second tab is its own view id, exactly as
 * `print-invoices` is beside `billing`.
 */
export const REPORTS_ENTRY_ID = 'analytics';

/**
 * `as const` is load-bearing, not cosmetic.
 *
 * It keeps each entry's `id` as its LITERAL type, which is what lets the guard
 * in the test file prove the union and the array are exactly the same set. With
 * a plain `TabItem<BillingTab>[]` annotation the element ids widen to the union
 * itself, so "does the array declare every id the union permits" becomes
 * circular and can never fail. `satisfies` (rather than a plain annotation) is
 * what keeps the reverse direction checked: an id that is not in the union is
 * still a compile error.
 */
export const BILLING_TABS = [
  { id: 'invoices', label: 'Invoices & Receivables', icon: FileText },
  { id: 'credit_debit', label: 'Credit, debit & opening entries', icon: Wallet },
] as const satisfies readonly TabItem<BillingTab>[];

export const REPORTS_TABS = [
  { id: 'general_ledger', label: 'General Ledger', icon: BookOpen },
  { id: 'statements', label: 'Reports & Statements', icon: FileSpreadsheet },
  { id: 'insights', label: 'Insight', icon: BarChart3 },
  { id: 'payments', label: 'Clinic Payments', icon: HandCoins },
  /* Partners and Commission were sub-tabs of the monthly statement until they
     outgrew it: ownership and payouts are their own module on the payments
     side, not two more readings of the statement of account. */
  { id: 'partner_commission', label: 'Partners & Commission', icon: Users },
] as const satisfies readonly TabItem<ReportsTab>[];

/**
 * The tab a shell view id shows, or `null` when the view is not this group's.
 *
 * The rail opens the ledger under `REPORTS_ENTRY_ID`, because that id is also
 * what the Audit Checker role is routed to at login — it predates the split and
 * is kept rather than renamed under the role that depends on it. Everything
 * else is matched straight against the declaration, so resolving a view id never
 * needs a second copy of the tab ids in the shell.
 */
export const reportsTabForView = (view: string): ReportsTab | null => {
  const direct = REPORTS_TABS.find((tab) => tab.id === view);
  if (direct) return direct.id;
  return view === REPORTS_ENTRY_ID ? REPORTS_TABS[0].id : null;
};

/**
 * The two surfaces of the Reports group, as sidebar children.
 *
 * Billing & Invoices was split into a group of two views (Payment Receive, Print
 * Invoices) and the operator asked for the same shape here: General Ledger and
 * Reports & Statements are separate destinations in the rail, not a tab strip
 * inside one page. Deriving the children from REPORTS_TABS keeps the rail, the
 * tab ids and the render branches from drifting into three lists.
 *
 * `REPORTS_ENTRY_ID` supplies the id for the first child, because a child may
 * not reuse the group's own id when the group's id is also a route the app
 * already hands out (the role login redirect).
 */
export const REPORTS_NAV = REPORTS_TABS.map((tab, idx) => ({
  id: idx === 0 ? REPORTS_ENTRY_ID : tab.id,
  label: tab.label,
  icon: tab.icon,
})) as readonly { id: string; label: string; icon: (typeof REPORTS_TABS)[number]['icon'] }[];

export type FinanceViewName = 'BillingView' | 'ReportsView';

/**
 * The finance surface: which view owns which tabs.
 *
 * Exposed as data so the ownership guard can assert disjointness over the map
 * itself rather than re-parsing two component files.
 */
export const FINANCE_TABS: Record<FinanceViewName, readonly TabItem<string>[]> = {
  BillingView: BILLING_TABS,
  ReportsView: REPORTS_TABS,
};

/**
 * The label a tab declares for its id.
 *
 * Replaces the hand-maintained label maps that used to sit in each view (a
 * ternary in Billing, a `Record` in Reports). Those were a second copy of the
 * tab table and would silently mislabel anything added later; reading from the
 * declaration cannot drift from it.
 */
export const labelOf = <T extends string>(tabs: readonly TabItem<T>[], id: T): string =>
  tabs.find((tab) => tab.id === id)?.label ?? id;

/**
 * Compile-time guard: the two unions must not overlap.
 *
 * `Extract<BillingTab, ReportsTab>` is exactly the set of ids claimed twice. If
 * it is ever non-empty this assignment fails to typecheck, which is what turns
 * "duplicated tab id" into a build error rather than something only a test
 * catches.
 */
const OWNERSHIP_IS_DISJOINT: Extract<BillingTab, ReportsTab> extends never ? true : never = true;
void OWNERSHIP_IS_DISJOINT;
