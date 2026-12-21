import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  nextNumber,
  peekNumber,
  ensureCounterAtLeast,
  ensureSequenceTable,
  SEQ_KEYS,
} from '../../src/db/sequences';
import { labsRepo, casesRepo } from '../../src/db/repos';

/**
 * SCH-09 - `doc_sequences` is a document-number counter that disagreed with
 * the documents it exists to protect: the bootstrap row was inserted with
 * value 2, so the FIRST allocation for a new key was PREFIX-0002 while the UI
 * preview said PREFIX-0001.
 *
 * The counter must never hand out a number a document already carries, and
 * the preview must agree with the allocation.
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

const caseSeed = (caseNumber: string) =>
  casesRepo.insert({
    case_number: caseNumber,
    lab_id: 'lab-seq',
    lab_name: 'Sequence Lab',
    doctor_name: 'Dr Sequence',
    delivery_date: '2026-10-01',
  });

describe('SCH-09 doc_sequences', () => {
  it('starts a fresh key at 0001 and the preview agrees with the allocation', () => {
    expect(peekNumber(SEQ_KEYS.journal, 'JE')).toBe('JE-0001');
    expect(nextNumber(engine, SEQ_KEYS.journal, 'JE')).toBe('JE-0001');
    expect(nextNumber(engine, SEQ_KEYS.journal, 'JE')).toBe('JE-0002');
    expect(peekNumber(SEQ_KEYS.journal, 'JE')).toBe('JE-0003');
  });

  it('never re-issues a number an existing document already carries', () => {
    // A restore/import that forgot the counter row must not restart at 0001.
    caseSeed('DS-0001');
    caseSeed('DS-0007');
    caseSeed('DS-0003');

    expect(nextNumber(engine, SEQ_KEYS.case, 'DS')).toBe('DS-0008');
  });

  it('keeps a counter that is ahead of the documents (never regresses)', () => {
    caseSeed('DS-0002');
    ensureCounterAtLeast(engine, SEQ_KEYS.case, 5000);

    expect(nextNumber(engine, SEQ_KEYS.case, 'DS')).toBe('DS-5000');
  });
});
