import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { generateDek, isEncryptedSnapshot } from '../../src/db/atRest';
import {
  applySyncPackage,
  ensureDeviceId,
  exportSyncPackage,
  pullSyncPackages,
  sealSyncPackage,
  unsealSyncPackage,
  SYNC_PACKAGE_MAGIC,
  type SyncPackage,
  pruneSyncPackages,
  publishSyncManifest,
  runSyncCycle,
  startAutoSync,
  type AutoSyncStatus,
  type SyncTransport,
} from '../../src/services/syncService';

/**
 * Phase A of two-way sync: the change log records writes, export seals the
 * pending range into a package, apply replays insert changes on the peer.
 *
 * The transport is the only external dependency, so the whole exchange is
 * exercised here with an in-memory implementation standing in for Drive.
 * Two fully migrated in-memory engines are the two laptops.
 */
class FakeTransport implements SyncTransport {
  readonly files = new Map<string, Uint8Array>();

  async upload(name: string, data: Uint8Array): Promise<void> {
    this.files.set(name, data);
  }

  async list(): Promise<string[]> {
    return [...this.files.keys()];
  }

  async download(name: string): Promise<Uint8Array> {
    const file = this.files.get(name);
    if (!file) throw new Error(`No such package: ${name}`);
    return file;
  }

  async remove(name: string): Promise<void> {
    this.files.delete(name);
  }
}

let SQL: any;
let dek: CryptoKey;

beforeAll(async () => {
  SQL = await initSqlJs();
  dek = await generateDek();
});

async function makeEngine(): Promise<SqliteEngine> {
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  return engine;
}

const insertLab = (e: SqliteEngine, id: string, name: string) =>
  e.run(`INSERT INTO labs (id, name, created_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')`, [id, name]);

const labName = (e: SqliteEngine, id: string) => e.scalar('SELECT name FROM labs WHERE id = ?', [id]);

/**
 * The trigger stamps changed_at with millisecond precision, so two edits made
 * back-to-back can share one stamp and LWW (strictly newer wins) would see a
 * tie. A few milliseconds between the two devices' edits makes the order real.
 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Inserts a lab on A and ships it to B, so a later edit on either side is a
 *  genuine second change of the same row (the LWW case), not a first insert. */
async function shareLab(a: SqliteEngine, b: SqliteEngine, transport: FakeTransport, id: string, name: string) {
  insertLab(a, id, name);
  const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
  await applySyncPackage(b, transport.files.get(sent!.name)!, dek);
}

describe('syncService (Phase A: inserts only)', () => {
  it('exports a sealed package whose insert applies on the peer', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();
    insertLab(a, 'lab-a1', 'Alpha Lab');

    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    expect(sent).not.toBeNull();
    expect(sent!.changes).toBe(1);
    expect(transport.files.size).toBe(1);

    const result = await applySyncPackage(b, transport.files.get(sent!.name)!, dek);
    expect(result.applied).toBe(1);
    expect(labName(b, 'lab-a1')).toBe('Alpha Lab');
  });

  it('makes a replayed package a no-op', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();
    insertLab(a, 'lab-a2', 'Replay Lab');
    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    const sealed = transport.files.get(sent!.name)!;

    await applySyncPackage(b, sealed, dek);
    const logBefore = b.rowCount('__sync_log');

    const replay = await applySyncPackage(b, sealed, dek);
    expect(replay.applied).toBe(0);
    expect(replay.deferred).toBe(0);
    expect(b.rowCount('__sync_log')).toBe(logBefore);
    expect(b.scalar('SELECT COUNT(*) FROM labs WHERE id = ?', ['lab-a2'])).toBe(1);
  });

  it('never sends a package back to its origin', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();
    const deviceB = ensureDeviceId(b);

    insertLab(b, 'lab-b1', 'Bravo Lab');
    const fromB = await exportSyncPackage(b, transport, dek, ensureDeviceId(a));
    expect(fromB).not.toBeNull();
    await applySyncPackage(a, transport.files.get(fromB!.name)!, dek);
    expect(labName(a, 'lab-b1')).toBe('Bravo Lab');

    // A now holds B's change (relayed). Exporting A -> B must not echo it back.
    const echo = await exportSyncPackage(a, transport, dek, deviceB);
    expect(echo).toBeNull();
  });

  it('seals packages with the backup envelope so they round-trip', async () => {
    const pkg: SyncPackage = {
      magic: SYNC_PACKAGE_MAGIC,
      formatVersion: 1,
      deviceId: 'dev-1',
      fromSeq: 0,
      toSeq: 7,
      createdAt: '2026-12-17T00:00:00.000Z',
      changes: [
        {
          seq: 7,
          table: 'labs',
          rowId: '["lab-1"]',
          op: 'insert',
          originDevice: 'dev-1',
          changedAt: '2026-12-17T00:00:00.000Z',
          payload: { id: 'lab-1', name: 'Alpha' },
        },
      ],
    };

    const sealed = await sealSyncPackage(pkg, dek);
    expect(isEncryptedSnapshot(sealed)).toBe(true);
    await expect(unsealSyncPackage(sealed, dek)).resolves.toEqual(pkg);

    const otherKey = await generateDek();
    await expect(unsealSyncPackage(sealed, otherKey)).rejects.toThrow();
  });

  it('applies a newer delete and archives the removed row (Phase C)', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();

    insertLab(a, 'lab-a3', 'Before');
    const first = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    await applySyncPackage(b, transport.files.get(first!.name)!, dek);

    a.run(`DELETE FROM labs WHERE id = 'lab-a3'`);
    const second = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    const result = await applySyncPackage(b, transport.files.get(second!.name)!, dek);

    expect(result.applied).toBe(1);
    expect(labName(b, 'lab-a3')).toBeFalsy();
    // The removed row is kept in the archive so the Conflict Log can show it.
    const archived = b.get<{ row_id: string; origin_device: string; loser_json: string | null }>(
      `SELECT row_id, origin_device, loser_json FROM sync_archive WHERE table_name = 'labs'`,
    );
    expect(archived?.row_id).toBe('["lab-a3"]');
    expect(archived?.origin_device).toBe(ensureDeviceId(a));
  });

  it('keeps a newer local edit when an older delete arrives', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();

    insertLab(a, 'lab-a4', 'Original');
    const first = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    await applySyncPackage(b, transport.files.get(first!.name)!, dek);

    a.run(`DELETE FROM labs WHERE id = 'lab-a4'`);
    const second = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));

    // B edits the same row AFTER A made the tombstone.
    await new Promise((r) => setTimeout(r, 5));
    b.run(`UPDATE labs SET name = 'Edited on B' WHERE id = 'lab-a4'`);

    await applySyncPackage(b, transport.files.get(second!.name)!, dek);
    expect(labName(b, 'lab-a4')).toBe('Edited on B');
  });

  it('a sync cycle converges both laptops', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();

    insertLab(a, 'lab-c1', 'From A');
    insertLab(b, 'lab-c2', 'From B');

    await runSyncCycle(a, transport, dek);
    await runSyncCycle(b, transport, dek);
    await runSyncCycle(a, transport, dek);

    expect(labName(b, 'lab-c1')).toBe('From A');
    expect(labName(a, 'lab-c2')).toBe('From B');
    // No echo: the log did not grow by re-importing our own changes forever.
    const logRows = Number(a.scalar('SELECT COUNT(*) FROM __sync_log') ?? 0);
    await runSyncCycle(a, transport, dek);
    expect(Number(a.scalar('SELECT COUNT(*) FROM __sync_log') ?? 0)).toBe(logRows);
  });

  it('prunes only packages every consumer has applied', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();

    insertLab(a, 'lab-p9', 'Keep me');
    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));

    // B has not applied it: nothing may be pruned.
    expect(await pruneSyncPackages(transport, b)).toBe(0);
    expect(transport.files.has(sent!.name)).toBe(true);

    await applySyncPackage(b, transport.files.get(sent!.name)!, dek);
    await publishSyncManifest(transport, b);

    expect(await pruneSyncPackages(transport, b)).toBe(1);
    expect(transport.files.has(sent!.name)).toBe(false);
  });

  it('pulls every unseen package through the transport', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();
    insertLab(a, 'lab-p1', 'Pull One');
    await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    insertLab(a, 'lab-p2', 'Pull Two');
    await exportSyncPackage(a, transport, dek, ensureDeviceId(b));

    const results = await pullSyncPackages(b, transport, dek);
    expect(results.filter((r) => r.applied > 0)).toHaveLength(2);
    expect(labName(b, 'lab-p1')).toBe('Pull One');
    expect(labName(b, 'lab-p2')).toBe('Pull Two');
  });
});

describe('syncService (Phase B: updates with last-write-wins)', () => {
  it('applies the newer update and archives the losing row', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();
    await shareLab(a, b, transport, 'lab-lww1', 'Original');

    // B edits first, A edits after: A's stamp is the newest.
    b.run(`UPDATE labs SET name = 'Edited on B' WHERE id = 'lab-lww1'`);
    await tick();
    a.run(`UPDATE labs SET name = 'Edited on A' WHERE id = 'lab-lww1'`);

    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    const result = await applySyncPackage(b, transport.files.get(sent!.name)!, dek);

    expect(result.applied).toBe(1);
    expect(result.deferred).toBe(0);
    expect(labName(b, 'lab-lww1')).toBe('Edited on A');

    const archived = b.get<{ loser_json: string; winner_json: string; origin_device: string; at: string }>(
      `SELECT loser_json, winner_json, origin_device, at FROM sync_archive
        WHERE table_name = 'labs' AND row_id = '["lab-lww1"]'`,
    );
    expect(JSON.parse(archived!.loser_json).name).toBe('Edited on B');
    expect(JSON.parse(archived!.winner_json).name).toBe('Edited on A');
    expect(archived!.origin_device).toBe(ensureDeviceId(a));
    expect(archived!.at).toBeTruthy();
  });

  it('skips an older update and archives nothing', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();
    await shareLab(a, b, transport, 'lab-lww2', 'Original');

    // A edits first and its package is sealed...
    a.run(`UPDATE labs SET name = 'Stale from A' WHERE id = 'lab-lww2'`);
    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    await tick();
    // ...then B edits the same row: B's local change is newer than the package.
    b.run(`UPDATE labs SET name = 'Fresh on B' WHERE id = 'lab-lww2'`);

    const result = await applySyncPackage(b, transport.files.get(sent!.name)!, dek);

    expect(result.applied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(labName(b, 'lab-lww2')).toBe('Fresh on B');
    expect(b.rowCount('sync_archive')).toBe(0);
  });

  it('treats an insert over an existing row as an update (newer wins, loser archived)', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();

    insertLab(b, 'lab-dup', 'Local on B');
    await tick();
    insertLab(a, 'lab-dup', 'Remote on A');

    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    const result = await applySyncPackage(b, transport.files.get(sent!.name)!, dek);

    expect(result.applied).toBe(1);
    expect(labName(b, 'lab-dup')).toBe('Remote on A');
    const archived = b.get<{ loser_json: string; winner_json: string }>(
      `SELECT loser_json, winner_json FROM sync_archive WHERE table_name = 'labs' AND row_id = '["lab-dup"]'`,
    );
    expect(JSON.parse(archived!.loser_json).name).toBe('Local on B');
    expect(JSON.parse(archived!.winner_json).name).toBe('Remote on A');
  });

  it('keeps the local row when an insert-over-existing is older', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();

    insertLab(a, 'lab-dup2', 'Remote on A');
    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    await tick();
    insertLab(b, 'lab-dup2', 'Local on B');

    const result = await applySyncPackage(b, transport.files.get(sent!.name)!, dek);

    expect(result.applied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(labName(b, 'lab-dup2')).toBe('Local on B');
    expect(b.rowCount('sync_archive')).toBe(0);
  });

  it('writes the winning row exactly as received (no recomputed columns)', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();
    await shareLab(a, b, transport, 'lab-lww3', 'Original');

    // A money column and a text column, both written by A.
    b.run(`UPDATE labs SET name = 'Local' WHERE id = 'lab-lww3'`);
    await tick();
    a.run(`UPDATE labs SET name = 'Exact', opening_balance = 1234.56 WHERE id = 'lab-lww3'`);

    const sent = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    await applySyncPackage(b, transport.files.get(sent!.name)!, dek);

    const row = b.get<{ name: string; opening_balance: number }>(
      'SELECT name, opening_balance FROM labs WHERE id = ?',
      ['lab-lww3'],
    );
    expect(row).toEqual({ name: 'Exact', opening_balance: 1234.56 });
  });
});

describe('startAutoSync (Phase D cadence)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const cycle = { sent: null, applied: 0, pruned: 0 };

  it('runs immediately, then on the interval and on reconnect, without overlap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(async () => {
      await gate;
      return cycle;
    });
    const target = new EventTarget();
    const states: string[] = [];

    const stop = startAutoSync({
      run,
      intervalMs: 1000,
      windowTarget: target,
      onStatus: (status: AutoSyncStatus) => states.push(status.state),
    });

    // Immediate run, held open by the gate.
    expect(run).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['running']);

    // An interval tick while it is still running is dropped: no overlap.
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(1);

    // Reconnect is dropped for the same reason.
    target.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    // Finish the first run: the next tick starts a second one.
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toContain('ok');
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);

    // Stop cancels both the interval and the online listener.
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    target.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('reports a failed run instead of throwing out of the timer', async () => {
    const run = vi.fn(async () => {
      throw new Error('offline');
    });
    const statuses: AutoSyncStatus[] = [];

    startAutoSync({
      run,
      intervalMs: 1000,
      windowTarget: null,
      onStatus: (status) => statuses.push(status),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)?.state).toBe('error');
    expect(statuses.at(-1)?.error).toBe('offline');

    // The cadence keeps going after a failure.
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
