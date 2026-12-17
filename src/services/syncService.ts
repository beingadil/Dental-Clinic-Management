import { SqliteEngine, type SqlValue, type TransactionApi } from '../db/engine';
import { decryptSnapshot, encryptSnapshot } from '../db/atRest';

/**
 * Two-way sync between clinic laptops - PHASE A: inserts only.
 *
 * The change log itself is written by the triggers in migration 040, so this
 * service only moves log rows between databases:
 *
 *   export: log rows with seq > last_export_seq -> live-row payloads ->
 *           sealed package -> transport -> advance last_export_seq
 *   apply:  open package -> (if unseen) replay its changes in ONE transaction
 *           -> record applied_through_seq for that peer
 *
 * Updates and deletes are deliberately NOT applied yet: they are recorded in
 * `sync_archive` and the package is still marked applied. Phase B adds LWW for
 * updates (with the archive as the Conflict Log), Phase C adds tombstones.
 * Insert-only apply is safe because it can only add rows, never overwrite.
 *
 * Sealing reuses the at-rest backup envelope (`encryptSnapshot` from
 * db/atRest.ts) with the clinic data key - no new crypto, and a package is
 * exactly as unreadable as a `.dentalbackup` without the keyring.
 */

export const SYNC_PACKAGE_MAGIC = 'DENTALSYNC';
export const SYNC_FORMAT_VERSION = 1;
export const SYNC_PACKAGE_EXTENSION = '.dsync';

export type SyncOp = 'insert' | 'update' | 'delete';

export interface SyncChange {
  /** __sync_log.seq on the origin device. */
  seq: number;
  table: string;
  /** JSON array of the row's primary-key values (json_array in the trigger). */
  rowId: string;
  op: SyncOp;
  /** Device the change first happened on, preserved across relays. */
  originDevice: string;
  changedAt: string;
  /** Full row at export time for insert/update; null for a delete (tombstone). */
  payload: Record<string, unknown> | null;
}

export interface SyncPackage {
  magic: string;
  formatVersion: number;
  /** Device that produced this package. */
  deviceId: string;
  /** Exclusive lower bound: changes are seq > fromSeq. */
  fromSeq: number;
  /** Inclusive upper bound: the whole package is one contiguous range. */
  toSeq: number;
  createdAt: string;
  changes: SyncChange[];
}

/**
 * The only external dependency: where sealed packages live (Google Drive's
 * `_sync` folder in the app). Kept minimal so tests are two engines and a Map.
 */
export interface SyncTransport {
  upload(name: string, data: Uint8Array): Promise<void>;
  list(): Promise<string[]>;
  download(name: string): Promise<Uint8Array>;
}

export interface SyncExportResult {
  name: string;
  fromSeq: number;
  toSeq: number;
  changes: number;
}

export interface SyncApplyResult {
  /** Insert changes written to this database. */
  applied: number;
  /** Already present, our own relayed change, or unusable entry. */
  skipped: number;
  /** Non-insert changes recorded for Phase B/C instead of applied. */
  deferred: number;
  /** True when the package was our own or had already been applied. */
  noop: boolean;
}

const SAFE_TABLE = /^[a-z_][a-z0-9_]*$/;

interface Queryable {
  all<T>(sql: string, params?: SqlValue[]): T[];
}

interface SyncLogRow {
  seq: number;
  table_name: string;
  row_id: string;
  op: SyncOp;
  origin_device: string;
  changed_at: string;
}

// --------------------------------------------------------------- device meta

function randomDeviceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** This install's device id, generated on first use (migration 040 seeds it). */
export function ensureDeviceId(engine: SqliteEngine): string {
  const existing = engine.scalar(`SELECT value FROM sync_meta WHERE key = 'device_id'`);
  if (typeof existing === 'string' && existing) return existing;
  const id = randomDeviceId();
  engine.run(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('device_id', ?)`, [id]);
  return id;
}

function lastExportSeq(engine: SqliteEngine): number {
  const raw = Number(engine.scalar(`SELECT value FROM sync_meta WHERE key = 'last_export_seq'`) ?? 0);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function setLastExportSeq(engine: SqliteEngine, seq: number): void {
  engine.run(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('last_export_seq', ?)`, [String(seq)]);
}

// ------------------------------------------------------------- package codec

export async function sealSyncPackage(pkg: SyncPackage, dek: CryptoKey): Promise<Uint8Array> {
  const json = JSON.stringify(pkg);
  return encryptSnapshot(new TextEncoder().encode(json), dek);
}

export async function unsealSyncPackage(sealed: Uint8Array, dek: CryptoKey): Promise<SyncPackage> {
  const opened = await decryptSnapshot(sealed, dek);
  if (!opened) {
    throw new Error('The sync package could not be opened - it was sealed with a different key or is corrupted.');
  }
  let parsed: SyncPackage;
  try {
    parsed = JSON.parse(new TextDecoder().decode(opened)) as SyncPackage;
  } catch {
    throw new Error('The sync package payload is not valid JSON.');
  }
  if (!parsed || parsed.magic !== SYNC_PACKAGE_MAGIC) {
    throw new Error('Not a Dental Solutions sync package.');
  }
  if (parsed.formatVersion > SYNC_FORMAT_VERSION) {
    throw new Error(
      `Sync package format v${parsed.formatVersion} is newer than this app supports (v${SYNC_FORMAT_VERSION}). ` +
        'Update the application first.',
    );
  }
  if (
    typeof parsed.deviceId !== 'string' ||
    !Number.isFinite(parsed.toSeq) ||
    !Array.isArray(parsed.changes)
  ) {
    throw new Error('The sync package is malformed.');
  }
  return parsed;
}

// ---------------------------------------------------------------- row access

function primaryKeyColumns(q: Queryable, table: string): string[] {
  const columns = q.all<{ name: string; pk: number }>(`PRAGMA table_info(${table})`);
  return columns
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => c.name);
}

function parseRowId(rowId: string): SqlValue[] | null {
  try {
    const values = JSON.parse(rowId) as unknown;
    if (!Array.isArray(values)) return null;
    return values as SqlValue[];
  } catch {
    return null;
  }
}

function whereClause(keys: string[]): string {
  return keys.map((column) => `${column} = ?`).join(' AND ');
}

/** The live row a log entry points at, or null when it is gone/unreadable. */
function readLiveRow(q: Queryable, table: string, rowId: string): Record<string, unknown> | null {
  if (!SAFE_TABLE.test(table)) return null;
  const keys = primaryKeyColumns(q, table);
  const values = parseRowId(rowId);
  if (!keys.length || !values || values.length !== keys.length) return null;
  return (
    q.all<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${whereClause(keys)} LIMIT 1`, values)[0] ?? null
  );
}

function rowExists(q: Queryable, table: string, rowId: string): boolean {
  return readLiveRow(q, table, rowId) !== null;
}

// ------------------------------------------------------------------- export

/**
 * Seals every pending change into one package and uploads it.
 *
 * `destinationDeviceId` is the peer the package is for: entries whose
 * origin_device is that peer are dropped (no echo - it made those changes).
 * last_export_seq advances only AFTER a successful upload, so a failed upload
 * is retried, never skipped. Returns null when nothing was pending (or
 * everything pending belonged to the destination).
 */
export async function exportSyncPackage(
  engine: SqliteEngine,
  transport: SyncTransport,
  dek: CryptoKey,
  destinationDeviceId?: string,
): Promise<SyncExportResult | null> {
  const deviceId = ensureDeviceId(engine);
  const fromSeq = lastExportSeq(engine);
  const rows = engine.all<SyncLogRow>(
    `SELECT seq, table_name, row_id, op, origin_device, changed_at
       FROM __sync_log WHERE seq > ? ORDER BY seq`,
    [fromSeq],
  );
  if (rows.length === 0) return null;
  const toSeq = Number(rows[rows.length - 1].seq);

  const changes: SyncChange[] = [];
  for (const row of rows) {
    if (destinationDeviceId && row.origin_device === destinationDeviceId) continue;
    changes.push({
      seq: Number(row.seq),
      table: row.table_name,
      rowId: row.row_id,
      op: row.op,
      originDevice: row.origin_device,
      changedAt: row.changed_at,
      // Identity only in the log: the payload is the LIVE row. A row deleted
      // after its insert logs reads as null here and is skipped on apply.
      payload: row.op === 'delete' ? null : readLiveRow(engine, row.table_name, row.row_id),
    });
  }

  if (changes.length === 0) {
    // Everything in the range belonged to the destination; covering the range
    // keeps the next package contiguous.
    setLastExportSeq(engine, toSeq);
    return null;
  }

  const pkg: SyncPackage = {
    magic: SYNC_PACKAGE_MAGIC,
    formatVersion: SYNC_FORMAT_VERSION,
    deviceId,
    fromSeq,
    toSeq,
    createdAt: new Date().toISOString(),
    changes,
  };
  const sealed = await sealSyncPackage(pkg, dek);
  const name = `${deviceId}-${fromSeq}-${toSeq}${SYNC_PACKAGE_EXTENSION}`;
  await transport.upload(name, sealed);
  setLastExportSeq(engine, toSeq);
  return { name, fromSeq, toSeq, changes: changes.length };
}

// -------------------------------------------------------------------- apply

const noopResult = (): SyncApplyResult => ({ applied: 0, skipped: 0, deferred: 0, noop: true });

/**
 * Applies one sealed package. Replaying the same package is a no-op:
 * sync_peers remembers how far each peer's log has been applied.
 */
export async function applySyncPackage(
  engine: SqliteEngine,
  sealed: Uint8Array,
  dek: CryptoKey,
): Promise<SyncApplyResult> {
  const deviceId = ensureDeviceId(engine);
  const pkg = await unsealSyncPackage(sealed, dek);
  if (pkg.deviceId === deviceId) return noopResult();

  const appliedThrough = Number(
    engine.scalar(`SELECT applied_through_seq FROM sync_peers WHERE peer_device_id = ?`, [pkg.deviceId]) ?? 0,
  );
  if (pkg.toSeq <= appliedThrough) return noopResult();

  const result: SyncApplyResult = { applied: 0, skipped: 0, deferred: 0, noop: false };
  engine.transaction((tx) => {
    // A package can list a child before its parent is reachable; check FKs at
    // COMMIT against the final state instead of per statement.
    tx.run('PRAGMA defer_foreign_keys = ON');
    // Attribute writes to the ORIGINAL device while replaying, so a later
    // export towards it can drop them (no echo) instead of bouncing forever.
    tx.run(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('applying_origin', ?)`, [pkg.deviceId]);

    for (const change of pkg.changes) {
      // Relayed change of our own: this database already has it.
      if (change.originDevice === deviceId) {
        result.skipped++;
        continue;
      }
      if (!SAFE_TABLE.test(change.table)) {
        result.skipped++;
        continue;
      }
      if (change.op === 'insert') {
        const outcome = applyInsert(tx, change);
        if (outcome === 'applied') result.applied++;
        else result.skipped++;
      } else {
        recordDeferred(tx, change);
        result.deferred++;
      }
    }

    tx.run(`DELETE FROM sync_meta WHERE key = 'applying_origin'`);
    tx.run(
      `INSERT INTO sync_peers (peer_device_id, applied_through_seq) VALUES (?, ?)
       ON CONFLICT(peer_device_id) DO UPDATE
         SET applied_through_seq = MAX(applied_through_seq, excluded.applied_through_seq)`,
      [pkg.deviceId, pkg.toSeq],
    );
  });
  return result;
}

function applyInsert(tx: TransactionApi, change: SyncChange): 'applied' | 'skipped' {
  const row = change.payload;
  if (!row) return 'skipped';
  if (rowExists(tx, change.table, change.rowId)) return 'skipped';

  const known = new Set(tx.all<{ name: string }>(`PRAGMA table_info(${change.table})`).map((c) => c.name));
  const entries = Object.entries(row).filter(([column]) => known.has(column));
  if (entries.length === 0) return 'skipped';

  // OR IGNORE, not a plain INSERT: a UNIQUE collision between two devices
  // (e.g. the same clinic name under different ids) must not wedge the whole
  // package forever. A row that did not land is archived below, not lost.
  tx.run(
    `INSERT OR IGNORE INTO ${change.table} (${entries.map(([column]) => column).join(', ')})
     VALUES (${entries.map(() => '?').join(', ')})`,
    entries.map(([, value]) => value as SqlValue),
  );
  if (rowExists(tx, change.table, change.rowId)) return 'applied';
  recordArchive(tx, change, null);
  return 'skipped';
}

/**
 * Phase A: non-insert changes are recorded, never applied.
 *
 * TODO(Phase B/C): an update becomes last-write-wins by changed_at with the
 * losing version in sync_archive; a delete applies only when its tombstone is
 * newer than the local row. Until then the incoming change and the current
 * local row are archived so the Conflict Log can show (and restore) exactly
 * what was deferred, and marking the package applied avoids duplicating the
 * record on every retry.
 */
function recordDeferred(tx: TransactionApi, change: SyncChange): void {
  recordArchive(tx, change, readLiveRow(tx, change.table, change.rowId));
}

function recordArchive(
  tx: TransactionApi,
  change: SyncChange,
  winner: Record<string, unknown> | null,
): void {
  tx.run(
    `INSERT INTO sync_archive (table_name, row_id, loser_json, winner_json, origin_device, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      change.table,
      change.rowId,
      JSON.stringify(change.payload),
      JSON.stringify(winner),
      change.originDevice,
      new Date().toISOString(),
    ],
  );
}

// --------------------------------------------------------------------- pull

/**
 * Applies every package currently on the transport, oldest range first per
 * device (seq 2 can depend on seq 1). Packages already applied are no-ops.
 */
export async function pullSyncPackages(
  engine: SqliteEngine,
  transport: SyncTransport,
  dek: CryptoKey,
): Promise<Array<SyncApplyResult & { name: string }>> {
  const names = (await transport.list()).sort(comparePackages);
  const results: Array<SyncApplyResult & { name: string }> = [];
  for (const name of names) {
    const sealed = await transport.download(name);
    results.push({ name, ...(await applySyncPackage(engine, sealed, dek)) });
  }
  return results;
}

function comparePackages(a: string, b: string): number {
  const pa = /^(.*)-(\d+)-(\d+)\.dsync$/.exec(a);
  const pb = /^(.*)-(\d+)-(\d+)\.dsync$/.exec(b);
  if (!pa || !pb) return a.localeCompare(b);
  return pa[1] === pb[1] ? Number(pa[2]) - Number(pb[2]) : pa[1].localeCompare(pb[1]);
}
