/**
 * An invoice's procedure is a SNAPSHOT of its case, and a stale snapshot has to
 * follow the case — but a genuinely different billing must not be rewritten.
 *
 * The General Ledger renders the invoice's copy (the billing document is what
 * was billed), so a case corrected from Acrylic Denture to Zirconia kept a
 * ledger row naming Acrylic Denture — and flagged the row as a procedure
 * mismatch with the case beside it.
 *
 * The repair is NARROW on purpose. The only writer of an invoice at issuance
 * is `addCase`, which copies the case's name and product id. So:
 *
 *   - a name difference on an invoice whose `case_type_id` is absent or equal
 *     to the case's is a stale copy → corrected;
 *   - a name difference on an invoice that names a DIFFERENT product id is a
 *     deliberate bill for that product → left untouched, and the ledger warning
 *     stays meaningful;
 *   - a case with no procedure, or an invoice whose case is gone → untouched.
 *
 * The issuance journal repeats the product in its caption; the migration
 * re-derives every invoice-issued caption from its invoice, so the audit trail
 * cannot contradict the document. The invoice's money never moves.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { seedDatabase } from '../../src/db/seeds';
import { casesRepo, caseTypesRepo, invoicesRepo, labsRepo } from '../../src/db/repos';
import { MIGRATIONS, MIGRATION_035_INVOICE_PROCEDURE } from '../../src/db/migrations';

const LAB_ID = 'lab-procedure';
const PRODUCT = { id: '', name: '' };

let engine: SqliteEngine;

const makeCase = (
  id: string,
  caseNumber: string,
  procedure: string,
  productId: string | null,
) =>
  casesRepo.insert({
    id,
    case_number: caseNumber,
    lab_id: LAB_ID,
    lab_name: 'Procedure Clinic',
    case_type_id: productId,
    case_type_name: procedure,
    doctor_name: 'Dr Test',
    selected_teeth: [11],
    delivery_date: '2026-11-20',
    received_date: '2026-10-03',
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    status: 'received',
    created_at: '2026-10-03 10:00',
  } as never);

const makeInvoice = (
  id: string,
  invoiceNumber: string,
  caseId: string | null,
  procedure: string,
  productId: string | null = null,
) =>
  invoicesRepo.insert({
    id,
    invoice_number: invoiceNumber,
    case_id: caseId,
    case_number: caseId ? 'DS-9301' : null,
    lab_id: LAB_ID,
    lab_name: 'Procedure Clinic',
    case_type_id: productId,
    case_type_name: procedure,
    amount: 1000,
    discount: 0,
    final_amount: 1000,
    amount_paid: 400,
    payment_status: 'partial',
    issue_date: '2026-10-03',
    due_date: '2026-11-20',
    created_at: '2026-10-03',
  } as never);

const insertJournal = (id: string, invoiceId: string) =>
  engine.run(
    `INSERT INTO journal_entries
       (id, journal_number, date, event_type, reference_type, reference_id, reference_number,
        lab_id, lab_name, description, created_at, created_by)
     VALUES (?, ?, '2026-10-03', 'invoice_issued', 'invoice', ?, 'INV', ?, 'Procedure Clinic', ?, '2026-10-03 10:00', 'Tester')`,
    [id, `JRN-${id}`, invoiceId, LAB_ID, `Billing invoice INV for Acrylic Denture (DS-9301)`],
  );

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  // Build exactly the pre-035 world: stop before the procedure snapshot.
  engine.migrate(MIGRATIONS.slice(0, 34));
  setDatabase(engine);
  await seedDatabase();

  labsRepo.insert({ id: LAB_ID, name: 'Procedure Clinic' });
  const product = caseTypesRepo.all()[0] as { id: string; name: string };
  PRODUCT.id = product.id;
  PRODUCT.name = product.name;
});

const runMigration = () => {
  for (const statement of MIGRATION_035_INVOICE_PROCEDURE.statements) engine.run(statement);
};

const invoiceRow = (id: string) =>
  invoicesRepo.byId(id) as {
    case_type_name: string | null;
    case_type_id: string | null;
    amount: number;
    discount: number;
    final_amount: number;
    amount_paid: number;
    payment_status: string;
  };

const journalDescription = (invoiceId: string) =>
  (engine.get<{ description: string }>(
    `SELECT description FROM journal_entries WHERE event_type = 'invoice_issued' AND reference_id = ?`,
    [invoiceId],
  ) || { description: '' }).description;

describe('migration 035 — repair only real snapshot drift', () => {
  it('corrects a stale copy that carries no product identity, and its journal caption', () => {
    makeCase('case-zirconia', 'DS-9301', 'Zirconia', PRODUCT.id);
    makeInvoice('inv-drift', 'INV-9301', 'case-zirconia', 'Acrylic Denture');
    insertJournal('jrn-drift', 'inv-drift');

    runMigration();

    const inv = invoiceRow('inv-drift');
    expect(inv.case_type_name).toBe('Zirconia');
    expect(inv.case_type_id).toBe(PRODUCT.id);
    // The caption describes the document, so it follows the corrected product.
    expect(journalDescription('inv-drift')).toBe(
      'Billing invoice INV-9301 for Zirconia (DS-9301)',
    );
    // The money on the invoice is untouched: only the product label moves.
    expect(inv.amount).toBe(1000);
    expect(inv.discount).toBe(0);
    expect(inv.final_amount).toBe(1000);
    expect(inv.amount_paid).toBe(400);
    expect(inv.payment_status).toBe('partial');
  });

  it('corrects a renamed product when the invoice names the same identity', () => {
    makeCase('case-renamed', 'DS-9302', 'Zirconia Crown', PRODUCT.id);
    makeInvoice('inv-renamed', 'INV-9302', 'case-renamed', 'Zirconia', PRODUCT.id);

    runMigration();

    expect(invoiceRow('inv-renamed').case_type_name).toBe('Zirconia Crown');
  });

  it('never overwrites an invoice genuinely billed for a different procedure', () => {
    // The invoice names another product identity: it was not copied from this
    // case, it was billed for that product. The ledger warning must survive.
    makeCase('case-genuine', 'DS-9303', 'Zirconia', PRODUCT.id);
    makeInvoice('inv-genuine', 'INV-9303', 'case-genuine', 'Acrylic Denture', 'ct-acrylic-denture');
    insertJournal('jrn-genuine', 'inv-genuine');

    runMigration();

    expect(invoiceRow('inv-genuine').case_type_name).toBe('Acrylic Denture');
    expect(invoiceRow('inv-genuine').case_type_id).toBe('ct-acrylic-denture');
    expect(journalDescription('inv-genuine')).toContain('Acrylic Denture');
  });

  it('leaves an invoice exactly where its case names no procedure', () => {
    makeCase('case-empty', 'DS-9304', '', null);
    makeInvoice('inv-empty', 'INV-9304', 'case-empty', 'Acrylic Denture');

    runMigration();

    // A migration must never invent a product.
    expect(invoiceRow('inv-empty').case_type_name).toBe('Acrylic Denture');
  });

  it('skips an invoice whose case no longer exists', () => {
    makeInvoice('inv-nocase', 'INV-9305', null, 'Acrylic Denture');

    runMigration();

    expect(invoiceRow('inv-nocase').case_type_name).toBe('Acrylic Denture');
  });

  it('is idempotent: a second run changes nothing further', () => {
    makeCase('case-once', 'DS-9306', 'Zirconia', PRODUCT.id);
    makeInvoice('inv-once', 'INV-9306', 'case-once', 'Acrylic Denture');

    runMigration();
    const first = invoiceRow('inv-once');
    const firstCaption = journalDescription('inv-once');
    runMigration();

    expect(invoiceRow('inv-once')).toEqual(first);
    expect(journalDescription('inv-once')).toBe(firstCaption);
  });
});
