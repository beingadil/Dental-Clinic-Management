import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { labsRepo, personsRepo } from '../../src/db/repos';
import { syncCollectionsToDb } from '../../src/db/syncCore';

/**
 * Probe: does a clinic's partner survive (a) a restore of the database bytes
 * and (b) the collection sync that runs right after boot?
 */
const emptyCollections = (labs: any[]) => ({
  cases: [], labs, caseTypes: [], invoices: [], advancePayments: [], accountAdjustments: [],
  journalEntries: [], reconciliationItems: [], notifications: [], savedVouchers: [], auditEvents: [],
  templates: [], labContacts: [], labAddresses: [], pricingOverrides: [], labReviews: [],
  doctorPreferences: [], caseNotes: {}, caseAttachments: {}, qcInspections: [],
});

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
});

afterEach(() => {
  vi.useRealTimers();
});

const runSync = async (labs: any[]) => {
  vi.useFakeTimers();
  syncCollectionsToDb(emptyCollections(labs) as any);
  await vi.advanceTimersByTimeAsync(200);
  vi.useRealTimers();
};

describe('probe: partner assignment across restore + boot sync', () => {
  it('survives a restore and the first sync, even with a stale labs mirror', async () => {
    // Original database: one partner owns one clinic.
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);
    personsRepo.insert({ id: 'per-1', name: 'Imran', commissionRate: 5, rateScope: 'person', createdAt: '2026-01-01' });
    const lab = labsRepo.insert({ id: 'lab-1', name: 'Alpha Clinic', created_at: '2026-01-01' });
    labsRepo.update('lab-1', { person_id: 'per-1', commission_rate: null });
    expect(labsRepo.byId('lab-1')!.person_id).toBe('per-1');

    // The backup the operator shares.
    const backupBytes = engine.export();

    // The other laptop restores it.
    const restored = await SqliteEngine.create(SQL, backupBytes);
    setDatabase(restored);
    restored.migrate();
    expect(labsRepo.byId('lab-1')!.person_id).toBe('per-1');

    // Boot hydration gives the UI the labs (person included)...
    await runSync(labsRepo.all());
    expect(labsRepo.byId('lab-1')!.person_id).toBe('per-1');

    // ...and even a stale mirror without the field must not erase it.
    const stale = labsRepo.all().map((l: any) => ({ ...l, person_id: undefined, commission_rate: undefined }));
    await runSync(stale);
    expect(labsRepo.byId('lab-1')!.person_id).toBe('per-1');
  });
});
