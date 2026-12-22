import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { MIGRATIONS, SYNC_ARCHIVE_CAP } from '../../src/db/migrations';
import { compactSyncBookkeeping } from '../../src/services/syncService';

/**
 * 045: the sync change log and the Conflict Log grew without bound, and the
 * whole collection mirror rewrites rows on every save. Migration 045 keeps
 * only the newest log entry per row, caps sync_archive, and the engine's
 * post-migration VACUUM returns the freed pages to the file.
 */

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
});

async function v44Engine(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS.slice(0, 44)); // exactly the pre-045 world
  return engine;
}

const insertLab = (e: SqliteEngine, id: string, name: string) =>
  e.run(`INSERT INTO labs (id, name, created_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')`, [id, name]);

const addArchiveRows = (e: SqliteEngine, count: number) => {
  for (let i = 0; i < count; i++) {
    e.run(
      `INSERT INTO sync_archive (table_name, row_id, loser_json, winner_json, origin_device, at)
       VALUES ('labs', ?, '{}', '{}', 'dev-a', '2026-01-01T00:00:00.000Z')`,
      [`["row-${i}"]`],
    );
  }
};

describe('migration 045 — sync bookkeeping is bounded', () => {
  it('keeps one log entry per row, the tombstone and the newest stamp', async () => {
    const e = await v44Engine();
    insertLab(e, 'lab-1', 'First');
    for (const name of ['Second', 'Third', 'Fourth']) {
      e.run('UPDATE labs SET name = ? WHERE id = ?', [name, 'lab-1']);
    }
    insertLab(e, 'lab-gone', 'Temporary');
    e.run('DELETE FROM labs WHERE id = ?', ['lab-gone']);

    const before = e.rowCount('__sync_log');
    expect(before).toBe(6); // 4 changes of lab-1 + insert and delete of lab-gone

    e.migrate();

    // One entry per row: the newest change of lab-1 and the delete tombstone.
    expect(e.rowCount('__sync_log')).toBe(2);
    expect(
      e.scalar(`SELECT op FROM __sync_log WHERE table_name = 'labs' AND row_id = '["lab-gone"]'`),
    ).toBe('delete');
    const kept = e.get<{ seq: number; changed_at: string }>(
      `SELECT seq, changed_at FROM __sync_log WHERE table_name = 'labs' AND row_id = '["lab-1"]'`,
    );
    const newest = e.get<{ seq: number; changed_at: string }>(
      `SELECT MAX(seq) AS seq, changed_at FROM __sync_log WHERE table_name = 'labs' AND row_id = '["lab-1"]'`,
    );
    expect(kept?.seq).toBe(newest?.seq);
  });

  it('caps the Conflict Log to the newest entries and compacts the file', async () => {
    const e = await v44Engine();
    addArchiveRows(e, SYNC_ARCHIVE_CAP + 100);
    const before = (e as unknown as { db: any }).db.export().length;

    e.migrate();

    expect(e.rowCount('sync_archive')).toBe(SYNC_ARCHIVE_CAP);
    // The surviving rows are the newest ones (row-0 .. row-99 were the oldest).
    expect(
      e.scalar(`SELECT COUNT(*) FROM sync_archive WHERE row_id IN ('["row-0"]', '["row-99"]')`),
    ).toBe(0);
    expect(
      e.scalar(`SELECT COUNT(*) FROM sync_archive WHERE row_id = '["row-599"]'`),
    ).toBe(1);
    // The migration applied, so the engine compacted the freed pages away.
    const after = (e as unknown as { db: any }).db.export().length;
    expect(after).toBeLessThan(before);
  });

  it('stamps schema_version 45', async () => {
    const e = await v44Engine();
    e.migrate();
    const row = e.get<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'");
    expect(row?.value).toBe('45');
  });
});

describe('compactSyncBookkeeping', () => {
  it('drops older repeats but keeps the rows pending export and the LWW stamp', async () => {
    const e = await SqliteEngine.create(SQL, null);
    e.migrate();
    insertLab(e, 'lab-1', 'A');
    e.run(`UPDATE labs SET name = 'B' WHERE id = 'lab-1'`);
    e.run(`UPDATE labs SET name = 'C' WHERE id = 'lab-1'`);
    insertLab(e, 'lab-2', 'Gone');
    e.run(`DELETE FROM labs WHERE id = 'lab-2'`);
    addArchiveRows(e, SYNC_ARCHIVE_CAP + 5);

    const stamp = e.scalar(
      `SELECT changed_at FROM __sync_log WHERE seq = (SELECT MAX(seq) FROM __sync_log WHERE table_name = 'labs' AND row_id = '["lab-1"]')`,
    );
    const result = compactSyncBookkeeping(e);

    expect(result.logRows).toBe(3); // 3 changes of lab-1 + 2 of lab-2 -> 2 kept
    expect(result.archiveRows).toBe(5);
    expect(e.rowCount('__sync_log')).toBe(2);
    expect(e.rowCount('sync_archive')).toBe(SYNC_ARCHIVE_CAP);
    const kept = e.get<{ seq: number; changed_at: string }>(
      `SELECT seq, changed_at FROM __sync_log WHERE table_name = 'labs' AND row_id = '["lab-1"]'`,
    );
    expect(kept?.changed_at).toBe(stamp);
    expect(
      e.scalar(`SELECT op FROM __sync_log WHERE table_name = 'labs' AND row_id = '["lab-2"]'`),
    ).toBe('delete');
  });
});
