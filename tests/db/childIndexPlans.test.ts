import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';

/**
 * SCH-06 - the per-parent child reads (one query per journal, per advance,
 * per invoice edit) had no supporting index, so boot hydration was quadratic
 * in clinic history. Migration 039 adds the three indexes; this is the
 * regression alarm that proves the statements actually plan through them -
 * `dbFootprint` only guarded `payment_allocations` and `qc_inspections`, so
 * the quadratic scans stayed invisible.
 */

let engine: SqliteEngine;

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
});

function plan(sql: string): string {
  return engine
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .map((r) => String(r.detail))
    .join(' | ');
}

function expectIndexed(sql: string, index: string): void {
  const p = plan(sql);
  expect(p).toContain(index);
  expect(p).not.toMatch(/^SCAN /);
}

describe('SCH-06 per-parent child queries use their indexes', () => {
  it('journal lines are searched by journal_id, not scanned per journal', () => {
    expectIndexed('SELECT * FROM journal_lines WHERE journal_id = ? ORDER BY rowid', 'idx_journal_lines_journal');
  });

  it('advance allocations are searched by advance_id', () => {
    expectIndexed('SELECT * FROM advance_allocations WHERE advance_id = ? ORDER BY allocated_at', 'idx_advance_allocations_advance');
  });

  it('invoice item deletes and reads are searched by invoice_id', () => {
    expectIndexed('DELETE FROM invoice_items WHERE invoice_id = ?', 'idx_invoice_items_invoice');
    expectIndexed('SELECT * FROM invoice_items WHERE invoice_id = ?', 'idx_invoice_items_invoice');
  });
});
