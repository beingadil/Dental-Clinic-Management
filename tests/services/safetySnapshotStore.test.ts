import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { generateDek } from '../../src/db/atRest';

/* The safety copy is sealed with the session key; this suite is about where it
   is stored and when it stops counting, so it unlocks a throwaway key. */
const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => atRestKey.dek }));

import {
  saveSafetySnapshot,
  loadSafetySnapshot,
  readSafetySnapshotMeta,
  clearSafetySnapshot,
} from '../../src/services/safetySnapshotStore';

beforeAll(async () => {
  atRestKey.dek = await generateDek();
});

/**
 * DATA-16 - a factory reset must not leave the previous clinic's database
 * recoverable through the pre-restore copy.
 *
 * The reset clears every `dsw_*` localStorage key (except the auth index) but
 * cannot reach the IndexedDB record from this module's side of the codebase.
 * The snapshot is therefore bound to a localStorage epoch: when the reset has
 * cleared it, the stored copy is stale and must not surface as "Recover
 * previous data" again.
 */

const REAL_IDB = new IDBFactory();

function memoryShim() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  };
}

/** What useAuthDomain.wipeAllData does to localStorage: every dsw_* but auth. */
function simulateFactoryReset(shim: ReturnType<typeof memoryShim>) {
  const keys: string[] = [];
  for (let i = 0; i < shim.length; i++) {
    const k = shim.key(i);
    if (k) keys.push(k);
  }
  for (const k of keys) {
    if (k.startsWith('dsw_') && k !== 'dsw_auth_index') shim.removeItem(k);
  }
}

describe('pre-restore safety snapshot lifecycle', () => {
  let shim: ReturnType<typeof memoryShim>;

  beforeEach(async () => {
    shim = memoryShim();
    (globalThis as any).localStorage = shim;
    (globalThis as any).indexedDB = REAL_IDB;
    await clearSafetySnapshot();
  });

  afterEach(() => {
    delete (globalThis as any).indexedDB;
  });

  it('round-trips a snapshot while the session is intact', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const where = await saveSafetySnapshot(bytes, { takenAt: '2026-12-19T10:00:00Z', schemaVersion: 39 });

    expect(where).toBe('indexeddb');
    expect(await loadSafetySnapshot()).toMatchObject({ meta: { schemaVersion: 39 } });
    expect((await loadSafetySnapshot())?.data).toEqual(bytes);
    expect((await readSafetySnapshotMeta())?.takenAt).toBe('2026-12-19T10:00:00Z');
  });

  it('hides and discards the stored copy after a factory reset', async () => {
    await saveSafetySnapshot(new Uint8Array([9, 9, 9]), { takenAt: '2026-12-19T10:00:00Z', schemaVersion: 39 });

    simulateFactoryReset(shim);

    expect(await readSafetySnapshotMeta()).toBeNull();
    expect(await loadSafetySnapshot()).toBeNull();
  });

  it('still surfaces a snapshot written after the next restore', async () => {
    await saveSafetySnapshot(new Uint8Array([1]), { takenAt: '2026-12-19T10:00:00Z', schemaVersion: 39 });
    simulateFactoryReset(shim);
    expect(await loadSafetySnapshot()).toBeNull();

    await saveSafetySnapshot(new Uint8Array([7, 7]), { takenAt: '2026-12-20T10:00:00Z', schemaVersion: 39 });
    expect((await loadSafetySnapshot())?.data).toEqual(new Uint8Array([7, 7]));
  });

  it('clearSafetySnapshot removes both stores', async () => {
    await saveSafetySnapshot(new Uint8Array([5]), { takenAt: '2026-12-19T10:00:00Z', schemaVersion: 39 });
    await clearSafetySnapshot();

    expect(await loadSafetySnapshot()).toBeNull();
    expect(await readSafetySnapshotMeta()).toBeNull();
  });
});
