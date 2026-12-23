import { describe, it, expect, vi, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { labsRepo, monthCloseRepo, auditRepo } from '../../src/db/repos';
import { syncCollectionsToDb, type SyncCollections } from '../../src/db/syncCore';
import { WIPE_EXPLICIT_TABLES } from '../../src/context/hooks/useAuthDomain';
import { MIGRATIONS } from '../../src/db/migrations';

/**
 * SCH-08 - `month_closes` had no foreign key to `labs`, and neither it nor
 * `legacy_backup` was on the factory-reset purge list. Deleting a clinic (or
 * wiping everything) left month-end statements for clinics that no longer
 * exist - compared against zero live data - and quarantined patient records
 * from the previous clinic on the machine.
 *
 * month_closes must follow its clinic; a factory reset must leave neither.
 */

const TS = '2026-10-31 23:59';

const close = (labId: string) => ({
  month: '2026-10',
  lab_id: labId,
  cases_billed: 1,
  billed: 1000,
  collected: 500,
  advance_received: 0,
  advance_applied: 0,
  credit_notes: 0,
  debit_adjustments: 0,
  opening_balance: 0,
  closing_balance: 500,
  advance_credit: 0,
  closed_by: 'Admin',
  closed_at: TS,
});

const emptyCollections = (): SyncCollections =>
  ({
    users: [],
    labs: [],
    caseTypes: [],
    cases: [],
    invoices: [],
    advancePayments: [],
    accountAdjustments: [],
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
  }) as unknown as SyncCollections;

function syncNow(c: SyncCollections): void {
  vi.useFakeTimers();
  try {
    syncCollectionsToDb(c);
    vi.runAllTimers();
  } finally {
    vi.useRealTimers();
  }
}

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  labsRepo.insert({ id: 'lab-1', name: 'Alpha Clinic', created_at: '2026-01-01' });
  labsRepo.insert({ id: 'lab-2', name: 'Beta Clinic', created_at: '2026-01-01' });
});

describe('SCH-08 month closes and legacy quarantine do not outlive their world', () => {
  it('deleting a clinic removes its month closes and keeps the other clinic\\u2019s', () => {
    monthCloseRepo.upsert(close('lab-1'));
    monthCloseRepo.upsert(close('lab-2'));

    expect(labsRepo.delete('lab-1')).toBe(true);

    expect(monthCloseRepo.forMonth('2026-10').map((r) => r.lab_id)).toEqual(['lab-2']);
  });

  it('a factory reset leaves no month close and no quarantined legacy record', () => {
    monthCloseRepo.upsert(close('lab-1'));
    engine.run(
      `INSERT INTO legacy_backup (table_name, record_id, record_json, imported_at)
       VALUES ('cases', 'legacy-case-1', '{"id":"legacy-case-1"}', '2026-01-01')`,
    );

    // Exactly what wipeAllData() does to SQLite: purge the tables the sync
    // does not own, clear the audit trail, then let the empty collections
    // rebuild everything the sync does own (including labs).
    const db = engine;
    db.withTransaction((tx) => {
      for (const table of WIPE_EXPLICIT_TABLES) {
        try { tx.run(`DELETE FROM ${table}`); } catch { /* absent in this profile */ }
      }
      auditRepo.clear();
    });
    syncNow(emptyCollections());

    expect(monthCloseRepo.all()).toEqual([]);
    expect(Number(engine.scalar('SELECT COUNT(*) FROM legacy_backup'))).toBe(0);
  });

  it('preserves existing month closes when the clinic foreign key is rebuilt', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    // A database at the last schema before migration 041.
    eng.migrate(MIGRATIONS.filter((m) => m.version <= 39));
    setDatabase(eng);
    labsRepo.insert({ id: 'lab-1', name: 'Alpha Clinic', created_at: '2026-01-01' });
    monthCloseRepo.upsert(close('lab-1'));

    eng.migrate();

    expect(monthCloseRepo.forMonth('2026-10').map((r) => r.lab_id)).toEqual(['lab-1']);
    expect(monthCloseRepo.get('2026-10', 'lab-1')?.closing_balance).toBe(500);
  });
});
