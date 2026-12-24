import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { auditRepo } from '../../src/db/repos';
import {
  AUDIT_EVENT_CAP,
  AUDIT_MIRROR_CAP,
  syncCollectionsToDb,
  type SyncCollections,
} from '../../src/db/syncCore';

/**
 * O6 retention: the audit trail is append-only, but it cannot grow forever.
 * The sync keeps the newest AUDIT_EVENT_CAP rows; older mirrored rows are not
 * re-inserted afterwards, and an ordinary DELETE still aborts.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
});

afterEach(() => {
  vi.useRealTimers();
  setDatabase(null);
});

function collections(overrides: Partial<Record<keyof SyncCollections, any>> = {}): SyncCollections {
  return {
    labs: [], caseTypes: [], cases: [], invoices: [], advancePayments: [],
    accountAdjustments: [], journalEntries: [], reconciliationItems: [],
    notifications: [], savedVouchers: [], auditEvents: [], templates: [],
    labContacts: [], labAddresses: [], pricingOverrides: [], labReviews: [],
    doctorPreferences: [], caseNotes: {}, caseAttachments: {}, qcInspections: [],
    ...overrides,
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

const stamp = (i: number) => {
  const day = String(1 + Math.floor(i / 1440)).padStart(2, '0');
  const h = String(Math.floor((i % 1440) / 60)).padStart(2, '0');
  const m = String(i % 60).padStart(2, '0');
  return `2026-01-${day} ${h}:${m}`;
};

const event = (i: number) => ({
  id: `a-${String(i).padStart(6, '0')}`,
  timestamp: stamp(i),
  actor: 'Tester',
  action: 'case.updated',
  entity_type: 'case',
  entity_id: `case-${i}`,
  old_state: null,
  new_state: null,
});

describe('audit event retention', () => {
  it('keeps the newest capped rows and drops the oldest', () => {
    const auditEvents = Array.from({ length: AUDIT_EVENT_CAP + 25 }, (_, i) => event(i));
    flush(collections({ auditEvents }));

    expect(engine.rowCount('audit_events')).toBe(AUDIT_EVENT_CAP);
    expect(engine.get('SELECT id FROM audit_events WHERE id = ?', ['a-000000'])).toBeUndefined();
    expect(engine.get('SELECT id FROM audit_events WHERE id = ?', ['a-000024'])).toBeUndefined();
    expect(engine.get('SELECT id FROM audit_events WHERE id = ?', ['a-000025'])).toBeTruthy();
    expect(engine.get('SELECT id FROM audit_events WHERE id = ?', [event(AUDIT_EVENT_CAP + 24).id])).toBeTruthy();
  });

  it('does not re-insert pruned rows when the old mirror syncs again', () => {
    const auditEvents = Array.from({ length: AUDIT_EVENT_CAP + 25 }, (_, i) => event(i));
    flush(collections({ auditEvents }));
    // A new event changes the mirror; the old rows are still in the array.
    const next = [...auditEvents, event(AUDIT_EVENT_CAP + 25)];
    flush(collections({ auditEvents: next }));

    expect(engine.rowCount('audit_events')).toBe(AUDIT_EVENT_CAP);
    expect(engine.get('SELECT id FROM audit_events WHERE id = ?', ['a-000000'])).toBeUndefined();
    expect(engine.get('SELECT id FROM audit_events WHERE id = ?', [event(AUDIT_EVENT_CAP + 25).id])).toBeTruthy();
  });

  it('prunes events logged straight to the database and keeps the guard closed', () => {
    for (let i = 0; i < AUDIT_EVENT_CAP + 5; i += 1) {
      auditRepo.log({
        action: 'case.updated',
        entity_type: 'case',
        entity_id: `case-${i}`,
        timestamp: stamp(i),
      });
    }
    expect(engine.rowCount('audit_events')).toBe(AUDIT_EVENT_CAP + 5);

    flush(collections({ notifications: [] }));

    expect(engine.rowCount('audit_events')).toBe(AUDIT_EVENT_CAP);
    // No pass marker is left behind, and the ordinary DELETE still aborts.
    expect(engine.get("SELECT value FROM app_meta WHERE key = 'audit_retention_pass'")).toBeUndefined();
    expect(() => engine.run('DELETE FROM audit_events')).toThrow(/append-only/);
  });

  it('recent() returns the newest rows first and honours the limit', () => {
    for (let i = 0; i < 5; i += 1) {
      auditRepo.log({ action: 'case.updated', entity_type: 'case', entity_id: `case-${i}`, timestamp: stamp(i) });
    }
    const rows = auditRepo.recent(3);
    expect(rows).toHaveLength(3);
    expect(rows[0].entity_id).toBe('case-4');
    expect(rows[2].entity_id).toBe('case-2');
  });

  it('syncs a capped mirror without failing or rewriting older history', () => {
    for (let i = 0; i < 700; i += 1) {
      auditRepo.log({ action: 'case.updated', entity_type: 'case', entity_id: `case-${i}`, timestamp: stamp(i) });
    }
    // React holds only the newest AUDIT_MIRROR_CAP rows; SQLite holds all 700.
    const mirror = auditRepo.recent(AUDIT_MIRROR_CAP);
    expect(mirror).toHaveLength(AUDIT_MIRROR_CAP);
    expect(mirror[0].entity_id).toBe('case-699');

    const newest = { ...event(999), id: 'a-newest', timestamp: stamp(2000), entity_id: 'case-new' };
    expect(() => flush(collections({ auditEvents: [newest, ...mirror] }))).not.toThrow();

    expect(engine.rowCount('audit_events')).toBe(701);
    expect(engine.get('SELECT id FROM audit_events WHERE id = ?', ['a-newest'])).toBeTruthy();
    // A row outside the mirror is still there and was not rewritten.
    expect(engine.get("SELECT entity_id FROM audit_events WHERE entity_id = 'case-0'")).toBeTruthy();
  });

  it('voidedInvoiceRefs() returns every retired invoice number, in any mirror size', () => {
    auditRepo.log({ action: 'INVOICE_VOIDED', entity_type: 'invoice', entity_id: 'i1', entity_ref: 'INV-0003' });
    auditRepo.log({ action: 'case.updated', entity_type: 'case', entity_id: 'c1', entity_ref: 'INV-0099' });
    auditRepo.log({ action: 'INVOICE_VOIDED', entity_type: 'invoice', entity_id: 'i2', entity_ref: 'INV-0005' });

    expect(auditRepo.voidedInvoiceRefs().sort()).toEqual(['INV-0003', 'INV-0005']);
  });
});
