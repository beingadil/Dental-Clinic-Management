import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { usersRepo } from '../../src/db/repos';
import { runLegacyMigration } from '../../src/db/legacyMigrator';

/**
 * SCH-15 - the demo-account purge in migration 008 deletes every user whose
 * email ends in `@dentalsolutions.pk`, with a comment claiming real accounts
 * can never match. The legacy migrator fabricated exactly that address for any
 * old user without an email, so a real staff account imported from the
 * pre-SQLite era was indistinguishable from a shipped demo account.
 *
 * The purge itself has already run on shipped databases and migrations are
 * append-only, so the fix is at the source: the importer must never mint an
 * address that the demo purge matches.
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

/** The exact predicate migration 008 used to purge demo accounts. */
const DEMO_PURGE = (email: string): boolean => /@dentalsolutions\.pk$/i.test(email);

async function freshBoot(): Promise<SqliteEngine> {
  for (const k of [...shim._store.keys()]) shim.removeItem(k);
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate();
  setDatabase(eng);
  return eng;
}

describe('SCH-15 the demo purge cannot match a real imported user', () => {
  beforeEach(async () => {
    await freshBoot();
  });

  it('a legacy user without an email is imported with an address the purge ignores', async () => {
    shim._store.set(
      'dsw_users',
      JSON.stringify([{ id: 'u1', username: 'dr_ali', name: 'Dr Ali', role: 'Technician', password: 'pw' }]),
    );

    await runLegacyMigration();

    const imported = usersRepo.byUsername('dr_ali');
    expect(imported).toBeDefined();
    expect(imported!.email).toBe('dr_ali@localhost');
    expect(DEMO_PURGE(imported!.email)).toBe(false);
  });

  it('every address the importer mints is outside the demo purge', async () => {
    shim._store.set(
      'dsw_users',
      JSON.stringify([
        { id: 'u1', username: 'tech_a', name: 'Tech A', role: 'Technician', password: 'pw' },
        { id: 'u2', username: 'tech_b', name: 'Tech B', role: 'Technician', password: 'pw' },
        { id: 'u3', username: 'real_email', name: 'Real', role: 'Technician', email: 'real@clinic.example', password: 'pw' },
      ]),
    );

    await runLegacyMigration();

    for (const u of usersRepo.all()) {
      expect(DEMO_PURGE(u.email), `${u.username} <${u.email}>`).toBe(false);
    }
    // A real address the user actually had is preserved, not rewritten.
    expect(usersRepo.byUsername('real_email')!.email).toBe('real@clinic.example');
  });
});
