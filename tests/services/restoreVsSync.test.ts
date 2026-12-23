import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { generateDek } from '../../src/db/atRest';
import { setDatabase } from '../../src/db/core';
import { installAutoPersistence } from '../../src/db/persistence';
import { applyRestoredBytes, type BackupPackage } from '../../src/services/backupService';

/**
 * DATA-02: a restore must disarm the debounced collection sync.
 *
 * React still holds the pre-restore collections while the database is being
 * swapped. A sync scheduled just before the restore fires against the NEW
 * engine, deletes the restored rows and re-inserts the old ones; autosave then
 * persists them. The restore reports success and the clinic is back on the old
 * database.
 *
 * The restore path's half of the contract is asserted here: suspend (cancel +
 * suspend) before the swap, resume only when the restore did not happen. The
 * syncer's half (actually cancelling its timer and honouring the flag) lives
 * in syncCore, which this change does not own.
 */

const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => atRestKey.dek,
  adoptDek: (key: CryptoKey | null) => {
    atRestKey.dek = key;
  },
}));

const sync = vi.hoisted(() => ({
  cancel: vi.fn(),
  suspend: vi.fn(),
  resume: vi.fn(),
}));
vi.mock('../../src/db/syncCore', () => ({
  cancelPendingSync: sync.cancel,
  suspendSync: sync.suspend,
  resumeSync: sync.resume,
  hasPendingSync: () => false,
}));

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
  atRestKey.dek = await generateDek();
});

beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  };
  sync.cancel.mockClear();
  sync.suspend.mockClear();
  sync.resume.mockClear();
});

function toB64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function migratedEngine(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  return engine;
}

async function packageFrom(engine: SqliteEngine): Promise<BackupPackage> {
  const bytes = engine.export();
  return {
    manifest: {
      magic: 'DENTALBACKUP',
      format_version: 1,
      app_version: '2.46.0',
      schema_version: Number(engine.scalar('SELECT MAX(version) FROM schema_migrations') ?? 0),
      created_at: '2026-12-18T00:00:00Z',
      table_counts: {},
      db_checksum: '',
      db_size_bytes: bytes.length,
    },
    database_b64: toB64(bytes),
  };
}

/** Same semantics as initEngineFromBytes: build, migrate, install globally. */
function factory(order: string[]) {
  return async (bytes: Uint8Array) => {
    order.push('factory');
    const engine = await SqliteEngine.create(SQL, bytes);
    engine.migrate();
    setDatabase(engine);
    return engine;
  };
}

describe('restore versus the collection sync', () => {
  it('suspends the sync before the engine swap and leaves it suspended after success', async () => {
    const order: string[] = [];
    sync.cancel.mockImplementation(() => order.push('cancel'));
    sync.suspend.mockImplementation(() => order.push('suspend'));

    const source = await migratedEngine();
    const pkg = await packageFrom(source);
    source.close();

    const current = await migratedEngine();
    setDatabase(current);
    installAutoPersistence(current);

    const outcome = await applyRestoredBytes(pkg, factory(order));

    expect(outcome.ok).toBe(true);
    // The sync is disarmed BEFORE the factory can make the restored engine
    // live, and is not re-armed while the page is about to reload.
    expect(order).toEqual(['cancel', 'suspend', 'factory']);
    expect(sync.resume).not.toHaveBeenCalled();
  });

  it('resumes the sync when the restore is refused (bad payload)', async () => {
    const bogus = {
      manifest: { magic: 'DENTALBACKUP', format_version: 1, app_version: '2.46.0', schema_version: 1 },
      database_b64: btoa('this is a text file, not a database'),
    } as unknown as BackupPackage;

    await expect(applyRestoredBytes(bogus, factory([]))).rejects.toThrow(/not a SQLite database/i);

    expect(sync.cancel).toHaveBeenCalledTimes(1);
    expect(sync.suspend).toHaveBeenCalledTimes(1);
    expect(sync.resume).toHaveBeenCalledTimes(1);
  });

  it('refuses a payload from a newer schema and resumes the sync', async () => {
    const newer = await migratedEngine();
    newer.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, ?, ?)', [
      'from the future',
      '2026-12-18T00:00:00Z',
    ]);
    const pkg = await packageFrom(newer);
    newer.close();

    const current = await migratedEngine();
    setDatabase(current);

    await expect(applyRestoredBytes(pkg, factory([]))).rejects.toThrow(/newer version/i);
    expect(sync.resume).toHaveBeenCalledTimes(1);
  });
});
