import { describe, it, expect, beforeAll, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { b64decodeForTest } from './helpers';
import { decryptSnapshot, generateDek } from '../../src/db/atRest';
import { setAtRestEnabled } from '../../src/db/atRestPolicy';

/* Snapshot writes are sealed with the session key; this suite unlocks a
   throwaway one, like persistenceDesktop.test.ts. */
const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => atRestKey.dek }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
import { invoke } from '@tauri-apps/api/core';

let SQL: any;
beforeAll(async () => {
  SQL = await initSqlJs();
  atRestKey.dek = await generateDek();
  // This suite pins the SEALED mode; sealing is opt-in now (atRestPolicy).
  setAtRestEnabled(true);
});

/**
 * DATA-19: the 30 s IPC timeout unblocks the save chain but cannot cancel the
 * Rust command. If the abandoned write completes later, its OLD snapshot can
 * land after a newer one and silently revert recent writes. The save path must
 * carry a generation and rewrite the newest state when a stale write lands.
 */
describe('an abandoned IPC save never overwrites a newer snapshot', () => {
  it('rewrites the newest state when a timed-out save lands later', async () => {
    (globalThis as any).window = { __TAURI_INTERNALS__: {} };
    const disk = { bytes: new Uint8Array() };
    let call = 0;
    let releaseFirst!: () => void;
    (invoke as unknown as { mockImplementation: (fn: (cmd: string, args?: any) => unknown) => void })
      .mockImplementation((cmd: string, args: any) => {
        if (cmd !== 'db_save_bytes') return Promise.resolve(null);
        const n = ++call;
        // Raw IPC body is a Uint8Array; the JSON fallback carries bytesB64.
        const bytes: Uint8Array =
          args instanceof Uint8Array ? args : b64decodeForTest(String(args?.bytesB64 ?? ''));
        if (n === 1) {
          // The first write hangs; the timeout abandons it, but it will still
          // hit the disk when this deferred resolves below.
          return new Promise((resolve) => {
            releaseFirst = () => {
              disk.bytes = bytes;
              resolve({ path: 'C:/data/db.sqlite', bytes: 0 });
            };
          });
        }
        disk.bytes = bytes;
        return Promise.resolve({ path: 'C:/data/db.sqlite', bytes: 0 });
      });

    const persistence = await import('../../src/db/persistence');
    const { setDatabase } = await import('../../src/db/core');
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);
    engine.run("INSERT INTO labs (id, name, created_at) VALUES ('l1', 'One', '2026-01-01')");

    vi.useFakeTimers();
    try {
      const first = persistence.saveSnapshot(engine);
      // Sealing is real WebCrypto, which resolves on the real event loop, not on
      // fake timers. vi.waitFor polls with real timers, so it lets the seal
      // finish and the IPC call start even when the machine is under load.
      // Each poll advances fake time by 25 ms, so the 30 s IPC timeout cannot
      // fire while we wait.
      await vi.waitFor(() => expect(call).toBe(1), { timeout: 15_000, interval: 25 });

      // The IPC timeout fires: the save reports failure, the write is still out.
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(first).resolves.toBe(false);

      engine.run("INSERT INTO labs (id, name, created_at) VALUES ('l2', 'Two', '2026-01-01')");
      const second = persistence.saveSnapshot(engine);
      await vi.waitFor(() => expect(call).toBe(2), { timeout: 15_000, interval: 25 });
      await expect(second).resolves.toBe(true);

      // The abandoned first write completes NOW - after the newer one.
      releaseFirst();
      // The generation guard notices the stale landing and rewrites the
      // current state after the 400 ms debounce. waitFor advances the fake
      // debounce and yields to the real event loop for the seal.
      await vi.waitFor(() => expect(call).toBe(3), { timeout: 15_000, interval: 100 });

      expect(await decryptSnapshot(disk.bytes, atRestKey.dek!)).toEqual(engine.export());
    } finally {
      vi.useRealTimers();
      delete (globalThis as any).window;
    }
  });
});
