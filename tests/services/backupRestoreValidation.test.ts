import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { generateDek, wrapDekForUser } from '../../src/db/atRest';
import { AUTH_INDEX_WEB_KEY } from '../../src/db/authIndexStore';
import { setDatabase, getDatabase } from '../../src/db/core';
import { labsRepo } from '../../src/db/repos';
import {
  createBackup,
  applyRestoredBytes,
  validateBackup,
  type BackupPackage,
} from '../../src/services/backupService';

/**
 * DATA-10 / DATA-11 - a restore must be decided by the PAYLOAD, not by a
 * hand-editable manifest, and a structurally incomplete payload must be
 * refused before it replaces the live database.
 */

let SQL: any;

const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => atRestKey.dek,
  adoptDek: (key: CryptoKey | null) => {
    atRestKey.dek = key;
  },
}));

let authIndexJson: string;
const RESTORE_CREDENTIALS = { username: 'admin', password: 'pw' };

beforeAll(async () => {
  SQL = await initSqlJs();
  atRestKey.dek = await generateDek();
  authIndexJson = JSON.stringify({
    version: 1,
    entries: [await wrapDekForUser(atRestKey.dek!, 'u1', RESTORE_CREDENTIALS.username, RESTORE_CREDENTIALS.password)],
  });
});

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

function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Build → migrate → install globally, exactly what initEngineFromBytes does. */
function factory(sql: any) {
  return async (bytes: Uint8Array) => {
    const e = await SqliteEngine.create(sql, bytes);
    e.migrate();
    setDatabase(e);
    return e;
  };
}

async function migratedEngine(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  return engine;
}

function packageOf(bytes: Uint8Array, manifest: Record<string, any> = {}): BackupPackage {
  return {
    manifest: {
      magic: 'DENTALBACKUP',
      format_version: 1,
      app_version: '2.46.0',
      schema_version: 1,
      created_at: '2026-12-01T00:00:00Z',
      table_counts: {},
      db_checksum: '',
      db_size_bytes: bytes.length,
      ...manifest,
    },
    database_b64: bytesToB64(bytes),
  } as BackupPackage;
}

describe('restore payload validation (DATA-10)', () => {
  let shim: ReturnType<typeof memoryShim>;

  beforeEach(() => {
    shim = memoryShim();
    (globalThis as any).localStorage = shim;
    shim.setItem(AUTH_INDEX_WEB_KEY, authIndexJson);
  });

  it('refuses a payload missing a core table and keeps the live database', async () => {
    const source = await migratedEngine();
    const good = source.export();
    source.close();

    const tampered = await SqliteEngine.create(SQL, good);
    tampered.run('DROP TABLE saved_vouchers');
    const damaged = tampered.export();
    tampered.close();

    const current = await migratedEngine();
    labsRepo.insert({ id: 'lab-live', name: 'Live Clinic', created_at: '2026-01-01' });

    await expect(applyRestoredBytes(packageOf(damaged), factory(SQL))).rejects.toThrow(/saved_vouchers|missing/i);

    expect(getDatabase()).toBe(current);
    expect(labsRepo.all().map((l: any) => l.name)).toContain('Live Clinic');
  });

  it('refuses a payload with dangling foreign keys and keeps the live database', async () => {
    const source = await migratedEngine();
    const good = source.export();
    source.close();

    const tampered = await SqliteEngine.create(SQL, good);
    tampered.run('PRAGMA foreign_keys = OFF');
    tampered.run("INSERT INTO case_teeth (case_id, tooth_number) VALUES ('ghost-case', 11)");
    const orphaned = tampered.export();
    tampered.close();

    const current = await migratedEngine();
    labsRepo.insert({ id: 'lab-live2', name: 'Live Clinic 2', created_at: '2026-01-01' });

    await expect(applyRestoredBytes(packageOf(orphaned), factory(SQL))).rejects.toThrow(/dangling|referential|foreign.key/i);

    expect(getDatabase()).toBe(current);
    expect(labsRepo.all().map((l: any) => l.name)).toContain('Live Clinic 2');
  });

  it('accepts a payload that passes both structural checks', async () => {
    const source = await migratedEngine();
    labsRepo.insert({ id: 'lab-ok', name: 'Acceptable Clinic', created_at: '2026-01-01' });
    const good = source.export();
    source.close();

    await migratedEngine();
    const outcome = await applyRestoredBytes(packageOf(good), factory(SQL));

    expect(outcome.ok).toBe(true);
    expect(labsRepo.all().map((l: any) => l.name)).toContain('Acceptable Clinic');
  });
});

describe('compatibility comes from the payload, not the manifest (DATA-11)', () => {
  let shim: ReturnType<typeof memoryShim>;

  beforeEach(() => {
    shim = memoryShim();
    (globalThis as any).localStorage = shim;
    shim.setItem(AUTH_INDEX_WEB_KEY, authIndexJson);
  });

  it('rejects a manifest without a numeric schema_version', async () => {
    const engine = await migratedEngine();
    const pkg = await createBackup();
    engine.close();

    const verdict = await validateBackup({ ...pkg, manifest: { ...pkg.manifest, schema_version: undefined as any } });
    expect(verdict.ok).toBe(false);
    expect(verdict.errors.join(' ')).toMatch(/schema/i);
  });

  it('rejects a manifest without a checksum', async () => {
    const engine = await migratedEngine();
    const pkg = await createBackup();
    engine.close();

    const verdict = await validateBackup({ ...pkg, manifest: { ...pkg.manifest, db_checksum: undefined as any } });
    expect(verdict.ok).toBe(false);
    expect(verdict.errors.join(' ')).toMatch(/checksum/i);
  });

  it('rejects a malformed checksum instead of trusting its presence', async () => {
    const engine = await migratedEngine();
    const pkg = await createBackup();
    engine.close();

    const verdict = await validateBackup({ ...pkg, manifest: { ...pkg.manifest, db_checksum: 'sure-it-is-fine' } });
    expect(verdict.ok).toBe(false);
    expect(verdict.errors.join(' ')).toMatch(/checksum/i);
  });

  it('refuses a payload whose ledger is newer than the manifest claims', async () => {
    const newer = await migratedEngine();
    newer.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, ?, ?)', [
      'from the future',
      '2026-12-18T00:00:00Z',
    ]);
    const bytes = newer.export();
    newer.close();

    const current = await migratedEngine();
    labsRepo.insert({ id: 'lab-future', name: 'Future Guard', created_at: '2026-01-01' });

    await expect(
      applyRestoredBytes(packageOf(bytes, { schema_version: 1 }), factory(SQL)),
    ).rejects.toThrow(/newer version/i);

    expect(getDatabase()).toBe(current);
    expect(labsRepo.all().map((l: any) => l.name)).toContain('Future Guard');
  });
});
