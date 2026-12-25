import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { realignSequences, SEQ_KEYS } from '../../src/db/sequences';
import { maxDocumentSeq } from '../../src/services/ledgerDomain';

describe('L2 document-number SQL floor and indexes', () => {
  let SQL: any;
  let engine: SqliteEngine;

  beforeAll(async () => {
    SQL = await initSqlJs();
    engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
  });

  afterAll(() => {
    engine.close();
  });

  it('matches maxDocumentSeq for legacy, year and sliced formats', () => {
    const numbers = [
      'DS-0001',
      'DS-0012-1',
      'DS-2026-0009',
      'DS-2026-0009-2',
      'DS-0099-D2',
      'PAY-2026-0009-D2',
      'NOT-A-NUMBER',
    ];
    engine.run(
      `INSERT INTO labs (id, name, created_at) VALUES ('l1', 'L1', '2026-01-01')`,
    );
    for (let i = 0; i < numbers.length; i++) {
      engine.run(
        `INSERT INTO cases (id, case_number, patient_name, lab_id, lab_name, doctor_name, delivery_date, created_at, updated_at)
         VALUES (?, ?, 'P', 'l1', 'L1', 'Dr', '2026-01-01', '2026-01-01', '2026-01-01')`,
        [`case-${i}`, numbers[i]],
      );
    }
    const expected = maxDocumentSeq(numbers, 'DS') + 1;
    engine.transaction((tx) => realignSequences(tx));
    const row = engine.get<{ next_value: number }>(
      'SELECT next_value FROM doc_sequences WHERE seq_key = ?',
      [SEQ_KEYS.case],
    );
    expect(Number(row?.next_value)).toBe(expected);
    expect(expected).toBe(100);
  });

  it('uses the document-number index for the range scan', () => {
    const plan = engine.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT MAX(CASE WHEN case_number GLOB 'DS-[0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9]*'
                       THEN CAST(SUBSTR(case_number, 10) AS INTEGER)
                       ELSE CAST(SUBSTR(case_number, 4) AS INTEGER) END)
       FROM cases WHERE case_number >= 'DS-' AND case_number < 'DS.'`,
    );
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/idx_cases_number|USING COVERING INDEX|USING INDEX/);

    const invPlan = engine.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT MAX(invoice_number) FROM invoices
        WHERE invoice_number >= 'INV-' AND invoice_number < 'INV.'`,
    );
    expect(invPlan.map((p) => p.detail).join(' ')).toMatch(/idx_invoices_number/);
  });
});
