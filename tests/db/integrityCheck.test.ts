import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { runIntegrityCheck } from '../../src/db/integrityCheck';

let SQL: Awaited<ReturnType<typeof initSqlJs>>;

beforeAll(async () => {
  SQL = await initSqlJs();
});

async function freshEngine(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  return engine;
}

const CASE_COLUMNS =
  'id, case_number, patient_name, lab_id, lab_name, case_type_id, case_type_name, units_count, doctor_name, selected_teeth, tooth_details, shade, material, delivery_date, priority, price, discount, final_price, instructions, photo_url, status, archived_at, created_at, updated_at';
const CASE_VALUES = (id: string, num: string) =>
  `('${id}', '${num}', 'P', 'lab-i', 'Probe Lab', NULL, NULL, 1, 'Dr P', '[]', NULL, NULL, NULL, '2026-10-01', 'normal', 100, 0, 100, NULL, NULL, 'received', NULL, '2026-09-27', '2026-09-27')`;
const INVOICE_COLUMNS =
  'id, invoice_number, lab_id, lab_name, amount, discount, final_amount, amount_paid, payment_status, status_v2, issue_date, due_date, journal_id, credit_notes_total, created_at, updated_at';
const INVOICE_VALUES = (id: string, num: string, journalId: string | null) =>
  `('${id}', '${num}', 'lab-i', 'Probe Lab', 100, 0, 100, 0, 'unpaid', 'open', '2026-09-27', '2026-10-01', ${journalId ? `'${journalId}'` : 'NULL'}, 0, '2026-09-27', '2026-09-27')`;
const JOURNAL_ENTRY_SQL = (id: string, num: string) =>
  `INSERT INTO journal_entries (id, journal_number, date, event_type, description, created_at, created_by)
   VALUES ('${id}', '${num}', '2026-09-27', 'invoice_issued', 'test', '2026-09-27', 'test')`;
const JOURNAL_LINE_SQL = (id: string, journalId: string, accountType: string, debit: number, credit: number) =>
  `INSERT INTO journal_lines (id, journal_id, account_code, account_name, account_type, debit, credit, description)
   VALUES ('${id}', '${journalId}', '1000', 'Test', '${accountType}', ${debit}, ${credit}, NULL)`;

describe('runIntegrityCheck', () => {
  it('catches a material pointing at a category that no longer exists', async () => {
    // The reason migration 023 added this targeted query. `case_types.category`
    // is plain TEXT, not a real FOREIGN KEY, so the generic
    // `PRAGMA foreign_key_check` scan is structurally blind to this and would
    // report a clean database while a material silently prints under a
    // category that is gone.
    const engine = await freshEngine();
    engine.run(
      `INSERT INTO case_types (id, name, base_price, category, created_at)
       VALUES ('ct-orphan', 'Orphaned Crown', 1000, 'category_that_was_deleted', '2026-09-27')`
    );

    const finding = runIntegrityCheck(engine).findings.find(
      (f) => f.check.toLowerCase().includes('orphan')
    );
    expect(finding).toBeDefined();
    expect(finding!.ok).toBe(false);
    expect(finding!.detail).toMatch(/case_types/);
  });

  it('reports no orphans when every material points at a saved category', async () => {
    const engine = await freshEngine();
    engine.run(
      `INSERT INTO case_types (id, name, base_price, category, created_at)
       VALUES ('ct-ok', 'Fine Crown', 1000, 'crown_bridge', '2026-09-27')`
    );

    const finding = runIntegrityCheck(engine).findings.find(
      (f) => f.check.toLowerCase().includes('orphan')
    );
    expect(finding!.ok).toBe(true);
  });

  it('catches a payment posted without a clinic', async () => {
    // lab_id on receipts is plain TEXT (no FK), so PRAGMA foreign_key_check
    // cannot see this. A 3.25M receipt with no clinic pollutes every balance.
    const engine = await freshEngine();
    engine.run(
      `INSERT INTO payments (id, payment_number, amount, payment_method, payment_date, recorded_by, created_at)
       VALUES ('pay-orphan', 'PAY-1', 3250000, 'cash', '2026-12-07', 'Cashier', '2026-12-07')`
    );

    const finding = runIntegrityCheck(engine).findings.find(
      (f) => f.check.toLowerCase().includes('clinic')
    );
    expect(finding).toBeDefined();
    expect(finding!.ok).toBe(false);
    expect(finding!.detail).toMatch(/1 money row/);
  });

  it('reports ok on a healthy, migrated database', async () => {
    const engine = await freshEngine();
    engine.run(`INSERT INTO labs (id, name, created_at) VALUES ('lab-i', 'Probe Lab', '2026-01-01')`);
    engine.run(`INSERT INTO cases (${CASE_COLUMNS}) VALUES ${CASE_VALUES('case-i', 'DS-1')}`);
    engine.run(`INSERT INTO invoices (${INVOICE_COLUMNS}) VALUES ${INVOICE_VALUES('inv-i', 'INV-1', 'je-i')}`);
    engine.run(JOURNAL_ENTRY_SQL('je-i', 'JE-1'));
    engine.run(JOURNAL_LINE_SQL('jl-d', 'je-i', 'asset', 100, 0));
    engine.run(JOURNAL_LINE_SQL('jl-c', 'je-i', 'revenue', 0, 100));

    const report = runIntegrityCheck(engine);

    expect(report.ok).toBe(true);
    expect(report.findings.every((f) => f.ok)).toBe(true);
    expect(report.findings.map((f) => f.check)).toContain('Foreign key enforcement');
    expect(report.findings.map((f) => f.check)).toContain('Ledger balance');
    expect(report.findings.map((f) => f.check)).toContain('Invoice journal coverage');
  });

  it('detects a turned-off FK pragma', async () => {
    const engine = await freshEngine();
    engine.run('PRAGMA foreign_keys = OFF');

    const report = runIntegrityCheck(engine);

    expect(report.ok).toBe(false);
    const fk = report.findings.find((f) => f.check === 'Foreign key enforcement');
    expect(fk?.ok).toBe(false);
  });

  it('detects orphaned child rows', async () => {
    const engine = await freshEngine();
    // Orphans only arise when FK enforcement was off (the export() reset hazard).
    engine.run('PRAGMA foreign_keys = OFF');
    engine.run("INSERT INTO case_teeth (case_id, tooth_number) VALUES ('ghost-case', '16')");
    engine.run('PRAGMA foreign_keys = ON');

    const report = runIntegrityCheck(engine);

    expect(report.ok).toBe(false);
    const orphans = report.findings.find((f) => f.check === 'Orphaned child rows');
    expect(orphans?.ok).toBe(false);
    expect(orphans?.detail).toContain('case_teeth');
  });

  it('detects an unbalanced ledger journal', async () => {
    const engine = await freshEngine();
    engine.run(JOURNAL_ENTRY_SQL('je-bad', 'JE-BAD'));
    engine.run(JOURNAL_LINE_SQL('jl-bad', 'je-bad', 'revenue', 0, 500));

    const report = runIntegrityCheck(engine);

    expect(report.ok).toBe(false);
    const ledger = report.findings.find((f) => f.check === 'Ledger balance');
    expect(ledger?.ok).toBe(false);
    expect(ledger?.detail).toContain('1 unbalanced');
  });

  it('detects an invoice without its journal', async () => {
    const engine = await freshEngine();
    engine.run(`INSERT INTO labs (id, name, created_at) VALUES ('lab-i', 'Probe Lab', '2026-01-01')`);
    engine.run(`INSERT INTO invoices (${INVOICE_COLUMNS}) VALUES ${INVOICE_VALUES('inv-j', 'INV-2', null)}`);

    const report = runIntegrityCheck(engine);

    expect(report.ok).toBe(false);
    const coverage = report.findings.find((f) => f.check === 'Invoice journal coverage');
    expect(coverage?.ok).toBe(false);
    expect(coverage?.detail).toContain('1 invoice(s) without journal');
  });
});
