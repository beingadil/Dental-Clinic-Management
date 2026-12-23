import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { generateDek } from '../../src/db/atRest';
import { adoptDek, lockAtRest } from '../../src/db/atRestSession';
import { syncCollectionsToDb, hasPendingSync, type SyncCollections } from '../../src/db/syncCore';
import { flushNow, installAutoPersistence, isSnapshotDirty } from '../../src/db/persistence';

/**
 * DATA-01, persistence half: a failed collection sync rolled the engine back,
 * but the next autosave exported that rolled-back engine successfully and
 * cleared the dirty flag - so every change made after the failure was marked
 * saved and silently lost on close. flushNow must consult the syncer's
 * pending state before reporting clean, and the close path (isSnapshotDirty)
 * must not treat the app as safe to close.
 */

let SQL: any;
let engine: SqliteEngine;
let dek: CryptoKey;

beforeAll(async () => {
  SQL = await initSqlJs();
  dek = await generateDek();
});

beforeEach(async () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  };
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  adoptDek(dek);
  installAutoPersistence(engine);
  vi.useFakeTimers();
});

afterEach(() => {
  try {
    // Let any armed retry run against the real engine so the module state is
    // clean for the next test (the one-shot failure is already consumed).
    vi.advanceTimersByTime(31_000);
  } catch {
    /* no fake clock active */
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  lockAtRest();
  setDatabase(null);
  delete (globalThis as any).localStorage;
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

describe('DATA-01 a pending collection sync keeps persistence dirty', () => {
  it('flushNow does not report clean or clear the dirty flag after a failed sync', async () => {
    // A real write, so the engine (and therefore the snapshot) is dirty.
    engine.run("INSERT INTO labs (id, name, created_at) VALUES ('lab-direct', 'Direct', '2026-01-01')");
    vi.spyOn(engine, 'withTransaction').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });

    syncCollectionsToDb(collections({ labs: [{ id: 'lab-1', name: 'Test Clinic', created_at: '2026-10-01' }] }));
    vi.advanceTimersByTime(150); // debounce fires; the one attempt fails and rolls back

    expect(hasPendingSync()).toBe(true);

    const ok = await flushNow();

    // The snapshot write itself succeeds (it exports the rolled-back engine),
    // but the mirror is not on disk: reporting clean here is the data loss.
    expect(ok).toBe(false);
    expect(isSnapshotDirty()).toBe(true);
  });

  it('isSnapshotDirty stays true while a sync is pending even with no engine write', () => {
    vi.spyOn(engine, 'withTransaction').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });

    syncCollectionsToDb(collections({ labs: [{ id: 'lab-1', name: 'Test Clinic', created_at: '2026-10-01' }] }));
    vi.advanceTimersByTime(150);

    // Nothing marked the engine dirty (the failed transaction rolled back),
    // yet closing now would lose the collections: the close gate must see it.
    expect(hasPendingSync()).toBe(true);
    expect(isSnapshotDirty()).toBe(true);
  });
});
