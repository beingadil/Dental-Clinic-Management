import { describe, it, expect, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { syncCollectionsToDb, getLastSyncError, type SyncCollections } from '../../src/db/syncCore';
import { nextNumber, SEQ_KEYS } from '../../src/db/sequences';

/**
 * DATA-13 - real document numbering bypassed `doc_sequences` and a duplicate
 * was silently renamed in the database (`PAY-0001` -> `PAY-0001-D2`), creating
 * a second identity for a document: the UI, receipts and audit log kept the
 * original number while the stored row carried the synthetic suffix.
 *
 * The healer must allocate a REAL number from the document series (and keep
 * `doc_sequences` aligned), and the assignment must be stable: syncing the
 * same mirror again may not hand the same row yet another number.
 */

const paymentRow = (id: string, number: string, amount: number) => ({
  id,
  payment_number: number,
  receipt_number: 'REC-2026-0001',
  amount,
  payment_method: 'cash',
  payment_date: '2026-09-28',
  recorded_by: 'Tester',
  created_at: '2026-09-28T09:00',
});

const invoiceRow = (id: string, number: string, payments: ReturnType<typeof paymentRow>[]) => ({
  id,
  invoice_number: number,
  lab_id: 'lab-1',
  lab_name: 'Test Clinic',
  amount: 1000,
  discount: 0,
  final_amount: 1000,
  amount_paid: payments.reduce((sum, p) => sum + p.amount, 0),
  payment_status: 'partial',
  status_v2: 'partially_paid',
  created_at: '2026-09-28T09:00',
  payments,
});

const caseRow = (id: string, number: string) => ({
  id,
  case_number: number,
  lab_id: 'lab-1',
  lab_name: 'Test Clinic',
  doctor_name: 'Dr. T',
  selected_teeth: [],
  delivery_date: '2026-10-01',
  status: 'received',
  created_at: '2026-09-28T09:00',
  updated_at: '2026-09-28T09:00',
  history: [],
});

function makeCollections(): SyncCollections {
  return {
    users: [],
    labs: [{ id: 'lab-1', name: 'Test Clinic', created_at: '2026-09-28T09:00' }],
    caseTypes: [],
    cases: [caseRow('case-1', 'DS-0001'), caseRow('case-2', 'DS-0001')],
    invoices: [
      // Two slices of ONE split receipt - the pre-fix duplicate shape.
      invoiceRow('inv-1', 'INV-0001', [paymentRow('pay-1', 'PAY-0001', 300), paymentRow('pay-2', 'PAY-0001', 200)]),
      invoiceRow('inv-2', 'INV-0001', []),
    ],
    advancePayments: [
      { id: 'adv-1', payment_number: 'ADV-0001', lab_id: 'lab-1', lab_name: 'Test Clinic', amount: 500, allocated_amount: 0, remaining_amount: 500, payment_method: 'cash', payment_date: '2026-09-28', recorded_by: 'Tester', status: 'available', attachments: [] },
      { id: 'adv-2', payment_number: 'ADV-0001', lab_id: 'lab-1', lab_name: 'Test Clinic', amount: 700, allocated_amount: 0, remaining_amount: 700, payment_method: 'bank', payment_date: '2026-09-28', recorded_by: 'Tester', status: 'available', attachments: [] },
    ],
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
    caseNotes: {},
    caseAttachments: {},
    qcInspections: [],
    doctorPreferences: [],
  } as unknown as SyncCollections;
}

function syncNow(): void {
  vi.useFakeTimers();
  try {
    syncCollectionsToDb(makeCollections());
    vi.runAllTimers();
  } finally {
    vi.useRealTimers();
  }
}

const numbers = (eng: SqliteEngine, table: string, column: string): string[] =>
  eng
    .all<{ n: string }>(`SELECT ${column} AS n FROM ${table} ORDER BY ${column}`)
    .map((r) => r.n);

describe('DATA-13 document numbers come from the series, not a synthetic suffix', () => {
  it('heals duplicates with real series numbers and keeps them stable across syncs', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    eng.migrate();
    setDatabase(eng);

    syncNow();
    expect(getLastSyncError()).toBeNull();

    const snapshot = {
      cases: numbers(eng, 'cases', 'case_number'),
      invoices: numbers(eng, 'invoices', 'invoice_number'),
      payments: numbers(eng, 'payments', 'payment_number'),
      advances: numbers(eng, 'advance_payments', 'payment_number'),
    };
    // First occurrence keeps its number; the duplicate gets the next REAL
    // number of the series - never a -D2 suffix.
    expect(snapshot.cases).toEqual(['DS-0001', 'DS-0002']);
    expect(snapshot.invoices).toEqual(['INV-0001', 'INV-0002']);
    expect(snapshot.payments).toEqual(['PAY-0001', 'PAY-0002']);
    expect(snapshot.advances).toEqual(['ADV-0001', 'ADV-0002']);
    for (const list of Object.values(snapshot)) {
      expect(list.some((n) => /-D\d+$/.test(n))).toBe(false);
    }

    // The counter was advanced past every document it protects.
    const counter = (key: string) =>
      Number(eng.scalar('SELECT next_value FROM doc_sequences WHERE seq_key = ?', [key]));
    expect(counter(SEQ_KEYS.case)).toBeGreaterThanOrEqual(3);
    expect(counter(SEQ_KEYS.invoice)).toBeGreaterThanOrEqual(3);
    expect(counter(SEQ_KEYS.payment)).toBeGreaterThanOrEqual(3);
    expect(counter(SEQ_KEYS.advance)).toBeGreaterThanOrEqual(3);

    // The collision was surfaced, not silently swallowed.
    const stored = eng.scalar("SELECT value FROM app_meta WHERE key = 'document_number_collisions'");
    const collisions = JSON.parse(String(stored ?? '[]')) as Array<{ series: string; original: string; healed: string }>;
    expect(collisions.length).toBeGreaterThanOrEqual(4);
    expect(collisions.map((c) => c.series)).toEqual(
      expect.arrayContaining(['case', 'invoice', 'payment', 'advance']),
    );

    // ...and the next allocation can never reissue a live number.
    const next = eng.transaction((tx) => nextNumber(tx, SEQ_KEYS.payment, 'PAY'));
    expect(snapshot.payments).not.toContain(next);

    // Stable: the same mirror synced again assigns the same numbers. A healer
    // that consumed the counter reserve would drift on every autosave.
    syncNow();
    syncNow();
    expect(getLastSyncError()).toBeNull();
    expect(numbers(eng, 'cases', 'case_number')).toEqual(snapshot.cases);
    expect(numbers(eng, 'invoices', 'invoice_number')).toEqual(snapshot.invoices);
    expect(numbers(eng, 'payments', 'payment_number')).toEqual(snapshot.payments);
    expect(numbers(eng, 'advance_payments', 'payment_number')).toEqual(snapshot.advances);
  });
});
