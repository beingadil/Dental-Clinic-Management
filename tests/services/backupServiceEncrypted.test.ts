import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase, getDatabase } from '../../src/db/core';
import { labsRepo } from '../../src/db/repos';
import { AUTH_INDEX_WEB_KEY } from '../../src/db/authIndexStore';
import { AT_REST_MAGIC, generateDek, wrapDekForUser, type AuthIndex } from '../../src/db/atRest';
import { sha256Hex } from '../../src/db/crypto';
import { loadSafetySnapshot } from '../../src/services/safetySnapshotStore';
import {
  APP_VERSION,
  BACKUP_FORMAT_VERSION,
  BACKUP_MAGIC,
  applyRestoredBytes,
  createBackup,
  validateBackup,
  type BackupPackage,
} from '../../src/services/backupService';

/**
 * Encrypted backup package.
 *
 * A backup is a restore seed, not just a database copy: it must carry the
 * SEALED payload and the wrapped keys that open it, or the restored file could
 * never be opened by anyone. These tests pin that, plus the ordering that
 * keeps Undo usable after a restore has switched the session to the backup's
 * key.
 */

let SQL: any;

const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => atRestKey.dek,
  adoptDek: (key: CryptoKey | null) => {
    atRestKey.dek = key;
  },
}));

const USER = 'admin';
const PASSWORD = 'correct horse';

beforeAll(async () => {
  SQL = await initSqlJs();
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

function b64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** One wrapped key, exactly what a real auth index holds. */
async function indexFor(dek: CryptoKey): Promise<AuthIndex> {
  return { version: 1, entries: [await wrapDekForUser(dek, 'u1', USER, PASSWORD)] };
}

/** Build → migrate → install globally: the shape initEngineFromBytes has. */
function factory(sql: any) {
  return async (bytes: Uint8Array) => {
    const e = await SqliteEngine.create(sql, bytes);
    e.migrate();
    setDatabase(e);
    return e;
  };
}

async function liveEngine(lab: [string, string]): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  labsRepo.insert({ id: lab[0], name: lab[1], created_at: '2026-01-01' });
  return engine;
}

beforeEach(() => {
  (globalThis as any).localStorage = memoryShim();
  (globalThis as any).indexedDB = undefined;
});

describe('encrypted backup package', () => {
  it('carries the wrapped keys and only sealed payload bytes', async () => {
    const dek = await generateDek();
    atRestKey.dek = dek;
    localStorage.setItem(AUTH_INDEX_WEB_KEY, JSON.stringify(await indexFor(dek)));
    await liveEngine(['lab-seal', 'Sealed Clinic']);

    const pkg = await createBackup('sealed');

    expect(pkg.manifest.auth_index?.entries.map((e) => e.userId)).toEqual(['u1']);
    /* The payload is compressed now (gzip before base64), so unwind it first.
       What must still hold: the payload is the at-rest envelope, never plain
       SQLite, and the manifest checksum describes the uncompressed bytes. */
    const packed = b64ToBytes(pkg.database_b64);
    expect(pkg.manifest.compression).toBe('gzip');
    const bytes = new Uint8Array(await new Response(
      new Blob([packed as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, AT_REST_MAGIC.length))).toBe(AT_REST_MAGIC);
    expect(new TextDecoder().decode(bytes)).not.toContain('SQLite format 3');
    expect(pkg.manifest.db_checksum).toBe('sha256:' + (await sha256Hex(bytes)));
    expect((await validateBackup(pkg)).ok).toBe(true);
  });

  it('blocks a sealed payload that carries no user key', async () => {
    const dek = await generateDek();
    atRestKey.dek = dek;
    localStorage.setItem(AUTH_INDEX_WEB_KEY, JSON.stringify(await indexFor(dek)));
    await liveEngine(['lab-keyless', 'Keyless Clinic']);
    const pkg = await createBackup();

    const keyless: BackupPackage = {
      manifest: { ...pkg.manifest, auth_index: { version: 1, entries: [] } },
      database_b64: pkg.database_b64,
    };
    const verdict = await validateBackup(keyless);
    expect(verdict.ok).toBe(false);
    expect(verdict.hasAuthIndex).toBe(false);
    expect(verdict.errors.join(' ')).toMatch(/no user key/i);
  });

  it('still accepts a legacy plaintext package, with a warning', async () => {
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    const raw = engine.export();
    const legacy: BackupPackage = {
      manifest: {
        magic: BACKUP_MAGIC,
        format_version: BACKUP_FORMAT_VERSION,
        app_version: APP_VERSION,
        schema_version: 1,
        created_at: new Date().toISOString(),
        table_counts: {},
        db_checksum: 'sha256:' + (await sha256Hex(raw)),
        db_size_bytes: raw.length,
      },
      database_b64: bytesToB64(raw),
    };

    const verdict = await validateBackup(legacy);
    expect(verdict.ok).toBe(true);
    expect(verdict.hasAuthIndex).toBe(false);
    expect(verdict.warnings.join(' ')).toMatch(/legacy|unencrypted/i);
  });

  it('refuses a wrong password without replacing the live database', async () => {
    const backupDek = await generateDek();
    atRestKey.dek = backupDek;
    localStorage.setItem(AUTH_INDEX_WEB_KEY, JSON.stringify(await indexFor(backupDek)));
    await liveEngine(['lab-src', 'Source Clinic']);
    const pkg = await createBackup();

    const current = await liveEngine(['lab-cur', 'Current Clinic']);
    atRestKey.dek = await generateDek();

    const outcome = await applyRestoredBytes(pkg, factory(SQL), { username: USER, password: 'wrong' });

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('wrong-password');
    expect(getDatabase()).toBe(current);
    expect(await loadSafetySnapshot()).toBeNull();
  });

  it('seals the pre-restore copy with the incoming key, so Undo opens after the swap', async () => {
    // A backup taken while the app was unlocked under the backup key.
    const backupDek = await generateDek();
    atRestKey.dek = backupDek;
    localStorage.setItem(AUTH_INDEX_WEB_KEY, JSON.stringify(await indexFor(backupDek)));
    await liveEngine(['lab-a', 'Backup Clinic']);
    const pkg = await createBackup('ordering');

    // The live database is sealed under a DIFFERENT key.
    const current = await liveEngine(['lab-b', 'Outgoing Clinic']);
    const outgoing = current.export();
    const oldDek = await generateDek();
    atRestKey.dek = oldDek;

    const outcome = await applyRestoredBytes(pkg, factory(SQL), { username: USER, password: PASSWORD });

    expect(outcome.ok).toBe(true);
    expect(atRestKey.dek).not.toBe(oldDek);
    expect(labsRepo.all().map((l: any) => l.name)).toContain('Backup Clinic');
    expect(labsRepo.all().map((l: any) => l.name)).not.toContain('Outgoing Clinic');

    // The whole point: the outgoing bytes come back under the NEW session key.
    const undo = await loadSafetySnapshot();
    expect(undo).not.toBeNull();
    expect(Array.from(undo!.data)).toEqual(Array.from(outgoing));
  });

  it('restores a legacy plaintext package without a password', async () => {
    const source = await liveEngine(['lab-legacy', 'Legacy Clinic']);
    const raw = source.export();
    const legacy: BackupPackage = {
      manifest: {
        magic: BACKUP_MAGIC,
        format_version: BACKUP_FORMAT_VERSION,
        app_version: APP_VERSION,
        schema_version: 1,
        created_at: new Date().toISOString(),
        table_counts: {},
        db_checksum: 'sha256:' + (await sha256Hex(raw)),
        db_size_bytes: raw.length,
      },
      database_b64: bytesToB64(raw),
    };

    const current = await liveEngine(['lab-now', 'Current Clinic']);
    atRestKey.dek = await generateDek();

    const outcome = await applyRestoredBytes(legacy, factory(SQL));

    expect(outcome.ok).toBe(true);
    expect(getDatabase()).not.toBe(current);
    expect(labsRepo.all().map((l: any) => l.name)).toContain('Legacy Clinic');
  });
});
