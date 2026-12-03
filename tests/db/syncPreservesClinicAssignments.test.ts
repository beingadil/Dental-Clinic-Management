/**
 * A saved clinic assignment must survive the next sync and restart.
 *
 * Partners & Commission writes `labs.person_id` / `labs.commission_rate`
 * straight to SQLite, behind the React mirror. The sync engine rewrites the
 * labs table from that mirror, which still carried the pre-save values — so the
 * assignment an operator had just saved was erased by the next debounced sync
 * and was gone after a restart.
 *
 * Ownership columns are database-managed: the sync must keep what is on disk
 * and let the mirror supply only labs that are new.
 */
import { describe, it, expect, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { syncCollectionsToDb, getLastSyncError, type SyncCollections } from '../../src/db/syncCore';
import { labsRepo, personsRepo } from '../../src/db/repos';

const emptyCollections = (labs: any[]): SyncCollections =>
  ({
    users: [],
    labs,
    caseTypes: [],
    cases: [],
    invoices: [],
    advancePayments: [],
    accountAdjustments: [],
    journalEntries: [],
    notifications: [],
    savedVouchers: [],
    auditEvents: [],
    reconciliationItems: [],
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

const flushSync = (collections: SyncCollections) => {
  vi.useFakeTimers();
  syncCollectionsToDb(collections);
  vi.advanceTimersByTime(150);
  vi.useRealTimers();
};

describe('syncCore keeps partner assignments', () => {
  it('does not erase a saved person_id / commission_rate from a stale mirror', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    eng.migrate();
    setDatabase(eng);

    personsRepo.insert({
      id: 'per-1',
      name: 'Partner A',
      commissionRate: 12.5,
      rateScope: 'person',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    labsRepo.insert({
      id: 'lab-1',
      name: 'Clinic One',
      created_at: '2026-11-01',
      person_id: 'per-1',
      commission_rate: 12.5,
    });

    // The mirror was hydrated before the assignment was saved: it has neither
    // column, which is exactly the state that used to wipe them.
    flushSync(emptyCollections([{ id: 'lab-1', name: 'Clinic One', created_at: '2026-11-01' }]));
    expect(getLastSyncError()).toBeNull();

    const lab = labsRepo.byId('lab-1');
    expect(lab.person_id).toBe('per-1');
    expect(lab.commission_rate).toBe(12.5);
  });

  it('still writes ownership on a lab the database has never seen', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    eng.migrate();
    setDatabase(eng);

    personsRepo.insert({
      id: 'per-2',
      name: 'Partner B',
      commissionRate: 8,
      rateScope: 'person',
      createdAt: '2026-11-01T00:00:00.000Z',
    });

    flushSync(
      emptyCollections([
        { id: 'lab-new', name: 'New Clinic', created_at: '2026-11-02', person_id: 'per-2', commission_rate: 8 },
      ]),
    );

    const lab = labsRepo.byId('lab-new');
    expect(lab.person_id).toBe('per-2');
    expect(lab.commission_rate).toBe(8);
  });
});
