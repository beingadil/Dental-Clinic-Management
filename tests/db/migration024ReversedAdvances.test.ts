import { describe, it, expect } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { MIGRATIONS } from '../../src/db/migrations';

/**
 * SCH-05 - migration 024 (remove_reversal) copies only
 * `WHERE is_reversed = 0 AND status <> 'reversed'` from advance_payments and
 * then drops the table. `advance_allocations` has a real FK to it, and FK
 * enforcement is suspended during the rebuild, so an allocation of a reversed
 * advance survived the drop as an orphan. The runner's pre-commit
 * `PRAGMA foreign_key_check` then aborted the migration and the app refused to
 * boot on that database.
 *
 * `status = 'reversed'` was accepted from migration 001 on, and the legacy
 * importer copied the status verbatim, so old-app data can carry it.
 */

/** A database at schema v23 - the version right before remove_reversal. */
async function v23Engine(): Promise<SqliteEngine> {
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate(MIGRATIONS.filter((m) => m.version <= 23));
  return eng;
}

const M24 = MIGRATIONS.find((m) => m.version === 24)!;

describe('SCH-05 migration 024 with a reversed advance that still has allocations', () => {
  it('migrates v23 -> v24 without aborting, and drops only the orphan allocation', async () => {
    const eng = await v23Engine();
    eng.run(`INSERT INTO labs (id, name, created_at) VALUES ('lab-1', 'Clinic', '2026-01-01')`);
    eng.run(
      `INSERT INTO invoices (id, invoice_number, lab_id, lab_name, amount, discount, final_amount,
                             amount_paid, payment_status, status_v2, issue_date, due_date, created_at)
       VALUES ('inv-1', 'INV-0001', 'lab-1', 'Clinic', 1000, 0, 1000, 500, 'partial', 'open',
               '2026-01-01', '2026-01-15', '2026-01-01')`,
    );
    // The state the removed concept left behind: a reversed advance...
    eng.run(
      `INSERT INTO advance_payments
         (id, payment_number, lab_id, lab_name, amount, allocated_amount, remaining_amount,
          payment_method, payment_date, recorded_by, status, is_reversed, created_at)
       VALUES ('adv-reversed', 'ADV-0001', 'lab-1', 'Clinic', 500, 500, 0,
               'cash', '2026-01-01', 'Tester', 'reversed', 1, '2026-01-01')`,
    );
    // ...and a live one, whose allocation must survive.
    eng.run(
      `INSERT INTO advance_payments
         (id, payment_number, lab_id, lab_name, amount, allocated_amount, remaining_amount,
          payment_method, payment_date, recorded_by, status, is_reversed, created_at)
       VALUES ('adv-live', 'ADV-0002', 'lab-1', 'Clinic', 300, 200, 100,
               'cash', '2026-01-01', 'Tester', 'partially_allocated', 0, '2026-01-01')`,
    );
    eng.run(
      `INSERT INTO advance_allocations (id, advance_id, invoice_id, amount, allocated_at)
       VALUES ('aa-orphan', 'adv-reversed', 'inv-1', 500, '2026-01-01')`,
    );
    eng.run(
      `INSERT INTO advance_allocations (id, advance_id, invoice_id, amount, allocated_at)
       VALUES ('aa-live', 'adv-live', 'inv-1', 200, '2026-01-01')`,
    );

    // The runner verifies foreign keys before commit; the orphan used to abort here.
    expect(() => eng.migrate([M24])).not.toThrow();

    expect(eng.get(`SELECT id FROM advance_payments WHERE id = 'adv-reversed'`)).toBeUndefined();
    expect(eng.get(`SELECT id FROM advance_allocations WHERE id = 'aa-orphan'`)).toBeUndefined();
    expect(eng.get(`SELECT id FROM advance_payments WHERE id = 'adv-live'`)).toBeDefined();
    expect(eng.get(`SELECT id FROM advance_allocations WHERE id = 'aa-live'`)).toBeDefined();
    expect(eng.foreignKeyCheck()).toEqual([]);
  });
});
