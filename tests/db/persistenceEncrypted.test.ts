/**
 * @vitest-environment jsdom
 *
 * Snapshot IO under encryption at rest.
 *
 * The database file is the one artifact that leaves the app on its own - a
 * copied file, a synced folder, a support bundle. These tests pin the three
 * promises that make it safe: nothing plaintext is ever written, an encrypted
 * file cannot be opened without the session key, and the key opens it back to
 * the exact engine bytes.
 *
 * The Tauri bridge is mocked the way persistenceDesktop.test.ts does it: the
 * real persistence module runs, only `invoke` is a spy, and `isDesktop()`
 * sees a `__TAURI_INTERNALS__` marker on the window.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setAtRestEnabled } from '../../src/db/atRestPolicy';

/**
 * Stands in for the at-rest session: the real module keeps the key in private
 * module state, and these tests need to switch between locked and unlocked.
 */
const holder = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => holder.dek }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
import { invoke } from '@tauri-apps/api/core';

import { AT_REST_MAGIC, decryptSnapshot, encryptSnapshot, generateDek } from '../../src/db/atRest';
import { b64decodeForTest, b64encodeForTest } from './helpers';

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
});

/** Make `isDesktop()` true without replacing the jsdom window. */
const asDesktop = () => {
  (globalThis as any).window.__TAURI_INTERNALS__ = {};
};

beforeEach(() => {
  holder.dek = null;
  asDesktop();
  /* This suite pins the SEALED mode; sealing is opt-in now (atRestPolicy). */
  setAtRestEnabled(true);
});

afterEach(() => {
  setAtRestEnabled(false);
  delete (globalThis as any).window.__TAURI_INTERNALS__;
});

const mockInvoke = (impl: (cmd: string, args?: any) => unknown) => {
  (invoke as unknown as { mockImplementation: (fn: typeof impl) => void }).mockImplementation(impl);
};

/** The bridge as a real desktop install answers it, with the file in `disk`. */
const bridgeWithFile = (disk: { b64: string }) =>
  mockInvoke((cmd) => {
    if (cmd === 'db_load') return Promise.resolve({ path: 'C:/data/dental_solutions.sqlite', existed: true });
    if (cmd === 'db_read_bytes') return Promise.resolve(disk.b64);
    return Promise.resolve(null);
  });

const sqlite = new TextEncoder().encode('SQLite format 3\u0000real pages of a clinic database');

describe('encrypted snapshot IO', () => {
  it('never writes the plaintext database', async () => {
    holder.dek = await generateDek();
    const written: Uint8Array[] = [];
    mockInvoke((cmd, args) => {
      if (cmd === 'db_save_bytes') {
        written.push(args as Uint8Array);
        return Promise.resolve({ path: 'C:/data/dental_solutions.sqlite', bytes: 0 });
      }
      return Promise.resolve(null);
    });

    const { saveSnapshot } = await import('../../src/db/persistence');
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    engine.run("INSERT INTO labs (id, name, created_at) VALUES ('lab-enc', 'Encrypted Clinic', '2026-01-01')");

    expect(await saveSnapshot(engine, { force: true })).toBe(true);
    expect(written).toHaveLength(1);

    const sealed = written[0];
    const text = new TextDecoder().decode(sealed);
    expect(text.slice(0, AT_REST_MAGIC.length)).toBe(AT_REST_MAGIC);
    expect(text).not.toContain('SQLite format 3');
    // And the envelope still opens back to the exact engine bytes.
    expect(await decryptSnapshot(sealed, holder.dek!)).toEqual(engine.export());
  });

  it('refuses to open an encrypted file while locked', async () => {
    const disk = { b64: b64encodeForTest(await encryptSnapshot(sqlite, await generateDek())) };
    bridgeWithFile(disk);

    const { loadSnapshot } = await import('../../src/db/persistence');
    await expect(loadSnapshot()).rejects.toThrow(/locked/i);
  });

  it('decrypts with the session key', async () => {
    const dek = await generateDek();
    holder.dek = dek;
    const disk = { b64: b64encodeForTest(await encryptSnapshot(sqlite, dek)) };
    bridgeWithFile(disk);

    const { loadSnapshot } = await import('../../src/db/persistence');
    const loaded = await loadSnapshot();
    expect(loaded).not.toBeNull();
    // Array.from: jsdom's Uint8Array is a different realm than the one the
    // test file constructs, and toEqual on typed arrays is realm-sensitive.
    expect(Array.from(loaded!)).toEqual(Array.from(sqlite));
  });

  it('reports a readable error when the file does not match this account key', async () => {
    holder.dek = await generateDek();
    const disk = { b64: b64encodeForTest(await encryptSnapshot(sqlite, await generateDek())) };
    bridgeWithFile(disk);

    const { loadSnapshot } = await import('../../src/db/persistence');
    await expect(loadSnapshot()).rejects.toThrow('The database could not be decrypted with this account.');
  });

  it('writes nothing when saving while locked (at-rest sealing on)', async () => {
    /* This pins the SEALED mode. Sealing is opt-in now (atRestPolicy), so the
       test turns it on for its duration. */
    const { setAtRestEnabled } = await import('../../src/db/atRestPolicy');
    setAtRestEnabled(true);
    try {
      const writes: unknown[] = [];
      mockInvoke((cmd, args) => {
        if (cmd === 'db_save_bytes') writes.push(args);
        return Promise.resolve(null);
      });

      const { saveSnapshot } = await import('../../src/db/persistence');
      const engine = await SqliteEngine.create(SQL, null);
      engine.migrate();

      await expect(saveSnapshot(engine, { force: true })).rejects.toThrow(/locked/i);
      expect(writes).toHaveLength(0);
    } finally {
      setAtRestEnabled(false);
    }
  });

  it('seals the browser snapshot before storing it', async () => {
    // No Tauri marker: the IndexedDB/localStorage branch, with localStorage as
    // the only backend (IndexedDB is unavailable here).
    delete (globalThis as any).window.__TAURI_INTERNALS__;
    (globalThis as any).indexedDB = undefined;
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
    holder.dek = await generateDek();

    const { saveSnapshot, loadSnapshot } = await import('../../src/db/persistence');
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    expect(await saveSnapshot(engine, { force: true })).toBe(true);

    const encoded = store.get('dsw_sqlite_snapshot')!;
    expect(encoded.startsWith('DSDB1:')).toBe(true);
    const sealed = b64decodeForTest(encoded.slice('DSDB1:'.length));
    const text = new TextDecoder().decode(sealed);
    expect(text.slice(0, AT_REST_MAGIC.length)).toBe(AT_REST_MAGIC);
    expect(text).not.toContain('SQLite format 3');

    const loaded = await loadSnapshot();
    expect(Array.from(loaded!)).toEqual(Array.from(engine.export()));

    holder.dek = null;
    await expect(loadSnapshot()).rejects.toThrow(/locked/i);
  });
});
