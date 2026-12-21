import initSqlJs from 'sql.js';
import { SqliteEngine, SqlJsStatic, DbError } from './engine';
import { seedDatabase } from './seeds';
import { runLegacyMigration } from './legacyMigrator';
import {
  backupDesktopFileNow, dropPreMigrationSnapshot, installAutoPersistence, isDesktop, loadSnapshot,
  wasLastSnapshotEncrypted,
} from './persistence';
import { setDatabase, getDatabase, isDatabaseReady, exportDatabaseBytes } from './core';
import { runIntegrityCheck } from './integrityCheck';
import { AtRestLockedError } from './atRest';

export { getDatabase, isDatabaseReady, exportDatabaseBytes };
let bootPromise: Promise<BootOutcome> | null = null;
let wasmLocator: ((file: string) => string) | null = null;
/**
 * One sql.js instance per session. The locked boot initializes the WASM, the
 * unlock boots again, and restores may boot a third time: each `initSqlJs`
 * call re-instantiates the module, so the first one is kept and reused.
 */
let sqlModule: Promise<SqlJsStatic> | null = null;

/**
 * What a boot produced.
 *
 * `locked` is a real outcome, not an error: the stored database is sealed and
 * no key is in memory, so the app shows the sign-in screen and boots again
 * once a password has unwrapped the key. `engine` is null exactly then - never
 * an empty engine, which autosave would write over the sealed file.
 */
export interface BootOutcome {
  engine: SqliteEngine | null;
  locked: boolean;
}

export interface BootOptions {
  /** Browser wasm locator (from ?url import or a vendored public path). Optional under Node/test. */
  locateFile?: (file: string) => string;
  /** The unlock right after a locked boot: reuse the bytes that boot read. */
  reuseLockedSnapshot?: boolean;
}

/** True after a boot stopped because the database needed a sign-in. */
let databaseLocked = false;
export function isDatabaseLocked(): boolean {
  return databaseLocked;
}

/**
 * The browser writer lock is held for the lifetime of the page, so it may be
 * requested once: asking again from the same tab (after the sign-in retries the
 * boot) would see the lock as taken and refuse to start the app against itself.
 */
let writerLockHeld = false;


/**
 * Browser build only: one tab owns the database.
 *
 * Two tabs are two writers over one IndexedDB snapshot with last-writer-wins,
 * which is a real way to lose a day's entries. The Web Locks API is the
 * standard cross-tab mutex; the lock is held for the lifetime of the page, and
 * a second tab is told to close the first instead of writing over it.
 *
 * Desktop needs no guard: the single-instance plugin stops a second process
 * before it can open the database. Browsers without Web Locks (very old) fall
 * through unguarded rather than refusing to start.
 */
export async function acquireBrowserWriterLock(): Promise<void> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (!locks?.request) return;
  await new Promise<void>((resolve, reject) => {
    void locks
      .request('dsw-sqlite-writer', { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(
            new DbError(
              'Dental Solutions is already open in another tab or window. Close it there, then reload this page.',
              'DB_OPEN',
            ),
          );
          return;
        }
        resolve();
        // Hold the lock for the lifetime of the page.
        return new Promise<void>(() => {});
      })
      .catch(() => {
        /* The held request never settles; its rejection is already handled. */
      });
  });
}

/**
 * Boots the local SQLite database:
 * 1. loads the sql.js WASM engine,
 * 2. restores the last persisted snapshot (if any),
 * 3. applies pending migrations,
 * 4. seeds defaults on first run,
 * 5. imports legacy localStorage data (one-time, generates a report),
 * 6. installs debounced autosave persistence.
 *
 * When the snapshot is sealed and no key is in memory, this resolves
 * `{ engine: null, locked: true }` instead of throwing: the sign-in screen
 * unwraps the key and calls this again (the rejected boot is not cached).
 */
export function initializeDatabase(options: BootOptions = {}): Promise<BootOutcome> {
  if (!bootPromise) {
    if (options.locateFile) wasmLocator = options.locateFile;
    bootPromise = (async () => {
      // One writer per browser origin: a second tab must not overwrite the
      // first one's snapshot (desktop is guarded by the single-instance mutex).
      if (!isDesktop() && !writerLockHeld) {
        await acquireBrowserWriterLock();
        writerLockHeld = true;
      }
      let engine: SqliteEngine;
      try {
        engine = await initEngineFromBytes(await loadSnapshot({ reuseLockedBytes: options.reuseLockedSnapshot }) ?? undefined, {
          backupBeforeMigration: true,
        });
      } catch (err) {
        /* Locked is a state, not a failure: the file is intact and the
           sign-in screen can open it. Other errors stay fatal. */
        if (err instanceof AtRestLockedError) {
          databaseLocked = true;
          bootPromise = null; // retry after a password unlocks the key
          return { engine: null, locked: true };
        }
        throw err;
      }
      databaseLocked = false;
      /* The sealed file has now opened once. Only here may the plaintext
         pre-migration copy go (see keepPreMigrationSnapshot). */
      if (wasLastSnapshotEncrypted()) await dropPreMigrationSnapshot();
      await seedDatabase();
      await runLegacyMigration();
      return { engine, locked: false };
    })().catch((err) => {
      bootPromise = null;
      throw new DbError(`Database boot failed: ${err instanceof Error ? err.message : String(err)}`, 'DB_OPEN', err);
    });
  }
  return bootPromise;
}

/**
 * Builds (or rebuilds) the live engine from raw SQLite bytes.
 * Used both by the normal boot (restoring the persisted snapshot) and by
 * backup restore (swapping in a `.dentalbackup` payload). Applies any
 * migrations the payload still needs, so older backups are upgraded safely.
 */
export async function initEngineFromBytes(
  bytes?: Uint8Array,
  opts: { backupBeforeMigration?: boolean } = {},
): Promise<SqliteEngine> {
  const init = (initSqlJs ?? null) as unknown as (cfg?: any) => Promise<SqlJsStatic>;
  // Thread the wasm locator through every engine build (boot AND backup
  // restore); without it sql.js resolves the .wasm relative to the JS bundle
  // and 404s in production builds.
  const SQL = await (sqlModule ??= init(wasmLocator ? { locateFile: wasmLocator } : undefined));
  const engine = await SqliteEngine.create(SQL, bytes);
  const { applied } = engine.migrate();
  /* Back up BEFORE anything can autosave over the file. Migrations run in
     memory, so the disk copy is still the pre-migration database here; the
     first snapshot write would replace it. Only the boot path asks for this -
     a restore already enforces its own safety snapshot. */
  if (applied.length > 0 && opts.backupBeforeMigration && bytes) {
    const saved = await backupDesktopFileNow();
    if (saved) {
      // eslint-disable-next-line no-console
      console.info(`[db] pre-migration backup saved: ${saved}`);
    } else if (isDesktop()) {
      /* Fail the boot rather than start autosaving over the only copy of the
         pre-migration database. Nothing has touched the disk file yet, so a
         retry after freeing space (or closing the program holding it) is safe. */
      throw new Error(
        'The database needs an upgrade, but a copy of it could not be saved first. ' +
          'Nothing was changed. Free up disk space (or close the program using the ' +
          'database file) and start the app again.',
      );
    }
  }
  // eslint-disable-next-line no-console
  console.info(
    `[db] SQLite ready — schema v${engine.scalar('SELECT MAX(version) FROM schema_migrations')}` +
      (applied.length ? ` (applied: ${applied.join(', ')})` : '')
  );
  setDatabase(engine);
  // Boot-time integrity self-check. Advisory, never fatal: the findings are
  // logged and the same verdict is re-runnable on demand from
  // Settings > Persistence Health. It does NOT throw, including on a restore —
  // backupService.ts already gates a swap on its own structural validation
  // (schema_migrations present + PRAGMA integrity_check ok), and this
  // referential pass would otherwise reject a valid older database that simply
  // predates one of the invariants.
  //
  // Deferred to idle: these are full-table scans (foreign_key_check, a GROUP BY
  // over journal_lines, NOT IN per child table) whose only consumer is a
  // console warning, so running them inline delayed first paint in proportion
  // to the database size. Same report, same log line, just after the UI is up.
  scheduleIntegrityReport(engine);
  installAutoPersistence(engine);
  return engine;
}

/**
 * Runs the advisory integrity scan off the boot path (see initEngineFromBytes).
 *
 * `requestIdleCallback` where the browser has it, a macrotask otherwise
 * (Node/jsdom tests, older WebViews). The verdict is advisory, so a database
 * closed or swapped by a restore before the callback fires must not surface
 * as an unhandled error.
 */
function scheduleIntegrityReport(engine: SqliteEngine): void {
  const run = () => {
    try {
      const integrity = runIntegrityCheck(engine);
      if (!integrity.ok) {
        const bad = integrity.findings
          .filter((f) => !f.ok)
          .map((f) => `${f.check}: ${f.detail}`)
          .join('; ');
        // eslint-disable-next-line no-console
        console.error(`[db] INTEGRITY CHECK WARNING at ${integrity.ranAt}: ${bad}`, integrity.findings);
      }
    } catch {
      /* Advisory only — never let a late scan break the app or the test run. */
    }
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2000 });
  else setTimeout(run, 0);
}

export type { SqliteEngine };

/**
 * Builds a transient in-memory engine for verification drills (restore
 * checks). Never touches the live global engine, its persistence, or the
 * snapshot store — the caller owns closing it.
 */
export async function createTransientEngine(bytes?: Uint8Array): Promise<SqliteEngine> {
  const engine = await createScratchEngine(bytes);
  engine.migrate();
  return engine;
}

/**
 * A bare in-memory engine with the pragmas the app opens databases with, but
 * WITHOUT migrations.
 *
 * `createTransientEngine` is the wrong tool for replaying a `.sql` dump: it
 * runs `migrate()` first, which creates the whole schema, and the dump's own
 * `CREATE TABLE` statements would then collide with tables that already exist.
 * The importer needs the opposite order — an empty database the dump builds.
 */
export async function createScratchEngine(bytes?: Uint8Array): Promise<SqliteEngine> {
  const init = (initSqlJs ?? null) as unknown as (cfg?: any) => Promise<SqlJsStatic>;
  const SQL = await init(wasmLocator ? { locateFile: wasmLocator } : undefined);
  return SqliteEngine.create(SQL, bytes);
}
