/**
 * Jarvis audit trail — one shared store for every AI action.
 *
 * The AI is a second operator: it reads figures and proposes writes against the
 * same database the users type into. The contract requires that every AI action
 * records who, what and the before/after values, so this module owns the record
 * instead of a React context: `VoiceShell` (the only place AI intent is resolved
 * and writes execute) records here, and Settings → Jarvis Audit subscribes to
 * the same list.
 *
 * Keeping it module-level also fixes the real failure the tab had: the log used
 * to live inside `JarvisProvider`, but nothing ever called that provider's
 * `sendCommand`, so every AI action went through `VoiceShell` and was never
 * recorded — the tab read "No AI actions logged yet" forever.
 *
 * `confirmed` means the operator passed a gate for this write — the amber
 * confirmation or the typed destructive token. A queued write is recorded as
 * `confirmed: false`; nothing that has not been approved may look approved.
 *
 * Deliberately in memory: this is the live tail of *this session*, capped at 100
 * entries like the voice memory. Durable history belongs in `audit_events`,
 * which is where the shell's own writes are recorded.
 */
import { useSyncExternalStore } from 'react';
import type { WriteCommand } from './voiceWrite';
import { advanceRemaining, invoiceBalanceDue } from './financeDomain';

export interface JarvisAuditEntry {
  ts: string;
  userId: string | null;
  action: string;
  target: string | null;
  before: unknown;
  after: unknown | null;
  risk: 'read' | 'write' | 'destructive';
  confirmed: boolean;
  /** Ties one request together: planner → tool → gate → audit row. */
  traceId?: string;
  /** Set when the write was approved but did not apply (permission, lookup, error). */
  failed?: boolean;
}

const MAX_ENTRIES = 100;

let entries: JarvisAuditEntry[] = [];
let listeners: Array<() => void> = [];

const emit = (): void => {
  for (const listener of listeners) listener();
};

/** Append one action to the live log. Returns the stored entry. */
export const recordJarvisAction = (
  entry: Omit<JarvisAuditEntry, 'ts'> & { ts?: string },
): JarvisAuditEntry => {
  const stored: JarvisAuditEntry = { ...entry, ts: entry.ts ?? new Date().toISOString() };
  entries = [...entries, stored].slice(-MAX_ENTRIES);
  emit();
  return stored;
};

export const getJarvisAuditLog = (): JarvisAuditEntry[] => entries;

export const subscribeJarvisAudit = (listener: () => void): (() => void) => {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
};

/** Settings → Jarvis Audit reads the live log; re-renders when an action lands. */
export const useJarvisAuditLog = (): JarvisAuditEntry[] =>
  useSyncExternalStore(subscribeJarvisAudit, getJarvisAuditLog, getJarvisAuditLog);

export const clearJarvisAudit = (): void => {
  entries = [];
  emit();
};

/** Test-only: drop the log and any subscribers between cases. */
export const __resetJarvisAuditForTests = (): void => {
  entries = [];
  listeners = [];
};

/** Records the shell already holds, used to snapshot what an AI write replaces. */
export interface JarvisChangeSource {
  cases?: Array<{ case_number: string; status?: string; priority?: string; archived_at?: string | null }>;
  labs?: Array<{ id?: string; name?: string }>;
  /** Money documents: what a payment/credit/delete is about to move. */
  invoices?: Array<{ id?: string; invoice_number?: string; lab_id?: string; final_amount?: number; amount_paid?: number; credit_notes_total?: number }>;
  advances?: Array<{ id?: string; lab_id?: string; amount?: number; allocated_amount?: number; remaining_amount?: number }>;
  payments?: Array<{ id?: string; receipt_number?: string; payment_number?: string; amount?: number; clinic_id?: string; lab_id?: string }>;
  adjustments?: Array<{ id?: string; adjustment_number?: string; lab_id?: string; amount?: number }>;
}

const fieldToLabKey: Record<string, string> = {
  name: 'name',
  phone: 'phone',
  email: 'email',
  address: 'address',
  city: 'city',
  doctor: 'doctor_name',
};

const findCase = (source: JarvisChangeSource, number?: string) => {
  const wanted = (number || '').trim().toUpperCase();
  if (!wanted) return null;
  return (source.cases || []).find((c) => String(c.case_number).toUpperCase() === wanted) || null;
};

const findLab = (source: JarvisChangeSource, hint?: string) => {
  const wanted = (hint || '').trim().toLowerCase();
  if (!wanted) return null;
  const labs = source.labs || [];
  const hit = labs.find((l) => String(l.name || '').toLowerCase() === wanted)
    || labs.find((l) => String(l.name || '').toLowerCase().includes(wanted));
  return (hit as Record<string, unknown> & { name?: string }) || null;
};

/**
 * The state an AI write is about to replace, from records the shell already has.
 *
 * Only the fields the command actually changes are captured, so the audit line
 * reads "ready → delivered" rather than dumping a whole case. Money writes
 * snapshot the invoice balances (or receipt/wallet) they touch, because "who,
 * what, before/after" is exactly the contract that matters for money. Kinds
 * whose target cannot be resolved from the records at hand return `null`
 * instead of guessing.
 */
export const jarvisChangeBefore = (cmd: WriteCommand | undefined, source: JarvisChangeSource): unknown => {
  if (!cmd) return null;
  switch (cmd.kind) {
    case 'setCaseStatus': {
      const found = findCase(source, cmd.caseNumber);
      return found ? { case: found.case_number, status: found.status ?? null } : null;
    }
    case 'casePriority': {
      const found = findCase(source, cmd.caseNumber);
      return found ? { case: found.case_number, priority: found.priority ?? null } : null;
    }
    case 'archiveCase':
    case 'restoreCase': {
      const found = findCase(source, cmd.caseNumber);
      return found ? { case: found.case_number, archived_at: found.archived_at ?? null } : null;
    }
    case 'deleteCase':
    case 'purgeCase': {
      const found = findCase(source, cmd.caseNumber);
      return found ? { case: found.case_number, status: found.status ?? null } : null;
    }
    case 'updateClinicField': {
      const found = findLab(source, cmd.clinicHint);
      if (!found) return null;
      const key = fieldToLabKey[String(cmd.field || '')] || String(cmd.field || '');
      return { clinic: found.name ?? null, field: key, value: found[key] ?? null };
    }
    case 'updateClinicDoctor': {
      const found = findLab(source, cmd.clinicHint);
      return found ? { clinic: found.name ?? null, doctor_name: found.doctor_name ?? null } : null;
    }
    case 'deleteLab': {
      const found = findLab(source, cmd.clinicHint);
      return found ? { clinic: found.name ?? null } : null;
    }
    /* ── Money: the balance/row the write consumes ─────────────────────── */
    case 'payment': {
      const clinic = findLab(source, cmd.clinicHint) as { id?: string; name?: string } | null;
      const openInvoices = (source.invoices || [])
        .filter((i) => !clinic?.id || i.lab_id === clinic.id)
        .map((i) => ({ invoice: i.invoice_number ?? i.id ?? 'invoice', balance: invoiceBalanceDue(i) }))
        .filter((x) => x.balance > 0);
      if (!openInvoices.length) return null;
      return { clinic: clinic?.name ?? cmd.clinicHint ?? null, amount: cmd.amount, openInvoices };
    }
    case 'advance': {
      const clinic = findLab(source, cmd.clinicHint) as { id?: string; name?: string } | null;
      const walletBefore = (source.advances || [])
        .filter((a) => !clinic?.id || a.lab_id === clinic.id)
        .reduce((sum, a) => sum + advanceRemaining(a), 0);
      return { clinic: clinic?.name ?? cmd.clinicHint ?? null, amount: cmd.amount, walletBefore };
    }
    case 'recordAdjustment': {
      const clinic = findLab(source, cmd.clinicHint) as { id?: string; name?: string } | null;
      const rows = (source.adjustments || []).filter((a) => !clinic?.id || a.lab_id === clinic.id);
      return {
        clinic: clinic?.name ?? cmd.clinicHint ?? null,
        amount: cmd.amount,
        type: cmd.adjustmentType ?? null,
        adjustmentsOnAccount: rows.length,
        adjustmentTotal: rows.reduce((sum, a) => sum + Number(a.amount || 0), 0),
      };
    }
    case 'deletePayment':
    case 'updatePayment': {
      const want = String(cmd.receiptNumber || '').toUpperCase();
      if (!want) return null;
      const hit = (source.payments || []).find((p) =>
        [p.receipt_number, p.payment_number, p.id].filter(Boolean).some((x) => String(x).toUpperCase() === want));
      if (!hit) return null;
      return {
        receipt: hit.receipt_number ?? hit.payment_number ?? hit.id ?? cmd.receiptNumber,
        amount: hit.amount ?? null,
        clinic: hit.lab_id ?? hit.clinic_id ?? null,
      };
    }
    case 'deleteInvoice':
    case 'issueCreditNote':
    case 'applyAdvance': {
      const wanted = String(cmd.invoiceNumber || '').toUpperCase();
      const inv = (source.invoices || []).find((i) => String(i.invoice_number || '').toUpperCase() === wanted);
      if (!inv) return null;
      return { invoice: inv.invoice_number ?? inv.id ?? null, balance: invoiceBalanceDue(inv), amount_paid: inv.amount_paid ?? 0 };
    }
    default:
      return null;
  }
};

/**
 * The intended state after the write, for the kinds whose field snapshot is
 * captured above. Paired with `jarvisChangeBefore`, this is what makes the audit
 * line read "status: ready → delivered" instead of dumping a command object.
 * Kinds without a snapshot keep the command itself as the record of what ran.
 */
export const jarvisChangeAfter = (cmd: WriteCommand, before: unknown): unknown => {
  const prev = before as Record<string, unknown> | null;
  if (!prev || typeof prev !== 'object') return cmd;
  switch (cmd.kind) {
    case 'setCaseStatus':
      return { ...prev, status: cmd.targetStatus ?? prev.status };
    case 'casePriority':
      return { ...prev, priority: cmd.priority ?? prev.priority };
    case 'updateClinicField':
      return { ...prev, value: cmd.value ?? prev.value };
    case 'updateClinicDoctor':
      return { ...prev, doctor_name: cmd.doctorName ?? prev.doctor_name };
    case 'archiveCase':
      return { ...prev, archived_at: 'archived' };
    case 'restoreCase':
      return { ...prev, archived_at: null };
    /* Money kinds: the receipt is passed in explicitly when the write ran;
       this is the intent when only the before snapshot exists. */
    case 'payment':
      return { ...prev, paid: cmd.amount };
    case 'advance':
      return { ...prev, deposited: cmd.amount };
    case 'recordAdjustment':
      return { ...prev, recorded: cmd.amount };
    case 'deletePayment':
      return { ...prev, deleted: true };
    case 'updatePayment':
      return { ...prev, amount: cmd.newAmount ?? prev.amount };
    case 'deleteInvoice':
      return { ...prev, deleted: true };
    case 'issueCreditNote':
      return { ...prev, credited: cmd.amount };
    default:
      return cmd;
  }
};

/**
 * Durable history row for one AI write (goes into `audit_events`).
 *
 * The live tail this module owns is in memory: it dies with the process. An AI
 * write is a real record, so the shell also logs it to the append-only audit
 * table — who (the operator the assistant acted for), what, the before/after
 * fields it replaced, and whether the operator confirmed it or it was only
 * proposed. Reads are deliberately not copied there: the durable log is the
 * record of changes, not of questions.
 *
 * Approval and success are separate facts: a confirmed write that a permission
 * check refused, a lookup missed or the repo threw on becomes a FAILED row with
 * no new state, because recording it as CONFIRMED would claim a change that
 * never happened.
 */
export interface JarvisDurableAuditInput {
  actor: string;
  action: string;
  target: string | null;
  before: unknown;
  after: unknown | null;
  risk: 'write' | 'destructive';
  confirmed: boolean;
  /** Defaults to 'applied'; the shell passes 'failed' when the write did not run. */
  outcome?: 'applied' | 'failed';
  error?: string | null;
  /** Request trace id, so the durable row and the live trail can be joined. */
  traceId?: string;
}

export interface JarvisDurableAuditRow {
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  entity_ref?: string;
  reason: string;
  notes: string;
  old_state: unknown;
  new_state: unknown | null;
}

/**
 * A state field is a snapshot, never the command object that produced it.
 *
 * When a write has no domain snapshot, `jarvisChangeAfter` falls back to the
 * command; storing that verbatim put the whole WriteCommand (hint, method,
 * fields) into `audit_events` as if it were the resulting state. A command is
 * summarized to the facts an auditor needs to read the row.
 */
const isWriteCommand = (value: unknown): value is WriteCommand =>
  !!value && typeof value === 'object'
  && typeof (value as { kind?: unknown }).kind === 'string'
  && 'amount' in (value as Record<string, unknown>)
  && 'method' in (value as Record<string, unknown>);

const auditState = (value: unknown): unknown => {
  if (!isWriteCommand(value)) return value;
  return {
    kind: value.kind,
    amount: value.amount,
    clinic: value.clinicHint || null,
    case: value.caseNumber || null,
    invoice: value.invoiceNumber || null,
    receipt: value.receiptNumber || null,
  };
};

export const jarvisDurableAuditRow = (input: JarvisDurableAuditInput): JarvisDurableAuditRow => {
  const failed = input.outcome === 'failed';
  const state = failed ? 'FAILED' : input.confirmed ? 'CONFIRMED' : 'PROPOSED';
  return {
    actor: input.actor,
    action: `JARVIS_${input.risk.toUpperCase()}_${state}`,
    entity_type: 'jarvis_ai',
    entity_id: input.target || 'jarvis',
    entity_ref: input.target ?? undefined,
    reason: `Jarvis ${input.risk}`,
    notes: `confirmed=${input.confirmed}; action=${input.action}${failed
      ? `; outcome=failed${input.error ? `; error=${input.error}` : ''}`
      : ''}${input.traceId ? `; trace=${input.traceId}` : ''}`,
    old_state: auditState(input.before),
    /* Nothing was written, so there is no new state to claim. */
    new_state: failed ? null : auditState(input.after),
  };
};

/** Before/after pair for one write, from the records the shell already holds. */
export const jarvisAuditChange = (cmd: WriteCommand, source: JarvisChangeSource): { before: unknown; after: unknown } => {
  const before = jarvisChangeBefore(cmd, source);
  return { before, after: jarvisChangeAfter(cmd, before) };
};
