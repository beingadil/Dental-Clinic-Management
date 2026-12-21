import { formatPKR } from '../../services/financeDomain';
import { invoiceBalanceDue } from '../../services/financeDomain';
/**
 * Dashboard metric derivations.
 *
 * Every figure the dashboard shows is computed here from live rows, in pure
 * functions with no React and no database access. Two reasons:
 *
 *  1. It is the only way the panels stay honest. A panel that reaches for a
 *     literal when the dataset is empty is lying, and this module has no way
 *     to reach for one — it can only return `null`, which the panels render
 *     as an em dash.
 *  2. It is testable without a DOM. See tests/dashboard/dashboardMetrics.test.ts.
 *
 * Date rule, inherited from the rest of the app: business dates are local-day
 * `YYYY-MM-DD` strings compared lexically. Never `toISOString()` — during PKT's
 * small hours that shifts a stored date a day into the past.
 */
import type { DentalCase, DentalLab, Invoice, PaymentRecord, CaseStatus } from '../../types';
import { computePerformance, type PerformanceRow } from './dashboardPerformance';
import { LAB_DEPARTMENTS, UNASSIGNED, departmentLabel, isRealDepartment } from '../../utils/labDepartments';

/* Re-exported so the panel and the tests have one import site even though the
   performance metrics now live in their own module. */
export type { PerformanceRow } from './dashboardPerformance';
import { getTodayStr, daysDiff } from '../../utils/dateUtils';

export interface MetricsInput {
  cases: DentalCase[];
  invoices: Invoice[];
  payments: PaymentRecord[];
  labs: DentalLab[];
  /** Local-day YYYY-MM-DD. Injected so tests can freeze the clock. */
  todayStr?: string;
  /**
   * The window the Revenue panel covers, from the operator's date picker
   * ('' = open end). Every money line in that panel is scoped to it; without
   * it the panel used the calendar month, silently walking back to the last
   * billed month when the current one was empty.
   */
  revenueRange?: { from: string; to: string };
}

/* ── small shared helpers ─────────────────────────────────────────────── */

const ACTIVE_STATUSES: CaseStatus[] = ['received', 'in_progress', 'qc', 'ready', 'revision'];

/**
 * A case the dashboard should count as live, open work.
 *
 * Excludes archived cases (the user has already put them away) and drafts (a
 * draft was never registered at the bench, so it is not work in progress).
 * Both used to slip through and inflate the KPI row and Today's Schedule
 * against the Workstation list, which hides archived rows by default.
 */
export const isActive = (c: DentalCase) => !c.archived_at && ACTIVE_STATUSES.includes(c.status);
export const isBench = (c: DentalCase) =>
  c.status === 'in_progress' || c.status === 'qc' || c.status === 'ready';

/** Remaining balance on an invoice, floored at zero (credits can overpay). */
const balanceOf = (inv: Invoice) => invoiceBalanceDue(inv);

/** Local-day portion of a `YYYY-MM-DD HH:mm:ss` stamp. */
const dayOf = (stamp?: string) => (stamp || '').slice(0, 10);

/** `14:07` from a `YYYY-MM-DD HH:mm:ss` stamp — the clock time only. */
const clockOf = (stamp?: string) => {
  const raw = (stamp || '').slice(11, 16);
  return /^\d{2}:\d{2}$/.test(raw) ? raw : null;
};

/**
 * `today` shifted by `days`, as a local-day string.
 *
 * `getDaysOffsetStr` reads the wall clock directly, which would make every
 * window below untestable. Offsetting from the injected `today` keeps the whole
 * module deterministic under a frozen clock.
 */
function offsetDay(today: string, days: number): string {
  const [y, m, d] = today.split('-').map(Number);
  const dt = new Date(y, m - 1, d + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

const uniq = <T,>(xs: T[]) => Array.from(new Set(xs));



/* ── 1 · KPI row ──────────────────────────────────────────────────────── */

export interface KpiRow {
  activeCases: number;
  /** Net change in new cases, this week vs the week before. */
  activeDelta: number;
  inProduction: number;
  inProductionDueToday: number;
  deliveriesToday: number;
  /** Case number of the next thing leaving the bench, if there is one. */
  nextDeliveryRef: string | null;
  outstanding: number;
  overdueAmount: number;
  overdueCount: number;
  totalBilled: number;
  totalCollected: number;
  /** Every active case due after today — the full population behind the
   *  deliveries ring. The panel list is capped at four rows, so its length
   *  cannot be the denominator of a "real proportion". */
  upcomingDeliveries: number;
}

export function computeKpis(input: MetricsInput): KpiRow {
  const today = input.todayStr ?? getTodayStr();
  const { cases, invoices } = input;

  const active = cases.filter(isActive);

  // Active-case growth is the change in the ACTIVE population over the last
  // seven days: a week that registers ten cases and delivers twelve is a fall,
  // not a rise. Reconstructed from the recorded transitions - counting raw
  // registrations treated delivered, cancelled, archived and draft cases as
  // growth and could show an upward arrow beside a falling count.
  const weekStart = offsetDay(today, -7);
  const activeAtWeekStart = cases.filter((c) => {
    if (dayOf(c.created_at) >= weekStart) return false; // did not exist yet
    if (c.archived_at && dayOf(c.archived_at) < weekStart) return false; // already put away
    return ACTIVE_STATUSES.includes(statusAt(c, weekStart));
  }).length;

  const totalBilled = invoices.reduce((s, i) => s + i.final_amount, 0);
  const totalCollected = invoices.reduce((s, i) => s + (i.amount_paid || 0), 0);
  /* Overdue is a LATE BALANCE, so it is read from the money: a credit note
     that clears an invoice takes it out of the overdue count even if the
     stored `payment_status` was never rewritten. */
  const overdueInvoices = invoices.filter(
    (i) => balanceOf(i) > 0 && i.due_date && i.due_date < today
  );

  // "Next" is the soonest open delivery, today first. Sorted by date so the
  // answer is deterministic; ties fall back to case number.
  const nextOpen = [...active]
    .filter((c) => !!c.delivery_date)
    .sort(
      (a, b) =>
        (a.delivery_date || '').localeCompare(b.delivery_date || '') ||
        a.case_number.localeCompare(b.case_number)
    )[0];

  return {
    activeCases: active.length,
    activeDelta: active.length - activeAtWeekStart,
    /* isActive AND isBench: an archived case keeps its status, so a status-only
       filter counted it as work still on the bench. */
    inProduction: cases.filter((c) => isActive(c) && isBench(c)).length,
    inProductionDueToday: cases.filter(
      (c) => c.delivery_date === today && isActive(c) && isBench(c)
    ).length,
    /* Same rule as Today's Schedule below, so the KPI and the list agree:
       a cancelled, draft or archived case is not a delivery. */
    deliveriesToday: cases.filter(
      (c) =>
        c.delivery_date === today &&
        !c.archived_at &&
        c.status !== 'draft' &&
        c.status !== 'cancelled'
    ).length,
    nextDeliveryRef: nextOpen?.case_number ?? null,
    outstanding: invoices.reduce((s, i) => s + balanceOf(i), 0),
    overdueAmount: overdueInvoices.reduce((s, i) => s + balanceOf(i), 0),
    overdueCount: overdueInvoices.length,
    totalBilled,
    totalCollected,
    upcomingDeliveries: cases.filter(
      (c) => isActive(c) && !!c.delivery_date && (c.delivery_date || '') > today
    ).length,
  };
}

/* ── 2 · Production workflow ──────────────────────────────────────────── */

export interface WorkflowStage {
  key: CaseStatus | 'dispatched';
  label: string;
  count: number;
  /** Unit word under the figure — "cases", "today" — matches the design. */
  unit: string;
  tone: 'muted' | 'accent' | 'qc' | 'pos' | 'dispatch';
  /**
   * Days the OLDEST case in this stage has been sitting there, or null when the
   * stage is empty. A bare count cannot distinguish "three cases, all moving"
   * from "three cases, one of them stuck since last month", and only the second
   * one needs a technician to do something.
   *
   * Measured from the case's last real status transition (`history`), not from
   * `delivery_date` — that is the promise, not the wait. Falls back to
   * `updated_at` when a case has no recorded transition.
   */
  oldestDays: number | null;
}

export function computeWorkflow(input: MetricsInput): WorkflowStage[] {
  const today = input.todayStr ?? getTodayStr();
  /* Archived and draft cases are not "live status of cases in production" —
     an archived case has already left the workflow, and a draft was never
     registered at the bench. Counting either inflates the stage totals against
     what the Workstation actually lists. */
  const live = input.cases.filter((c) => !c.archived_at && c.status !== 'draft');

  /* Whole days since the case last changed status. `lastTransition` returns
     'YYYY-MM-DD HH:mm:ss'; slicing to the date keeps this a local-day
     comparison, consistent with every other date in the dashboard. */
  const stageSince = (c: DentalCase): number => {
    const stamp = lastTransition(c);
    if (!stamp) return 0;
    const d = daysDiff(today, stamp.slice(0, 10));
    return d > 0 ? d : 0;
  };

  const build = (
    key: CaseStatus | 'dispatched',
    label: string,
    unit: string,
    tone: WorkflowStage['tone'],
    inStage: (c: DentalCase) => boolean,
  ): WorkflowStage => {
    const rows = live.filter(inStage);
    return {
      key,
      label,
      count: rows.length,
      unit,
      tone,
      oldestDays: rows.length ? Math.max(...rows.map(stageSince)) : null,
    };
  };

  return [
    build('received', 'Received', 'cases', 'muted', (c) => c.status === 'received'),
    build('in_progress', 'In Production', 'cases', 'accent', (c) => c.status === 'in_progress'),
    build('qc', 'QC', 'cases', 'qc', (c) => c.status === 'qc'),
    build('ready', 'Ready', 'cases', 'pos', (c) => c.status === 'ready'),
    build(
      'dispatched',
      'Dispatched',
      'today',
      'dispatch',
      (c) => c.status === 'delivered' && c.delivery_date === today,
    ),
  ];
}

/* ── 3 · Needs attention ──────────────────────────────────────────────── */

export type AttentionTone = 'risk' | 'warn' | 'qc' | 'pos';
export interface AttentionRow {
  key: string;
  count: number;
  title: string;
  /** Second line — real case ids and why they need attention. */
  detail: string;
  /** Short qualifier rendered after the detail ("2 days late", "Today"). */
  qualifier: string | null;
  tone: AttentionTone;
}

export function computeAttention(input: MetricsInput): AttentionRow[] {
  const today = input.todayStr ?? getTodayStr();
  const { cases } = input;

  const overdue = cases
    .filter((c) => isActive(c) && c.delivery_date && c.delivery_date < today)
    .sort((a, b) => (a.delivery_date || '').localeCompare(b.delivery_date || ''));

  const dueToday = cases.filter((c) => isActive(c) && c.delivery_date === today);
  /* Archived cases keep their status - exclude them here like everywhere else
     in this module, or the attention list asks for work that is already put
     away. */
  const qcPending = cases.filter(
    (c) => !c.archived_at && (c.status === 'qc' || c.status === 'revision')
  );
  const readyForDispatch = cases.filter((c) => !c.archived_at && c.status === 'ready');

  const refs = (xs: DentalCase[], max = 3) => {
    if (xs.length === 0) return '';
    const shown = xs.slice(0, max).map((c) => `#${c.case_number}`).join(', ');
    return xs.length > max ? `${shown} +${xs.length - max} more` : shown;
  };

  const worstOverdue = overdue[0];
  /* daysDiff(target, base) = target − base, so the promise must be the base
     and today the target: the other way round is negative for a late case and
     the qualifier (overdueDays > 0) could never render. */
  const overdueDays = worstOverdue?.delivery_date
    ? daysDiff(today, worstOverdue.delivery_date)
    : 0;

  return [
    {
      key: 'overdue',
      count: overdue.length,
      title: 'Overdue Cases',
      detail: refs(overdue),
      qualifier: overdueDays > 0 ? `${overdueDays} ${overdueDays === 1 ? 'day' : 'days'} late` : null,
      tone: 'risk',
    },
    {
      key: 'due_today',
      count: dueToday.length,
      title: 'Due Today',
      detail: refs(dueToday),
      qualifier: null,
      tone: 'warn',
    },
    {
      key: 'qc',
      count: qcPending.length,
      title: 'QC Pending',
      detail: qcPending.length ? refs(qcPending) : 'Nothing awaiting inspection',
      qualifier: qcPending.length === 1 ? 'Awaiting inspection' : null,
      tone: 'qc',
    },
    {
      key: 'ready',
      count: readyForDispatch.length,
      title: 'Ready for Dispatch',
      detail: refs(readyForDispatch),
      qualifier: readyForDispatch.length ? 'Today' : null,
      tone: 'pos',
    },
  ];
}

/* ── 4 · Today's schedule ─────────────────────────────────────────────── */

export type StageStatus = 'Ready' | 'QC Complete' | 'In Production' | 'Received' | 'Revision';
export interface ScheduleRow {
  id: string;
  /** Clock time the case entered its current stage. Null when unrecorded. */
  clock: string | null;
  caseNumber: string;
  patient: string;
  caseType: string;
  status: StageStatus;
  tone: 'pos' | 'qc' | 'accent' | 'muted' | 'risk';
}

const STATUS_TO_STAGE: Record<CaseStatus, ScheduleRow['status']> = {
  draft: 'Received',
  received: 'Received',
  in_progress: 'In Production',
  qc: 'QC Complete',
  ready: 'Ready',
  delivered: 'Ready',
  revision: 'Revision',
  cancelled: 'Received',
};

const STATUS_TONE: Record<CaseStatus, ScheduleRow['tone']> = {
  draft: 'muted',
  received: 'accent',
  in_progress: 'accent',
  qc: 'qc',
  ready: 'pos',
  delivered: 'pos',
  revision: 'risk',
  cancelled: 'muted',
};

/** Timestamp of the most recent status transition recorded on the case. */
function lastTransition(c: DentalCase): string | undefined {
  const h = c.history || [];
  return h.length ? h[h.length - 1].timestamp : c.updated_at;
}

/**
 * The status a case held at the start of `day`, from its recorded history.
 *
 * Used to reconstruct the active population of a past date: the case's
 * current status says nothing about last week. Falls back to the current
 * status when no transition was recorded - no data, no invented history.
 */
function statusAt(c: DentalCase, day: string): CaseStatus {
  let status: CaseStatus | null = null;
  for (const h of c.history || []) {
    if (dayOf(h.timestamp) < day) status = h.status;
  }
  return status ?? c.status;
}

export function computeTodaySchedule(input: MetricsInput, limit = 4): ScheduleRow[] {
  const today = input.todayStr ?? getTodayStr();
  /* isActive, not a local status check: delivered cases due today still belong
     on the day's schedule (they went out today), but archived ones and drafts
     do not, and only the shared predicate knows that. */
  return input.cases
    .filter(
      (c) =>
        c.delivery_date === today &&
        !c.archived_at &&
        c.status !== 'draft' &&
        c.status !== 'cancelled',
    )
    .sort(
      (a, b) =>
        (lastTransition(a) || '').localeCompare(lastTransition(b) || '') ||
        a.case_number.localeCompare(b.case_number)
    )
    .slice(0, limit)
    .map((c) => ({
      id: c.id,
      clock: clockOf(lastTransition(c)),
      caseNumber: `#${c.case_number}`,
      patient: c.patient_name || c.doctor_name || 'Unassigned',
      caseType: c.case_type_name || 'Case',
      status: STATUS_TO_STAGE[c.status],
      tone: STATUS_TONE[c.status],
    }));
}

/* ── 5 · Revenue & collections ────────────────────────────────────────── */

export interface RevenuePoint {
  label: string;
  value: number;
}
export interface RevenueSummary {
  /** The window the figures cover, as local-day strings ('' = open end). */
  from: string;
  to: string;
  billed: number;
  collected: number;
  outstanding: number;
  overdue: number;
  /** Percentages of `billed`; null when nothing was billed (no divide by 0). */
  collectedPct: number | null;
  outstandingPct: number | null;
  overduePct: number | null;
  /** Cumulative collections across the month — the chart's series. */
  series: RevenuePoint[];
  /** Month-over-month collections growth, or null when there is no baseline. */
  momPct: number | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function computeRevenue(input: MetricsInput, points = 6): RevenueSummary {
  const today = input.todayStr ?? getTodayStr();
  /* No range supplied (the dashboard's case) means the CURRENT calendar
     month - the window is always explicit, never silently a previous month. */
  const [year, month] = today.split('-').map(Number);
  const monthStart = `${today.slice(0, 7)}-01`;
  const monthEnd = `${today.slice(0, 7)}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
  const from = input.revenueRange ? input.revenueRange.from || '' : monthStart;
  const to = input.revenueRange ? input.revenueRange.to || '' : monthEnd;
  const inRange = (day: string) => !!day && (!from || day >= from) && (!to || day <= to);

  /* Booking day first, like the ledger and the printed statement. `issue_date`
     is rewritten to the delivery date when a case is edited, which used to put
     an invoice in a different month here than in the ledger. */
  const invoiceDay = (i: Invoice) => dayOf(i.created_at) || dayOf(i.issue_date);

  const rangeInvoices = input.invoices.filter((i) => inRange(invoiceDay(i)));
  const billed = rangeInvoices.reduce((s, i) => s + i.final_amount, 0);

  // Collections come from the payment register, not from `amount_paid` - that
  // column has no date on it, so a payment made outside the range would
  // otherwise be counted inside it.
  const rangePayments = input.payments.filter((p) => inRange(dayOf(p.payment_date)));
  const collected = rangePayments.reduce((s, p) => s + p.amount, 0);

  /* Every line is scoped to the SAME invoices as `billed`: an overdue invoice
     from another month may not inflate a percentage of this range. */
  const outstanding = rangeInvoices.reduce((s, i) => s + balanceOf(i), 0);
  const overdue = rangeInvoices
    .filter((i) => balanceOf(i) > 0 && i.due_date && i.due_date < today)
    .reduce((s, i) => s + balanceOf(i), 0);

  // The chart spans the range (or the payments' own span when an end is open).
  const paymentDays = rangePayments.map((p) => dayOf(p.payment_date)).filter(Boolean).sort();
  const start = from || paymentDays[0] || '';
  const end = to || paymentDays[paymentDays.length - 1] || '';
  const span = start && end ? Math.max(1, daysDiff(start, end) + 1) : 0;
  const labelOf = (day: string) => {
    const [, m, d] = day.split('-').map(Number);
    return `${MONTHS[m - 1]} ${d}`;
  };

  // Cumulative collections sampled evenly across the range.
  const series: RevenuePoint[] = [];
  if (rangePayments.length > 0 && span > 0) {
    const step = Math.max(1, Math.floor(span / Math.max(1, points - 1)));
    for (let dayNo = step; dayNo <= span; dayNo += step) {
      const upto = offsetDay(start, dayNo - 1);
      series.push({
        label: labelOf(upto),
        value: rangePayments
          .filter((p) => dayOf(p.payment_date) <= upto)
          .reduce((s, p) => s + p.amount, 0),
      });
    }
    // Always terminate on the range's end so the line reaches it.
    const last = series[series.length - 1];
    if (last.label !== labelOf(end)) {
      series.push({ label: labelOf(end), value: collected });
    }
  }

  // The window of the same length immediately before this one, for the delta.
  let momPct: number | null = null;
  if (from && span > 0) {
    const prevTo = offsetDay(from, -1);
    const prevFrom = offsetDay(prevTo, -(span - 1));
    const prevCollected = input.payments
      .filter((p) => {
        const day = dayOf(p.payment_date);
        return !!day && day >= prevFrom && day <= prevTo;
      })
      .reduce((s, p) => s + p.amount, 0);
    if (prevCollected > 0) {
      momPct = Math.round(((collected - prevCollected) / prevCollected) * 100);
    }
  }

  const pct = (part: number) => (billed > 0 ? Math.round((part / billed) * 100) : null);

  return {
    from,
    to,
    billed,
    collected,
    outstanding,
    overdue,
    collectedPct: pct(collected),
    outstandingPct: pct(outstanding),
    overduePct: pct(overdue),
    series,
    momPct,
  };
}

/**
 * The Revenue panel's split bar as DISJOINT parts.
 *
 * Overdue is a subset of outstanding, so drawing all three side by side added
 * the late money twice and the bar's widths summed to 200-300% - every segment
 * then squeezed by flexbox and the proportions became meaningless. The parts
 * are collected + (outstanding - overdue) + overdue, and each share divides by
 * their sum, so the bar is a real part-to-whole even when collections come
 * from invoices outside the billed window.
 */
export interface CollectionSplit {
  collected: number;
  /** Outstanding that is not yet overdue. */
  open: number;
  overdue: number;
  /** The disjoint whole the shares divide by. */
  total: number;
  collectedShare: number;
  openShare: number;
  overdueShare: number;
}

export function computeCollectionSplit(revenue: RevenueSummary): CollectionSplit {
  const collected = Math.max(0, revenue.collected);
  const overdue = Math.max(0, revenue.overdue);
  const open = Math.max(0, revenue.outstanding - overdue);
  const total = collected + open + overdue;
  const share = (part: number) => (total > 0 ? Math.min(1, part / total) : 0);
  return {
    collected,
    open,
    overdue,
    total,
    collectedShare: share(collected),
    openShare: share(open),
    overdueShare: share(overdue),
  };
}

/* ── 6 · Cases at risk ────────────────────────────────────────────────── */

export type RiskLevel = 'Behind' | 'At Risk' | 'On Track';
export interface RiskRow {
  id: string;
  caseNumber: string;
  caseType: string;
  doctor: string;
  /** Days until delivery — negative means already past due. */
  daysOut: number;
  level: RiskLevel;
}

export function computeAtRisk(input: MetricsInput, limit = 4): RiskRow[] {
  const today = input.todayStr ?? getTodayStr();
  return input.cases
    .filter((c) => isActive(c) && c.delivery_date)
    .map((c) => {
      const daysOut = daysDiff(c.delivery_date, today);
      const level: RiskLevel =
        daysOut < 0 || c.status === 'revision'
          ? 'Behind'
          : daysOut <= 2 || c.priority === 'urgent' || c.priority === 'high'
            ? 'At Risk'
            : 'On Track';
      return {
        id: c.id,
        caseNumber: `#${c.case_number}`,
        caseType: c.case_type_name || 'Case',
        doctor: c.doctor_name || '—',
        daysOut,
        level,
      };
    })
    /* This panel is titled "Cases At Risk". A case already graded "On Track"
       is the opposite of at risk, and rendering it under a warning heading —
       with a green chip, next to genuinely late work — trains the reader to
       stop trusting the panel. Grading stays (the level drives tone and
       wording); only the rows shown are filtered. */
    .filter((r) => r.level !== 'On Track')
    .sort((a, b) => a.daysOut - b.daysOut || a.caseNumber.localeCompare(b.caseNumber))
    .slice(0, limit);
}

/* ── 7 · Recent activity ──────────────────────────────────────────────── */

export interface ActivityRow {
  id: string;
  /** Past-tense sentence, e.g. "moved to Quality Check". */
  text: string;
  stamp: string;
  tone: 'accent' | 'qc' | 'pos' | 'warn' | 'risk';
}

const STAGE_PHRASE: Record<CaseStatus, string> = {
  draft: 'created as a draft',
  received: 'received at the bench',
  in_progress: 'moved to Production',
  qc: 'moved to Quality Check',
  ready: 'marked Ready for Dispatch',
  delivered: 'marked delivered',
  revision: 'sent back for revision',
  cancelled: 'cancelled',
};

export function computeRecentActivity(input: MetricsInput, limit = 5): ActivityRow[] {
  const rows: ActivityRow[] = [];

  for (const c of input.cases) {
    const history = c.history || [];
    const last = history[history.length - 1];
    if (!last) continue;
    rows.push({
      id: `${c.id}-${last.id || rows.length}`,
      text: `${c.case_number} ${STAGE_PHRASE[last.status] || 'updated'}`,
      stamp: last.timestamp,
      tone:
        last.status === 'revision' || last.status === 'cancelled'
          ? 'risk'
          : last.status === 'delivered' || last.status === 'ready'
            ? 'pos'
            : last.status === 'qc'
              ? 'qc'
              : last.status === 'received'
                ? 'warn'
                : 'accent',
    });
  }

  for (const p of input.payments) {
    rows.push({
      id: `${p.id}-pay`,
      text: `${formatPKR(p.amount)} payment received`,
      stamp: `${p.payment_date} 12:00`,
      tone: 'pos',
    });
  }

  // `YYYY-MM-DD HH:mm:ss` sorts correctly as a plain string.
  return rows
    .filter((r) => !!r.stamp)
    .sort((a, b) => b.stamp.localeCompare(a.stamp))
    .slice(0, limit);
}

/* ── 8 · Workload ─────────────────────────────────────────────────────── */

export interface WorkloadRow {
  label: string;
  pct: number;
  tone: 'accent' | 'qc' | 'pos' | 'warn' | 'dispatch' | 'muted';
}

/**
 * Share of on-bench work per bench department.
 *
 * Backed by `cases.department` (migration 015), which the case form sets. Cases
 * registered before that column existed have no department and are reported as
 * a visible "Unassigned" row rather than being spread across real benches —
 * which would be a nicer-looking chart and a lie.
 *
 * The bar is a share OF THE BENCH, never a share of a headcount capacity the
 * schema does not record. "This bench holds 40% of open work" is checkable;
 * "this bench is 78% utilised" is not.
 */
export function computeWorkload(input: MetricsInput): {
  rows: WorkloadRow[];
  overallPct: number | null;
  unassigned: number;
} {
  const today = input.todayStr ?? getTodayStr();
  const bench = input.cases.filter((c) => isActive(c) && c.status !== 'draft');
  if (bench.length === 0) return { rows: [], overallPct: null, unassigned: 0 };

  const counts = new Map<string, number>();
  for (const c of bench) {
    const key = departmentLabel(c.department);
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const toneCycle: WorkloadRow['tone'][] = ['accent', 'qc', 'pos', 'warn', 'dispatch'];
  // Roster order, not count order: a bench at 10% still matters, and a stable
  // order lets the eye compare bars between reloads.
  const ordered = [
    ...LAB_DEPARTMENTS.filter((d) => counts.has(d)),
    ...(counts.has(UNASSIGNED) ? [UNASSIGNED] : []),
    ...[...counts.keys()]
      .filter((k) => k !== UNASSIGNED && !isRealDepartment(k))
      .sort(),
  ];

  const rows = ordered
    .filter((label) => (counts.get(label) || 0) > 0)
    .map((label, i) => ({
      label,
      pct: Math.round(((counts.get(label) || 0) / bench.length) * 100),
      tone: label === UNASSIGNED ? 'muted' : toneCycle[i % toneCycle.length],
    }));

  const horizon = offsetDay(today, 7);
  const dueSoon = bench.filter((c) => c.delivery_date && c.delivery_date <= horizon).length;
  return {
    rows,
    overallPct: Math.round((dueSoon / bench.length) * 100),
    unassigned: counts.get(UNASSIGNED) || 0,
  };
}

/* ── 10 · Upcoming deliveries ─────────────────────────────────────────── */

export interface UpcomingRow {
  id: string;
  caseNumber: string;
  patient: string;
  caseType: string;
  /** Clock time of the current-stage transition, when one is recorded. */
  clock: string | null;
  dateLabel: string;
  status: string;
  tone: ScheduleRow['tone'];
}

export function computeUpcoming(input: MetricsInput, limit = 4): UpcomingRow[] {
  const today = input.todayStr ?? getTodayStr();
  /* Strictly after today. Today's Schedule already lists everything due today,
     so including those rows again showed the identical case in two panels on
     the same screen — the second copy read as duplication, not reinforcement. */
  return input.cases
    .filter((c) => isActive(c) && c.delivery_date && c.delivery_date > today)
    .sort(
      (a, b) =>
        (a.delivery_date || '').localeCompare(b.delivery_date || '') ||
        a.case_number.localeCompare(b.case_number)
    )
    .slice(0, limit)
    .map((c) => ({
      id: c.id,
      caseNumber: `#${c.case_number}`,
      patient: c.patient_name || c.doctor_name || 'Unassigned',
      caseType: c.case_type_name || 'Case',
      clock: clockOf(lastTransition(c)),
      dateLabel: c.delivery_date === today ? 'Today' : c.delivery_date.slice(5).replace('-', '/'),
      status: c.status === 'ready' ? 'Ready' : STATUS_TO_STAGE[c.status],
      tone: STATUS_TONE[c.status],
    }));
}

/* ── 11 · Aggregate ───────────────────────────────────────────────────── */

export interface DashboardMetrics {
  kpis: KpiRow;
  workflow: WorkflowStage[];
  attention: AttentionRow[];
  schedule: ScheduleRow[];
  revenue: RevenueSummary;
  atRisk: RiskRow[];
  activity: ActivityRow[];
  performance: PerformanceRow[];
  upcoming: UpcomingRow[];
  /** Distinct clinics with any activity — the "across N clinics" line. */
  clinicCount: number;
  activeClinics: string[];
}

export function computeDashboardMetrics(input: MetricsInput): DashboardMetrics {
  const active = input.cases.filter(isActive);
  return {
    kpis: computeKpis(input),
    workflow: computeWorkflow(input),
    attention: computeAttention(input),
    schedule: computeTodaySchedule(input),
    revenue: computeRevenue(input),
    atRisk: computeAtRisk(input),
    activity: computeRecentActivity(input),
    performance: computePerformance(input),
    upcoming: computeUpcoming(input),
    clinicCount: uniq(active.map((c) => c.lab_id)).length,
    activeClinics: uniq(active.map((c) => c.lab_name)),
  };
}