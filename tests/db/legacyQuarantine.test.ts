import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { appMetaRepo } from '../../src/db/repos';
import { runLegacyMigration } from '../../src/db/legacyMigrator';

/**
 * DATA-15 - the legacy migrator silently dropped a record that was missing a
 * required identifier (`continue` before any report/preserve call) and then set
 * legacy_import_done = 'true'. The record was neither imported nor
 * quarantined nor reported, and the first run made sure it could never be
 * retried.
 *
 * Every record the importer refuses must end up in legacy_backup and in the
 * report, and an import that preserved records must not claim to be complete.
 */

function memoryLocalStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
    _store: store,
  };
}

const shim = memoryLocalStorage();
(globalThis as any).localStorage = shim;

let engine: SqliteEngine;

async function freshBoot(): Promise<SqliteEngine> {
  for (const k of [...shim._store.keys()]) shim.removeItem(k);
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate();
  setDatabase(eng);
  return eng;
}

const quarantinedIds = (table: string): string[] =>
  engine
    .all<{ record_id: string }>(`SELECT record_id FROM legacy_backup WHERE table_name = ?`, [table])
    .map((r) => r.record_id);

describe('DATA-15 legacy import never drops a record silently', () => {
  beforeEach(async () => {
    engine = await freshBoot();
  });

  it('quarantines and reports a case that has no case_number', async () => {
    shim._store.set(
      'dsw_sqlite_cases',
      JSON.stringify([{ id: 'case-no-number', lab_id: 'lab-1', delivery_date: '2026-09-01' }]),
    );

    const report = await runLegacyMigration();

    expect(report.tables['cases']?.skipped).toBe(1);
    expect((report.tables['cases']?.problems ?? []).join(' ')).toMatch(/case_number/);
    expect(quarantinedIds('cases')).toContain('case-no-number');
  });

  it('quarantines and reports an invoice that has no invoice_number', async () => {
    shim._store.set(
      'dsw_sqlite_invoices',
      JSON.stringify([{ id: 'inv-no-number', lab_id: 'lab-1', amount: 100 }]),
    );

    const report = await runLegacyMigration();

    expect(report.tables['invoices']?.skipped).toBe(1);
    expect((report.tables['invoices']?.problems ?? []).join(' ')).toMatch(/invoice_number/);
    expect(quarantinedIds('invoices')).toContain('inv-no-number');
  });

  it('quarantines and reports an embedded payment that has no id', async () => {
    shim._store.set(
      'dsw_sqlite_invoices',
      JSON.stringify([
        {
          id: 'inv-1',
          invoice_number: 'INV-0001',
          lab_id: 'lab-1',
          amount: 500,
          payments: [{ amount: 200, payment_method: 'cash', payment_date: '2026-09-01' }],
        },
      ]),
    );

    const report = await runLegacyMigration();

    expect(report.tables['payments']?.skipped).toBe(1);
    expect((report.tables['payments']?.problems ?? []).join(' ')).toMatch(/id/);
    expect(quarantinedIds('payments').length).toBe(1);
  });

  it('quarantines and reports a user that has no username', async () => {
    shim._store.set(
      'dsw_users',
      JSON.stringify([{ id: 'user-no-name', name: 'Nameless', role: 'Technician', password: 'pw' }]),
    );

    const report = await runLegacyMigration();

    expect(report.tables['users']?.skipped).toBe(1);
    expect((report.tables['users']?.problems ?? []).join(' ')).toMatch(/username/);
    expect(quarantinedIds('users')).toContain('user-no-name');
  });

  it('reports a duplicate document number instead of dropping it without a word', async () => {
    shim._store.set('dsw_sqlite_labs', JSON.stringify([{ id: 'lab-1', name: 'Legacy Clinic' }]));
    shim._store.set(
      'dsw_sqlite_cases',
      JSON.stringify([
        { id: 'case-1', case_number: 'DS-0001', lab_id: 'lab-1', lab_name: 'Legacy Clinic', doctor_name: 'Dr T', delivery_date: '2026-09-01' },
        { id: 'case-2', case_number: 'DS-0001', lab_id: 'lab-1', lab_name: 'Legacy Clinic', doctor_name: 'Dr T', delivery_date: '2026-09-02' },
      ]),
    );

    const report = await runLegacyMigration();

    expect(report.tables['cases']?.imported).toBe(1);
    expect(report.tables['cases']?.skipped).toBe(1);
    expect((report.tables['cases']?.problems ?? []).join(' ')).toMatch(/duplicate case_number/);
  });

  it('does not mark the import done while a record is quarantined for review', async () => {
    shim._store.set(
      'dsw_sqlite_cases',
      JSON.stringify([{ id: 'case-no-number', lab_id: 'lab-1', delivery_date: '2026-09-01' }]),
    );

    const report = await runLegacyMigration();

    expect(appMetaRepo.get('legacy_import_done')).not.toBe('true');
    expect(appMetaRepo.get('legacy_import_report')).toBeTruthy();
    expect(report.warnings.join(' ')).toMatch(/legacy_backup|review/i);
  });

  it('still marks a clean import done', async () => {
    shim._store.set('dsw_sqlite_labs', JSON.stringify([{ id: 'lab-1', name: 'Clean Clinic' }]));

    await runLegacyMigration();

    expect(appMetaRepo.get('legacy_import_done')).toBe('true');
  });
});
