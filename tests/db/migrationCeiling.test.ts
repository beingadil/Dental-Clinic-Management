import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine, DbError } from '../../src/db/engine';
import { MIGRATIONS } from '../../src/db/migrations';
import { initEngineFromBytes } from '../../src/db';

/**
 * DATA-03 / SCH-13: a database migrated by a newer build must be refused, not
 * booted. Booting it loses columns the running build does not know about: the
 * first collection sync rewrites every table with this build's column list,
 * and the ledger then still claims the newer migrations ran, so re-upgrading
 * never puts the columns back.
 */

const LATEST = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
});

/** A fully migrated engine with one fake ledger row from "the future". */
async function engineFromNewerBuild(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  engine.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', [
    LATEST + 1,
    'written by a newer build',
    '2026-12-18T00:00:00Z',
  ]);
  return engine;
}

describe('schema version ceiling', () => {
  it('refuses to migrate a database whose ledger is newer than this build', async () => {
    const engine = await engineFromNewerBuild();

    let caught: unknown;
    try {
      engine.migrate();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DbError);
    expect((caught as DbError).code).toBe('DB_OPEN');
    expect((caught as Error).message).toMatch(/newer version/i);
    expect((caught as Error).message).toContain(String(LATEST + 1));
    expect((caught as Error).message).toContain(String(LATEST));
  });

  it('does not apply any migration when the ceiling is exceeded', async () => {
    const engine = await engineFromNewerBuild();
    // Pretend the file stopped halfway: only the future row exists, none of
    // this build's migrations are in the ledger. The guard must fire before
    // the loop would replay all of them.
    engine.run('DELETE FROM schema_migrations WHERE version <= ?', [LATEST]);

    expect(() => engine.migrate()).toThrow(/newer version/i);
    expect(engine.scalar('SELECT COUNT(*) FROM schema_migrations WHERE version <= ?', [LATEST])).toBe(0);
  });

  it('refuses to boot bytes from a newer database', async () => {
    const engine = await engineFromNewerBuild();
    const bytes = engine.export();
    engine.close();

    await expect(initEngineFromBytes(bytes)).rejects.toThrow(/newer version/i);
  });

  it('still boots an ordinary database from this build', async () => {
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    const bytes = engine.export();
    engine.close();

    const booted = await initEngineFromBytes(bytes);
    expect(booted.scalar('SELECT MAX(version) FROM schema_migrations')).toBe(LATEST);
    booted.close();
  });
});
