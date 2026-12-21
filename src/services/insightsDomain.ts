import type { DentalCase, DentalLab, Invoice, CaseType, PaymentRecord } from '../types';
import { formatPKR, invoiceBalanceDue } from './financeDomain';
import { collectAllPayments } from './ledgerDomain';
import { billableUnits } from '../utils/catalogToothRequirement';

/* ─────────────────────────────────────────────────────────────────────── */
/* Types — the contract between the service and the widget layer. Widgets    */
/* never touch the DB; they only read these metric objects.                */
/* ─────────────────────────────────────────────────────────────────────── */

export type PeriodKind = 'thisMonth' | 'lastMonth' | 'thisYear' | 'allTime';

export interface PeriodSpec {
  kind?: PeriodKind;
  from?: string;
  to?: string;
  /** Reference "now" — injectable for deterministic tests. */
  now?: Date;
}

export interface DateRange {
  start: number; // epoch ms, inclusive
  end: number;   // epoch ms, exclusive
  label: string;
}

export interface InsightsFilters {
  clinicIds: string[];
  doctorNames: string[];
  caseTypeIds: string[];
}

export interface KpiMetrics {
  invoiced: number;
  collected: number;
  outstanding: number;
  cases: number;
  /** Invoices booked in the period (the denominator of "avg invoice"). */
  invoiceCount: number;
  invoicedPrev: number;
  collectedPrev: number;
  outstandingPrev: number;
  casesPrev: number;
}

export interface FlowPoint {
  label: string;
  invoiced: number;
  collected: number;
  ts: number;
}

export interface FlowSeries {
  points: FlowPoint[];
}

export interface ProductMixItem {
  name: string;
  /** Cases of this type. */
  value: number;
  /** Units (billable teeth/items) across those cases. */
  units: number;
  color: string;
}

export interface ProductMix {
  items: ProductMixItem[];
  total: number;
  totalUnits: number;
}

export interface ClinicStanding {
  id: string;
  name: string;
  revenue: number;
  balance: number;
  cases: number;
}

export interface ClinicStandings {
  rows: ClinicStanding[];
}

export interface ThroughputPoint {
  label: string;
  received: number;
  delivered: number;
}

export interface ThroughputSeries {
  points: ThroughputPoint[];
}

export interface RingMetrics {
  collectionRate: number; // 0..100
  deliveryRate: number;   // 0..100
  revisionRate: number;   // 0..100
  totalCases: number;
}

export interface DayHeat {
  days: { dow: number; label: string; count: number }[];
  total: number;
}

export interface DoctorRadarItem {
  doctor: string;
  cases: number;
  revenue: number;
}

export interface DoctorRadar {
  items: DoctorRadarItem[];
}

export interface InsightsMetrics {
  period: DateRange;
  prevPeriod: DateRange;
  kpi: KpiMetrics;
  flow: FlowSeries;
  productMix: ProductMix;
  clinicStandings: ClinicStandings;
  throughput: ThroughputSeries;
  rings: RingMetrics;
  dayHeat: DayHeat;
  doctorRadar: DoctorRadar;
  /** IDs of invoices inside the current period + filters (for drill-in). */
  inScopeInvoiceIds: string[];
  /** IDs of cases inside the current period + filters (for drill-in). */
  inScopeCaseIds: string[];
}

/* ─────────────────────────────────────────────────────────────────────── */
/* Date helpers — local midnight, never UTC (the +05:00 lesson).          */
/* ─────────────────────────────────────────────────────────────────────── */

const DOW_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function toLocalDate(s: string | null | undefined): Date | null {
  if (!s) return null;
  const head = String(s).slice(0, 10);
  const m = head.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return isNaN(d.getTime()) ? null : d;
}

export function periodRange(spec: PeriodSpec): DateRange {
  const now = spec.now ?? new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  let start: Date;
  let end: Date;
  let label: string;
  if (spec.from || spec.to) {
    const fromStr = spec.from || '1970-01-01';
    const toStr = spec.to || `${y + 1}-12-31`;
    start = new Date(`${fromStr}T00:00:00`);
    end = new Date(`${toStr}T00:00:00`);
    end.setDate(end.getDate() + 1);
    if (isNaN(start.getTime())) start = new Date(1970, 0, 1);
    if (isNaN(end.getTime())) end = new Date(y + 1, 11, 31, 23, 59, 59, 999);
    label = spec.from && spec.to && spec.from === spec.to
      ? new Date(`${spec.from}T00:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
      : (spec.from || spec.to)
        ? `${new Date(`${(spec.from || toStr)}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${new Date(`${(spec.to || fromStr)}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
        : 'All time';
    if (!spec.from && !spec.to) label = 'All time';
    return { start: start.getTime(), end: end.getTime(), label };
  }
  switch (spec.kind || 'thisMonth') {
    case 'lastMonth': {
      start = new Date(y, m - 1, 1);
      end = new Date(y, m, 1);
      label = start.toLocaleString('en-US', { month: 'long', year: 'numeric' });
      break;
    }
    case 'thisYear': {
      start = new Date(y, 0, 1);
      end = new Date(y + 1, 0, 1);
      label = String(y);
      break;
    }
    case 'allTime': {
      start = new Date(1970, 0, 1);
      end = new Date(y + 1, 11, 31, 23, 59, 59, 999);
      label = 'All time';
      break;
    }
    case 'thisMonth':
    default: {
      start = new Date(y, m, 1);
      end = new Date(y, m + 1, 1);
      label = start.toLocaleString('en-US', { month: 'long', year: 'numeric' });
      break;
    }
  }
  return { start: start.getTime(), end: end.getTime(), label };
}

/** Previous equal-length window immediately before `range`. */
export function prevRange(range: DateRange): DateRange {
  const span = range.end - range.start;
  const end = range.start;
  const start = end - span;
  const s = new Date(start);
  const e = new Date(end);
  return { start, end, label: `${s.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${e.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` };
}

/* ─────────────────────────────────────────────────────────────────────── */
/* Filtering helpers                                                      */
/* ─────────────────────────────────────────────────────────────────────── */

function inRange(ts: number, range: DateRange): boolean {
  return ts >= range.start && ts < range.end;
}

function caseDate(c: DentalCase): number {
  const d = toLocalDate(c.received_date || c.created_at);
  return d ? d.getTime() : 0;
}

function invoiceDate(inv: Invoice): number {
  // Booking day first, like the ledger: issue_date is rewritten to the
  // delivery date on case edits.
  const d = toLocalDate(inv.created_at || inv.issue_date);
  return d ? d.getTime() : 0;
}

/**
 * When a case first reached `delivered`, from its recorded history.
 *
 * `updated_at` moves on every edit (a note, an archive, a reopen), so using it
 * put deliveries in whatever bucket the last edit fell into. A case that was
 * delivered and later reopened still delivered, and a case edited this month
 * but delivered last month did not.
 */
function deliveredAt(c: DentalCase): number {
  const entry = (c.history || []).find((h) => h.status === 'delivered');
  if (entry) return toLocalDate(entry.timestamp)?.getTime() ?? 0;
  return c.status === 'delivered' ? (toLocalDate(c.updated_at)?.getTime() ?? 0) : 0;
}

/** The day cash actually moved. `amount_paid` has no date, so it cannot say. */
function paymentDate(p: PaymentRecord): number {
  const d = toLocalDate(p.payment_date);
  return d ? d.getTime() : 0;
}

function caseTypeOf(c: DentalCase, caseTypeNames: Map<string, string>): string {
  return caseTypeNames.get(c.case_type_id) || c.case_type_name || 'Other';
}

function matchesFilters(
  c: DentalCase,
  filters: InsightsFilters,
): boolean {
  if (filters.clinicIds.length && !filters.clinicIds.includes(c.lab_id)) return false;
  if (filters.doctorNames.length && !filters.doctorNames.includes(c.doctor_name)) return false;
  if (filters.caseTypeIds.length && !filters.caseTypeIds.includes(c.case_type_id)) return false;
  return true;
}

/**
 * The KPI's clinic/doctor/case-type rules for one invoice.
 *
 * An invoice with no resolvable case cannot be shown to belong to a filtered
 * doctor or case type, so while one of those filters is active it is left out.
 * Silently keeping it (the old `if (c) { ... }` shape) widened every filtered
 * card with money from invoices the filter could not attribute.
 */
function invoiceMatchesFilters(
  inv: Invoice,
  filters: InsightsFilters,
  caseForInvoice: (inv: Invoice) => DentalCase | undefined,
): boolean {
  if (filters.clinicIds.length && !filters.clinicIds.includes(inv.lab_id)) return false;
  if (filters.doctorNames.length || filters.caseTypeIds.length) {
    const c = caseForInvoice(inv);
    if (!c) return false;
    if (filters.doctorNames.length && !filters.doctorNames.includes(c.doctor_name)) return false;
    if (filters.caseTypeIds.length && !filters.caseTypeIds.includes(c.case_type_id)) return false;
  }
  return true;
}

/** Resolve the invoice a payment settled, by id first and number second. */
function paymentInvoiceLookup(invoices: Invoice[]): (p: PaymentRecord) => Invoice | undefined {
  const byId = new Map<string, Invoice>();
  const byNumber = new Map<string, Invoice>();
  for (const inv of invoices) {
    byId.set(inv.id, inv);
    if (inv.invoice_number) byNumber.set(inv.invoice_number, inv);
  }
  return (p) =>
    (p.invoice_id ? byId.get(p.invoice_id) : undefined) ||
    (p.invoice_number ? byNumber.get(p.invoice_number) : undefined);
}

/** The KPI's clinic/doctor/case-type rules, read through the payment's invoice. */
function paymentMatchesFilters(
  p: PaymentRecord,
  inv: Invoice | undefined,
  filters: InsightsFilters,
  caseForInvoice: (inv: Invoice) => DentalCase | undefined,
): boolean {
  const labId = p.lab_id || inv?.lab_id;
  if (filters.clinicIds.length && (!labId || !filters.clinicIds.includes(labId))) return false;
  if (filters.doctorNames.length || filters.caseTypeIds.length) {
    const c = inv ? caseForInvoice(inv) : undefined;
    // Same rule as invoices: unattributable cash does not survive a filter.
    if (!c) return false;
    if (filters.doctorNames.length && !filters.doctorNames.includes(c.doctor_name)) return false;
    if (filters.caseTypeIds.length && !filters.caseTypeIds.includes(c.case_type_id)) return false;
  }
  return true;
}

/* ─────────────────────────────────────────────────────────────────────── */
/* Aggregation                                                            */
/* ─────────────────────────────────────────────────────────────────────── */

const PRODUCT_COLORS = ['#6366f1', '#10b981', '#f59e0b', '#f43f5e', '#8b5cf6', '#06b6d4', '#64748b', '#ec4899'];

/** First case matching an invoice's case id or case number, in array order. */
function buildCaseLookup(cases: DentalCase[]): (inv: Invoice) => DentalCase | undefined {
  const index = new Map<string, number>();
  cases.forEach((c, i) => {
    if (!index.has(c.id)) index.set(c.id, i);
    if (!index.has(c.case_number)) index.set(c.case_number, i);
  });
  return (inv) => {
    const byId = inv.case_id !== undefined ? index.get(inv.case_id) : undefined;
    const byNumber = inv.case_number !== undefined ? index.get(inv.case_number) : undefined;
    const i = byId === undefined ? byNumber : byNumber === undefined ? byId : Math.min(byId, byNumber);
    return i === undefined ? undefined : cases[i];
  };
}

export function buildInsightsSnapshot(
  input: {
    cases: DentalCase[];
    invoices: Invoice[];
    labs: DentalLab[];
    caseTypes: CaseType[];
    /**
     * Dated cash receipts. `amount_paid` on an invoice has no date, so it can
     * only say how much was paid, never when - a payment register is the only
     * honest source for "collected in this period". Defaults to the payments
     * embedded on the invoices.
     */
    payments?: PaymentRecord[];
  },
  spec: PeriodSpec,
  filters: InsightsFilters = { clinicIds: [], doctorNames: [], caseTypeIds: [] },
): InsightsMetrics {
  const period = periodRange(spec);
  const prev = prevRange(period);

  const cases = input.cases || [];
  const invoices = input.invoices || [];
  const labs = input.labs || [];
  const caseTypes = input.caseTypes || [];
  // One map for the whole board: the product mix used to scan this list once
  // per case, which is quadratic on a mature catalog.
  const caseTypeNames = new Map(caseTypes.map((t) => [t.id, t.name]));

  const filteredCases = cases.filter((c) => matchesFilters(c, filters));
  const caseForInvoice = buildCaseLookup(cases);

  // The payment register, with the invoice each receipt settled resolvable by
  // id or number (older receipts may only carry the number).
  const payments = input.payments ?? collectAllPayments(invoices);
  const invoiceOfPayment = paymentInvoiceLookup(invoices);
  /** Same clinic/doctor/case-type rules the invoice KPI uses. */
  const paymentMatches = (p: PaymentRecord): boolean =>
    paymentMatchesFilters(p, invoiceOfPayment(p), filters, caseForInvoice);

  // ── KPI ──
  // One filter rule for the current and the previous window, so the two KPI
  // columns can never disagree about which invoices are in scope.
  const kpiInvoices = invoices.filter(
    (inv) => inRange(invoiceDate(inv), period) && invoiceMatchesFilters(inv, filters, caseForInvoice),
  );

  const sumInvoiced = (list: Invoice[]) => list.reduce((s, i) => s + (i.final_amount || 0), 0);
  const sumPayments = (list: PaymentRecord[]) => list.reduce((s, p) => s + (p.amount || 0), 0);

  const periodPayments = payments.filter((p) => inRange(paymentDate(p), period) && paymentMatches(p));

  const invoiced = sumInvoiced(kpiInvoices);
  const collected = sumPayments(periodPayments);
  const outstanding = kpiInvoices.reduce((s, inv) => s + invoiceBalanceDue(inv), 0);

  const periodCases = filteredCases.filter((c) => inRange(caseDate(c), period));
  const casesCount = periodCases.length;

  // prev
  const prevInvoices = invoices.filter(
    (inv) => inRange(invoiceDate(inv), prev) && invoiceMatchesFilters(inv, filters, caseForInvoice),
  );
  const prevCases = filteredCases.filter((c) => inRange(caseDate(c), prev));
  const prevPayments = payments.filter((p) => inRange(paymentDate(p), prev) && paymentMatches(p));
  const invoicedPrev = sumInvoiced(prevInvoices);
  const collectedPrev = sumPayments(prevPayments);
  const outstandingPrev = prevInvoices.reduce((s, inv) => s + invoiceBalanceDue(inv), 0);

  const kpi: KpiMetrics = {
    invoiced, collected, outstanding, cases: casesCount,
    invoiceCount: kpiInvoices.length,
    invoicedPrev, collectedPrev, outstandingPrev, casesPrev: prevCases.length,
  };

  // ── Flow series (money in over time) ──
  // Granularity: weekly for month views, monthly otherwise.
  const monthly = spec.kind === 'thisYear' || spec.kind === 'allTime';
  const bucketKey = (ts: number) => {
    const d = new Date(ts);
    if (monthly) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    // week index within period
    const week = Math.floor((ts - period.start) / (7 * 24 * 60 * 60 * 1000));
    return `W${week + 1}`;
  };
  const bucketLabel = (key: string, ts: number) => {
    const d = new Date(ts);
    if (monthly) return d.toLocaleString('en-US', { month: 'short' });
    return `W${key.slice(1)}`;
  };

  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  /**
   * Every bucket key between two instants, in chronological order.
   *
   * Charts plot the points they are given, so a quiet week that is simply
   * absent gets drawn as a straight line from its neighbours - continuous
   * activity that never happened. Filling the gap with zeros keeps the axis
   * honest. The range is first→last observed, never the whole period, so an
   * all-time view of one old invoice does not generate decades of buckets.
   */
  const bucketKeysBetween = (minTs: number, maxTs: number): string[] => {
    const keys: string[] = [];
    if (monthly) {
      const d = new Date(minTs);
      d.setDate(1);
      while (d.getTime() <= maxTs) {
        keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
        d.setMonth(d.getMonth() + 1);
      }
    } else {
      const first = Math.floor((minTs - period.start) / WEEK_MS) + 1;
      const last = Math.floor((maxTs - period.start) / WEEK_MS) + 1;
      for (let w = first; w <= last; w++) keys.push(`W${w}`);
    }
    return keys;
  };
  /** A timestamp inside a bucket, so an empty bucket still gets its label. */
  const bucketTs = (key: string): number => {
    if (monthly) {
      const [y, m] = key.split('-').map(Number);
      return new Date(y, m - 1, 1).getTime();
    }
    return period.start + (Number(key.slice(1)) - 1) * WEEK_MS;
  };
  const spanOf = (values: { firstTs: number }[]): { min: number; max: number } => ({
    min: Math.min(...values.map((v) => v.firstTs)),
    max: Math.max(...values.map((v) => v.firstTs)),
  });

  const flowMap = new Map<string, { invoiced: number; collected: number; firstTs: number }>();
  const addFlow = (ts: number, invoicedAmount: number, collectedAmount: number) => {
    if (ts === 0) return;
    const key = bucketKey(ts);
    const e = flowMap.get(key) || { invoiced: 0, collected: 0, firstTs: ts };
    e.invoiced += invoicedAmount;
    e.collected += collectedAmount;
    if (ts < e.firstTs) e.firstTs = ts;
    flowMap.set(key, e);
  };
  // Invoiced by booking day, collected by the day the cash landed: the two
  // halves of the chart answer different questions and must not share a date.
  for (const inv of kpiInvoices) addFlow(invoiceDate(inv), inv.final_amount || 0, 0);
  for (const p of periodPayments) addFlow(paymentDate(p), 0, p.amount || 0);
  const flowSpan = flowMap.size ? spanOf([...flowMap.values()]) : null;
  const flowPoints: FlowPoint[] = flowSpan
    ? bucketKeysBetween(flowSpan.min, flowSpan.max).map((key) => {
        const v = flowMap.get(key);
        const ts = v?.firstTs ?? bucketTs(key);
        return {
          label: bucketLabel(key, ts),
          invoiced: v?.invoiced ?? 0,
          collected: v?.collected ?? 0,
          ts,
        };
      })
    : [];
  const flow: FlowSeries = { points: flowPoints };

  // ── Product mix (CASES and UNITS by case type) ──
  /* Counts, not money: this panel answers "what work do we do" - clicking a
     type names how many cases AND units it is - so it must not show PKR or
     revenue. Units come from the same billable-unit rule the invoices use. */
  const mixMap = new Map<string, { cases: number; units: number }>();
  for (const c of periodCases) {
    const name = caseTypeOf(c, caseTypeNames);
    const e = mixMap.get(name) || { cases: 0, units: 0 };
    e.cases += 1;
    e.units += billableUnits(c);
    mixMap.set(name, e);
  }
  const mixItems: ProductMixItem[] = Array.from(mixMap.entries())
    .map(([name, e], i) => ({
      name,
      value: e.cases,
      units: e.units,
      color: PRODUCT_COLORS[i % PRODUCT_COLORS.length],
    }))
    .sort((a, b) => b.value - a.value || b.units - a.units);
  const productMix: ProductMix = {
    items: mixItems,
    total: mixItems.reduce((s, i) => s + i.value, 0),
    totalUnits: mixItems.reduce((s, i) => s + i.units, 0),
  };

  // ── Clinic standings ──
  const standingMap = new Map<string, { name: string; revenue: number; balance: number; cases: number }>();
  for (const lab of labs) {
    standingMap.set(lab.id, { name: lab.name, revenue: 0, balance: 0, cases: 0 });
  }
  for (const inv of kpiInvoices) {
    const e = standingMap.get(inv.lab_id);
    if (e) { e.revenue += inv.final_amount || 0; e.balance += invoiceBalanceDue(inv); }
  }
  for (const c of periodCases) {
    const e = standingMap.get(c.lab_id);
    if (e) e.cases += 1;
  }
  const rows: ClinicStanding[] = Array.from(standingMap.entries())
    .map(([id, v]) => ({ id, name: v.name, revenue: v.revenue, balance: v.balance, cases: v.cases }))
    .filter((r) => filters.clinicIds.length === 0 || filters.clinicIds.includes(r.id))
    .sort((a, b) => b.revenue - a.revenue);
  const clinicStandings: ClinicStandings = { rows };

  // ── Throughput (received vs delivered per bucket) ──
  const tpMap = new Map<string, { received: number; delivered: number; firstTs: number }>();
  for (const c of filteredCases) {
    const rts = caseDate(c);
    if (inRange(rts, period) && rts > 0) {
      const key = bucketKey(rts);
      const e = tpMap.get(key) || { received: 0, delivered: 0, firstTs: rts };
      e.received += 1;
      if (rts < e.firstTs) e.firstTs = rts;
      tpMap.set(key, e);
    }
    // Delivered in the bucket the delivery happened, from the recorded
    // transition - not from `updated_at`, which any later edit moves.
    const dts = deliveredAt(c);
    if (dts > 0 && inRange(dts, period)) {
      const key = bucketKey(dts);
      const e = tpMap.get(key) || { received: 0, delivered: 0, firstTs: dts };
      e.delivered += 1;
      if (dts < e.firstTs) e.firstTs = dts;
      tpMap.set(key, e);
    }
  }
  // Chronological by the bucket's own timestamp. Sorting the display labels
  // put W10 between W1 and W2 and every month in alphabetical order.
  const tpSpan = tpMap.size ? spanOf([...tpMap.values()]) : null;
  const tpPoints: ThroughputPoint[] = tpSpan
    ? bucketKeysBetween(tpSpan.min, tpSpan.max).map((key) => {
        const v = tpMap.get(key);
        return {
          label: bucketLabel(key, v?.firstTs ?? bucketTs(key)),
          received: v?.received ?? 0,
          delivered: v?.delivered ?? 0,
        };
      })
    : [];
  const throughput: ThroughputSeries = { points: tpPoints };

  // ── Rings ──
  /* Outcomes over the intake cohort, not a snapshot of current status.
     "Currently delivered / cases received" falls when ten open cases arrive
     and never counts a case delivered after the period or a revision that was
     repaired - it measures intake, not delivery or rework. */
  const totalCases = periodCases.length;
  const everDelivered = periodCases.filter(
    (c) => c.status === 'delivered' || (c.history || []).some((h) => h.status === 'delivered'),
  ).length;
  const everRevised = periodCases.filter(
    (c) => c.status === 'revision' || (c.history || []).some((h) => h.status === 'revision'),
  ).length;
  const rings: RingMetrics = {
    collectionRate: invoiced > 0 ? Math.round((collected / invoiced) * 100) : 0,
    deliveryRate: totalCases > 0 ? Math.round((everDelivered / totalCases) * 100) : 0,
    revisionRate: totalCases > 0 ? Math.round((everRevised / totalCases) * 100) : 0,
    totalCases,
  };

  // ── Day heat (day of week) ──
  const dowCounts = new Array(7).fill(0);
  for (const c of periodCases) {
    const ts = caseDate(c);
    if (ts > 0) dowCounts[new Date(ts).getDay()] += 1;
  }
  const dayHeat: DayHeat = {
    days: dowCounts.map((count, dow) => ({ dow, label: DOW_LABELS[dow], count })),
    total: periodCases.length,
  };

  // ── Doctor radar ──
  const docMap = new Map<string, { cases: number; revenue: number }>();
  for (const c of periodCases) {
    if (filters.doctorNames.length && !filters.doctorNames.includes(c.doctor_name)) continue;
    const e = docMap.get(c.doctor_name) || { cases: 0, revenue: 0 };
    e.cases += 1;
    e.revenue += c.final_price || 0;
    docMap.set(c.doctor_name, e);
  }
  const doctorRadar: DoctorRadar = {
    items: Array.from(docMap.entries())
      .map(([doctor, v]) => ({ doctor, cases: v.cases, revenue: v.revenue }))
      .sort((a, b) => b.cases - a.cases)
      .slice(0, 8),
  };

  return {
    period, prevPeriod: prev,
    kpi, flow, productMix, clinicStandings, throughput, rings, dayHeat, doctorRadar,
    inScopeInvoiceIds: kpiInvoices.map((i) => i.id),
    inScopeCaseIds: periodCases.map((c) => c.id),
  };
}

/**
 * Cheap emptiness probe for the Insight board's period fallback: true when
 * the KPI row would read zero cases, zero invoiced money AND zero collected
 * cash for this window, without building the rest of the snapshot. It shares
 * the KPI's own lookup and filter rules, so it can never disagree with
 * buildInsightsSnapshot.
 */
export function isInsightsPeriodEmpty(
  input: { cases: DentalCase[]; invoices: Invoice[]; payments?: PaymentRecord[] },
  spec: PeriodSpec,
  filters: InsightsFilters = { clinicIds: [], doctorNames: [], caseTypeIds: [] },
): boolean {
  const period = periodRange(spec);
  const cases = input.cases || [];
  const invoices = input.invoices || [];
  const caseForInvoice = buildCaseLookup(cases);

  let invoiced = 0;
  for (const inv of invoices) {
    if (!inRange(invoiceDate(inv), period)) continue;
    // The snapshot's own invoice rule, so the probe cannot disagree with it.
    if (!invoiceMatchesFilters(inv, filters, caseForInvoice)) continue;
    invoiced += inv.final_amount || 0;
  }
  if (invoiced !== 0) return false;

  // Cash-only months are not empty: an invoice booked in September can be
  // paid in October, and the board must stay on October to show it.
  const payments = input.payments ?? collectAllPayments(invoices);
  const invoiceOfPayment = paymentInvoiceLookup(invoices);
  for (const p of payments) {
    if (!inRange(paymentDate(p), period)) continue;
    if (!paymentMatchesFilters(p, invoiceOfPayment(p), filters, caseForInvoice)) continue;
    if (p.amount) return false;
  }

  return !cases.some((c) => matchesFilters(c, filters) && inRange(caseDate(c), period));
}

export { formatPKR };
