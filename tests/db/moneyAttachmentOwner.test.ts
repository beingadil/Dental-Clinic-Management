import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  labsRepo,
  invoicesRepo,
  paymentsRepo,
  advancePaymentsRepo,
  adjustmentsRepo,
} from '../../src/db/repos';

/**
 * SCH-12 - `payment_attachments` is polymorphic since migration 016:
 * `payment_id` holds a payment, advance OR adjustment id, discriminated by
 * `owner_type`. Every repo access filtered on `payment_id` alone, so when two
 * owners share an id (legacy numeric ids make that possible) a payment drawer
 * showed an advance's receipt, and saving the payment DELETED the advance's
 * attachment row.
 *
 * One id, three owners; each owner must only ever see and delete its own proof.
 */

const SHARED = 'shared-1';

const attachment = (id: string) => ({
  id,
  file_name: `${id}.pdf`,
  file_type: 'application/pdf',
  file_size: '1024',
  file_url: `data:application/pdf;base64,${id}`,
  uploaded_at: '2026-01-01T00:00:00.000Z',
});

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);

  labsRepo.insert({ id: 'lab-att', name: 'Attachment Lab' });
  invoicesRepo.insert({
    id: 'inv-att',
    invoice_number: 'INV-0001',
    lab_id: 'lab-att',
    lab_name: 'Attachment Lab',
    amount: 100,
    final_amount: 100,
    created_at: '2026-01-01',
  });
  paymentsRepo.insert({
    id: SHARED,
    payment_number: 'PAY-0001',
    invoice_id: 'inv-att',
    amount: 100,
    payment_method: 'cash',
    payment_date: '2026-01-01',
    recorded_by: 'Tester',
    attachments: [attachment('att-pay')],
  });
  advancePaymentsRepo.insert({
    id: SHARED,
    payment_number: 'ADV-0001',
    lab_id: 'lab-att',
    lab_name: 'Attachment Lab',
    amount: 100,
    payment_method: 'cash',
    payment_date: '2026-01-01',
    recorded_by: 'Tester',
    attachments: [attachment('att-adv')],
  });
  adjustmentsRepo.insert({
    id: SHARED,
    adjustment_number: 'CR-0001',
    lab_id: 'lab-att',
    lab_name: 'Attachment Lab',
    type: 'credit_note',
    amount: 100,
    reason: 'remake',
    date: '2026-01-01',
    recorded_by: 'Tester',
    attachments: [attachment('att-adj')],
  });
});

const ids = (rows: any[]) => rows.map((r) => r.id);

describe('SCH-12 money attachments are matched by (owner_type, id)', () => {
  it('each owner reads only its own attachment when ids collide', () => {
    expect(ids(paymentsRepo.byId(SHARED).attachments)).toEqual(['att-pay']);
    expect(ids(advancePaymentsRepo.byId(SHARED).attachments)).toEqual(['att-adv']);
    expect(ids(adjustmentsRepo.byId(SHARED).attachments)).toEqual(['att-adj']);
  });

  it('an invoice payment does not inherit an advance attachment with the same id', () => {
    expect(ids(invoicesRepo.byId('inv-att').payments[0].attachments)).toEqual(['att-pay']);
    expect(ids(invoicesRepo.all().find((i: any) => i.id === 'inv-att').payments[0].attachments)).toEqual([
      'att-pay',
    ]);
  });

  it('saving a payment deletes only payment attachments', () => {
    paymentsRepo.update(SHARED, { attachments: [attachment('att-pay-2')] });

    expect(ids(paymentsRepo.byId(SHARED).attachments)).toEqual(['att-pay-2']);
    expect(ids(advancePaymentsRepo.byId(SHARED).attachments)).toEqual(['att-adv']);
    expect(ids(adjustmentsRepo.byId(SHARED).attachments)).toEqual(['att-adj']);
  });

  it('saving an advance deletes only advance attachments', () => {
    advancePaymentsRepo.update(SHARED, { attachments: [attachment('att-adv-2')] });

    expect(ids(advancePaymentsRepo.byId(SHARED).attachments)).toEqual(['att-adv-2']);
    expect(ids(paymentsRepo.byId(SHARED).attachments)).toEqual(['att-pay']);
    expect(ids(adjustmentsRepo.byId(SHARED).attachments)).toEqual(['att-adj']);
  });
});
