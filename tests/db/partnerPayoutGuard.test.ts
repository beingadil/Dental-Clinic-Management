import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { personsRepo, commissionPayoutsRepo } from '../../src/db/repos';
import { MIGRATIONS } from '../../src/db/migrations';

/**
 * SCH-07 - `commission_payouts.person_id` was declared ON DELETE CASCADE, so
 * deleting a partner row (personsRepo.delete, or the bulk reconcile behind
 * Partners & Commission) erased the record that money had been handed over.
 * A payout stores its own snapshot precisely because it cannot be recomputed.
 *
 * The database itself must refuse the parent delete, not only the UI.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
});

const seedPartnerWithPayout = () => {
  personsRepo.insert({ id: 'per-1', name: 'Imran', commissionRate: 5, rateScope: 'person', createdAt: '2026-01-01' });
  commissionPayoutsRepo.insert({
    id: 'payout-1',
    personId: 'per-1',
    periodKey: '2026-10',
    periodStart: '2026-10-01',
    periodEnd: '2026-10-31',
    billed: 10000,
    collected: 8000,
    rate: 5,
    amount: 400,
    paidOn: '2026-11-05',
    recordedBy: 'Admin',
    createdAt: '2026-11-05',
  });
};

describe('SCH-07 a partner delete cannot erase recorded payouts', () => {
  it('personsRepo.delete refuses while a payout exists and leaves both rows intact', () => {
    seedPartnerWithPayout();

    expect(() => personsRepo.delete('per-1')).toThrow(/payout/i);

    expect(personsRepo.byId('per-1')).toBeDefined();
    expect(commissionPayoutsRepo.all().map((p) => p.id)).toEqual(['payout-1']);
  });

  it('a raw DELETE FROM persons is refused by the foreign key', () => {
    seedPartnerWithPayout();

    expect(() => engine.run('DELETE FROM persons WHERE id = ?', ['per-1'])).toThrow();

    expect(Number(engine.scalar('SELECT COUNT(*) FROM commission_payouts'))).toBe(1);
    expect(Number(engine.scalar('SELECT COUNT(*) FROM persons'))).toBe(1);
  });

  it('still deletes a partner who has no payouts', () => {
    personsRepo.insert({ id: 'per-2', name: 'No Payouts', commissionRate: 0, rateScope: 'person', createdAt: '2026-01-01' });

    expect(personsRepo.delete('per-2')).toBe(true);
    expect(personsRepo.byId('per-2')).toBeUndefined();
  });

  it('preserves existing payout rows when the foreign key is rebuilt', async () => {
    const SQL = await initSqlJs();
    const eng = await SqliteEngine.create(SQL, null);
    // A database at the last schema before migration 040.
    eng.migrate(MIGRATIONS.filter((m) => m.version <= 39));
    setDatabase(eng);
    seedPartnerWithPayout();
    expect(commissionPayoutsRepo.all().map((p) => p.id)).toEqual(['payout-1']);

    eng.migrate();

    expect(commissionPayoutsRepo.all().map((p) => p.id)).toEqual(['payout-1']);
    expect(commissionPayoutsRepo.byId('payout-1')?.amount).toBe(400);
    expect(() => eng.run('DELETE FROM persons WHERE id = ?', ['per-1'])).toThrow();
  });
});
