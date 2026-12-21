/**
 * Database-scale perf harness - the measurement half of wave O0
 * (docs/OPTIMIZATION_PLAN.md §2).
 *
 * Opt-in: the full-size fixture takes tens of seconds, so it only runs when
 * PERF_DB=1 is set. `npm test` stays fast and this file is skipped there.
 *
 *   PowerShell:  $env:PERF_DB=1; npx vitest run tests/perf/dbScale.test.ts
 *   bash:        PERF_DB=1 npx vitest run tests/perf/dbScale.test.ts
 *
 * Split by nature:
 *  - COUNTS (statements issued) and SIZES (bytes) are deterministic for the
 *    fixture, so they are guarded with assertions. Later waves lower the
 *    ceilings as they remove statements/bytes.
 *  - TIMINGS are logged only. A wall-clock assertion is meaningless on a
 *    contended CI runner, so no test here ever fails because a number was
 *    slow - it fails only when an operation errors or a guard regresses.
 *
 * One database is built in beforeAll and then carried through the real
 * lifecycle: boot from a sealed snapshot -> one full collection sync -> one
 * full save -> one scheduled backup -> one restore.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import initSqlJs from 'sql.js';
import { IDBFactory } from 'fake-indexeddb';
import { gzipSync } from 'fflate';

import { SqliteEngine } from '../../src/db/engine';
import { initEngineFromBytes, initializeDatabase } from '../../src/db';
import { getLastSyncError, hasPendingSync, syncCollectionsToDb } from '../../src/db/syncCore';
import { flushNow, getLastSnapshotBytes, saveSnapshot } from '../../src/db/persistence';
import { generateDek, wrapDekForUser } from '../../src/db/atRest';
import { adoptDek } from '../../src/db/atRestSession';
import { AUTH_INDEX_WEB_KEY } from '../../src/db/authIndexStore';
import { applyRestoredBytes, parseBackupFile } from '../../src/services/backupService';
import type { BackupPackage } from '../../src/services/backupService';
import { runScheduledBackup } from '../../src/services/backupScheduler';
import { buildLargeDataset, type LargeDataset } from './helpers/largeDataset';
import { createLargeEngine, sealSnapshot, SNAPSHOT_KEY, waitUntil } from './helpers/largeEngine';
import { countEngineQueries, countPrototypeQueries } from './helpers/queryCounter';
import { formatMb, formatPct, logMetric, topSql, utf8Bytes } from './helpers/measure';

const RUN_PERF = process.env.PERF_DB === '1' || process.env.PERF_DB === 'true';

/**
 * Guards. Counts/bytes are deterministic for the fixture; these ceilings are
 * the baseline measured on 2026-12-20 and recorded in docs/PERF-JOURNAL.md.
 * A later wave that removes statements lowers them - never raises them
 * without a journal entry explaining why.
 */
const BOOT_STATEMENT_CEILING = 500;
const SYNC_STATEMENT_CEILING = 40_000;

const BROWSER_BACKUP_KEY = 'dsw_autobackup_latest';
const RESTORE_USER = 'perf-admin';
const RESTORE_PASSWORD = 'perf-password';

function memoryLocalStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
}

/** Reads the encoded snapshot persistence stored in IndexedDB. */
function readStoredSnapshot(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('dsw_sqlite', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('snapshots', 'readonly');
      const get = tx.objectStore('snapshots').get('database');
      get.onsuccess = () => {
        resolve((get.result as string) ?? null);
        db.close();
      };
      get.onerror = () => {
        reject(get.error);
        db.close();
      };
    };
  });
}

let SQL: any;
let dek: CryptoKey;
let dataset: LargeDataset;
let booted: SqliteEngine | null = null;
let backupJson = '';
let idbSnapshotChars = 0;

describe.skipIf(!RUN_PERF)('database scale - O0 baseline', () => {
  beforeAll(async () => {
    SQL = await initSqlJs();
    (globalThis as any).indexedDB = new IDBFactory();
    (globalThis as any).localStorage = memoryLocalStorage();
    // The advisory integrity scan is a full-table pass scheduled off the boot
    // path; left enabled it would run in the middle of the measurements below.
    (globalThis as any).requestIdleCallback = () => 0;

    dek = await generateDek();
    adoptDek(dek);
    const entry = await wrapDekForUser(dek, 'perf-user', RESTORE_USER, RESTORE_PASSWORD);
    localStorage.setItem(AUTH_INDEX_WEB_KEY, JSON.stringify({ version: 1, entries: [entry] }));

    dataset = buildLargeDataset();
    console.info(`[perf] fixture rows: ${Object.entries(dataset.rows).map(([k, v]) => `${k}=${v}`).join(' ')}`);

    // Build the source database through the real syncer, then persist it as a
    // sealed snapshot exactly the way the app stores it.
    const fixture = await createLargeEngine(SQL, dataset);
    const snapshot = await sealSnapshot(fixture, dek);
    localStorage.setItem(SNAPSHOT_KEY, snapshot.stored);
    logMetric('fixture raw database', snapshot.raw.length, 'bytes', formatMb(snapshot.raw.length));
    logMetric('fixture sealed snapshot', snapshot.sealed.length, 'bytes', formatMb(snapshot.sealed.length));
    fixture.close();
  }, 180_000);

  afterAll(async () => {
    try {
      await flushNow();
    } catch {
      /* the restore test may have left a suspended syncer - nothing to drain */
    }
    try {
      booted?.close();
    } catch {
      /* already closed by the restore */
    }
  });

  it('boots a ~50 MB sealed database to ready', async () => {
    const counter = countPrototypeQueries();
    const t0 = performance.now();
    const outcome = await initializeDatabase();
    const ms = performance.now() - t0;
    const counts = counter.stop();

    expect(outcome.locked).toBe(false);
    expect(outcome.engine).not.toBeNull();
    booted = outcome.engine!;

    logMetric('boot-to-ready', ms, 'ms');
    logMetric('boot statements', counts.statements, 'stmts', `run=${counts.run} all=${counts.all} get=${counts.get}; span=${counts.spanMs.toFixed(0)} ms`);
    logMetric('boot span (first→last statement)', counts.spanMs, 'ms');
    if (counts.bySql.length) console.info(`[perf] boot top SQL: ${topSql(counts.bySql)}`);

    expect(counts.statements).toBeGreaterThan(0);
    expect(counts.statements).toBeLessThanOrEqual(BOOT_STATEMENT_CEILING);
  }, 120_000);

  it('runs one full collection sync', async () => {
    const engine = booted!;
    expect(engine).toBeTruthy();
    await flushNow();

    const counter = countEngineQueries(engine);
    // A new array reference is exactly what a real state change produces: the
    // syncer compares collection references, so this is a genuine rebuild.
    const changed = { ...dataset.collections, cases: dataset.collections.cases.slice() };
    const t0 = performance.now();
    syncCollectionsToDb(changed);
    await waitUntil(() => !hasPendingSync(), 60_000, 'collection sync');
    const dispatchMs = performance.now() - t0;
    const counts = counter.stop();

    expect(getLastSyncError()).toBeNull();
    logMetric('one collection sync (dispatch→settled)', dispatchMs, 'ms');
    logMetric('one collection sync (statement span)', counts.spanMs, 'ms');
    logMetric('sync statements', counts.statements, 'stmts', `run=${counts.run} all=${counts.all} get=${counts.get}`);
    if (counts.bySql.length) console.info(`[perf] sync top SQL: ${topSql(counts.bySql)}`);

    expect(counts.statements).toBeGreaterThan(0);
    expect(counts.statements).toBeLessThanOrEqual(SYNC_STATEMENT_CEILING);

    // Drain the debounced autosave the sync armed before the next measurement.
    await flushNow();
  }, 120_000);

  it('performs one full save and measures the serialized snapshot', async () => {
    const engine = booted!;
    await flushNow();

    const t0 = performance.now();
    const ok = await saveSnapshot(engine, { force: true });
    const ms = performance.now() - t0;
    expect(ok).toBe(true);
    logMetric('one full save (export+seal+base64+IndexedDB)', ms, 'ms');

    const rawLength = getLastSnapshotBytes();
    const stored = await readStoredSnapshot();
    expect(stored).not.toBeNull();
    idbSnapshotChars = stored!.length;

    logMetric('raw database after sync', rawLength, 'bytes', formatMb(rawLength));
    logMetric('IndexedDB snapshot payload', idbSnapshotChars, 'chars', `${formatMb(utf8Bytes(stored!))} UTF-8`);

    // The stored value is `DSDB1:` + base64 of the sealed snapshot, so its
    // length is fully determined by the raw size: sealed = raw + 9 magic +
    // 12 IV + 16 GCM tag, then base64 (4 chars per 3 bytes).
    const sealedLength = rawLength + 9 + 12 + 16;
    expect(idbSnapshotChars).toBe('DSDB1:'.length + 4 * Math.ceil(sealedLength / 3));
    expect(utf8Bytes(stored!)).toBe(idbSnapshotChars); // base64 is ASCII
  }, 120_000);

  it('measures compression headroom on the raw database', async () => {
    const engine = booted!;
    const raw = engine.export();
    const t0 = performance.now();
    const gz = gzipSync(raw);
    const ms = performance.now() - t0;
    logMetric('gzip(raw database)', gz.length, 'bytes', `${formatMb(gz.length)} = ${formatPct(gz.length, raw.length)} of raw; ${ms.toFixed(0)} ms`);
    // Compression must actually help - the exact ratio is the journal number,
    // not a contract (attachment payloads are already-compressed bytes).
    expect(gz.length).toBeLessThan(raw.length);
  }, 120_000);

  it('runs one scheduled backup and measures the package', async () => {
    await flushNow();
    // backupScheduler probes `window.__TAURI_INTERNALS__` to choose the file
    // path; in the Node test environment there is no window at all. A bare
    // object means "no Tauri bridge", so the browser backup path runs.
    const hadWindow = 'window' in globalThis;
    if (!hadWindow) (globalThis as any).window = {};
    let run: Awaited<ReturnType<typeof runScheduledBackup>> = null;
    let ms = 0;
    try {
      const t0 = performance.now();
      run = await runScheduledBackup('manual', true);
      ms = performance.now() - t0;
    } finally {
      if (!hadWindow) delete (globalThis as any).window;
    }

    expect(run?.ok).toBe(true);
    logMetric('one scheduled backup (browser path)', ms, 'ms', run?.detail);

    backupJson = localStorage.getItem(BROWSER_BACKUP_KEY) ?? '';
    expect(backupJson.length).toBeGreaterThan(0);
    const backupBytes = utf8Bytes(backupJson);
    logMetric('backup package (.dentalbackup JSON)', backupBytes, 'bytes', formatMb(backupBytes));

    // The payload dominates: the same sealed bytes base64'd, plus a small
    // manifest. A package smaller than the snapshot would mean the payload
    // was lost.
    expect(backupBytes).toBeGreaterThan(idbSnapshotChars);
    expect(backupBytes).toBeLessThan(idbSnapshotChars + 256 * 1024);
  }, 180_000);

  it('restores the backup package', async () => {
    await flushNow();
    const pkg: BackupPackage = parseBackupFile(backupJson);
    const t0 = performance.now();
    const outcome = await applyRestoredBytes(
      pkg,
      (bytes) => initEngineFromBytes(bytes),
      { username: RESTORE_USER, password: RESTORE_PASSWORD },
    );
    const ms = performance.now() - t0;

    expect(outcome.ok).toBe(true);
    logMetric('one restore (validate+swap+write-back)', ms, 'ms', `${outcome.rowsRestored} manifest rows, schema v${outcome.schemaVersion}`);
  }, 180_000);
});
