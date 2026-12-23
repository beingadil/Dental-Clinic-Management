import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { MIGRATIONS, MIGRATION_047_CLEAN_ORPHAN_JOURNALS } from '../../src/db/migrations';

/** A database at the pre-047 shape: v46 schema, orphan journals still present. */
async function buildV46Engine(): Promise<SqliteEngine> {
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate(MIGRATIONS.slice(0, 46)); // exactly the pre-047 world
  return eng;
}

function seedWorld(engine: SqliteEngine): void {
  engine.run(
    `INSERT INTO labs (id, name, created_at) VALUES ('lab-047', 'Orphan Cleanup Clinic', '2026-01-01')`
  );
  engine.run(
    `INSERT INTO invoices (id, invoice_number, case_id, case_number, lab_id, lab_name, case_type_name, doctor_name, amount, discount, final_amount, amount_paid, payment_status, status_v2, created_at, updated_at)
     VALUES ('inv-047', 'INV-047', 'case-047', 'DS-047', 'lab-047', 'Orphan Cleanup Clinic', 'Crown', 'Dr. Sana', 25000, 0, 25000, 10000, 'partial', 'open', '2026-01-10', '2026-01-10')`
  );
  engine.run(
    `INSERT INTO payments (id, payment_number, invoice_id, invoice_number, case_id, case_number, lab_id, lab_name, amount, payment_method, payment_date, recorded_by, status, created_at)
     VALUES ('pay-047', 'PAY-047', 'inv-047', 'INV-047', 'case-047', 'DS-047', 'lab-047', 'Orphan Cleanup Clinic', 10000, 'cash', '2026-01-15', 'test', 'posted', '2026-01-15')`
  );
  // Valid journal that points at a real payment — must survive the migration.
  engine.run(
    `INSERT INTO journal_entries (id, journal_number, date, event_type, reference_type, reference_id, reference_number, lab_id, lab_name, description, created_at, created_by)
     VALUES ('jrn-047-ok', 'JRN-OK-047', '2026-01-15', 'payment_received', 'payment', 'pay-047', 'PAY-047', 'lab-047', 'Orphan Cleanup Clinic', 'valid payment', '2026-01-15', 'test')`
  );
  engine.run(
    `INSERT INTO journal_lines (id, journal_id, account_code, account_name, account_type, debit, credit, description, lab_name)
     VALUES ('jline-047-ok', 'jrn-047-ok', '1000', 'Cash', 'asset', 10000, 0, 'valid payment', 'Orphan Cleanup Clinic')`
  );
  // Orphan journal: reference_id points at a payment that does not exist.
  engine.run(
    `INSERT INTO journal_entries (id, journal_number, date, event_type, reference_type, reference_id, reference_number, lab_id, lab_name, description, created_at, created_by)
     VALUES ('jrn-047-orphan', 'JRN-ORPHAN-047', '2026-01-16', 'payment_received', 'payment', 'pay-missing', 'PAY-MISSING', 'lab-047', 'Orphan Cleanup Clinic', 'orphan payment', '2026-01-16', 'test')`
  );
  engine.run(
    `INSERT INTO journal_lines (id, journal_id, account_code, account_name, account_type, debit, credit, description, lab_name)
     VALUES ('jline-047-orphan-1', 'jrn-047-orphan', '1000', 'Cash', 'asset', 5000, 0, 'orphan payment', 'Orphan Cleanup Clinic')`
  );
  engine.run(
    `INSERT INTO journal_lines (id, journal_id, account_code, account_name, account_type, debit, credit, description, lab_name)
     VALUES ('jline-047-orphan-2', 'jrn-047-orphan', '4010', 'Dental Prosthetics Revenue', 'revenue', 0, 5000, 'orphan payment', 'Orphan Cleanup Clinic')`
  );
}

describe('migration 047 — orphan journal cleanup (v46 → v47 upgrade path)', () => {
  let engine: SqliteEngine;

  beforeAll(async () => {
    engine = await buildV46Engine();
    seedWorld(engine);
    const { applied } = engine.migrate([MIGRATION_047_CLEAN_ORPHAN_JOURNALS]);
    expect(applied).toContain(47);
  });

  it('removes the orphan journal whose payment is missing', () => {
    const row = engine.get<any>(
      `SELECT id FROM journal_entries WHERE id = 'jrn-047-orphan'`
    );
    expect(row).toBeFalsy();
  });

  it('removes the lines of the orphan journal', () => {
    const rows = engine.get<any>(
      `SELECT COUNT(*) AS n FROM journal_lines WHERE journal_id = 'jrn-047-orphan'`
    );
    expect(rows.n).toBe(0);
  });

  it('keeps the valid journal and its lines', () => {
    const entry = engine.get<any>(
      `SELECT id FROM journal_entries WHERE id = 'jrn-047-ok'`
    );
    expect(entry).toBeTruthy();
    const lines = engine.get<any>(
      `SELECT COUNT(*) AS n FROM journal_lines WHERE journal_id = 'jrn-047-ok'`
    );
    expect(lines.n).toBe(1);
  });

  it('stamps schema_version 47', () => {
    const row = engine.get<any>(
      `SELECT value FROM app_meta WHERE key = 'schema_version'`
    );
    expect(row.value).toBe('47');
  });
});
