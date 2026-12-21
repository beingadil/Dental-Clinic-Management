import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  nextNumber,
  ensureSequenceTable,
  realignSequences,
  SEQ_KEYS,
} from '../../src/db/sequences';
import { labsRepo, casesRepo, adjustmentsRepo } from '../../src/db/repos';

/**
 * SCH-09 (second half) - after a legacy import only case/invoice/payment
 * counters were re-aligned, even though advances, adjustments, journals and
 * templates are imported too. A counter that lags behind its documents hands
 * out numbers that already exist.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  ensureSequenceTable(engine);
  labsRepo.insert({ id: 'lab-seq', name: 'Sequence Lab' });
});

describe('SCH-09 sequence re-alignment', () => {
  it('realigns every key - not only case/invoice/payment - from the documents', () => {
    casesRepo.insert({
      case_number: 'DS-0011',
      lab_id: 'lab-seq',
      lab_name: 'Sequence Lab',
      doctor_name: 'Dr Sequence',
      delivery_date: '2026-10-01',
    });
    adjustmentsRepo.insert({
      id: 'adj-seq',
      adjustment_number: 'CR-2026-0004',
      lab_id: 'lab-seq',
      lab_name: 'Sequence Lab',
      type: 'credit_note',
      amount: 100,
      reason: 'remake',
      date: '2026-01-01',
      recorded_by: 'Tester',
    });

    realignSequences(engine);

    expect(nextNumber(engine, SEQ_KEYS.case, 'DS')).toBe('DS-0012');
    expect(nextNumber(engine, SEQ_KEYS.adjustmentCreditNote, 'CR')).toBe('CR-0005');
  });
});
