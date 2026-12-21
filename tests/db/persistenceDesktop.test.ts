import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { b64encodeForTest } from './helpers';
import { decryptSnapshot, generateDek } from '../../src/db/atRest';
import { setAtRestEnabled } from '../../src/db/atRestPolicy';

/* Snapshot writes are sealed with the session key now; the semantics pinned
   here (fail-closed boot, serialized writes) are independent of the envelope,
   so the suite unlocks a throwaway key. */
const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => atRestKey.dek }));

/**
 * Desktop persistence semantics.
 *
 * Two guarantees are pinned here, both from the pre-production audit:
 *
 * 1. Boot FAILS CLOSED once a database file exists. It used to return null on
 *    any read error or bad magic, which boots an empty engine - and autosave
 *    then overwrites the clinic's only file within seconds.
 *
 * 2. Snapshot writes are SERIALIZED. The debounce, the checkpoint, the
 *    visibility handler and the close path can all start a save; the writes
 *    complete out of order and the older snapshot used to land last.
 */

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
import { invoke } from '@tauri-apps/api/core';

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
  atRestKey.dek = await generateDek();
});

afterAll(() => {
  delete (globalThis as any).window;
});

/* This suite pins the SEALED mode; sealing is opt-in now (atRestPolicy). */
beforeEach(() => {
  setAtRestEnabled(true);
});
afterEach(() => {
  setAtRestEnabled(false);
});

/** Make `isDesktop()` true for the module under test. */
const asDesktop = () => {
  (globalThis as any).window = { __TAURI_INTERNALS__: {} };
};

const mockInvoke = (impl: (cmd: string, args?: any) => unknown) => {
  (invoke as unknown as { mockImplementation: (fn: typeof impl) => void }).mockImplementation(impl);
};

describe('desktop boot refuses to overwrite an existing database', () => {
  it('throws when the file exists but is not SQLite', async () => {
    asDesktop();
    mockInvoke((cmd) => {
      if (cmd === 'db_load') return Promise.resolve({ path: 'C:/data/db.sqlite', existed: true });
      if (cmd === 'db_read_bytes') {
        return Promise.resolve(b64encodeForTest(new TextEncoder().encode('not a database')));
      }
      return Promise.resolve(null);
    });
    const { loadSnapshot } = await import('../../src/db/persistence');

    await expect(loadSnapshot()).rejects.toThrow(/exists but is not a readable SQLite database/);
  });

  it('throws when an existing file cannot be read', async () => {
    asDesktop();
    mockInvoke((cmd) => {
      if (cmd === 'db_load') return Promise.resolve({ path: 'C:/data/db.sqlite', existed: true });
      if (cmd === 'db_read_bytes') return Promise.reject(new Error('access denied'));
      return Promise.resolve(null);
    });
    const { loadSnapshot } = await import('../../src/db/persistence');

    await expect(loadSnapshot()).rejects.toThrow(/exists but could not be read/);
  });

  it('starts empty when the existing file is empty (a boot that never saved)', async () => {
    // db_load creates the file at 0 bytes; a first boot that failed before the
    // first save must not make every later boot refuse to start.
    asDesktop();
    mockInvoke((cmd) => {
      if (cmd === 'db_load') return Promise.resolve({ path: 'C:/data/db.sqlite', existed: true });
      if (cmd === 'db_read_bytes') return Promise.resolve('');
      return Promise.resolve(null);
    });
    const { loadSnapshot } = await import('../../src/db/persistence');

    await expect(loadSnapshot()).resolves.toBeNull();
  });

  it('still starts empty on a genuine first run', async () => {
    asDesktop();
    mockInvoke((cmd) => {
      if (cmd === 'db_load') return Promise.resolve({ path: 'C:/data/db.sqlite', existed: false });
      if (cmd === 'db_read_bytes') return Promise.resolve('');
      return Promise.resolve(null);
    });
    const { loadSnapshot } = await import('../../src/db/persistence');

    await expect(loadSnapshot()).resolves.toBeNull();
  });
});

describe('desktop snapshot writes are serialized', () => {
  it('never lets an older export land after a newer one', async () => {
    asDesktop();
    const disk = { content: new Uint8Array() };
    let call = 0;
    mockInvoke((cmd, args) => {
      if (cmd !== 'db_save_bytes') return Promise.resolve(null);
      const n = ++call;
      return new Promise((resolve) => {
        // The FIRST write finishes LAST if the writes are allowed to overlap.
        // Long enough that the in-flight check below cannot race it.
        setTimeout(() => {
          disk.content = args as Uint8Array;
          resolve({ path: 'C:/data/db.sqlite', bytes: 0 });
        }, n === 1 ? 150 : 0);
      });
    });

    const { saveSnapshot } = await import('../../src/db/persistence');
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    engine.run("INSERT INTO labs (id, name, created_at) VALUES ('l1', 'One', '2026-01-01')");
    const first = saveSnapshot(engine);
    engine.run("INSERT INTO labs (id, name, created_at) VALUES ('l2', 'Two', '2026-01-01')");
    const second = saveSnapshot(engine);

    // The second write waits for the first: only one IPC call is in flight.
    // Polled, because sealing the snapshot happens before the IPC call.
    await vi.waitFor(() => {
      const writes = (invoke as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
        (c) => c[0] === 'db_save_bytes',
      );
      expect(writes).toHaveLength(1);
    });

    await Promise.all([first, second]);
    // Final bytes on "disk" are the newest export, not the first one - the
    // stored file is sealed, so unwrap it before comparing.
    expect(await decryptSnapshot(disk.content, atRestKey.dek!)).toEqual(engine.export());
  });
});
