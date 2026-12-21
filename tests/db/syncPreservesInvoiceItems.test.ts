import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { syncCollectionsToDb, getLastSyncError, type SyncCollections } from '../../src/db/syncCore';
import { invoicesRepo, labsRepo } from '../../src/db/repos';

/**
 * DATA-05 - the collection sync deleted every `invoice_items` row and never
 * wrote one back.
 *
 * Itemized invoice lines are owned by `invoicesRepo`, not by the React mirror,
 * so the whole-table rebuild destroyed them within one debounce window and the
 * next autosave persisted the loss (only visible in an exported dump or
 * backup). The table must survive a sync round-trip, and an invoice deleted
 * from state must take its items with it instead of leaving FK orphans.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  labsRepo.insert({ id: 'lab-1', name: 'Test Clinic', created_at: '2026-10-01' });
});

afterEach(() => {
  vi.useRealTimers();
  setDatabase(null);
});

const lab = () => ({ id: 'lab-1', name: 'Test Clinic', created_at: '2026-10-01' });

function collections(invoices: any[]): SyncCollections {
  return {
    labs: [lab()],
    caseTypes: [],
    cases: [],
    invoices,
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
  } as SyncCollections;
}

function flush(data: SyncCollections): void {
  vi.useFakeTimers();
  try {
    syncCollectionsToDb(data);
    vi.advanceTimersByTime(150);
  } finally {
    vi.useRealTimers();
  }
}

function seedInvoice(): void {
  invoicesRepo.insert({
    id: 'inv-1',
    invoice_number: 'INV-0001',
    lab_id: 'lab-1',
    lab_name: 'Test Clinic',
    amount: 3000,
    discount: 0,
    final_amount: 3000,
    amount_paid: 0,
    payment_status: 'unpaid',
    items: [
      { id: 'ii-1', description: 'Zirconia crown', teeth_numbers: [16], quantity: 1, unit_price: 2000, total_price: 2000 },
      { id: 'ii-2', description: 'Night guard', quantity: 1, unit_price: 1000, total_price: 1000 },
    ],
  });
}

describe('DATA-05 invoice items survive the collection sync', () => {
  it('keeps every itemized line across repeated syncs', () => {
    seedInvoice();
    expect(engine.all('SELECT id FROM invoice_items')).toHaveLength(2);

    const synced = invoicesRepo.byId('inv-1')!;
    flush(collections([synced]));
    flush(collections([synced]));

    expect(getLastSyncError()).toBeNull();
    const items = engine.all<{
      id: string;
      description: string;
      teeth_numbers: string | null;
      total_price: number;
    }>(
      'SELECT id, description, teeth_numbers, total_price FROM invoice_items WHERE invoice_id = ? ORDER BY id',
      ['inv-1'],
    );
    expect(items.map((i) => i.id)).toEqual(['ii-1', 'ii-2']);
    expect(items[0].description).toBe('Zirconia crown');
    expect(items[0].teeth_numbers).toBe('[16]');
    expect(items[1].total_price).toBe(1000);
  });

  it('drops the items of an invoice that no longer exists in state', () => {
    seedInvoice();
    flush(collections([])); // invoice deleted from the React mirror
    // Restoring them would be an FK violation against a missing parent.
    expect(engine.all('SELECT id FROM invoices')).toHaveLength(0);
    expect(engine.all('SELECT id FROM invoice_items')).toHaveLength(0);
  });
});
