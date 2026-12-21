import { describe, it, expect, beforeEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { syncCollectionsToDb, getLastSyncError, type SyncCollections } from '../../src/db/syncCore';
import { nextNumber, SEQ_KEYS } from '../../src/db/sequences';
import { countEngineQueries } from '../perf/helpers/queryCounter';

/**
 * The sync tail (app_meta collision record + realignSequences) used to run on
 * EVERY collection sync: one app_meta write plus nine full table scans and
 * their counter upserts, even when nothing collided. It is now gated on an
 * actual collision.
 *
 * This pins both halves of that gate:
 *  - a clean sync issues none of the tail's statements, and the next
 *    allocation still never reissues a live document number (the counter
 *    floor is derived from the documents at allocation time);
 *  - a sync that heals a duplicate still records the collision and leaves
 *    the counter past the healed document.
 */

/** SQL issued only by the gated tail. */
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

let engine: SqliteEngine;

const caseRow = (id: string, number: string) => ({
  id,
  case_number: number,
  lab_id: 'lab-1',
  lab_name: 'Gate Clinic',
  doctor_name: 'Dr. Gate',
  selected_teeth: [],
  delivery_date: '2026-10-01',
  status: 'received',
  created_at: '2026-09-28T09:00',
  updated_at: '2026-09-28T09:00',
  history: [],
});

function collections(cases: ReturnType<typeof caseRow>[]): SyncCollections {
  return {
    labs: [{ id: 'lab-1', name: 'Gate Clinic', created_at: '2026-09-28T09:00' }],
    caseTypes: [],
    cases,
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
  } as unknown as SyncCollections;
}

/** Runs one debounced sync and returns the statements it issued. */
function syncAndCount(c: SyncCollections): string[] {
  const counter = countEngineQueries(engine);
  vi.useFakeTimers();
  try {
    syncCollectionsToDb(c);
    vi.runAllTimers();
  } finally {
    vi.useRealTimers();
  }
  const counts = counter.stop();
  expect(getLastSyncError()).toBeNull();
  return counts.bySql.map((s) => s.sql);
}

const tailCalls = (sql: string[]): string[] =>
  sql.filter((text) => TAIL_SQL.some((tail) => text.startsWith(tail)));

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
});

describe('sync tail is gated on a real document-number collision', () => {
  it('clean sync: no realign scans, and the next number is still above every document', () => {
    const issued = syncAndCount(collections([caseRow('case-1', 'DS-0001'), caseRow('case-2', 'DS-0007')]));
    expect(tailCalls(issued)).toEqual([]);

    // The counter may be missing entirely; allocation derives its floor from
    // the documents, so DS-0007 can never be reissued.
    expect(engine.transaction((tx) => nextNumber(tx, SEQ_KEYS.case, 'DS'))).toBe('DS-0008');
  });

  it('collision sync: records the collision and leaves the counter past the healed document', () => {
    const issued = syncAndCount(collections([caseRow('case-1', 'DS-0001'), caseRow('case-2', 'DS-0001')]));
    expect(tailCalls(issued).length).toBeGreaterThan(0);

    const stored = engine.scalar("SELECT value FROM app_meta WHERE key = 'document_number_collisions'");
    const collisions = JSON.parse(String(stored ?? '[]')) as Array<{ series: string; healed: string }>;
    expect(collisions.map((c) => c.series)).toContain('case');

    const numbers = engine
      .all<{ n: string }>('SELECT case_number AS n FROM cases ORDER BY case_number')
      .map((r) => r.n);
    expect(numbers).toEqual(['DS-0001', 'DS-0002']);

    const counter = Number(engine.scalar('SELECT next_value FROM doc_sequences WHERE seq_key = ?', [SEQ_KEYS.case]));
    expect(counter).toBeGreaterThanOrEqual(3);
  });
});
