import { describe, it, expect, beforeEach } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { MIGRATIONS } from '../../src/db/migrations';
import { setDatabase } from '../../src/db/core';
import { seedDatabase } from '../../src/db/seeds';
import { runLegacyMigration } from '../../src/db/legacyMigrator';
import { usersRepo } from '../../src/db/repos';
import { can } from '../../src/services/permissions';
import type { UserProfile } from '../../src/types';

/**
 * SCH-03 - a legacy account must never gain more than its old role needed.
 *
 * Two independent upgrade paths used to promote EVERY account to Super Admin:
 * migration 026 (a pre-v26 SQLite database) and the localStorage importer.
 * Super Admin owns the destructive set (void, refund, wipe, user management),
 * so a promoted technician could void invoices or wipe the database. These
 * tests pin least privilege on both paths and prove a migrated technician
 * cannot reach a destructive action.
 */

interface OldUser {
  id: string;
  username: string;
  role: string;
  isSuperAdmin?: number;
}

/** A v25 database: the old four-role schema, before migration 026 exists. */
async function engineAt25(): Promise<SqliteEngine> {
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate(MIGRATIONS.filter((m) => m.version <= 25));
  return eng;
}

function seedV25User(eng: SqliteEngine, u: OldUser): void {
  eng.run(
    `INSERT INTO users (id, username, email, name, role, password_hash, password_salt, is_super_admin, created_at)
     VALUES (?, ?, ?, ?, ?, 'h', 's', ?, '2026-10-01')`,
    [u.id, u.username, `${u.username}@localhost`, u.username, u.role, u.isSuperAdmin ?? 0],
  );
}

function profileFromRow(row: Record<string, any>): UserProfile {
  return {
    id: String(row.id),
    username: String(row.username),
    email: String(row.email),
    name: String(row.name),
    role: String(row.role),
    isSuperAdmin: !!row.is_super_admin,
  };
}

describe('migration 026 - legacy roles map to least privilege', () => {
  it('keeps only a legacy Super Admin a Super Admin', async () => {
    const eng = await engineAt25();
    seedV25User(eng, { id: 'a1', username: 'adil', role: 'Super Admin' });
    seedV25User(eng, { id: 'a2', username: 'mateen', role: 'Billing Manager' });
    seedV25User(eng, { id: 'a3', username: 'hamza', role: 'Technician' });
    seedV25User(eng, { id: 'a4', username: 'sana', role: 'Lab Admin' });
    // A role outside the four the v25 CHECK knows: old databases can carry
    // rows written before the constraint existed, and the importer accepted
    // any string.
    eng.run('PRAGMA ignore_check_constraints = ON');
    seedV25User(eng, { id: 'a5', username: 'viewer', role: 'Viewer' });
    eng.run('PRAGMA ignore_check_constraints = OFF');

    eng.migrate([MIGRATIONS.find((m) => m.version === 26)!]);

    const roles = Object.fromEntries(
      eng
        .all<{ id: string; role: string }>('SELECT id, role FROM users ORDER BY id')
        .map((r) => [r.id, r.role]),
    );
    expect(roles).toEqual({
      a1: 'Super Admin',
      a2: 'Clinic Entry Manager',
      a3: 'Clinic Entry Manager',
      a4: 'Clinic Entry Manager',
      a5: 'Audit Checker',
    });
  });

  it('a migrated technician cannot reach a destructive action, even with the legacy super flag', async () => {
    const eng = await engineAt25();
    seedV25User(eng, { id: 'a1', username: 'adil', role: 'Super Admin' });
    // The old flag granted everything through the permissions helper; a
    // demoted role must not keep it or the demotion is cosmetic.
    seedV25User(eng, { id: 'a3', username: 'hamza', role: 'Technician', isSuperAdmin: 1 });
    eng.run('PRAGMA ignore_check_constraints = ON');
    seedV25User(eng, { id: 'a5', username: 'viewer', role: 'Viewer' });
    eng.run('PRAGMA ignore_check_constraints = OFF');

    eng.migrate([MIGRATIONS.find((m) => m.version === 26)!]);

    const tech = profileFromRow(eng.get<Record<string, any>>(`SELECT * FROM users WHERE id = 'a3'`)!);
    expect(tech.role).toBe('Clinic Entry Manager');
    expect(tech.isSuperAdmin).toBe(false);
    for (const destructive of ['data:wipe', 'users:manage', 'invoice:void', 'backup:restore']) {
      expect(can(tech, destructive), destructive).toBe(false);
    }
    // Least privilege must not mean unusable: entry staff keep their jobs.
    expect(can(tech, 'case:create')).toBe(true);
    expect(can(tech, 'payment:record')).toBe(true);

    const viewer = profileFromRow(eng.get<Record<string, any>>(`SELECT * FROM users WHERE id = 'a5'`)!);
    expect(viewer.role).toBe('Audit Checker');
    expect(can(viewer, 'cases:view')).toBe(true);
    expect(can(viewer, 'case:create')).toBe(false);

    const admin = profileFromRow(eng.get<Record<string, any>>(`SELECT * FROM users WHERE id = 'a1'`)!);
    expect(can(admin, 'data:wipe')).toBe(true);
  });
});

// ---------------------------------------------------------------- importer path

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

async function freshBoot(): Promise<SqliteEngine> {
  for (const k of [...shim._store.keys()]) shim.removeItem(k);
  const SQL = await initSqlJs();
  const eng = await SqliteEngine.create(SQL, null);
  eng.migrate();
  setDatabase(eng);
  await seedDatabase();
  return eng;
}

describe('legacy importer - unknown roles are not promoted', () => {
  beforeEach(async () => {
    await freshBoot();
  });

  it('maps legacy roles to least privilege and keeps the super flag for a Super Admin only', async () => {
    shim._store.set(
      'dsw_users',
      JSON.stringify([
        { id: 'l1', username: 'oldadmin', name: 'Old Admin', role: 'Super Admin', isSuperAdmin: true, password: 'pw' },
        { id: 'l2', username: 'oldtech', name: 'Old Tech', role: 'Technician', password: 'pw' },
        { id: 'l3', username: 'oldbilling', name: 'Old Billing', role: 'Billing Manager', password: 'pw' },
        { id: 'l4', username: 'oldlab', name: 'Old Lab Admin', role: 'Lab Admin', password: 'pw' },
        { id: 'l5', username: 'oldviewer', name: 'Old Viewer', role: 'Viewer', password: 'pw' },
        { id: 'l6', username: 'oldtechflag', name: 'Flagged Tech', role: 'Technician', isSuperAdmin: true, password: 'pw' },
      ]),
    );

    await runLegacyMigration();

    expect(usersRepo.byUsername('oldadmin')?.role).toBe('Super Admin');
    expect(usersRepo.byUsername('oldadmin')?.is_super_admin).toBe(1);
    expect(usersRepo.byUsername('oldtech')?.role).toBe('Clinic Entry Manager');
    expect(usersRepo.byUsername('oldbilling')?.role).toBe('Clinic Entry Manager');
    expect(usersRepo.byUsername('oldlab')?.role).toBe('Clinic Entry Manager');
    const viewer = usersRepo.byUsername('oldviewer');
    expect(viewer?.role).toBe('Audit Checker');
    expect(viewer?.is_super_admin).toBe(0);
    // An explicit super flag does not survive a demoted role either.
    const flagged = usersRepo.byUsername('oldtechflag');
    expect(flagged?.role).toBe('Clinic Entry Manager');
    expect(flagged?.is_super_admin).toBe(0);
    expect(can(profileFromRow(viewer!), 'data:wipe')).toBe(false);
  });
});
