import type { AppNotification, DentalCase, Invoice } from '../types';
import { getNowStamp } from '../utils/dateUtils';
import { invoiceBalanceDue } from './financeDomain';

/**
 * Notification domain — the single home for notification-building rules that
 * used to live inline in AppContext call sites (audit finding F2). Pure
 * functions only: no React, no state, no DB. Callers receive complete
 * `AppNotification` records and prepend them to state; ids and timestamps are
 * taken as parameters so production and tests share one clock strategy.
 */

const nowStamp = (): string => getNowStamp();

interface BaseInput {
  /** Notification id — pass the same generator used across the app. */
  id: string;
  /** `YYYY-MM-DD HH:mm` local stamp, or omitted for "now". */
  at?: string;
}

/** Case status reached the workstation-visible states. */
export const buildStatusChangeNotification = (
  input: BaseInput & { case: DentalCase; status: DentalCase['status'] },
): AppNotification => ({
  id: input.id,
  type: 'status_change',
  title: `Case ${input.case.case_number} ${input.status.toUpperCase()}`,
  message: `Case ${input.case.case_number} for ${input.case.lab_name} status updated to ${input.status}.`,
  case_id: input.case.id,
  case_number: input.case.case_number,
  is_read: false,
  is_archived: false,
  created_at: input.at ?? nowStamp(),
});

/** A QC inspection failed and the case went back to rework. */
export const buildQcFailedNotification = (
  input: BaseInput & { case: DentalCase; inspectionNo: number; reasonLabel: string },
): AppNotification => ({
  id: input.id,
  type: 'escalation',
  title: `QC failed — ${input.case.case_number}`,
  message: `${input.case.case_number} (${input.case.lab_name}) failed quality inspection #${input.inspectionNo}: ${input.reasonLabel}. Returned for rework.`,
  case_id: input.case.id,
  case_number: input.case.case_number,
  lab_id: input.case.lab_id,
  is_read: false,
  is_archived: false,
  priority: 'high',
  created_at: input.at ?? nowStamp(),
});

/** Deterministic overdue alert, one per case per day (id is case-keyed). */
/**
 * D1 — the reminder cadence lives in `notification_config` (Settings →
 * Notifications). These two helpers turn the stored frequency ids into the day
 * offsets they describe and decide whether a sweep should speak up today.
 */

/** '1_day_before' → -1, 'on_due_date' → 0, '3_days_after' → 3. Spoken forms
 *  ('3 days after') map too: the voice writer stored what it heard, and an id
 *  it could not parse silently switched the cadence filter off. */
const cadenceOffsetOf = (f: string): number | null => {
  const raw = String(f || '').trim();
  if (!raw) return null;
  if (raw === 'on_due_date') return 0;
  const m = /^(\d+)[_\s]*days?[_\s]+(before|after)$/i.exec(raw);
  if (m) return m[2].toLowerCase() === 'before' ? -Number(m[1]) : Number(m[1]);
  return null;
};

/** The canonical id for one day offset: 0 → on_due_date, -1 → 1_day_before. */
const cadenceIdFor = (offset: number): string =>
  offset === 0 ? 'on_due_date' : `${Math.abs(offset)}_day${Math.abs(offset) === 1 ? '' : 's'}_${offset < 0 ? 'before' : 'after'}`;

/**
 * Validate a cadence list against the ids the sweeps understand (08-009).
 *
 * This is the write-boundary validator: unknown ids are dropped instead of
 * being stored verbatim for `cadenceOffsets` to silently discard later.
 * Spoken variants are mapped onto their canonical id; order and duplicates are
 * normalised. An empty result with an empty input is a deliberate "no cadence".
 */
export const normalizeCadence = (frequency?: string[] | null): string[] => {
  const out: string[] = [];
  const seen = new Set<number>();
  for (const f of frequency || []) {
    const offset = cadenceOffsetOf(f);
    if (offset === null || seen.has(offset)) continue;
    seen.add(offset);
    out.push(cadenceIdFor(offset));
  }
  return out;
};

export const cadenceOffsets = (frequency?: string[] | null): number[] =>
  (frequency || [])
    .map((f) => cadenceOffsetOf(f))
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);

/**
 * Should a due/overdue item be reminded about today?
 *
 * - no cadence configured → `true` (legacy behaviour: every sweep, every item)
 * - the day offset is one the user ticked → `true`
 * - the item is older than the last ticked offset → `true`
 *
 * That last rule is deliberate: once a receivable or an overdue case has run
 * past the final reminder we keep reminding rather than silently dropping it.
 */
export const shouldRemind = (frequency: string[] | null | undefined, dueDate: string, today: string): boolean => {
  if (!frequency || frequency.length === 0) return true;
  const offsets = cadenceOffsets(frequency);
  if (offsets.length === 0) return true;
  const days = Math.round((Date.parse(today) - Date.parse(dueDate)) / 86_400_000);
  if (Number.isNaN(days)) return true;
  return days >= offsets[offsets.length - 1] || offsets.includes(days);
};

export const buildOverdueAlerts = (
  cases: DentalCase[],
  today: string,
  idOf: (c: DentalCase) => string,
  /** Optional stored cadence; omit for the legacy "every overdue case" sweep. */
  cadence?: string[] | null,
): AppNotification[] =>
  (cases || [])
    .filter((c) => {
      if (!c || c.status === 'delivered' || c.status === 'cancelled') return false;
      // With a cadence configured the cadence owns the window (it can start a
      // day early); without one we keep the legacy "strictly past due" sweep.
      if (cadence === undefined) return (c.delivery_date || '') < today;
      if (!c.delivery_date) return false;
      /* A before-due offset is a "due soon" reminder, not an overdue notice:
         this builder's title says the delivery was MISSED, so it must never
         fire before the due date (08-008). */
      const days = Math.round((Date.parse(today) - Date.parse(c.delivery_date)) / 86_400_000);
      if (Number.isNaN(days) || days < 0) return false;
      return shouldRemind(cadence, c.delivery_date, today);
    })
    .map((c) => ({
      id: idOf(c),
      type: 'overdue_case' as const,
      title: `Case ${c.case_number} Overdue Notice`,
      message: `Case ${c.case_number} (${c.patient_name} - ${c.doctor_name}) missed scheduled delivery on ${c.delivery_date}. Priority triage required.`,
      case_id: c.id,
      case_number: c.case_number,
      lab_id: c.lab_id,
      is_read: false,
      read: false,
      created_at: getNowStamp(),
    }));

/** Deterministic unpaid-invoice reminders, one per invoice past its due date. */
export const buildUnpaidInvoiceAlerts = (
  invoices: Invoice[],
  today: string,
  idOf: (inv: Invoice) => string,
  /** Optional stored cadence; omit for the legacy "every due invoice" sweep. */
  cadence?: string[] | null,
): AppNotification[] =>
  (invoices || [])
    .filter((inv) => {
      /* Reminders chase a BALANCE, never the stored status: an invoice cleared
         by a credit note has nothing to chase, and one whose status was never
         updated still does. */
      if (!inv || invoiceBalanceDue(inv) <= 0 || inv.status_v2 === 'voided' || !inv.due_date) return false;
      return cadence === undefined ? inv.due_date <= today : shouldRemind(cadence, inv.due_date, today);
    })
    .map((inv) => ({
      id: idOf(inv),
      type: 'unpaid_invoice' as const,
      title: `Payment Due — Invoice ${inv.invoice_number}`,
      message: `${invoiceBalanceDue(inv).toLocaleString()} PKR outstanding for ${inv.patient_name || inv.lab_name}. Due ${inv.due_date}.`,
      invoice_id: inv.id,
      case_number: inv.case_number,
      lab_id: inv.lab_id,
      is_read: false,
      read: false,
      created_at: getNowStamp(),
    }));

/**
 * ESCALATION — the third reminder sweep.
 *
 * `NotificationConfig.enable_escalation`, `escalation_threshold_days` and
 * `recurring_interval` were all rendered in Settings → Notifications, saved,
 * and audited — and read by nothing. The two existing sweeps only ever looked at
 * the `overdue_frequencies` / `payment_frequencies` arrays, and
 * `escalation_threshold_days` appeared solely as a sample value in the email
 * preview. The `escalation` notification kind was declared and never produced.
 *
 * So the settings were a promise with no implementation. This is the
 * implementation.
 *
 * The rule an operator expects from "Escalate unresolved reminders / after N
 * days / repeat every M":
 *
 *   1. an unpaid invoice that is at least `escalation_threshold_days` past due
 *      becomes an escalation, and
 *   2. it STAYS escalated, re-notifying on the configured interval, until the
 *      money arrives.
 *
 * Point 2 is the whole point of the setting and the reason it needs an interval
 * at all: a case that has been ignored for a month should not produce one row
 * forever, nor forty rows in a week.
 *
 * Deterministic ids carry the interval bucket (`…-esc-7`), so re-running the
 * sweep on the same day is a no-op — the same discipline the other two sweeps
 * use, because a duplicate id aborts the whole SQLite sync transaction.
 */

/** Days → how many days of the interval have elapsed. */
const daysBetween = (from: string, to: string): number =>
  Math.round(
    (new Date(`${to}T00:00:00`).getTime() - new Date(`${from}T00:00:00`).getTime()) / 86_400_000,
  );

const INTERVAL_DAYS: Record<string, number> = {
  daily: 1,
  every_3_days: 3,
  weekly: 7,
};

export interface EscalationRule {
  enabled: boolean;
  thresholdDays: number;
  /** 'daily' | 'every_3_days' | 'weekly'; anything unknown is treated as weekly. */
  interval: string;
}

export const buildEscalationAlerts = (
  invoices: Invoice[],
  today: string,
  idOf: (inv: Invoice, intervalBucket: number) => string,
  rule: EscalationRule,
): AppNotification[] => {
  if (!rule?.enabled) return [];

  const threshold = Number.isFinite(rule.thresholdDays) ? Math.max(1, Math.round(rule.thresholdDays)) : 7;
  const step = INTERVAL_DAYS[rule.interval] ?? INTERVAL_DAYS.weekly;

  return (invoices || [])
    .filter((inv) => {
      /* Reminders chase a BALANCE, never the stored status: an invoice cleared
         by a credit note has nothing to chase, and one whose status was never
         updated still does. */
      if (!inv || invoiceBalanceDue(inv) <= 0 || inv.status_v2 === 'voided' || !inv.due_date) return false;
      return daysBetween(inv.due_date, today) >= threshold;
    })
    .map((inv) => {
      const overdueDays = daysBetween(inv.due_date, today);
      // Bucket 0 = first escalation; each further `step` days is another one.
      const bucket = Math.floor(overdueDays / step);
      const outstanding = invoiceBalanceDue(inv);
      return {
        id: idOf(inv, bucket),
        type: 'escalation' as const,
        title: `Escalated — Invoice ${inv.invoice_number} unpaid ${overdueDays} days`,
        message:
          `${outstanding.toLocaleString()} PKR outstanding for ${inv.patient_name || inv.lab_name}. ` +
          `Due ${inv.due_date}. Unresolved after ${overdueDays} days — escalate to management.`,
        invoice_id: inv.id,
        case_number: inv.case_number,
        lab_id: inv.lab_id,
        is_read: false,
        read: false,
        is_archived: false,
        created_at: getNowStamp(),
      };
    });
};

/** Prefixes of the machine-generated alert families (the reminder sweeps). */
const SWEEP_PREFIX = ['notif-overdue-', 'notif-unpaid-', 'notif-escalation-'];

/** Default retained history. Unread rows are always kept (see below). */
export const MAX_NOTIFICATIONS = 200;

/**
 * Reconciles the stored notification list with the data it describes.
 *
 * The sweeps only ever PREPEND: when an overdue case was delivered or an
 * invoice was paid, its alert stayed forever. The list therefore grew with the
 * database - every row is synced on each save - and the inbox filled with
 * "Payment Due" rows for money already received. This removes exactly the
 * machine alerts whose cause is gone, never a human-authored one, and caps the
 * read history.
 *
 * Returns the SAME array when nothing changes, so the effect that calls it
 * does not force a database sync on every case edit.
 */
export const pruneResolvedAlerts = (
  prev: AppNotification[],
  opts: {
    /** Cases still in play (not delivered/cancelled). */
    liveCaseIds: ReadonlySet<string>;
    /** Invoices with a balance still to chase (not voided). */
    chaseableInvoiceIds: ReadonlySet<string>;
    max?: number;
  },
): AppNotification[] => {
  const max = opts.max ?? MAX_NOTIFICATIONS;
  const isUnread = (n: AppNotification) => !n.is_read && !n.read;
  const isStale = (n: AppNotification): boolean => {
    const id = n.id || '';
    if (id.startsWith(SWEEP_PREFIX[0])) return !!n.case_id && !opts.liveCaseIds.has(n.case_id);
    if (id.startsWith(SWEEP_PREFIX[1]) || id.startsWith(SWEEP_PREFIX[2])) {
      return !!n.invoice_id && !opts.chaseableInvoiceIds.has(n.invoice_id);
    }
    return false;
  };

  let next = (prev || []).filter((n) => !isStale(n));

  /* Escalations re-mint every interval bucket (`…-esc-7`, `…-esc-14`, …) and a
     newer bucket supersedes the older one, but nothing ever removed it while
     every unread row was kept forever. The list is newest-first, so the first
     row per invoice is its latest bucket (08-016). */
  const seenEscalation = new Set<string>();
  next = next.filter((n) => {
    const id = n.id || '';
    if (!id.startsWith(SWEEP_PREFIX[2])) return true;
    const key = n.invoice_id || id;
    if (seenEscalation.has(key)) return false;
    seenEscalation.add(key);
    return true;
  });

  if (next.length > max) {
    /* Keep an unread message a PERSON wrote, then fill the budget newest-first.
       Keeping every unread row was what let the machine-generated set grow
       without bound; a dropped sweep alert is regenerated by the next sweep,
       a dropped human message is gone. */
    const isMachine = (n: AppNotification) =>
      SWEEP_PREFIX.some((prefix) => (n.id || '').startsWith(prefix));
    const keep = new Set<string>();
    next.forEach((n) => { if (isUnread(n) && !isMachine(n)) keep.add(n.id); });
    for (const n of next) {
      if (keep.size >= max) break;
      keep.add(n.id);
    }
    next = next.filter((n) => keep.has(n.id));
  }

  return next.length === (prev || []).length ? prev : next;
};

/**
 * Append-only prepending helper shared by every caller: keeps the existing
 * dedupe-inside-the-updater discipline (a duplicate id aborts the whole SQLite
 * sync transaction) while collapsing the repeated `setNotifications` shapes.
 */
export const prependUniqueNotifications = (
  prev: AppNotification[],
  fresh: AppNotification[],
): AppNotification[] => {
  const existing = new Set((prev || []).map((n) => n.id));
  const adding = fresh.filter((a) => !existing.has(a.id));
  return adding.length > 0 ? [...adding, ...(prev || [])] : prev || [];
};

/** Wraps the generic `addNotification` path used by arbitrary UI callers. */
export const buildGenericNotification = (
  n: Omit<AppNotification, 'id' | 'created_at' | 'is_read' | 'read' | 'is_archived'>,
  id: string,
): AppNotification => ({
  ...n,
  id,
  created_at: getNowStamp(),
  is_read: false,
  read: false,
  is_archived: false,
});

/** Credit note / debit adjustment / refund posted. */
export const buildAdjustmentNotification = (
  input: BaseInput & {
    kind: 'credit_note' | 'debit_adjustment' | 'refund';
    adjNum: string;
    labId: string;
    labName: string;
    amount: number;
    reason: string;
  },
): AppNotification => {
  const title =
    input.kind === 'credit_note'
      ? `Credit Note Issued: ${input.adjNum}`
      : input.kind === 'debit_adjustment'
        ? `Debit Surcharge: ${input.adjNum}`
        : `Refund Issued: ${input.adjNum}`;
  return {
    id: input.id,
    type: 'system',
    title,
    message: `${title} for ${input.labName}. Amount: PKR ${(input.amount || 0).toLocaleString()}. Reason: ${input.reason}`,
    lab_id: input.labId,
    is_read: false,
    is_archived: false,
    created_at: input.at ?? nowStamp(),
  };
};

/** Advance deposit recorded through the V2 cashier command flow (title keyed on the ADV number, message on the receipt). */
export const buildAdvanceDepositV2Notification = (
  input: BaseInput & { labId: string; labName: string; amount: number; advNum: string; receiptNum: string; formatAmount: (n: number) => string },
): AppNotification => ({
  id: input.id,
  type: 'system',
  title: `Advance Deposit Received: ${input.advNum}`,
  message: `Deposit of ${input.formatAmount(input.amount)} added to ${input.labName} credit wallet. Receipt ${input.receiptNum}.`,
  lab_id: input.labId,
  is_read: false,
  is_archived: false,
  created_at: input.at ?? nowStamp(),
});

/** Payment received against one or more invoices. */
export const buildPaymentReceivedNotification = (
  input: BaseInput & { labId: string; labName: string; amount: number; method: string; receiptNum: string; formatAmount: (n: number) => string },
): AppNotification => ({
  id: input.id,
  type: 'system',
  title: `Payment Received: ${input.receiptNum}`,
  message: `Received ${input.formatAmount(input.amount)} from ${input.labName} via ${input.method.toUpperCase()}. Receipt ${input.receiptNum} issued.`,
  lab_id: input.labId,
  is_read: false,
  is_archived: false,
  created_at: input.at ?? nowStamp(),
});
