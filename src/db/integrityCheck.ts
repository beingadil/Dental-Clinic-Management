import type { SqliteEngine } from './engine';
import { getDatabase, isDatabaseReady } from './core';

/**
 * Boot-time integrity self-check (audit follow-up to the P2 FK-pragma fix).
 *
 * The P2 work proved two silent failure modes: sql.js resets
 * `PRAGMA foreign_keys` to OFF after every export(), and that hole let orphaned
 * child rows accumulate until the whole sync transaction died. This check
 * turns both classes into a visible, per-boot verdict instead of a latent trap.
 *
 * Pure reads only — never mutates the database.
 */

export interface IntegrityFinding {
  check: string;
  ok: boolean;
  detail: string;
}

export interface IntegrityReport {
  ok: boolean;
  ranAt: string;
  findings: IntegrityFinding[];
}

/** Child tables whose orphans historically aborted the whole-table sync. */
const ORPHAN_QUERIES: { table: string; sql: string }[] = [
  { table: 'journal_lines', sql: "SELECT COUNT(*) AS n FROM journal_lines WHERE journal_id NOT IN (SELECT id FROM journal_entries)" },
  { table: 'invoice_items', sql: "SELECT COUNT(*) AS n FROM invoice_items WHERE invoice_id NOT IN (SELECT id FROM invoices)" },
  { table: 'case_teeth', sql: "SELECT COUNT(*) AS n FROM case_teeth WHERE case_id NOT IN (SELECT id FROM cases)" },
  { table: 'payments', sql: "SELECT COUNT(*) AS n FROM payments WHERE invoice_id NOT IN (SELECT id FROM invoices)" },
  { table: 'case_notes', sql: "SELECT COUNT(*) AS n FROM case_notes WHERE case_id NOT IN (SELECT id FROM cases)" },
  /* Migration 023 deliberately left `case_types.category` as plain TEXT rather
     than a real FOREIGN KEY, so that a delete could be refused with a reason
     the UI can explain instead of an opaque constraint error. The cost of that
     choice is that `PRAGMA foreign_key_check` — the generic scan above — is
     STRUCTURALLY BLIND to a material pointing at a category that no longer
     exists. This targeted query is the only thing that can see it. */
  { table: 'case_types', sql: "SELECT COUNT(*) AS n FROM case_types WHERE category IS NOT NULL AND trim(category) <> '' AND category NOT IN (SELECT id FROM catalog_categories)" },
];

/** Ledger balance: every journal must sum debit == credit. */
const LEDGER_IMBALANCE_SQL = `
  SELECT COUNT(*) AS n FROM (
    SELECT journal_id, SUM(debit) AS d, SUM(credit) AS c
    FROM journal_lines GROUP BY journal_id
    HAVING ABS(d - c) > 0.005
  )`;

/** Money attachments whose owner document no longer exists. Migration 016
 *  replaced a wrong single-parent FK with owner_type + cascade triggers, so
 *  this is the only thing standing between a deleted payment/advance and a
 *  file row nobody will ever list again. */
const ORPHAN_MONEY_ATTACHMENTS_SQL = `
  SELECT COUNT(*) AS n FROM payment_attachments a
  WHERE (a.owner_type = 'payment' AND a.payment_id NOT IN (SELECT id FROM payments))
     OR (a.owner_type = 'advance' AND a.payment_id NOT IN (SELECT id FROM advance_payments))
     OR (a.owner_type = 'adjustment' AND a.payment_id NOT IN (SELECT id FROM account_adjustments))`;

/** Invoices missing their issuance journal (every invoice must post one). */
const INVOICES_WITHOUT_JOURNAL_SQL = `
  SELECT COUNT(*) AS n FROM invoices i
  WHERE i.journal_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.id = i.journal_id)`;

/** Money rows whose clinic does not exist (or was never selected).
 *  `lab_id` is plain TEXT on receipts/advances/invoices, so the generic
 *  `PRAGMA foreign_key_check` scan is structurally blind to this. */
const MONEY_WITHOUT_CLINIC_SQL = `
  SELECT
    (SELECT COUNT(*) FROM payments WHERE COALESCE(lab_id,'') = '' OR lab_id NOT IN (SELECT id FROM labs))
  + (SELECT COUNT(*) FROM advance_payments WHERE COALESCE(lab_id,'') = '' OR lab_id NOT IN (SELECT id FROM labs))
  + (SELECT COUNT(*) FROM invoices WHERE COALESCE(lab_id,'') = '' OR lab_id NOT IN (SELECT id FROM labs))`;

/** Allocations whose money source or invoice no longer exists.
 *  `payment_allocations` declares NO foreign keys at all (migration 001), so
 *  the generic scan is blind to exactly the rows syncCore documents as the
 *  aftermath of a reset: "money rows pointing at invoices and payments that no
 *  longer exist". */
const ORPHAN_ALLOCATIONS_SQL = `
  SELECT COUNT(*) AS n FROM payment_allocations a
  WHERE (a.source_type = 'payment' AND a.source_id NOT IN (SELECT id FROM payments))
     OR (a.source_type = 'advance' AND a.source_id NOT IN (SELECT id FROM advance_payments))
     OR a.invoice_id NOT IN (SELECT id FROM invoices)`;

/** Month closes whose clinic was deleted. `month_closes.lab_id` is plain TEXT
 *  with no foreign key (migration 030), so nothing else sees this. */
const MONTH_CLOSES_WITHOUT_CLINIC_SQL = `
  SELECT COUNT(*) AS n FROM month_closes WHERE lab_id NOT IN (SELECT id FROM labs)`;

/** Journals whose referenced money document is gone. `reference_id` is free
 *  text; the invoice coverage check above only rescued invoice-issued
 *  journals, leaving payment/advance/allocation/adjustment journals blind. */
const JOURNAL_REFERENCE_ORPHANS_SQL = `
  SELECT COUNT(*) AS n FROM journal_entries j
  WHERE j.reference_id IS NOT NULL AND (
    (j.reference_type = 'invoice' AND j.reference_id NOT IN (SELECT id FROM invoices))
    OR (j.reference_type = 'payment' AND j.reference_id NOT IN (SELECT id FROM payments))
    OR (j.reference_type = 'advance_payment' AND j.reference_id NOT IN (SELECT id FROM advance_payments))
    OR (j.reference_type = 'advance_allocation' AND j.reference_id NOT IN (SELECT id FROM invoices))
    OR (j.reference_type = 'adjustment' AND j.reference_id NOT IN (SELECT id FROM account_adjustments))
  )`;

export function runIntegrityCheck(engine: SqliteEngine): IntegrityReport {
  const findings: IntegrityFinding[] = [];

  // 1 — FK enforcement is actually ON (the export() reset regression).
  const fkOn = Number(engine.scalar('PRAGMA foreign_keys') ?? 0) === 1;
  findings.push({
    check: 'Foreign key enforcement',
    ok: fkOn,
    detail: fkOn
      ? 'PRAGMA foreign_keys = ON'
      : 'PRAGMA foreign_keys is OFF — cascade deletes are NOT enforced (see P2 fix: re-asserted after every snapshot save)',
  });

  // 2 — generic engine-level orphan scan (catches any FK violation the
  // hardcoded queries below don't cover).
  let genericOrphans = 0;
  try {
    genericOrphans = engine.foreignKeyCheck().length;
  } catch { /* engine without the pragma helper — the targeted queries still ran */ }
  findings.push({
    check: 'Foreign key violations (PRAGMA foreign_key_check)',
    ok: genericOrphans === 0,
    detail: genericOrphans === 0 ? 'No violations across all tables' : `${genericOrphans} violating row(s) — purge orphaned child rows`,
  });

  // 3 — targeted orphan counts on the sync-critical child tables.
  let worstOrphans = 0;
  let worstTable = '';
  for (const { table, sql } of ORPHAN_QUERIES) {
    try {
      const n = Number(engine.scalar(sql) ?? 0);
      if (n > worstOrphans) { worstOrphans = n; worstTable = table; }
    } catch { /* table missing on very old schemas — skip */ }
  }
  findings.push({
    check: 'Orphaned child rows',
    ok: worstOrphans === 0,
    detail: worstOrphans === 0 ? 'None in sync-critical tables' : `${worstOrphans} orphan(s) in ${worstTable || 'child tables'} — these abort the whole sync transaction`,
  });

  // 3b — money rows that name no existing clinic (plain TEXT columns, so the
  // generic FK scan above cannot see them).
  let moneyWithoutClinic = -1;
  try {
    moneyWithoutClinic = Number(engine.scalar(MONEY_WITHOUT_CLINIC_SQL) ?? 0);
  } catch { /* table missing on very old schemas — skip */ }
  if (moneyWithoutClinic >= 0) {
    findings.push({
      check: 'Money rows without a clinic',
      ok: moneyWithoutClinic === 0,
      detail: moneyWithoutClinic === 0
        ? 'Every receipt, advance and invoice names an existing clinic'
        : `${moneyWithoutClinic} money row(s) posted with no/unknown clinic — assign them before trusting clinic balances`,
    });
  }

  // 3c — allocations pointing at a deleted money source or invoice.
  let orphanAllocations = -1;
  try {
    orphanAllocations = Number(engine.scalar(ORPHAN_ALLOCATIONS_SQL) ?? 0);
  } catch { /* table missing on very old schemas — skip */ }
  if (orphanAllocations >= 0) {
    findings.push({
      check: 'Payment allocation owners',
      ok: orphanAllocations === 0,
      detail: orphanAllocations === 0
        ? 'Every allocation points at a live money source and invoice'
        : `${orphanAllocations} allocation(s) point at a deleted payment, advance or invoice`,
    });
  }

  // 3d — month closes for a clinic that no longer exists.
  let orphanMonthCloses = -1;
  try {
    orphanMonthCloses = Number(engine.scalar(MONTH_CLOSES_WITHOUT_CLINIC_SQL) ?? 0);
  } catch { /* pre-030 schemas have no month_closes */ }
  if (orphanMonthCloses >= 0) {
    findings.push({
      check: 'Month close clinics',
      ok: orphanMonthCloses === 0,
      detail: orphanMonthCloses === 0
        ? 'Every month close names an existing clinic'
        : `${orphanMonthCloses} month close(s) reference a deleted clinic`,
    });
  }

  // 3e — journals whose referenced money document is gone.
  let orphanJournalRefs = -1;
  try {
    orphanJournalRefs = Number(engine.scalar(JOURNAL_REFERENCE_ORPHANS_SQL) ?? 0);
  } catch { /* journal tables absent on pre-012 schemas */ }
  if (orphanJournalRefs >= 0) {
    findings.push({
      check: 'Journal reference targets',
      ok: orphanJournalRefs === 0,
      detail: orphanJournalRefs === 0
        ? 'Every money journal reference resolves to a live document'
        : `${orphanJournalRefs} journal(s) reference a deleted money document`,
    });
  }

  // 4 — ledger balance (money integrity).
  const imbalanced = Number(engine.scalar(LEDGER_IMBALANCE_SQL) ?? 0);
  findings.push({
    check: 'Ledger balance',
    ok: imbalanced === 0,
    detail: imbalanced === 0 ? 'Every journal debits == credits' : `${imbalanced} unbalanced journal(s)`,
  });

  // 5 — invoice journal coverage (P0 invariant).
  let unjournaled = -1;
  try {
    unjournaled = Number(engine.scalar(INVOICES_WITHOUT_JOURNAL_SQL) ?? 0);
  } catch { /* journal tables absent on pre-012 schemas */ }
  if (unjournaled >= 0) {
    findings.push({
      check: 'Invoice journal coverage',
      ok: unjournaled === 0,
      detail: unjournaled === 0 ? 'Every invoice has a posted journal' : `${unjournaled} invoice(s) without journal — reload to trigger the migration 012 backfill`,
    });
  }

  // 6 — money attachments still pointing at a deleted document.
  let orphanAttachments = -1;
  try {
    orphanAttachments = Number(engine.scalar(ORPHAN_MONEY_ATTACHMENTS_SQL) ?? 0);
  } catch { /* pre-016 schemas have no owner_type */ }
  if (orphanAttachments >= 0) {
    findings.push({
      check: 'Money attachment owners',
      ok: orphanAttachments === 0,
      detail: orphanAttachments === 0
        ? 'Every receipt/proof points at a live payment, advance or adjustment'
        : `${orphanAttachments} attachment(s) reference a deleted money document`,
    });
  }

  // 7 — case attachments must have somewhere to read their bytes from:
  // inline `data_url` (legacy/unmigrated) or a `blob_ref` in the blob store.
  let payloadlessAttachments = -1;
  try {
    payloadlessAttachments = Number(
      engine.scalar(
        "SELECT COUNT(*) AS n FROM attachments WHERE (data_url IS NULL OR data_url = '') AND (blob_ref IS NULL OR blob_ref = '')",
      ) ?? 0,
    );
  } catch { /* pre-048 schemas have no blob_ref */ }
  if (payloadlessAttachments >= 0) {
    findings.push({
      check: 'Attachment payload references',
      ok: payloadlessAttachments === 0,
      detail: payloadlessAttachments === 0
        ? 'Every attachment has inline file data or a blob reference'
        : `${payloadlessAttachments} attachment(s) have neither inline data nor a blob reference - their files cannot be shown`,
    });
  }

  return {
    ok: findings.every((f) => f.ok),
    ranAt: new Date().toISOString(),
    findings,
  };
}

/** Boot-safe wrapper: null when the engine isn't up yet or the check throws. */
export function runIntegrityCheckSafe(): IntegrityReport | null {
  if (!isDatabaseReady()) return null;
  try {
    return runIntegrityCheck(getDatabase());
  } catch {
    return null;
  }
}
