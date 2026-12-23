import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase, getDatabase } from '../../src/db/core';
import { AUTH_INDEX_WEB_KEY } from '../../src/db/authIndexStore';
import { AT_REST_MAGIC, generateDek, wrapDekForUser } from '../../src/db/atRest';
import {
  applyRestoredBytes,
  createBackup,
  serializeBackup,
  validateBackup,
} from '../../src/services/backupService';
import { gunzipBytes } from '../../src/utils/compress';

/**
 * AUTH-11 = DATA-20: nothing readable leaves through a backup.
 *
 * The database is sealed by the at-rest envelope (`DENTALDB1`), and a backup
 * must be too: it is the copy that travels on USB sticks, email and cloud
 * folders. This test seeds the two secrets a database really holds - a user's
 * password hash and a quarantined legacy plaintext password - and asserts the
 * serialized package carries neither, nor a single SQLite plaintext byte.
 *
 * The key file lives in `atRestSession`; it is stubbed exactly like the other
 * backup suites so the test owns the key instead of the process.
 */
const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => atRestKey.dek,
  adoptDek: (key: CryptoKey | null) => {
    atRestKey.dek = key;
  },
}));

let SQL: any;

const USER = 'admin';
const PASSWORD = 'correct horse';
const PASSWORD_HASH = 'pbkdf2$600000$dW5pcXVlLXNhbHQ=$dW5pcXVlLWhhc2gtdmFsdWU=';
const LEGACY_PLAINTEXT = 'legacy-plaintext-hunter2';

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

beforeEach(() => {
  (globalThis as any).localStorage = memoryShim();
  (globalThis as any).indexedDB = undefined;
});

async function seededEngine(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  engine.run(
    `INSERT INTO users (id, username, email, name, role, password_hash, password_salt, is_super_admin, created_at)
     VALUES ('u1', ?, 'admin@localhost', 'Admin', 'Super Admin', ?, 'x', 1, '2026-01-01')`,
    [USER, PASSWORD_HASH],
  );
  engine.run(
    `INSERT INTO legacy_backup (table_name, record_id, record_json, imported_at)
     VALUES ('users', 'legacy-1', ?, '2026-01-01T00:00:00.000Z')`,
    [JSON.stringify({ id: 'legacy-1', username: 'old', password: LEGACY_PLAINTEXT })],
  );
  return engine;
}

describe('AUTH-11/DATA-20: backups carry no plaintext secrets', () => {
  it('serializes a sealed payload with no hash, no legacy password and no SQLite bytes', async () => {
    const dek = await generateDek();
    atRestKey.dek = dek;
    localStorage.setItem(
      AUTH_INDEX_WEB_KEY,
      JSON.stringify({ version: 1, entries: [await wrapDekForUser(dek, 'u1', USER, PASSWORD)] }),
    );
    await seededEngine();

    const pkg = await createBackup('no-plaintext');
    const text = serializeBackup(pkg);

    // The two secrets a real database holds never appear in the package.
    expect(text).not.toContain(PASSWORD_HASH);
    expect(text).not.toContain(LEGACY_PLAINTEXT);
    // Nor does any readable SQLite page.
    expect(text).not.toContain('SQLite format 3');
    expect(text).not.toContain('CREATE TABLE');

    const rawPayload = Uint8Array.from(atob(pkg.database_b64), (c) => c.charCodeAt(0));
    // Upstream gzips the sealed payload; unwrap it before inspecting the magic.
    const payload = await gunzipBytes(rawPayload, pkg.manifest?.compression === 'gzip');
    expect(new TextDecoder().decode(payload.slice(0, AT_REST_MAGIC.length))).toBe(AT_REST_MAGIC);

    const verdict = await validateBackup(pkg);
    expect(verdict.ok).toBe(true);
    expect(verdict.hasAuthIndex).toBe(true);
  });

  it('refuses to restore the sealed package without a password, leaving the live database untouched', async () => {
    const dek = await generateDek();
    atRestKey.dek = dek;
    localStorage.setItem(
      AUTH_INDEX_WEB_KEY,
      JSON.stringify({ version: 1, entries: [await wrapDekForUser(dek, 'u1', USER, PASSWORD)] }),
    );
    await seededEngine();
    const pkg = await createBackup('restore-guard');

    const current = await SqliteEngine.create(SQL, null);
    current.migrate();
    setDatabase(current);
    atRestKey.dek = await generateDek();

    const withoutKey = await applyRestoredBytes(pkg, async (bytes) => {
      const e = await SqliteEngine.create(SQL, bytes);
      e.migrate();
      setDatabase(e);
      return e;
    });
    expect(withoutKey.ok).toBe(false);
    expect(withoutKey.reason).toBe('missing-credentials');
    expect(getDatabase()).toBe(current);

    const withKey = await applyRestoredBytes(
      pkg,
      async (bytes) => {
        const e = await SqliteEngine.create(SQL, bytes);
        e.migrate();
        setDatabase(e);
        return e;
      },
      { username: USER, password: PASSWORD },
    );
    expect(withKey.ok).toBe(true);
    expect(getDatabase()).not.toBe(current);
  });
});
