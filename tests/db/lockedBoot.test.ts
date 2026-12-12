import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Boot when the snapshot is sealed and no key is in memory.
 *
 * This is the every-reload state once encryption at rest is on: it must be a
 * first-class outcome (the sign-in screen opens the file) and never a crash -
 * and never an empty engine, because the next autosave would write it over the
 * only copy of the clinic's database. The recovery path (a retry once the key
 * exists) is what these tests pin.
 */
const state = vi.hoisted(() => ({
  /** Thrown by loadSnapshot while the session is locked. */
  locked: false,
  /** Any other load failure - must NOT be swallowed as "locked". */
  failure: null as Error | null,
  encrypted: false,
}));

vi.mock('../../src/db/persistence', () => ({
  isDesktop: () => true,
  backupDesktopFileNow: async () => null,
  installAutoPersistence: () => {},
  wasLastSnapshotEncrypted: () => state.encrypted,
  dropPreMigrationSnapshot: async () => {},
  loadSnapshot: async () => {
    /* Imported here, not at the top of the file: vi.resetModules() gives the
       boot its own module registry, and instanceof only holds against the
       class instance from THAT registry. */
    if (state.locked) {
      const { AtRestLockedError } = await import('../../src/db/atRest');
      throw new AtRestLockedError();
    }
    if (state.failure) throw state.failure;
    return null; // a fresh database: the second boot opens an empty engine
  },
}));

/* The boot's post-open work is covered elsewhere; here only the lock decision
   matters, and these would drag the whole app schema into the test. */
vi.mock('../../src/db/seeds', () => ({ seedDatabase: async () => {} }));
vi.mock('../../src/db/legacyMigrator', () => ({ runLegacyMigration: async () => ({ ran: false, tables: {} }) }));

beforeEach(() => {
  vi.resetModules();
  state.locked = false;
  state.failure = null;
  state.encrypted = false;
});

describe('locked boot', () => {
  it('reports a locked boot instead of crashing, then boots once the key is in memory', async () => {
    const { initializeDatabase, isDatabaseLocked } = await import('../../src/db/index');

    state.locked = true;
    const first = await initializeDatabase();
    expect(first.locked).toBe(true);
    expect(first.engine).toBeNull();
    expect(isDatabaseLocked()).toBe(true);

    // The sign-in screen unwrapped the key; the boot runs again.
    state.locked = false;
    const second = await initializeDatabase();
    expect(second.locked).toBe(false);
    expect(second.engine).not.toBeNull();
    expect(isDatabaseLocked()).toBe(false);
  });

  it('still fails the boot on a real read error - locked is not a catch-all', async () => {
    const { initializeDatabase } = await import('../../src/db/index');
    state.failure = new Error('The database could not be decrypted with this account.');

    const error = await initializeDatabase().catch((err: unknown) => err);
    // Name/code, not instanceof: the reset module registry owns a new class.
    expect((error as Error).name).toBe('DbError');
    expect((error as { code?: string }).code).toBe('DB_OPEN');
    expect((error as Error).message).toContain('could not be decrypted');
  });
});
