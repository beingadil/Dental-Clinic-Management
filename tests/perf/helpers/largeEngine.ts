/**
 * Database fixture for the perf harness - builds the ~50 MB engine from the
 * synthetic dataset through the real collection syncer, and seals it into the
 * exact snapshot format the app stores.
 *
 * Kept separate from dbScale.test.ts so a later optimization wave can measure
 * a different operation (save, restore, query count) against the same database
 * without copying the setup.
 */
import type { SqlJsStatic } from '../../../src/db/engine';
import { SqliteEngine } from '../../../src/db/engine';
import { setDatabase } from '../../../src/db/core';
import { getLastSyncError, hasPendingSync, syncCollectionsToDb } from '../../../src/db/syncCore';
import { b64encode } from '../../../src/db/persistence';
import { encryptSnapshot } from '../../../src/db/atRest';
import type { LargeDataset } from './largeDataset';

/** IndexedDB / localStorage key the app stores its snapshot under. */
export const SNAPSHOT_KEY = 'dsw_sqlite_snapshot';

/** Polls until `predicate` holds; the syncer settles its debounce asynchronously. */
export async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`${label} did not settle within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Migrated engine whose contents are one full sync of `dataset`. */
export async function createLargeEngine(SQL: SqlJsStatic, dataset: LargeDataset): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  syncCollectionsToDb(dataset.collections);
  await waitUntil(() => !hasPendingSync(), 60_000, 'fixture sync');
  if (getLastSyncError()) throw new Error(`fixture sync failed: ${getLastSyncError()}`);
  return engine;
}

export interface SealedSnapshot {
  raw: Uint8Array;
  sealed: Uint8Array;
  /** `DSDB1:` + base64(sealed) - what persistence stores. */
  stored: string;
}

/** Serializes the engine and seals it exactly like a snapshot save does. */
export async function sealSnapshot(engine: SqliteEngine, dek: CryptoKey): Promise<SealedSnapshot> {
  const raw = engine.export();
  const sealed = await encryptSnapshot(raw, dek);
  return { raw, sealed, stored: 'DSDB1:' + b64encode(sealed) };
}
