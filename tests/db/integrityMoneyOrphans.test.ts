import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { runIntegrityCheck } from '../../src/db/integrityCheck';

/**
 * SCH-14 - the boot integrity self-check was blind to the tables that caused
 * past money orphans:
 *
 *  - `payment_allocations` has NO foreign keys at all, so `PRAGMA
 *    foreign_key_check` cannot see an allocation pointing at a deleted payment
 *    or invoice (syncCore's own comments describe exactly that history);
 *  - `month_closes.lab_id` had no foreign key (migration 041 adds one); a
 *    database restored with FK enforcement off can still carry the orphan,
 *    which the targeted check must find;
 *  - `journal_entries.reference_id` is free text, so a journal for a deleted
 *    advance/adjustment/payment was only caught for invoices.
 *
 * The database could lose invoices/payments and still report "all checks pass".
 */

let SQL: Awaited<ReturnType<typeof initSqlJs>>;

beforeAll(async () => {
  SQL = await initSqlJs();
});

async function freshEngine(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  return engine;
}

const finding = (engine: SqliteEngine, check: string) =>
  runIntegrityCheck(engine).findings.find((f) => f.check === check);

describe('SCH-14 integrity check covers the past money-orphan classes', () => {
  it('reports a payment allocation whose source or invoice is gone', async () => {
    const engine = await freshEngine();
    engine.run(
      `INSERT INTO payment_allocations (id, source_type, source_id, invoice_id, amount, allocated_at)
       VALUES ('alloc-ghost', 'payment', 'ghost-payment', 'ghost-invoice', 100, '2026-01-01')`,
    );

    const f = finding(engine, 'Payment allocation owners');

    expect(f).toBeDefined();
    expect(f!.ok).toBe(false);
    expect(f!.detail).toMatch(/allocation/i);
  });

  it('reports a month close for a clinic that no longer exists', async () => {
    const engine = await freshEngine();
    // Migration 041 enforces the FK on normal writes; the orphan class this
    // check exists for comes from restore/import paths that ran with FK
    // enforcement off, so seed it the same way.
    engine.run('PRAGMA foreign_keys = OFF');
    engine.run(
      `INSERT INTO month_closes (id, month, lab_id, closed_by, closed_at)
       VALUES ('mc-ghost', '2026-11', 'ghost-lab', 'Tester', '2026-12-01')`,
    );
    engine.run('PRAGMA foreign_keys = ON');

    const f = finding(engine, 'Month close clinics');

    expect(f).toBeDefined();
    expect(f!.ok).toBe(false);
  });

  it('reports a journal whose money document is gone', async () => {
    const engine = await freshEngine();
    engine.run(
      `INSERT INTO journal_entries (id, journal_number, date, event_type, reference_type, reference_id, description, created_at, created_by)
       VALUES ('je-ghost', 'JE-GHOST', '2026-01-01', 'payment_received', 'payment', 'ghost-payment', 'ghost', '2026-01-01', 'Tester')`,
    );

    const f = finding(engine, 'Journal reference targets');

    expect(f).toBeDefined();
    expect(f!.ok).toBe(false);
  });

  it('does not flag an advance-allocation journal: it references the invoice it was applied to', async () => {
    const engine = await freshEngine();
    engine.run(`INSERT INTO labs (id, name, created_at) VALUES ('lab-i', 'Probe Lab', '2026-01-01')`);
    engine.run(
      `INSERT INTO invoices (id, invoice_number, lab_id, lab_name, created_at)
       VALUES ('inv-live', 'INV-LIVE', 'lab-i', 'Probe Lab', '2026-01-01')`,
    );
    engine.run(
      `INSERT INTO journal_entries (id, journal_number, date, event_type, reference_type, reference_id, description, created_at, created_by)
       VALUES ('je-alloc', 'JE-ALLOC', '2026-01-01', 'advance_applied', 'advance_allocation', 'inv-live', 'applied', '2026-01-01', 'Tester')`,
    );

    expect(finding(engine, 'Journal reference targets')?.ok).toBe(true);
  });

  it('stays green on a healthy database - the generic FK scan is blind to these, the targeted checks must not be', async () => {
    const engine = await freshEngine();

    const report = runIntegrityCheck(engine);

    expect(report.ok).toBe(true);
    for (const check of ['Payment allocation owners', 'Month close clinics', 'Journal reference targets']) {
      expect(finding(engine, check)?.ok, check).toBe(true);
    }
  });
});
