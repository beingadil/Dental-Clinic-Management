import { formatPKR } from '../../services/financeDomain';
/**
 * Lab performance metrics — which ones the data can actually support.
 *
 * The reference mock shows seven filled rows. A fresh install can only fill
 * two or three of them, and rendering the rest as em dashes made the panel look
 * broken next to its neighbours. Each metric therefore declares whether it has
 * a basis; the panel shows only the supported ones and says how many it is
 * showing, so a short list reads as "this is all there is" rather than
 * "something failed to load".
 */
import type { DentalCase, Invoice } from '../../types';
import { daysDiff, getTodayStr } from '../../utils/dateUtils';
import { isActive } from './dashboardMetrics';

const EM = '—';

export interface PerformanceRow {
  label: string;
  value: string;
  /** False when the metric has no basis — the panel drops it rather than
   *  printing a placeholder next to real numbers. */
  supported: boolean;
}

/** Local-day portion of a `YYYY-MM-DD HH:mm:ss` stamp. */
const dayOf = (stamp?: string) => (stamp || '').slice(0, 10);

const inMonth = (dateStr: string | undefined, monthPrefix: string) =>
  !!dateStr && dateStr.slice(0, 7) === monthPrefix;

const titleCase = (s: string) =>
  s.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b\w/g, (m) => m.toUpperCase());

/**
 * The day a case actually reached `delivered`, from its recorded history.
 *
 * Not `delivery_date` - that is the promise, so a case delivered today with a
 * next-month promise was missing, and one promised this month but delivered
 * later was included. Not `updated_at` either: every later edit moves it.
 * Falls back to the edit stamp only when the case is delivered with no
 * recorded transition at all.
 */
function deliveredDay(c: DentalCase): string {
  const entry = (c.history || []).find((h) => h.status === 'delivered');
  if (entry) return dayOf(entry.timestamp);
  return c.status === 'delivered' ? dayOf(c.updated_at) : '';
}

export function computePerformance(input: {
  cases: DentalCase[];
  invoices: Invoice[];
  todayStr?: string;
}): PerformanceRow[] {
  const today = input.todayStr ?? getTodayStr();
  const monthPrefix = today.slice(0, 7);
  const { cases, invoices } = input;

  /* ONE window for every completion row. These used to mix all-time
     (turnaround, on-time, rework) with month-to-date (completed) under a
     "This month" subtitle, so three rows described a different period than
     the one they claimed. */
  const monthCompleted = cases.filter((c) => inMonth(deliveredDay(c), monthPrefix));

  // On-time = reached delivered on or before the promised delivery date.
  const onTime = monthCompleted.filter((c) => {
    const t = deliveredDay(c);
    return !!t && !!c.delivery_date && t <= c.delivery_date;
  });

  const turnarounds = monthCompleted
    .filter((c) => c.created_at && deliveredDay(c))
    .map((c) => daysDiff(deliveredDay(c), dayOf(c.created_at)));
  const avgTurnaround =
    turnarounds.length > 0
      ? Math.round((turnarounds.reduce((s, d) => s + d, 0) / turnarounds.length) * 10) / 10
      : null;

  /* Rework = the share of COMPLETED cases that were sent back at least once.
     Counting revision events against completed cases is not a rate of cases:
     two revisions on one case read 200%, and open cases' revisions counted
     against a denominator they were not part of. */
  const reworked = monthCompleted.filter((c) =>
    (c.history || []).some((h) => h.status === 'revision')
  ).length;
  const reworkRate =
    monthCompleted.length > 0 ? Math.round((reworked / monthCompleted.length) * 1000) / 10 : null;

  // Booking day first, matching the Revenue panel's window rule.
  const monthInvoices = invoices.filter((i) => inMonth(i.created_at || i.issue_date, monthPrefix));
  const monthBilled = monthInvoices.reduce((s, i) => s + i.final_amount, 0);
  /* Denominator from the SAME population as the numerator: the cases behind
     this month's invoices. A case with two invoices counts once; an invoice
     with no case still counts as itself, so no money is averaged over cases
     that are not it (the old month-delivered denominator could be anything). */
  const monthInvoiceCases = new Set(
    monthInvoices.map((i) => i.case_id || i.case_number || i.id)
  );
  const revenuePerCase =
    monthInvoiceCases.size > 0 ? Math.round(monthBilled / monthInvoiceCases.size) : null;

  const topOf = <T,>(items: T[], key: (t: T) => string, value: (t: T) => number): string | null => {
    const tally = new Map<string, number>();
    for (const item of items) {
      const k = key(item);
      tally.set(k, (tally.get(k) || 0) + value(item));
    }
    return [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };

  const topMaterial = topOf(monthInvoices, (i) => i.case_type_name || 'Case', (i) => i.final_amount);
  const topClinic = topOf(monthInvoices, (i) => i.lab_name, (i) => i.final_amount);

  const openCases = cases.filter(isActive);
  const readyToShip = openCases.filter((c) => c.status === 'ready').length;

  const row = (label: string, value: string | null): PerformanceRow =>
    value === null ? { label, value: EM, supported: false } : { label, value, supported: true };

  return [
    row('Avg. Turnaround', avgTurnaround === null ? null : `${avgTurnaround} days`),
    row(
      'On-Time Delivery',
      monthCompleted.length === 0 ? null : `${Math.round((onTime.length / monthCompleted.length) * 100)}%`
    ),
    row('Cases Completed', monthCompleted.length === 0 ? null : monthCompleted.length.toString()),
    row('Rework Rate', reworkRate === null ? null : `${reworkRate}%`),
    row(
      'Revenue / Case',
      revenuePerCase === null ? null : formatPKR(revenuePerCase)
    ),
    row('Ready to Ship', readyToShip === 0 ? null : `${readyToShip} case${readyToShip === 1 ? '' : 's'}`),
    row('Top Material', topMaterial ? titleCase(topMaterial) : null),
    row('Top Clinic', topClinic ?? null),
  ];
}

export { EM as PERFORMANCE_EM_DASH };