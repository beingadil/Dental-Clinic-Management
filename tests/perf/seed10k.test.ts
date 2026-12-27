/**
 * Phase 7 — 10,000-case seed load test.
 *
 * Opt-in, and deliberately separate from the 1,000-case fast guard:
 *
 *   PERF_DB=1 PERF_CASES=10000 PERF_PAYMENTS=50000 PERF_ATTACH_KB=1 \
 *     npx vitest run tests/perf/seed10k.test.ts
 *
 * `scripts/seed-perf.mjs` wraps that command. The seed uses the real
 * collection syncer and the real SQLite engine, so the row counts and the
 * database size are the same shape the desktop app would persist. Attachment
 * payloads are kept at 1 KB here so the test does not need hundreds of MB of
 * RAM; the production shape externalizes attachments to the blob store.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import type { SqliteEngine } from '../../src/db/engine';
import { buildLargeDataset, type LargeDataset } from './helpers/largeDataset';
import { createLargeEngine } from './helpers/largeEngine';

const RUN = process.env.PERF_DB === '1' || process.env.PERF_DB === 'true';

let engine: SqliteEngine;
let dataset: LargeDataset;

describe.skipIf(!RUN)('10,000-case seed', () => {
  beforeAll(async () => {
    const SQL = await initSqlJs();
    dataset = buildLargeDataset();
    engine = await createLargeEngine(SQL, dataset);
  }, 600_000);

  it('persists the full seed and reports the real table counts and size', () => {
    const q = <T,>(sql: string): T[] => engine.all<T>(sql);
    const count = (sql: string): number => Number(engine.get<{ n: number }>(sql)?.n ?? 0);
    const counts = {
      cases: count('SELECT COUNT(*) AS n FROM cases'),
      invoices: count('SELECT COUNT(*) AS n FROM invoices'),
      payments: count('SELECT COUNT(*) AS n FROM payments'),
      advances: count('SELECT COUNT(*) AS n FROM advance_payments'),
      adjustments: count('SELECT COUNT(*) AS n FROM account_adjustments'),
      journalEntries: count('SELECT COUNT(*) AS n FROM journal_entries'),
      journalLines: count('SELECT COUNT(*) AS n FROM journal_lines'),
      caseTeeth: count('SELECT COUNT(*) AS n FROM case_teeth'),
      attachments: count('SELECT COUNT(*) AS n FROM attachments'),
      notifications: count('SELECT COUNT(*) AS n FROM notifications'),
      auditEvents: count('SELECT COUNT(*) AS n FROM audit_events'),
    };
    const raw = engine.export();
    const sizeMb = raw.length / (1024 * 1024);
    console.info(`[seed] rows=${JSON.stringify(counts)} raw=${sizeMb.toFixed(2)} MB`);

    expect(counts.cases).toBe(dataset.scale.cases);
    expect(counts.invoices).toBe(dataset.scale.invoices);
    expect(counts.payments).toBe(dataset.scale.payments);
    expect(counts.journalEntries).toBeGreaterThan(0);
    expect(counts.journalLines).toBeGreaterThan(counts.journalEntries);
    expect(counts.caseTeeth).toBeGreaterThan(0);
    expect(counts.attachments).toBe(dataset.scale.attachments);
    expect(sizeMb).toBeLessThan(250); // guard against an accidental 400 MB attachment fixture
    expect(q('SELECT id FROM cases LIMIT 1').length).toBe(1);
  }, 120_000);
});
