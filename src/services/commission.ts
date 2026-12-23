import type { AccountAdjustment, AdvancePayment, DentalLab, Invoice, PaymentRecord } from '../types';
import { auditRepo, commissionPayoutsRepo } from '../db/repos';
import {
  effectiveRate,
  type ClinicAssignment,
  type Person,
} from './persons';

/**
 * Commission domain.
 *
 * WHAT A PARTNER IS PAID ON
 * Collected, not billed. A partner's commission is a share of money the lab has
 * actually received, so an invoice that was issued but never paid earns nothing
 * yet — it accrues when the cash arrives, inside the period the cash arrived in.
 * Billed value is still shown, because "we billed 1.8M and collected 48k" is the
 * conversation the report exists to start, but it is context, not the basis.
 *
 * Money received means: direct payments and advance deposits, minus refunds.
 * An advance APPLICATION is deliberately excluded: that credit was already
 * counted as collected on the day it was deposited, and counting it again when
 * it is spent against an invoice would pay the partner twice for one rupee.
 *
 * PERIODS
 * A statement period ends on a cutoff day (1–28) rather than the calendar month,
 * because that is how the lab settles with partners. The period is identified by
 * the month it ENDS in, and every period is [previous cutoff + 1 day, cutoff].
 */

export interface CommissionPeriod {
  /** `YYYY-MM` of the month the period ends in. Stable across cutoff changes. */
  key: string;
  /** Short label for headings: "Oct 2026". */
  label: string;
  /** Inclusive ISO dates (`YYYY-MM-DD`). */
  start: string;
  end: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clampCutoff = (day: number) => Math.min(28, Math.max(1, Math.round(day) || 1));

/** Last day of a month, so a cutoff of 31 can never overflow into the next month. */
const monthEnd = (year: number, monthIndex: number, day: number): Date => {
  const lastDay = new Date(year, monthIndex + 1, 0).getDate();
  return new Date(year, monthIndex, Math.min(clampCutoff(day), lastDay));
};

/**
 * `count` consecutive periods, oldest first, ending with the period that
 * contains (or most recently closed before) `today`.
 */
export const buildPeriods = (
  cutoffDay: number,
  count: number,
  today: Date = new Date(),
): CommissionPeriod[] => {
  const cutoff = clampCutoff(cutoffDay);
  const safeCount = Math.max(1, Math.min(36, Math.round(count) || 1));

  /* The period CONTAINING today ends at the next cutoff on or after today.
     With a cutoff of the 5th, 28 November sits in the period that ends 5
     December — not the one that ended on 5 November. Getting this backwards
     hides the period the operator is actually working in, which is the one bug
     this report cannot afford. */
  let endMonth = today.getMonth();
  let endYear = today.getFullYear();
  if (today.getDate() > cutoff) {
    endMonth += 1;
    if (endMonth > 11) {
      endMonth = 0;
      endYear += 1;
    }
  }

  const out: CommissionPeriod[] = [];
  for (let i = 0; i < safeCount; i++) {
    const absoluteMonth = endYear * 12 + endMonth - i;
    const year = Math.floor(absoluteMonth / 12);
    const monthIndex = ((absoluteMonth % 12) + 12) % 12;
    const end = monthEnd(year, monthIndex, cutoff);
    const prev = monthEnd(year, monthIndex - 1, cutoff);
    const start = new Date(prev);
    start.setDate(start.getDate() + 1);
    out.push({
      key: `${end.getFullYear()}-${pad(end.getMonth() + 1)}`,
      label: `${end.toLocaleString('default', { month: 'short' })} ${end.getFullYear()}`,
      start: iso(start),
      end: iso(end),
    });
  }
  return out.reverse();
};

/**
 * Calendar-month statement periods, oldest first.
 *
 * Month-end closing is the unit of account now: a month is closed as one
 * position, so the commission statement reads in whole calendar months rather
 * than cutoff-day windows. `startMonth` is the closings start the operator
 * chose ('YYYY-MM'); the range always runs through the month that contains
 * today, so the month being worked in is never missing from the statement.
 */
export const buildMonthPeriods = (
  startMonth: string,
  today: Date = new Date(),
): CommissionPeriod[] => {
  const endKey = `${today.getFullYear()}-${pad(today.getMonth() + 1)}`;
  const valid = /^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth || '');
  const fromKey = valid && startMonth <= endKey ? startMonth : endKey;
  const [startYear, startMonthNumber] = fromKey.split('-').map(Number);

  const out: CommissionPeriod[] = [];
  let year = startYear;
  let monthNumber = startMonthNumber;
  for (let i = 0; i < 60; i++) {
    const key = `${year}-${pad(monthNumber)}`;
    out.push({
      key,
      label: `${new Date(year, monthNumber - 1, 1).toLocaleString('default', { month: 'short' })} ${year}`,
      start: `${key}-01`,
      end: iso(new Date(year, monthNumber, 0)),
    });
    if (key >= endKey) break;
    monthNumber += 1;
    if (monthNumber > 12) {
      monthNumber = 1;
      year += 1;
    }
  }
  return out;
};

/** Which period a date falls in, for a given cutoff. `null` when it predates all. */
export const periodKeyForDate = (dateISO: string, cutoffDay: number): string | null => {
  const day = (dateISO || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const cutoff = clampCutoff(cutoffDay);
  const [y, m, d] = day.split('-').map(Number);
  let year = y;
  let month = m; // 1-based: the month the period ends in
  if (d < cutoff) {
    month -= 1;
    if (month < 1) {
      month = 12;
      year -= 1;
    }
  }
  return `${year}-${pad(month)}`;
};

export interface CommissionClinicRow {
  labId: string;
  labName: string;
  cases: number;
  billed: number;
  collected: number;
  rate: number;
  commission: number;
}

export interface CommissionPayout {
  id: string;
  personId: string;
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  billed: number;
  collected: number;
  rate: number;
  amount: number;
  paidOn: string;
  note?: string;
  recordedBy?: string;
  createdAt: string;
}

export interface CommissionPersonRow {
  /** The period this row belongs to — lets a row carry its own period in a table. */
  periodKey: string;
  /** `null` groups every clinic with no partner: it can be billed, but never paid. */
  personId: string | null;
  personName: string;
  /** "5%" for a person-wide rate, or "per clinic" when each clinic differs. */
  rateLabel: string;
  clinics: CommissionClinicRow[];
  cases: number;
  billed: number;
  collected: number;
  commission: number;
  payout: CommissionPayout | null;
  /** Commission earned but not yet handed over (can be negative after a refund). */
  outstanding: number;
}

export interface CommissionPeriodBlock {
  period: CommissionPeriod;
  rows: CommissionPersonRow[];
  totals: {
    cases: number;
    billed: number;
    collected: number;
    commission: number;
    paid: number;
    outstanding: number;
  };
}

export interface OwnershipPoint {
  lab_id: string;
  person_id: string | null;
  rate: number;
  effective_from: string;
}

export interface CommissionInput {
  invoices: Invoice[];
  payments: PaymentRecord[];
  /** Advance deposits - cash received that lives outside the invoice rows. */
  advances?: AdvancePayment[];
  refunds: AccountAdjustment[];
  labs: DentalLab[];
  persons: Person[];
  assignments: Record<string, ClinicAssignment>;
  /** Dated ownership/rate changes; a period uses the value in force at its end. */
  ownershipHistory?: OwnershipPoint[];
  payouts: CommissionPayout[];
  periods: CommissionPeriod[];
  /** `'all'` or a person id. */
  personFilter?: string;
}

const dayOf = (value: string | undefined | null): string => (value || '').slice(0, 10);
const inPeriod = (day: string, period: CommissionPeriod) =>
  !!day && day >= period.start && day <= period.end;

/**
 * What a payment row does to "money received".
 *
 * Only real cash movements count. An advance ALLOCATION is excluded because
 * the deposit that funded it was already counted on the day it was banked -
 * counting the application too would pay the partner twice for one rupee. A
 * credit note or debit adjustment moves no cash at all, and a refund sends
 * money back out, so it subtracts.
 */
export const paymentFactor = (type?: string): number => {
  switch (String(type || '')) {
    case 'advance_allocation':
    case 'advance_applied':
    case 'credit_note':
    case 'debit_adjustment':
    case 'adjustment':
      return 0;
    case 'refund':
      return -1;
    default:
      // invoice_payment, advance_payment and legacy rows are real receipts.
      return 1;
  }
};

export interface CommissionPreviewRow {
  /** Money received in the period for this clinic. */
  collected: number;
  /** The rate that applies to this clinic (person rate or clinic override). */
  rate: number;
}

/**
 * The commission a statement PREVIEW shows.
 *
 * Partners are paid on money COLLECTED, never on what was billed: the payout
 * statement (`buildCommission`) computes `collected × rate`. The monthly
 * statement's banner used to multiply the BILLED value, printing a figure
 * several times what would actually be paid (BILL-11). One helper so the
 * preview and the payout can only agree.
 */
export const commissionPreview = (rows: CommissionPreviewRow[]): number =>
  rows.reduce(
    (sum, row) => sum + Math.round(((row.collected || 0) * (row.rate || 0)) / 100),
    0,
  );

export const buildCommission = (input: CommissionInput): CommissionPeriodBlock[] => {
  const { invoices, payments, advances, refunds, labs, persons, assignments, payouts, periods } = input;
  const filter = input.personFilter && input.personFilter !== 'all' ? input.personFilter : null;
  const labById = new Map(labs.map((lab) => [lab.id, lab]));
  /* Ownership is dated: sorted once, then read per period. */
  const historyByLab = new Map<string, OwnershipPoint[]>();
  for (const point of input.ownershipHistory || []) {
    if (!historyByLab.has(point.lab_id)) historyByLab.set(point.lab_id, []);
    historyByLab.get(point.lab_id)!.push(point);
  }
  for (const rows of historyByLab.values()) rows.sort((a, b) => a.effective_from.localeCompare(b.effective_from));

  const payoutFor = (personId: string | null, periodKey: string): CommissionPayout | null =>
    personId
      ? (payouts.find((p) => p.personId === personId && p.periodKey === periodKey) ?? null)
      : null;

  return periods.map((period) => {
    /* Who owned a clinic on the day this period closed, and at what rate.
       Dated history wins; a clinic with no history falls back to today's
       assignment, which is what every clinic had before migration 037. */
    const ownerAt = (labId: string): { personId: string | null; rate: number } => {
      const rows = historyByLab.get(labId);
      if (rows && rows.length) {
        let chosen: OwnershipPoint | undefined;
        for (const point of rows) {
          if (point.effective_from <= period.end) chosen = point;
          else break;
        }
        if (chosen) {
          const rate = Number(chosen.rate);
          return {
            personId: chosen.person_id ?? null,
            rate: Math.max(0, Math.min(100, Number.isFinite(rate) ? rate : 0)),
          };
        }
      }
      return {
        personId: assignments[labId]?.personId ?? null,
        rate: effectiveRate(labId, persons, assignments),
      };
    };

    // One pass over the period's invoices and receipts, keyed by clinic.
    const clinics = new Map<string, CommissionClinicRow>();
    const touched = (labId: string, labName?: string): CommissionClinicRow => {
      const existing = clinics.get(labId);
      if (existing) return existing;
      const row: CommissionClinicRow = {
        labId,
        labName: labById.get(labId)?.name || labName || 'Unknown clinic',
        cases: 0,
        billed: 0,
        collected: 0,
        rate: ownerAt(labId).rate,
        commission: 0,
      };
      clinics.set(labId, row);
      return row;
    };

    for (const invoice of invoices) {
      /* A voided invoice was never owed, and a draft was never issued: neither
         is billed work, and both used to inflate the case count and the billed
         column. Collected money is unaffected - it comes from receipts. */
      if (invoice.status_v2 === 'voided' || invoice.status_v2 === 'draft') continue;
      const day = dayOf(invoice.created_at || invoice.issue_date);
      if (!inPeriod(day, period)) continue;
      const row = touched(invoice.lab_id, invoice.lab_name);
      row.cases += 1;
      row.billed += invoice.final_amount || 0;
    }

    for (const payment of payments) {
      const factor = paymentFactor(payment.payment_type);
      if (factor === 0) continue;
      const day = dayOf(payment.payment_date);
      if (!inPeriod(day, period)) continue;
      const labId = payment.lab_id || '';
      if (!labId) continue;
      touched(labId, payment.lab_name).collected += factor * (payment.amount || 0);
    }

    /* Advance deposits are receipts too: the cash arrived on the deposit day
       even though no invoice was touched. The deposit is counted here, once;
       applying it later is an allocation and earns nothing more. */
    for (const advance of advances || []) {
      const day = dayOf(advance.payment_date || advance.created_at);
      if (!inPeriod(day, period)) continue;
      if (!advance.lab_id) continue;
      touched(advance.lab_id, advance.lab_name).collected += advance.amount || 0;
    }

    for (const refund of refunds) {
      if (refund.type !== 'refund') continue;
      const day = dayOf(refund.date || refund.created_at);
      if (!inPeriod(day, period)) continue;
      if (!refund.lab_id) continue;
      touched(refund.lab_id, refund.lab_name).collected -= refund.amount || 0;
    }

    for (const row of clinics.values()) {
      /* Exact here; the partner row below is the rounding unit. Rounding every
         clinic first and then adding them drifted a few rupees off the true
         percentage of the partner's collections. */
      row.commission = (row.collected * row.rate) / 100;
    }

    // Group by partner.
    const byPerson = new Map<string, CommissionPersonRow>();
    for (const clinicRow of clinics.values()) {
      const owner = ownerAt(clinicRow.labId);
      const personId = owner.personId;
      const person = personId ? persons.find((p) => p.id === personId) : null;
      const key = person?.id ?? '__unassigned__';
      let row = byPerson.get(key);
      if (!row) {
        row = {
          periodKey: period.key,
          personId: person?.id ?? null,
          personName: person?.name ?? 'Unassigned clinics',
          rateLabel: person
            ? person.rateScope === 'clinic'
              ? 'per clinic'
              : `${person.commissionRate}%`
            : '—',
          clinics: [],
          cases: 0,
          billed: 0,
          collected: 0,
          commission: 0,
          payout: null,
          outstanding: 0,
        };
        byPerson.set(key, row);
      }
      row.clinics.push(clinicRow);
      row.cases += clinicRow.cases;
      row.billed += clinicRow.billed;
      row.collected += clinicRow.collected;
      row.commission += clinicRow.commission;
    }

    // One rounding step per partner-period: the figure that is actually paid.
    for (const row of byPerson.values()) row.commission = Math.round(row.commission);

    const rows = [...byPerson.values()]
      .filter((row) => (filter ? row.personId === filter : true))
      .map((row) => {
        const payout = payoutFor(row.personId, period.key);
        return {
          ...row,
          payout,
          outstanding: row.personId ? row.commission - (payout?.amount ?? 0) : 0,
        };
      })
      .sort((a, b) => {
        // Partners first, unassigned last; then by name.
        if ((a.personId === null) !== (b.personId === null)) return a.personId === null ? 1 : -1;
        return a.personName.localeCompare(b.personName);
      });

    const sum = (pick: (row: CommissionPersonRow) => number) =>
      rows.reduce((total, row) => total + pick(row), 0);

    return {
      period,
      rows,
      totals: {
        cases: sum((r) => r.cases),
        billed: sum((r) => r.billed),
        collected: sum((r) => r.collected),
        commission: sum((r) => r.commission),
        paid: sum((r) => r.payout?.amount ?? 0),
        outstanding: sum((r) => r.outstanding),
      },
    };
  });
};

// ───────────────────────────────────────────────────────────── payouts (writes)

const toPayout = (row: any): CommissionPayout => ({
  id: row.id,
  personId: row.personId,
  periodKey: row.periodKey,
  periodStart: row.periodStart,
  periodEnd: row.periodEnd,
  billed: Number(row.billed ?? 0),
  collected: Number(row.collected ?? 0),
  rate: Number(row.rate ?? 0),
  amount: Number(row.amount ?? 0),
  paidOn: row.paidOn,
  note: row.note,
  recordedBy: row.recordedBy,
  createdAt: row.createdAt,
});

export const loadPayouts = (): CommissionPayout[] => {
  try {
    return commissionPayoutsRepo.all().map(toPayout);
  } catch {
    // Before the engine is ready there is nothing to read; an empty statement is
    // the honest answer, and the tab renders its empty state instead of crashing.
    return [];
  }
};

export interface RecordPayoutInput {
  personId: string;
  personName: string;
  period: CommissionPeriod;
  rate: number;
  billed: number;
  collected: number;
  /** Commission at the time of payout; the stored snapshot. */
  commission: number;
  /** What is actually being handed over (may differ from the computed figure). */
  amount: number;
  paidOn: string;
  note?: string;
  actor?: string;
}

export const recordPayout = (input: RecordPayoutInput): CommissionPayout => {
  const amount = Math.round(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Payout amount must be greater than zero.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn)) {
    throw new Error('Payout date must be a date (YYYY-MM-DD).');
  }
  const earned = Math.round(input.commission);
  if (amount > earned) {
    throw new Error(
      `The payout cannot exceed the commission earned (${earned.toLocaleString()}): pay ${earned.toLocaleString()} or less.`,
    );
  }
  const existing = (() => {
    try {
      return commissionPayoutsRepo.byPersonPeriod(input.personId, input.period.key);
    } catch {
      return undefined;
    }
  })();
  if (existing) {
    throw new Error(`${input.personName} already has a payout for ${input.period.label}. Use "Pay balance" to add to it.`);
  }

  const row = commissionPayoutsRepo.insert({
    personId: input.personId,
    periodKey: input.period.key,
    periodStart: input.period.start,
    periodEnd: input.period.end,
    billed: Math.round(input.billed),
    collected: Math.round(input.collected),
    rate: input.rate,
    amount,
    paidOn: input.paidOn,
    note: input.note?.trim() || null,
    recordedBy: input.actor ?? 'System',
    createdAt: new Date().toISOString(),
  });

  try {
    auditRepo.log({
      actor: input.actor ?? 'System',
      action: 'commission.payout.recorded',
      entity_type: 'commission_payout',
      entity_id: row.id,
      entity_ref: `${input.personName} · ${input.period.key}`,
      notes: input.note?.trim() || undefined,
      new_state: {
        person_id: input.personId,
        period_key: input.period.key,
        period_start: input.period.start,
        period_end: input.period.end,
        billed: Math.round(input.billed),
        collected: Math.round(input.collected),
        rate: input.rate,
        amount,
        paid_on: input.paidOn,
      },
    });
  } catch {
    // The audit trail must never be the reason a recorded payment disappears.
  }

  return toPayout(row);
};

/**
 * Pay the rest of a period's commission on an existing payout record.
 *
 * A partial payout used to strand the remainder: the row existed, so the
 * period read as paid and the Mark-paid button disappeared, with no way to
 * hand over the balance except reopening (which deletes the record). This
 * adds to the same record and writes BOTH amounts to the audit trail, so the
 * history is still complete.
 */
export const topUpPayout = (input: {
  payout: CommissionPayout;
  /** The extra amount handed over now. */
  additional: number;
  paidOn: string;
  note?: string;
  actor?: string;
  /** The commission currently earned for this partner-period. */
  earned: number;
}): CommissionPayout => {
  const additional = Math.round(Number(input.additional));
  if (!Number.isFinite(additional) || additional <= 0) {
    throw new Error('The additional amount must be greater than zero.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn)) {
    throw new Error('Payout date must be a date (YYYY-MM-DD).');
  }
  const total = input.payout.amount + additional;
  const earned = Math.round(input.earned);
  if (total > earned) {
    throw new Error(
      `The total payout cannot exceed the commission earned (${earned.toLocaleString()}).`,
    );
  }
  const note = [input.payout.note, input.note?.trim() || `Balance paid ${input.paidOn}`]
    .filter(Boolean)
    .join(' · ');
  const updated = commissionPayoutsRepo.update(input.payout.id, { amount: total, note });
  if (!updated) throw new Error('The payout record could not be updated.');
  try {
    auditRepo.log({
      actor: input.actor ?? 'System',
      action: 'commission.payout.topped_up',
      entity_type: 'commission_payout',
      entity_id: input.payout.id,
      entity_ref: `${input.payout.personId} · ${input.payout.periodKey}`,
      notes: input.note?.trim() || undefined,
      old_state: { amount: input.payout.amount },
      new_state: { amount: total, additional, paid_on: input.paidOn },
    });
  } catch {
    // The money record is updated; the audit trail must not undo it.
  }
  return toPayout(updated);
};

export const removePayout = (input: { id: string; actor?: string; reason?: string }): void => {  const before = commissionPayoutsRepo.byId(input.id);
  commissionPayoutsRepo.delete(input.id);
  try {
    auditRepo.log({
      actor: input.actor ?? 'System',
      action: 'commission.payout.removed',
      entity_type: 'commission_payout',
      entity_id: input.id,
      entity_ref: before ? `${before.personId} · ${before.periodKey}` : input.id,
      reason: input.reason || 'payout_reopened',
      old_state: before
        ? { amount: before.amount, paid_on: before.paidOn, period_key: before.periodKey }
        : undefined,
    });
  } catch {
    // See above: the removal already happened and must not be half-undone.
  }
};
