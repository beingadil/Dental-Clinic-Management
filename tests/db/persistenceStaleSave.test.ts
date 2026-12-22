import { describe, it, expect, beforeAll, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { b64decodeForTest } from './helpers';
import { decryptSnapshot } from '../../src/db/atRest';
import { setAtRestEnabled } from '../../src/db/atRestPolicy';

/* Snapshot writes are sealed with the session key; this suite unlocks a
   throwaway one, like persistenceDesktop.test.ts. The seal and open are
   replaced with a reversible stub: this test pins save ordering, not the
   AES-GCM envelope, and the real WebCrypto seal resolves on the real event
   loop, which fake timers cannot advance. */
const atRestKey = vi.hoisted(() => ({ dek: null as CryptoKey | null }));
vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => atRestKey.dek }));
vi.mock('../../src/db/atRest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/atRest')>();
  const magic = new TextEncoder().encode(actual.AT_REST_MAGIC);
  return {
    ...actual,
    encryptSnapshot: vi.fn(async (bytes: Uint8Array) => {
      const out = new Uint8Array(magic.length + bytes.length);
      out.set(magic);
      out.set(bytes, magic.length);
      return out;
    }),
    decryptSnapshot: vi.fn(async (file: Uint8Array) =>
      actual.isEncryptedSnapshot(file) ? file.slice(magic.length) : null,
    ),
  };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
import { invoke } from '@tauri-apps/api/core';

let SQL: any;
beforeAll(async () => {
  SQL = await initSqlJs();
  atRestKey.dek = {} as CryptoKey;
  // This suite pins the SEALED mode; sealing is opt-in now (atRestPolicy).
  setAtRestEnabled(true);
});

/** Let every queued microtask run under fake timers. */
async function flushMicrotasks(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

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
      // The seal is a microtask stub, so a zero-time advance is enough to let
      // the save reach the IPC call.
      for (let i = 0; i < 10 && call === 0; i++) await flushMicrotasks();
      expect(call).toBe(1);

      // The IPC timeout fires: the save reports failure, the write is still out.
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(first).resolves.toBe(false);

      engine.run("INSERT INTO labs (id, name, created_at) VALUES ('l2', 'Two', '2026-01-01')");
      const second = persistence.saveSnapshot(engine);
      for (let i = 0; i < 10 && call < 2; i++) await flushMicrotasks();
      await expect(second).resolves.toBe(true);
      expect(call).toBe(2);

      // The abandoned first write completes NOW - after the newer one.
      releaseFirst();
      for (let i = 0; i < 10 && call < 3; i++) await flushMicrotasks();
      // The generation guard notices the stale landing and rewrites the
      // current state after the 1200 ms debounce.
      await vi.advanceTimersByTimeAsync(1200);
      for (let i = 0; i < 10 && call < 3; i++) await flushMicrotasks();
      expect(call).toBe(3);

      expect(await decryptSnapshot(disk.bytes, atRestKey.dek!)).toEqual(engine.export());
    } finally {
      vi.useRealTimers();
      delete (globalThis as any).window;
    }
  });
});
