/**
 * Legacy adjustment numbers must survive a reload, and must be in the database
 * before the reload — not only in React state.
 *
 * The app boots in three steps: hydrate the billing state (which numbers any
 * adjustment that arrived without a voucher), render, then a mount effect calls
 * `syncCollectionsToDb`, which deletes and re-inserts every collection. If any
 * link in that chain keeps the numbers only in memory, the next boot shows a
 * dash again — the exact complaint that started this work.
 *
 * This test runs that chain against a real sql.js engine: seed legacy rows,
 * load them the way the app does, flush one sync, export the SQLite bytes
 * (closing the app) and reopen them (relaunching it). The assertions read
 * `account_adjustments` directly, before any repo can repair it a second time.
 */
import { describe, it, expect, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { adjustmentsRepo, labsRepo } from '../../src/db/repos';
import { syncCollectionsToDb, type SyncCollections } from '../../src/db/syncCore';
import {
  normaliseAdjustmentNumbers,
  openingBalanceVouchers,
  planLegacyAdjustmentRenumbering,
} from '../../src/services/ledgerDomain';

const LAB = { id: 'lab-1', name: 'Clinic One' };

const legacyAdjustment = (over: Record<string, unknown>) => ({
  lab_id: LAB.id,
  lab_name: LAB.name,
  amount: 100,
  reason: 'legacy row',
  date: '2025-12-01',
  recorded_by: 'Legacy',
  status: 'posted',
  ...over,
});

/** Every collection the write-through sync expects, empty except the two under test. */
const stateWith = (labs: any[], accountAdjustments: any[]): SyncCollections =>
  ({
    cases: [],
    labs,
    caseTypes: [],
    invoices: [],
    advancePayments: [],
    accountAdjustments,
    journalEntries: [],
    reconciliationItems: [],
    notifications: [],
    savedVouchers: [],
    auditEvents: [],
    templates: [],
    labContacts: [],
    labAddresses: [],
    pricingOverrides: [],
    labReviews: [],
    doctorPreferences: [],
    caseNotes: {},
    caseAttachments: {},
    qcInspections: [],
  } as unknown as SyncCollections);

const flush = (state: SyncCollections) => {
  vi.useFakeTimers();
  syncCollectionsToDb(state);
  vi.advanceTimersByTime(150);
  vi.useRealTimers();
};

const numbersById = (engine: SqliteEngine): Record<string, string> =>
  Object.fromEntries(
    engine
      .all<{ id: string; adjustment_number: string }>(
        'SELECT id, adjustment_number FROM account_adjustments ORDER BY id',
      )
      .map((row) => [row.id, row.adjustment_number]),
  );

describe('legacy adjustment numbers persist across a reload', () => {
  it('writes the numbers assigned at load into SQLite and keeps them after reopening the database', async () => {
    const SQL = await initSqlJs();
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);

    labsRepo.insert({ ...LAB, opening_balance: 0 });
    adjustmentsRepo.insert(legacyAdjustment({ id: 'adj-null', type: 'credit_note', adjustment_number: 'TMP-1', created_at: '2025-12-01 10:00' }));
    adjustmentsRepo.insert(legacyAdjustment({ id: 'adj-empty', type: 'debit_adjustment', adjustment_number: 'TMP-2', created_at: '2025-12-01 11:00' }));
    adjustmentsRepo.insert(legacyAdjustment({ id: 'adj-existing', type: 'credit_note', adjustment_number: 'CR-2026-0007', created_at: '2025-12-01 12:00' }));

    /*
     * The legacy shapes that reached the ledger as a dash. The column is NOT
     * NULL (migrations.ts), so a missing serial was stored as an empty or
     * whitespace-only string — which is exactly what adjustmentsRepo.all()
     * repairs.
     */
    engine.run("UPDATE account_adjustments SET adjustment_number = '' WHERE id = 'adj-null'");
    engine.run("UPDATE account_adjustments SET adjustment_number = '   ' WHERE id = 'adj-empty'");
    expect(numbersById(engine)['adj-null']).toBe('');
    expect(numbersById(engine)['adj-empty']).toBe('   ');

    // ---- app boot: repo read (which repairs serials) + the initializer's normaliser
    const loadedRows = adjustmentsRepo.all();
    const { adjustments: loaded, assigned } = normaliseAdjustmentNumbers(loadedRows);
    expect(assigned).toBe(0); // the repo repaired both; the normaliser is a no-op here

    const assignedAtLoad = Object.fromEntries(
      loaded.map((adj) => [adj.id, adj.adjustment_number]),
    );
    for (const id of ['adj-null', 'adj-empty']) {
      // Either shape is a real voucher: CR-0001 or the year form CR-2026-0008.
      expect(assignedAtLoad[id], `${id} was not numbered at load`).toMatch(/^(CR|DR|REF)-\d{4}(?:-\d{4,})?$/);
    }
    expect(assignedAtLoad['adj-existing']).toBe('CR-2026-0007');

    // ---- the mount effect: one debounced write-through of the state the app holds
    flush(stateWith(labsRepo.all(), loaded));

    const persistedBeforeReload = numbersById(engine);
    expect(persistedBeforeReload).toEqual(assignedAtLoad);

    // ---- reload: export the database (app closes), reopen those bytes (app boots)
    const bytes = engine.export();
    const reopened = await SqliteEngine.create(SQL, bytes);
    setDatabase(reopened);

    /* Read RAW, before adjustmentsRepo.all() can repair anything: if the
       numbers were memory-only, this is where they would be blank again. */
    const afterReload = numbersById(reopened);
    expect(afterReload).toEqual(assignedAtLoad);
    expect(new Set(Object.values(afterReload)).size).toBe(Object.keys(afterReload).length);

    /* The second boot's own load is idempotent: it must not mint new numbers. */
    const secondLoad = adjustmentsRepo.all();
    expect(Object.fromEntries(secondLoad.map((adj) => [adj.id, adj.adjustment_number]))).toEqual(
      assignedAtLoad,
    );

    engine.close();
    reopened.close();
    setDatabase(null);
  });

  it('continues the year format already in use instead of restarting at CR-0001', async () => {
    const SQL = await initSqlJs();
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);

    labsRepo.insert(LAB);
    const seeded = [
      legacyAdjustment({ id: 'adj-cr-existing', type: 'credit_note', adjustment_number: 'CR-2026-0007', created_at: '2025-12-03 09:00' }),
      legacyAdjustment({ id: 'adj-dr-existing', type: 'debit_adjustment', adjustment_number: 'DR-2026-0003', created_at: '2025-12-03 10:00' }),
      legacyAdjustment({ id: 'adj-cr-legacy', type: 'credit_note', adjustment_number: 'TMP-3', created_at: '2025-12-03 11:00' }),
      legacyAdjustment({ id: 'adj-dr-legacy', type: 'debit_adjustment', adjustment_number: 'TMP-4', created_at: '2025-12-03 12:00' }),
    ];
    seeded.forEach((row) => adjustmentsRepo.insert(row));
    engine.run("UPDATE account_adjustments SET adjustment_number = '' WHERE id = 'adj-cr-legacy'");
    engine.run("UPDATE account_adjustments SET adjustment_number = '   ' WHERE id = 'adj-dr-legacy'");

    const loaded = adjustmentsRepo.all();
    const numbers = Object.fromEntries(loaded.map((adj) => [adj.id, adj.adjustment_number]));
    const year = new Date().getFullYear();

    // Year-formatted siblings exist, so the backfill continues THAT shape and
    // sequence rather than minting CR-0001 / DR-0001 beside them.
    expect(numbers['adj-cr-legacy']).toBe(`CR-${year}-0008`);
    expect(numbers['adj-dr-legacy']).toBe(`DR-${year}-0004`);

    // Written straight to the table, not only held in the loaded objects.
    const persisted = numbersById(engine);
    expect(persisted['adj-cr-legacy']).toBe(`CR-${year}-0008`);
    expect(persisted['adj-dr-legacy']).toBe(`DR-${year}-0004`);

    // The normaliser that runs on boot finds nothing left to assign.
    expect(normaliseAdjustmentNumbers(loaded).assigned).toBe(0);

    const bytes = engine.export();
    const reopened = await SqliteEngine.create(SQL, bytes);
    setDatabase(reopened);
    expect(numbersById(reopened)['adj-cr-legacy']).toBe(`CR-${year}-0008`);
    expect(numbersById(reopened)['adj-dr-legacy']).toBe(`DR-${year}-0004`);

    engine.close();
    reopened.close();
    setDatabase(null);
  });

  it('persists a legacy → year renumbering through the mount sync and a reload', async () => {
    const SQL = await initSqlJs();
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);

    labsRepo.insert(LAB);
    /* The state the earlier backfill left behind: a legacy-shaped number beside
       a year-formatted one. The planner must fix it, and the fix must reach
       SQLite — not just the in-memory rows. */
    adjustmentsRepo.insert(legacyAdjustment({ id: 'adj-year', type: 'credit_note', adjustment_number: 'CR-2026-0007', created_at: '2025-12-04 09:00' }));
    adjustmentsRepo.insert(legacyAdjustment({ id: 'adj-stamped', type: 'credit_note', adjustment_number: 'CR-0001', created_at: '2025-12-04 10:00' }));
    const expected = `CR-${new Date().getFullYear()}-0008`;

    const loaded = adjustmentsRepo.all();
    const { changes } = planLegacyAdjustmentRenumbering(loaded);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ id: 'adj-stamped', from: 'CR-0001', to: expected });

    const renumbered = loaded.map((adj) => {
      const change = changes.find((c) => c.id === adj.id);
      return change ? { ...adj, adjustment_number: change.to } : adj;
    });
    flush(stateWith(labsRepo.all(), renumbered));

    expect(numbersById(engine)['adj-stamped']).toBe(expected);

    const bytes = engine.export();
    const reopened = await SqliteEngine.create(SQL, bytes);
    setDatabase(reopened);
    expect(numbersById(reopened)['adj-stamped']).toBe(expected);
    // And the second boot's plan is empty, so the repair never runs twice.
    expect(planLegacyAdjustmentRenumbering(adjustmentsRepo.all()).changes).toEqual([]);

    engine.close();
    reopened.close();
    setDatabase(null);
  });

  it('also persists numbers that exist only in the loaded state, via the mount write-through', async () => {
    const SQL = await initSqlJs();
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);

    labsRepo.insert(LAB);
    const seeded = [
      legacyAdjustment({ id: 'adj-state-credit', type: 'credit_note', adjustment_number: '', created_at: '2025-12-02 10:00' }),
      legacyAdjustment({ id: 'adj-state-debit', type: 'debit_adjustment', adjustment_number: '   ', created_at: '2025-12-02 11:00' }),
    ];
    seeded.forEach((row) => adjustmentsRepo.insert(row));

    /* Deliberately NOT adjustmentsRepo.all(): this is the state the normaliser
       produces when it is the only thing that numbers the rows (mirror/restore
       hydration). If the mount sync did not write that state, the numbers would
       exist in memory until the next reload and then vanish. */
    const loaded = normaliseAdjustmentNumbers(seeded as any).adjustments;
    const stateNumbers = Object.fromEntries(loaded.map((adj) => [adj.id, adj.adjustment_number]));
    expect(stateNumbers['adj-state-credit']).toMatch(/^CR-\d{4,}$/);
    expect(stateNumbers['adj-state-debit']).toMatch(/^DR-\d{4,}$/);

    flush(stateWith(labsRepo.all(), loaded));

    expect(numbersById(engine)).toEqual(stateNumbers);

    const bytes = engine.export();
    const reopened = await SqliteEngine.create(SQL, bytes);
    setDatabase(reopened);
    expect(numbersById(reopened)).toEqual(stateNumbers);

    engine.close();
    reopened.close();
    setDatabase(null);
  });
});

describe('opening-balance vouchers are stable when a clinic is added', () => {
  it('appends the new clinic without renumbering the existing ones', () => {
    const before = [
      { id: 'lab-a', created_at: '2026-01-01T09:00' },
      { id: 'lab-b', created_at: '2026-02-01T09:00' },
    ];
    const vouchersBefore = openingBalanceVouchers(before);

    const added = { id: 'lab-c', created_at: '2026-12-02T09:00' };
    const vouchersAfter = openingBalanceVouchers([...before, added]);

    expect(vouchersBefore.get('lab-a')).toBe('OB-0001');
    expect(vouchersBefore.get('lab-b')).toBe('OB-0002');
    expect(vouchersAfter.get('lab-a')).toBe('OB-0001');
    expect(vouchersAfter.get('lab-b')).toBe('OB-0002');
    expect(vouchersAfter.get('lab-c')).toBe('OB-0003');
  });

  it('does not depend on the order the clinic list arrives in', () => {
    const clinics = [
      { id: 'lab-a', created_at: '2026-01-01T09:00' },
      { id: 'lab-b', created_at: '2026-02-01T09:00' },
    ];
    const added = { id: 'lab-c', created_at: '2026-12-02T09:00' };

    const shippedOrder = openingBalanceVouchers([...clinics, added]);
    const nameSortedOrder = openingBalanceVouchers([added, clinics[1], clinics[0]]);

    expect(nameSortedOrder).toEqual(shippedOrder);
  });
});
