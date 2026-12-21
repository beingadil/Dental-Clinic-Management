/**
 * Sync hot-spot harness - the measurement half of the `syncCore` optimization
 * (docs/OPTIMIZATION_PLAN.md §3, "Sync hot spot").
 *
 * Opt-in like the full database harness:
 *
 *   PowerShell:  $env:PERF_DB=1; npx vitest run tests/perf/syncHotspot.test.ts
 *   bash:        PERF_DB=1 npx vitest run tests/perf/syncHotspot.test.ts
 *
 * One large fixture is built once, then the SAME one-collection change is
 * synced three times. Counts are deterministic; timings are logged only.
 * The journal tail (app_meta collision write + realignSequences) is counted
 * and timed separately so its cost is visible on its own.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import type { SqliteEngine } from '../../src/db/engine';
import {
  getLastSyncError,
  hasPendingSync,
  syncCollectionsToDb,
} from '../../src/db/syncCore';
import { realignSequences } from '../../src/db/sequences';
import { buildLargeDataset, type LargeDataset } from './helpers/largeDataset';
import { createLargeEngine, waitUntil } from './helpers/largeEngine';
import { countEngineQueries, type QueryCountSnapshot } from './helpers/queryCounter';
import { logMetric } from './helpers/measure';

const RUN_PERF = process.env.PERF_DB === '1' || process.env.PERF_DB === 'true';

/** SQL the journal tail issues (see syncNow's closing statements). */
const TAIL_SQL = [
  'INSERT OR REPLACE INTO app_meta (key, value)',
  'SELECT case_number AS value FROM cases',
  'SELECT invoice_number AS value FROM invoices',
  'SELECT payment_number AS value FROM payments',
  'SELECT payment_number AS value FROM advance_payments',
  'SELECT adjustment_number AS value FROM account_adjustments',
  'SELECT journal_number AS value FROM journal_entries',
  'INSERT INTO doc_sequences',
  'UPDATE doc_sequences',
];

const tailStatements = (counts: QueryCountSnapshot): number =>
  counts.bySql
    .filter((s) => TAIL_SQL.some((tail) => s.sql.startsWith(tail)))
    .reduce((n, s) => n + s.count, 0);

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

let engine: SqliteEngine;
let dataset: LargeDataset;

describe.skipIf(!RUN_PERF)('sync hot spot', () => {
  beforeAll(async () => {
    const SQL = await initSqlJs();
    dataset = buildLargeDataset();
    engine = await createLargeEngine(SQL, dataset);
  }, 180_000);

  it('measures one collection sync three times', async () => {
    const statements: number[] = [];
    const spans: number[] = [];
    const tails: number[] = [];
    const runs: Array<Record<string, unknown>> = [];

    for (let i = 0; i < 3; i++) {
      // A new array reference is exactly what a real state change produces.
      const changed = { ...dataset.collections, cases: dataset.collections.cases.slice() };
      const counter = countEngineQueries(engine);
      const t0 = performance.now();
      syncCollectionsToDb(changed);
      await waitUntil(() => !hasPendingSync(), 60_000, 'collection sync');
      const ms = performance.now() - t0;
      const counts = counter.stop();

      expect(getLastSyncError()).toBeNull();
      statements.push(counts.statements);
      spans.push(counts.spanMs);
      tails.push(tailStatements(counts));
      runs.push({
        statements: counts.statements,
        run: counts.run,
        all: counts.all,
        get: counts.get,
        dispatchMs: Math.round(ms),
        spanMs: Math.round(counts.spanMs),
        journalTail: tailStatements(counts),
        topSql: counts.bySql.slice(0, 12).map((s) => `${s.count}x ${s.sql.replace(/\s+/g, ' ').slice(0, 80)}`),
      });
      logMetric(`sync #${i + 1} statements`, counts.statements, 'stmts', `run=${counts.run} all=${counts.all} get=${counts.get}`);
      logMetric(`sync #${i + 1} dispatch→settled`, ms, 'ms');
      logMetric(`sync #${i + 1} statement span`, counts.spanMs, 'ms');
      logMetric(`sync #${i + 1} journal tail`, tailStatements(counts), 'stmts');
    }

    // A typical autosave: only a leaf collection changed (a notification
    // arrived), so the cases reference is the one the previous sync carried.
    // This is what the case_teeth gate is for - no case changed, so no tooth
    // row may be rewritten. (lastChanged is the exact object the last sync
    // persisted, so its cases array is the reference the gate compares.)
    const lastChanged = { ...dataset.collections, cases: dataset.collections.cases.slice() };
    syncCollectionsToDb(lastChanged);
    await waitUntil(() => !hasPendingSync(), 60_000, 'leaf sync warm-up');
    const leafCounter = countEngineQueries(engine);
    const tLeaf = performance.now();
    syncCollectionsToDb({ ...lastChanged, notifications: lastChanged.notifications.slice() });
    await waitUntil(() => !hasPendingSync(), 60_000, 'leaf sync');
    const leafMs = performance.now() - tLeaf;
    const leafCounts = leafCounter.stop();
    expect(getLastSyncError()).toBeNull();
    logMetric('leaf-only sync statements', leafCounts.statements, 'stmts');
    logMetric('leaf-only sync dispatch→settled', leafMs, 'ms');

    // The tail on its own: realignSequences over the same database, three
    // times, since one 21 ms sample is noise-prone.
    const realignMs: number[] = [];
    let realignStatements = 0;
    let realignSql: string[] = [];
    for (let i = 0; i < 3; i++) {
      const tailCounter = countEngineQueries(engine);
      const t1 = performance.now();
      engine.transaction((tx) => realignSequences(tx));
      realignMs.push(performance.now() - t1);
      const realignCounts = tailCounter.stop();
      realignStatements = realignCounts.statements;
      realignSql = realignCounts.bySql.map((s) => `${s.count}x ${s.sql.replace(/\s+/g, ' ').slice(0, 80)}`);
    }
    logMetric('realignSequences alone (median)', median(realignMs), 'ms', `${realignStatements} stmts`);

    const summary = {
      runs,
      median: {
        statements: median(statements),
        spanMs: median(spans),
        journalTail: median(tails),
      },
      realignAlone: {
        ms: Math.round(median(realignMs)),
        statements: realignStatements,
        topSql: realignSql,
      },
      leafOnly: {
        statements: leafCounts.statements,
        dispatchMs: Math.round(leafMs),
      },
    };
    // Vitest only prints console output of failing tests in this setup, so the
    // numbers are also written where they can always be read back.
    writeFileSync(join(tmpdir(), 'sync-hotspot.json'), JSON.stringify(summary, null, 2));
    logMetric('sync statements (median)', summary.median.statements, 'stmts');
    logMetric('sync span (median)', summary.median.spanMs, 'ms');
    logMetric('sync journal tail (median)', summary.median.journalTail, 'stmts');

    expect(statements[0]).toBeGreaterThan(0);
  }, 180_000);
});
