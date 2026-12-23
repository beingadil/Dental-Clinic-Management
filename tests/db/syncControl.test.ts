import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  syncCollectionsToDb,
  cancelPendingSync,
  suspendSync,
  resumeSync,
  hasPendingSync,
  type SyncCollections,
} from '../../src/db/syncCore';

/**
 * DATA-02: the collection syncer must expose a control surface a restore can
 * use to stop it. While a restore runs, React still mirrors the PRE-restore
 * collections; a debounced sync (or an armed retry) that fires against the
 * restored engine deletes the restored rows, re-inserts the old ones, and
 * autosave persists them - the restore reports success while the clinic is
 * back on the old database.
 *
 * Contract pinned here:
 * - cancelPendingSync() drops the debounce timer.
 * - suspendSync() stops both the debounce and an armed retry.
 * - resumeSync() re-arms the newest mirror (restore refused: old DB is live).
 */

let SQL: any;
let engine: SqliteEngine;

beforeAll(async () => {
  SQL = await initSqlJs();
});

beforeEach(async () => {
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setDatabase(null);
});

function collections(overrides: Partial<Record<keyof SyncCollections, any>> = {}): SyncCollections {
  return {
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
    ...overrides,
  } as SyncCollections;
}

const lab = (id = 'lab-1', name = 'Test Clinic') => ({ id, name, created_at: '2026-10-01T09:00' });

describe('DATA-02 sync control surface', () => {
  it('cancelPendingSync clears the debounce timer', () => {
    const spy = vi.spyOn(engine, 'withTransaction');

    syncCollectionsToDb(collections({ labs: [lab()] }));
    cancelPendingSync();
    vi.advanceTimersByTime(150);

    expect(spy).not.toHaveBeenCalled();
    expect(hasPendingSync()).toBe(true); // cancelled, not persisted: still pending
  });

  it('suspendSync stops a scheduled sync and resumeSync re-arms the newest mirror', () => {
    const spy = vi.spyOn(engine, 'withTransaction');

    syncCollectionsToDb(collections({ labs: [lab('lab-1', 'First')] }));
    suspendSync();
    // React keeps emitting while the restore owns the database.
    syncCollectionsToDb(collections({ labs: [lab('lab-1', 'Second')] }));
    vi.advanceTimersByTime(5_000);

    expect(spy).not.toHaveBeenCalled();

    resumeSync(); // restore refused: the previous database is live again
    vi.advanceTimersByTime(150);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(engine.get<{ name: string }>('SELECT name FROM labs WHERE id = ?', ['lab-1'])?.name).toBe('Second');
  });

  it('suspendSync stops an armed retry and resumeSync restarts it', () => {
    vi.spyOn(engine, 'withTransaction').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });

    syncCollectionsToDb(collections({ labs: [lab()] }));
    vi.advanceTimersByTime(150); // attempt fails -> retry armed for 1 s
    expect(hasPendingSync()).toBe(true);

    suspendSync();
    vi.advanceTimersByTime(30_000); // the retry must not fire mid-restore
    expect(engine.all('SELECT * FROM labs')).toHaveLength(0);

    resumeSync();
    vi.advanceTimersByTime(150);

    expect(hasPendingSync()).toBe(false);
    expect(engine.all('SELECT * FROM labs')).toHaveLength(1);
  });
});
