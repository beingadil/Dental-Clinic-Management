import { describe, it, expect, beforeAll } from 'vitest';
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

  it('records a non-insert change without applying it (Phase B/C)', async () => {
    const a = await makeEngine();
    const b = await makeEngine();
    const transport = new FakeTransport();

    insertLab(a, 'lab-a3', 'Before');
    const first = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    await applySyncPackage(b, transport.files.get(first!.name)!, dek);

    a.run(`UPDATE labs SET name = 'After' WHERE id = 'lab-a3'`);
    const second = await exportSyncPackage(a, transport, dek, ensureDeviceId(b));
    const result = await applySyncPackage(b, transport.files.get(second!.name)!, dek);

    expect(result.deferred).toBe(1);
    expect(labName(b, 'lab-a3')).toBe('Before');
    // Kept in the archive so Phase B's Conflict Log can show/restore it.
    const archived = b.get<{ row_id: string; origin_device: string }>(
      `SELECT row_id, origin_device FROM sync_archive WHERE table_name = 'labs'`,
    );
    expect(archived?.row_id).toBe('["lab-a3"]');
    expect(archived?.origin_device).toBe(ensureDeviceId(a));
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
