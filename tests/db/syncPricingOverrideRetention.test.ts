import { describe, it, expect, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { syncCollectionsToDb, type SyncCollections } from '../../src/db/syncCore';

/**
 * Regression for the v2.48.26-29 custom-pricing wipe:
 * syncNow deleted `lab_pricing_overrides` on `labsChanged` (or
 * `caseTypesChanged`) but only re-inserted rows when `caseTypesChanged ||
 * pricingOverridesChanged`. A lab edit therefore erased every clinic's custom
 * pricing on the next autosave.
 */
function makeCollections(overrides: any[] = []): SyncCollections {
  return {
    users: [], labs: [{ id: 'lab-1', name: 'Clinic One', created_at: '2026-09-28T09:00' }],
    caseTypes: [{ id: 'ct-1', name: 'PFM', base_price: 1000, created_at: '2026-09-28T09:00' }],
    cases: [], invoices: [], advancePayments: [], accountAdjustments: [], journalEntries: [],
    notifications: [], auditEvents: [], reconciliationItems: [], savedVouchers: [],
    caseNotes: {}, caseAttachments: {}, qcInspections: [],
    labContacts: [], labAddresses: [], pricingOverrides: overrides, labReviews: [],
    templates: [], doctorPreferences: [],
  } as unknown as SyncCollections;
}

const flush = async () => {
  await vi.advanceTimersByTimeAsync(200);
};

describe('syncCore custom clinic pricing retention', () => {
  it('keeps overrides intact when only the labs array is replaced', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    eng.migrate();
    setDatabase(eng);
    vi.useFakeTimers();

    const override = {
      id: 'lpo-1', lab_id: 'lab-1', case_type_id: 'ct-1', case_type_name: 'PFM',
      standard_price: 1000, custom_price: 750, discount_percentage: 0,
      effective_date: '2026-10-30', created_at: '2026-10-30 14:49',
    };
    syncCollectionsToDb(makeCollections([override]));
    await flush();
    expect(eng.scalar('SELECT COUNT(*) FROM lab_pricing_overrides')).toBe(1);

    // A lab edit replaces the labs array immutably; pricingOverrides keeps its
    // exact reference because no pricing row changed.
    syncCollectionsToDb({
      ...makeCollections([override]),
      labs: [{ id: 'lab-1', name: 'Clinic One Renamed', created_at: '2026-09-28T09:00' }],
    });
    await flush();

    const rows = eng.all<{ custom_price: number }>('SELECT custom_price FROM lab_pricing_overrides');
    expect(rows).toEqual([{ custom_price: 750 }]);
    expect(eng.scalar('SELECT name FROM labs WHERE id = ?', ['lab-1'])).toBe('Clinic One Renamed');
    vi.useRealTimers();
  });

  it('still deletes overrides when the operator explicitly clears them', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    eng.migrate();
    setDatabase(eng);
    vi.useFakeTimers();

    const override = {
      id: 'lpo-1', lab_id: 'lab-1', case_type_id: 'ct-1', case_type_name: 'PFM',
      standard_price: 1000, custom_price: 750, discount_percentage: 0,
      effective_date: '2026-10-30', created_at: '2026-10-30 14:49',
    };
    syncCollectionsToDb(makeCollections([override]));
    await flush();
    expect(eng.scalar('SELECT COUNT(*) FROM lab_pricing_overrides')).toBe(1);

    // pricingOverrides becomes a new empty array (explicit deletion).
    syncCollectionsToDb(makeCollections([]));
    await flush();
    expect(eng.scalar('SELECT COUNT(*) FROM lab_pricing_overrides')).toBe(0);
    vi.useRealTimers();
  });
});
