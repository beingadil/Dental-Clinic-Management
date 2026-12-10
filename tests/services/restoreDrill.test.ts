import { describe, it, expect, beforeAll, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { seedDatabase } from '../../src/db/seeds';
import { runRestoreDrill } from '../../src/services/restoreDrill';
import { createBackup, parseBackupFile, validateBackup } from '../../src/services/backupService';
import { generateDek, wrapDekForUser } from '../../src/db/atRest';
import { AUTH_INDEX_WEB_KEY } from '../../src/db/authIndexStore';

/* The drill packs a real backup, and a backup is sealed with the session key
   and carries the signed-in user's wrapped key. Unlock a throwaway pair. */
const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => atRestKey.dek }));

function memoryShim() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  };
}

/**
 * Integration: the restore drill must prove the restore pipeline end-to-end
 * on healthy data (PASS), and report failure instead of throwing when the
 * package is corrupt. The live engine must survive the drill untouched.
 */
describe('restore drill', () => {
  let engine: SqliteEngine;

  beforeAll(async () => {
    const init = initSqlJs as unknown as (cfg?: any) => Promise<any>;
    const SQL = await init();
    engine = await SqliteEngine.create(SQL);
    engine.migrate();
    setDatabase(engine);
    await seedDatabase();

    atRestKey.dek = await generateDek();
    (globalThis as any).localStorage = memoryShim();
    localStorage.setItem(AUTH_INDEX_WEB_KEY, JSON.stringify({
      version: 1,
      entries: [await wrapDekForUser(atRestKey.dek, 'u1', 'admin', 'pw')],
    }));
  });

  it('verifies a fresh backup restores into a temp engine with matching row counts', async () => {
    const result = await runRestoreDrill();
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.checkedTables).toBeGreaterThanOrEqual(12);
    expect(result.checkedRows).toBeGreaterThan(0);
  }, 60_000);

  it('live engine stays usable after the drill (temp engine isolation)', async () => {
    const before = engine.rowCount('users');
    const result = await runRestoreDrill();
    expect(result.ok).toBe(true);
    expect(engine.rowCount('users')).toBe(before);
    expect(engine.scalar('SELECT MAX(version) FROM schema_migrations')).toBeGreaterThan(0);
  }, 60_000);

  it('fails closed when the package payload is corrupt', async () => {
    const pkg = await createBackup('corrupt test');
    const parsed = parseBackupFile(JSON.stringify(pkg));
    parsed.database_b64 = '####' + parsed.database_b64.slice(4);
    const verdict = await validateBackup(parsed);
    expect(verdict.ok).toBe(false);
    expect(verdict.errors.length).toBeGreaterThan(0);
  }, 60_000);
});
