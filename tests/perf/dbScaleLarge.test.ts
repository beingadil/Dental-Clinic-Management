/**
 * L0 large-database scale harness — measures the production shape (attachment
 * bytes externalized) at 10x the O0 fixture: 10,000 cases / 10,000 invoices /
 * 50,000 payments / ~60,000 journal entries / ~120,000 journal lines.
 *
 * Opt-in (heavy fixture):
 *   PowerShell:  $env:PERF_DB_LARGE=1; npx vitest run tests/perf/dbScaleLarge.test.ts
 *   bash:        PERF_DB_LARGE=1 npx vitest run tests/perf/dbScaleLarge.test.ts
 *
 * Knobs: PERF_LARGE_CASES (10000), PERF_LARGE_PAYMENTS (50000).
 *
 * COUNTS and SIZES are deterministic for a fixed fixture and guarded here.
 * TIMINGS and RSS are logged only (wall clock varies ±20-40% between runs);
 * compare medians, never one pair, and record before/after in
 * docs/PERF-JOURNAL.md.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import initSqlJs from 'sql.js';
import { IDBFactory } from 'fake-indexeddb';

import { SqliteEngine } from '../../src/db/engine';
import { initEngineFromBytes, initializeDatabase } from '../../src/db';
import { hasPendingSync, syncCollectionsToDb } from '../../src/db/syncCore';
import { flushNow, getLastSnapshotBytes, saveSnapshot } from '../../src/db/persistence';
import { encryptSnapshot, generateDek, wrapDekForUser } from '../../src/db/atRest';
import { adoptDek } from '../../src/db/atRestSession';
import { AUTH_INDEX_WEB_KEY } from '../../src/db/authIndexStore';
import { applyRestoredBytes, parseBackupFile } from '../../src/services/backupService';
import { runScheduledBackup } from '../../src/services/backupScheduler';
import { buildLargeDataset, type LargeDataset } from './helpers/largeDataset';
import { createLargeEngine, sealSnapshot, SNAPSHOT_KEY, waitUntil } from './helpers/largeEngine';
import { countEngineQueries, countPrototypeQueries } from './helpers/queryCounter';
import { formatMb, formatPct, logMetric, topSql, utf8Bytes } from './helpers/measure';

const RUN_PERF = process.env.PERF_DB_LARGE === '1' || process.env.PERF_DB_LARGE === 'true';

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Baselines from the L0 run on 2026-12-25 (recorded in docs/PERF-JOURNAL.md).
 * These are ceilings to LOWER as L1-L6 land, never to raise without a journal
 * entry explaining why.
 */
const BOOT_STATEMENT_CEILING = 200;
const SYNC_STATEMENT_CEILING = 350;
const LEAF_SYNC_STATEMENT_CEILING = 20;
const BACKUP_RATIO_CEILING = 0.5;

const BROWSER_BACKUP_KEY = 'dsw_autobackup_latest';
const RESTORE_USER = 'perf-large-admin';
const RESTORE_PASSWORD = 'perf-large-password';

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

function readStoredSnapshot(): Promise<Uint8Array | null> {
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
        resolve((get.result as Uint8Array) ?? null);
        db.close();
      };
      get.onerror = () => {
        reject(get.error);
        db.close();
      };
    };
  });
}

const memMb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;
const rssRow = (label: string) =>
  logMetric(label, process.memoryUsage().rss, 'bytes', memMb(process.memoryUsage().rss));

let SQL: any;
let dek: CryptoKey;
let dataset: LargeDataset;
let booted: SqliteEngine | null = null;
let backupJson = '';
/** Stable reference for the cases collection, shared between the full and leaf-only syncs. */
let casesRef: LargeDataset['collections']['cases'];

describe.skipIf(!RUN_PERF)('database scale - L0 10x large fixture', () => {
  beforeAll(async () => {
    SQL = await initSqlJs();
    (globalThis as any).indexedDB = new IDBFactory();
    (globalThis as any).localStorage = memoryLocalStorage();
    (globalThis as any).requestIdleCallback = () => 0;

    dek = await generateDek();
    adoptDek(dek);
    const entry = await wrapDekForUser(dek, 'perf-user', RESTORE_USER, RESTORE_PASSWORD);
    localStorage.setItem(AUTH_INDEX_WEB_KEY, JSON.stringify({ version: 1, entries: [entry] }));

    // Production shape: attachment bytes live in the blob store, not SQLite.
    dataset = buildLargeDataset({
      cases: envInt('PERF_LARGE_CASES', 10_000),
      invoices: envInt('PERF_LARGE_CASES', 10_000),
      payments: envInt('PERF_LARGE_PAYMENTS', 50_000),
      attachments: 0,
    });
    console.info(`[perf-large] fixture rows: ${Object.entries(dataset.rows).map(([k, v]) => `${k}=${v}`).join(' ')}`);

    const fixture = await createLargeEngine(SQL, dataset, 600_000);
    const snapshot = await sealSnapshot(fixture, dek);
    localStorage.setItem(SNAPSHOT_KEY, snapshot.stored);
    logMetric('fixture raw database', snapshot.raw.length, 'bytes', formatMb(snapshot.raw.length));
    logMetric('fixture sealed snapshot', snapshot.sealed.length, 'bytes', formatMb(snapshot.sealed.length));
    rssRow('fixture build RSS');
    fixture.close();
  }, 900_000);

  afterAll(async () => {
    try {
      await flushNow();
    } catch {
      /* restore may have swapped the engine */
    }
    try {
      booted?.close();
    } catch {
      /* already closed */
    }
  });

  it('boots the large sealed database to ready', async () => {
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
    if (counts.bySql.length) console.info(`[perf-large] boot top SQL: ${topSql(counts.bySql)}`);
    rssRow('RSS after boot');

    expect(counts.statements).toBeGreaterThan(0);
    expect(counts.statements).toBeLessThanOrEqual(BOOT_STATEMENT_CEILING);
  }, 300_000);

  it('runs one full collection sync at 10x scale', async () => {
    const engine = booted!;
    await flushNow();

    const counter = countEngineQueries(engine);
    casesRef = dataset.collections.cases.slice();
    const changed = { ...dataset.collections, cases: casesRef };
    const t0 = performance.now();
    syncCollectionsToDb(changed);
    await waitUntil(() => !hasPendingSync(), 300_000, 'large collection sync');
    const dispatchMs = performance.now() - t0;
    const counts = counter.stop();

    logMetric('one full sync (dispatch→settled)', dispatchMs, 'ms');
    logMetric('one full sync statements', counts.statements, 'stmts', `run=${counts.run} all=${counts.all} get=${counts.get}; span=${counts.spanMs.toFixed(0)} ms`);
    if (counts.bySql.length) console.info(`[perf-large] sync top SQL: ${topSql(counts.bySql)}`);
    rssRow('RSS after full sync');

    expect(counts.statements).toBeGreaterThan(0);
    expect(counts.statements).toBeLessThanOrEqual(SYNC_STATEMENT_CEILING);
    await flushNow();
  }, 600_000);

  it('edits one case in a 10,000-case database', async () => {
    const engine = booted!;
    await flushNow();

    const counter = countEngineQueries(engine);
    const editedCases = casesRef.map((c, i) =>
      i === 0 ? { ...c, status: 'delivered', instructions: 'L3 single-case edit' } : c,
    );
    const changed = { ...dataset.collections, cases: editedCases };
    const t0 = performance.now();
    syncCollectionsToDb(changed);
    await waitUntil(() => !hasPendingSync(), 120_000, '10k single-case edit');
    const ms = performance.now() - t0;
    const counts = counter.stop();

    logMetric('one case edit at 10,000 cases (dispatch->settled)', ms, 'ms');
    logMetric('one case edit statements', counts.statements, 'stmts', `run=${counts.run} all=${counts.all} get=${counts.get}; span=${counts.spanMs.toFixed(0)} ms`);
    if (counts.bySql.length) console.info(`[perf-large] case-edit top SQL: ${topSql(counts.bySql)}`);

    // Only the edited case's row, teeth and history may be written: never a
    // full-table rebuild (which would be 25,000 teeth inserts alone).
    expect(counts.statements).toBeLessThan(50);
    casesRef = editedCases;
    await flushNow();
  }, 300_000);

  it('runs one leaf-only autosave at 10x scale', async () => {
    const engine = booted!;
    await flushNow();

    const counter = countEngineQueries(engine);
    const changed = {
      ...dataset.collections,
      cases: casesRef,
      notifications: [{ ...dataset.collections.notifications[0], read: true }, ...dataset.collections.notifications.slice(1)],
    };
    const t0 = performance.now();
    syncCollectionsToDb(changed);
    await waitUntil(() => !hasPendingSync(), 120_000, 'large leaf-only sync');
    const ms = performance.now() - t0;
    const counts = counter.stop();

    logMetric('one leaf-only sync (dispatch→settled)', ms, 'ms');
    logMetric('one leaf-only sync statements', counts.statements, 'stmts', `run=${counts.run} all=${counts.all} get=${counts.get}`);
    if (counts.bySql.length) console.info(`[perf-large] leaf top SQL: ${topSql(counts.bySql)}`);

    expect(counts.statements).toBeLessThanOrEqual(LEAF_SYNC_STATEMENT_CEILING);
    await flushNow();
  }, 300_000);

  it('performs one full save at 10x scale', async () => {
    const engine = booted!;
    await flushNow();

    const exportStart = performance.now();
    const raw = engine.export();
    const exportMs = performance.now() - exportStart;
    const sealStart = performance.now();
    const sealed = await encryptSnapshot(raw, dek);
    const sealMs = performance.now() - sealStart;
    logMetric('save breakdown: export', exportMs, 'ms', formatMb(raw.length));
    logMetric('save breakdown: seal (AES-GCM)', sealMs, 'ms', formatMb(sealed.length));

    const t0 = performance.now();
    const ok = await saveSnapshot(engine, { force: true });
    const ms = performance.now() - t0;
    expect(ok).toBe(true);
    logMetric('one full save (export+seal+IndexedDB)', ms, 'ms');
    rssRow('RSS after save');

    const stored = await readStoredSnapshot();
    expect(stored).not.toBeNull();
    logMetric('IndexedDB snapshot payload', stored!.length, 'bytes', formatMb(stored!.length));
  }, 300_000);

  it('runs one scheduled backup and one restore at 10x scale', async () => {
    await flushNow();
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
    rssRow('RSS after backup');

    backupJson = localStorage.getItem(BROWSER_BACKUP_KEY) ?? '';
    expect(backupJson.length).toBeGreaterThan(0);
    const backupBytes = utf8Bytes(backupJson);
    const rawLength = getLastSnapshotBytes();
    logMetric('backup package (.dentalbackup JSON)', backupBytes, 'bytes', `${formatMb(backupBytes)} = ${formatPct(backupBytes, rawLength)} of raw`);
    expect(backupBytes).toBeLessThan(Math.ceil(rawLength * BACKUP_RATIO_CEILING) + 256 * 1024);

    const pkg = parseBackupFile(backupJson);
    const tRestore = performance.now();
    const outcome = await applyRestoredBytes(
      pkg,
      (bytes) => initEngineFromBytes(bytes),
      { username: RESTORE_USER, password: RESTORE_PASSWORD },
    );
    const restoreMs = performance.now() - tRestore;
    expect(outcome.ok).toBe(true);
    logMetric('one restore (validate+swap+write-back)', restoreMs, 'ms', `${outcome.rowsRestored} manifest rows, schema v${outcome.schemaVersion}`);
    rssRow('RSS after restore');
  }, 600_000);
});
