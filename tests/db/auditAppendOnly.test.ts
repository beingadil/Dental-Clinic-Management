import { describe, it, expect, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { auditRepo } from '../../src/db/repos';
import { syncCollectionsToDb, getLastSyncError, type SyncCollections } from '../../src/db/syncCore';

/**
 * DATA-12: `audit_events` is the record of who changed what on patient and
 * money data, yet nothing stopped a caller from rewriting an event or erasing
 * the trail - and the collection sync upserted mirrored rows over stored ones.
 * The database itself must refuse UPDATE/DELETE; only the factory reset has a
 * privileged purge.
 */
function makeCollections(auditEvents: any[] = []): SyncCollections {
  return {
    cases: [], labs: [], caseTypes: [], invoices: [], advancePayments: [],
    accountAdjustments: [], journalEntries: [], reconciliationItems: [],
    notifications: [], savedVouchers: [], auditEvents, templates: [],
    labContacts: [], labAddresses: [], pricingOverrides: [], labReviews: [],
    doctorPreferences: [], caseNotes: {}, caseAttachments: {}, qcInspections: [],
  } as unknown as SyncCollections;
}

function flushSync(collections: SyncCollections): void {
  vi.useFakeTimers();
  try {
    syncCollectionsToDb(collections);
    vi.advanceTimersByTime(200);
  } finally {
    vi.useRealTimers();
  }
}

async function freshEngine(): Promise<SqliteEngine> {
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate();
  setDatabase(eng);
  return eng;
}

describe('audit_events is append-only', () => {
  it('rejects UPDATE and DELETE at the database level', async () => {
    const eng = await freshEngine();
    const row = auditRepo.log({
      action: 'case.created',
      entity_type: 'case',
      entity_id: 'case-1',
      notes: 'original',
    });

    expect(() => eng.run("UPDATE audit_events SET notes = 'rewritten' WHERE id = ?", [row.id]))
      .toThrow(/append-only/);
    expect(() => eng.run('DELETE FROM audit_events WHERE id = ?', [row.id]))
      .toThrow(/append-only/);

    const [stored] = auditRepo.all();
    expect(stored.notes).toBe('original');
  });

  it('a diverged mirrored row cannot rewrite the stored event', async () => {
    const eng = await freshEngine();
    const direct = auditRepo.log({
      action: 'month_reopen',
      entity_type: 'month_close',
      entity_id: '2026-10',
      notes: 'source=db',
    });

    flushSync(makeCollections([{ ...direct, actor: 'Mallory', notes: 'source=voice' }]));

    expect(getLastSyncError()).toBeNull();
    const rows = auditRepo.all();
    expect(rows).toHaveLength(1);
    expect(rows[0].notes).toBe('source=db');
    expect(rows[0].actor).toBe(direct.actor);
    expect(eng.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events')!.n).toBe(1);
  });

  it('the factory-reset purge empties the table and re-arms the guard', async () => {
    const eng = await freshEngine();
    auditRepo.log({ action: 'case.created', entity_type: 'case', entity_id: 'case-1' });

    // Exactly what wipeAllData() calls.
    auditRepo.clear();

    expect(eng.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events')!.n).toBe(0);
    // Appending still works after the purge...
    auditRepo.log({ action: 'case.created', entity_type: 'case', entity_id: 'case-2' });
    // ...and the append-only guard is back.
    expect(() => eng.run('DELETE FROM audit_events')).toThrow(/append-only/);
  });
});
