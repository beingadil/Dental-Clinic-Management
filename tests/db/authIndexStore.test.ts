// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The auth index is the only thing that lets a password open the database, so
 * its store must survive both backends: a file beside the database on desktop,
 * one localStorage key in a browser tab. A corrupted index must read as
 * "absent", never crash the boot - the password screen can still rebuild it.
 */
const bridge = vi.hoisted(() => ({
  desktop: true,
  file: null as string | null,
}));

vi.mock('../../src/db/persistence', () => ({
  isDesktop: () => bridge.desktop,
  loadAuthIndexText: async () => bridge.file,
  saveAuthIndexText: async (text: string) => {
    bridge.file = text;
  },
}));

import { AUTH_INDEX_WEB_KEY, loadAuthIndex, saveAuthIndex } from '../../src/db/authIndexStore';

const index = {
  version: 1 as const,
  entries: [{ userId: 'u1', username: 'admin', salt: 'c2FsdA==', iterations: 600_000, wrappedKey: 'd3JhcHBlZA==' }],
};

beforeEach(() => {
  bridge.desktop = true;
  bridge.file = null;
  localStorage.clear();
});

describe('auth index store', () => {
  it('round-trips the index through the desktop bridge', async () => {
    expect(await loadAuthIndex()).toBeNull();
    await saveAuthIndex(index);
    expect((await loadAuthIndex())?.entries[0].username).toBe('admin');
  });

  it('treats a corrupted index as absent instead of crashing the boot', async () => {
    bridge.file = '{"broken":';
    expect(await loadAuthIndex()).toBeNull();
  });

  it('falls back to one localStorage key in the browser', async () => {
    bridge.desktop = false;
    expect(await loadAuthIndex()).toBeNull();
    await saveAuthIndex(index);
    expect(localStorage.getItem(AUTH_INDEX_WEB_KEY)).toContain('"username":"admin"');
    expect((await loadAuthIndex())?.entries[0].userId).toBe('u1');
  });
});
