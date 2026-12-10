// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The in-memory half of encryption at rest: a password unlocks the data key
 * for the session, every exit drops it, and a user's key is (re)wrapped from
 * a password we just handled. The index store is mocked - its file/browser
 * backends are covered by authIndexStore.test.ts.
 */
const file = vi.hoisted(() => ({ index: null as AuthIndex | null }));
vi.mock('../../src/db/authIndexStore', () => ({
  loadAuthIndex: async () => file.index,
  saveAuthIndex: async (next: AuthIndex) => { file.index = next; },
}));

import type { AuthIndex } from '../../src/db/atRest';
import { generateDek, wrapDekForUser } from '../../src/db/atRest';
import { unlockAtRest, currentDek, lockAtRest, ensureUserKey, rewrapAtRest } from '../../src/db/atRestSession';

beforeEach(() => {
  file.index = null;
  lockAtRest();
});

describe('at-rest session', () => {
  it('unlocks with the right password and locks again on demand', async () => {
    const dek = await generateDek();
    file.index = { version: 1, entries: [await wrapDekForUser(dek, 'u1', 'admin', 'correct horse')] };

    expect(await unlockAtRest('admin', 'wrong')).toBe('wrong-password');
    expect(currentDek()).toBeNull();
    expect(await unlockAtRest('admin', 'correct horse')).toBe('ok');
    expect(currentDek()).not.toBeNull();
    lockAtRest();
    expect(currentDek()).toBeNull();
  });

  it('reports a user with no key instead of pretending to unlock', async () => {
    file.index = { version: 1, entries: [] };
    expect(await unlockAtRest('admin', 'whatever')).toBe('no-key');
  });

  it('adds a key for a new user and rewraps on password change', async () => {
    await ensureUserKey('u1', 'admin', 'first-password');
    expect(await unlockAtRest('admin', 'first-password')).toBe('ok');
    expect(await rewrapAtRest('admin', 'first-password', 'second-password')).toBe(true);
    lockAtRest();
    expect(await unlockAtRest('admin', 'first-password')).toBe('wrong-password');
    expect(await unlockAtRest('admin', 'second-password')).toBe('ok');
  });

  it('never mints a SECOND data key while another user already has one', async () => {
    /* A locked session, and an index that belongs to someone else. Adding this
       user must fail: a fresh key here would orphan the encrypted database. */
    const dek = await generateDek();
    file.index = { version: 1, entries: [await wrapDekForUser(dek, 'u1', 'admin', 'admin-password')] };

    expect(await ensureUserKey('u2', 'imran', 'imran-password')).toBe(false);
    expect(file.index.entries).toHaveLength(1);
    expect(file.index.entries[0].username).toBe('admin');
  });

  it('wraps the same key for a second user once the first has unlocked it', async () => {
    await ensureUserKey('u1', 'admin', 'admin-password');
    expect(await unlockAtRest('admin', 'admin-password')).toBe('ok');
    expect(await ensureUserKey('u2', 'imran', 'imran-password')).toBe(true);

    lockAtRest();
    expect(await unlockAtRest('imran', 'imran-password')).toBe('ok');
    expect(await unlockAtRest('admin', 'admin-password')).toBe('ok');
  });
});
