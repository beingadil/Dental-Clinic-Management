// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { acquireBrowserWriterLock } from '../../src/db';

/**
 * Browser build only: two tabs are two writers over one IndexedDB snapshot,
 * so the second tab must be refused with a clear message instead of
 * overwriting the first (desktop is guarded by the single-instance mutex).
 */

const fakeLocks = (lock: object | null) => {
  (navigator as unknown as { locks?: unknown }).locks = {
    request: (_name: string, _opts: unknown, cb: (l: unknown) => Promise<void>) => {
      void cb(lock);
      // The real held request never settles.
      return new Promise(() => {});
    },
  };
};

afterEach(() => {
  delete (navigator as unknown as { locks?: unknown }).locks;
});

describe('browser writer lock', () => {
  it('refuses a second tab with a clear message', async () => {
    fakeLocks(null);
    await expect(acquireBrowserWriterLock()).rejects.toThrow(/already open in another tab/);
  });

  it('proceeds when it is the only tab', async () => {
    fakeLocks({ name: 'dsw-sqlite-writer' });
    await expect(acquireBrowserWriterLock()).resolves.toBeUndefined();
  });

  it('falls through when the browser has no Web Locks', async () => {
    await expect(acquireBrowserWriterLock()).resolves.toBeUndefined();
  });
});
