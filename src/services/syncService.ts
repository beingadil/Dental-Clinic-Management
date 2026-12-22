import { SqliteEngine, type SqlValue, type TransactionApi } from '../db/engine';
import { decryptSnapshot, encryptSnapshot } from '../db/atRest';
import { SYNC_ARCHIVE_CAP_SQL, SYNC_LOG_COMPACT_SQL } from '../db/migrations';

/**
 * Two-way sync between clinic laptops - PHASES A/B: inserts and updates.
 *
 * The change log itself is written by the triggers in migration 040, so this
 * service only moves log rows between databases:
 *
 *   export: log rows with seq > last_export_seq -> live-row payloads ->
 *           sealed package -> transport -> advance last_export_seq
 *   apply:  open package -> (if unseen) replay its changes in ONE transaction
 *           -> record applied_through_seq for that peer
 *
 * Inserts and updates are both replayed as "the row exactly as received", with
 * same-row conflicts resolved by last-write-wins on changed_at: the winner is
 * written, the losing row is kept in `sync_archive` (the Conflict Log). Deletes
 * are still only archived - Phase C adds tombstones.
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
  /** Deletes one object - used only by retention, for fully-consumed packages. */
  remove(name: string): Promise<void>;
}

export interface SyncExportResult {
  name: string;
  fromSeq: number;
  toSeq: number;
  changes: number;
}

export interface SyncApplyResult {
  /** Changes written to this database (inserts and LWW-winning updates). */
  applied: number;
  /** Already present and older, our own relayed change, or unusable entry. */
  skipped: number;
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

/**
 * A restored database carries the OTHER install's sync identity (device id,
 * peer watermarks, export watermark). Re-derive a fresh one so this install
 * does not keep exporting the old device's history under its name: a new
 * device id, no peer watermarks, and the export watermark at the current head
 * (the restored history already lives on the peers that produced it).
 */
export function resetSyncIdentity(engine: SqliteEngine): string {
  const id = randomDeviceId();
  const head = Number(engine.scalar('SELECT COALESCE(MAX(seq), 0) FROM __sync_log') ?? 0);
  engine.run(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('device_id', ?)`, [id]);
  engine.run(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('last_export_seq', ?)`, [String(head)]);
  engine.run('DELETE FROM sync_peers');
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

const noopResult = (): SyncApplyResult => ({ applied: 0, skipped: 0, noop: true });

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

  const result: SyncApplyResult = { applied: 0, skipped: 0, noop: false };
  engine.transaction((tx) => {
    // A package can list a child before its parent is reachable; check FKs at
    // COMMIT against the final state instead of per statement.
    tx.run('PRAGMA defer_foreign_keys = ON');
    // Attribute writes to the ORIGINAL device while replaying, so a later
    // export towards it can drop them (no echo) instead of bouncing forever.
    tx.run(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('applying_origin', ?)`, [pkg.deviceId]);

    // The LWW baseline per row, read once before this package touches it.
    const seen = new Map<string, string | null>();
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
      const outcome =
        change.op === 'delete' ? applyDelete(tx, change, seen) : applyUpsert(tx, change, seen);
      if (outcome === 'applied') result.applied++;
      else result.skipped++;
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

/** ISO stamps from the triggers sort lexicographically, but a package may
 *  carry another shape; parsing first keeps the comparison honest. Ties are
 *  not "newer": the local row stays. */
function isNewer(incoming: string, local: string | null): boolean {
  if (!local) return true;
  const a = Date.parse(incoming);
  const b = Date.parse(local);
  if (Number.isFinite(a) && Number.isFinite(b)) return a > b;
  return incoming > local;
}

/**
 * Replays an insert or update with last-write-wins.
 *
 * The local row's latest change is the newest __sync_log stamp for that row -
 * the log is trigger-written, so a local edit and every relayed peer change
 * are both in it. `seen` remembers the newest stamp this package already
 * applied to the row: applying writes a log row stamped "now" (see
 * restampLogEntry), which must not make the package's own later changes look
 * old.
 */
function applyUpsert(
  tx: TransactionApi,
  change: SyncChange,
  seen: Map<string, string | null>,
): 'applied' | 'skipped' {
  const incoming = change.payload;
  if (!incoming) return 'skipped';

  const local = readLiveRow(tx, change.table, change.rowId);
  /* The clock is consulted even when the row is ABSENT: a row deleted by a
     peer leaves a tombstone in the log, and an older insert/update package
     must not resurrect it. (A never-seen row has no baseline and goes in.)
     An insert for a row that already exists is an update in disguise: same
     row, same LWW rule. */
  const baseline = baselineFor(tx, change, seen);
  if (!isNewer(change.changedAt, baseline)) return 'skipped';
  if (!local) return insertRow(tx, change, incoming);
  if (!overwriteRow(tx, change, incoming, local)) return 'skipped';
  seen.set(`${change.table}\u0000${change.rowId}`, change.changedAt);
  return 'applied';
}

/** The local row's latest change stamp (see applyUpsert), cached per package. */
function baselineFor(
  tx: TransactionApi,
  change: SyncChange,
  seen: Map<string, string | null>,
): string | null {
  const key = `${change.table}\u0000${change.rowId}`;
  const cached = seen.get(key);
  if (cached !== undefined) return cached;
  const ts =
    tx.get<{ ts: string | null }>(
      `SELECT MAX(changed_at) AS ts FROM __sync_log WHERE table_name = ? AND row_id = ?`,
      [change.table, change.rowId],
    )?.ts ?? null;
  seen.set(key, ts);
  return ts;
}

function insertRow(
  tx: TransactionApi,
  change: SyncChange,
  row: Record<string, unknown>,
): 'applied' | 'skipped' {
  const entries = writableEntries(tx, change.table, row);
  if (entries.length === 0) return 'skipped';

  // OR IGNORE, not a plain INSERT: a UNIQUE collision between two devices
  // (e.g. the same clinic name under different ids) must not wedge the whole
  // package forever. A row that did not land is archived below, not lost.
  tx.run(
    `INSERT OR IGNORE INTO ${change.table} (${entries.map(([column]) => column).join(', ')})
     VALUES (${entries.map(() => '?').join(', ')})`,
    entries.map(([, value]) => value as SqlValue),
  );
  if (rowExists(tx, change.table, change.rowId)) {
    restampLogEntry(tx, change);
    return 'applied';
  }
  archiveConflict(tx, change, row, null);
  return 'skipped';
}

/**
 * Writes the incoming row over the local one, column for column, through the
 * same SQL the app's repositories use - no value is recomputed, so a ledger
 * balance or document number arrives exactly as the origin stored it.
 *
 * Returns false when the write did not land (a UNIQUE collision with another
 * row); the incoming version is archived in that case rather than lost.
 */
function overwriteRow(
  tx: TransactionApi,
  change: SyncChange,
  row: Record<string, unknown>,
  local: Record<string, unknown>,
): boolean {
  const keys = primaryKeyColumns(tx, change.table);
  const keyValues = parseRowId(change.rowId);
  if (!keys.length || !keyValues || keyValues.length !== keys.length) return false;

  const known = new Set(tx.all<{ name: string }>(`PRAGMA table_info(${change.table})`).map((c) => c.name));
  const entries = Object.entries(row).filter(([column]) => known.has(column) && !keys.includes(column));
  if (entries.length === 0) return false;

  // OR IGNORE for the same wedge-safety reason as insertRow.
  tx.run(
    `UPDATE OR IGNORE ${change.table}
        SET ${entries.map(([column]) => `${column} = ?`).join(', ')}
      WHERE ${whereClause(keys)}`,
    [...entries.map(([, value]) => value as SqlValue), ...keyValues],
  );
  const changed = Number(tx.get<{ n: number }>('SELECT changes() AS n')?.n ?? 0);
  if (changed === 0) {
    archiveConflict(tx, change, row, readLiveRow(tx, change.table, change.rowId));
    return false;
  }

  restampLogEntry(tx, change);
  archiveConflict(tx, change, local, row);
  return true;
}

/**
 * The trigger stamps a replayed change with THIS device's clock. Writing back
 * the source's changed_at keeps LWW honest across relays: a later package from
 * the origin compares against when the change was made, not when it arrived.
 */
function restampLogEntry(tx: TransactionApi, change: SyncChange): void {
  tx.run(
    `UPDATE __sync_log SET changed_at = ?
      WHERE seq = (SELECT MAX(seq) FROM __sync_log WHERE table_name = ? AND row_id = ?)`,
    [change.changedAt, change.table, change.rowId],
  );
}

/** Payload entries whose column exists on the table (a package from a newer
 *  schema may carry columns this one does not). */
function writableEntries(
  tx: TransactionApi,
  table: string,
  row: Record<string, unknown>,
): Array<[string, unknown]> {
  const known = new Set(tx.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name));
  return Object.entries(row).filter(([column]) => known.has(column));
}

/**
 * Phase C: a tombstone applies only when it is newer than the local row's
 * last change - an old delete may never erase a newer local edit. Either way
 * both sides are archived, so the Conflict Log shows what was removed or what
 * was kept instead.
 */
function applyDelete(
  tx: TransactionApi,
  change: SyncChange,
  seen: Map<string, string | null>,
): 'applied' | 'skipped' {
  const local = readLiveRow(tx, change.table, change.rowId);
  if (!local) return 'skipped'; // already gone
  if (!isNewer(change.changedAt, baselineFor(tx, change, seen))) {
    archiveConflict(tx, change, change.payload, local); // kept the newer local edit
    return 'skipped';
  }
  const keys = primaryKeyColumns(tx, change.table);
  const keyValues = parseRowId(change.rowId);
  if (!keys.length || !keyValues || keyValues.length !== keys.length) return 'skipped';

  tx.run(`DELETE FROM ${change.table} WHERE ${whereClause(keys)}`, keyValues);
  // The delete trigger logged it with OUR clock; keep the source's stamp so
  // LWW stays honest across relays.
  restampLogEntry(tx, change);
  archiveConflict(tx, change, local, null);
  seen.set(`${change.table}\u0000${change.rowId}`, change.changedAt);
  return 'applied';
}

function archiveConflict(
  tx: TransactionApi,
  change: SyncChange,
  loser: Record<string, unknown> | null,
  winner: Record<string, unknown> | null,
): void {
  tx.run(
    `INSERT INTO sync_archive (table_name, row_id, loser_json, winner_json, origin_device, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      change.table,
      change.rowId,
      JSON.stringify(loser),
      JSON.stringify(winner),
      change.originDevice,
      new Date().toISOString(),
    ],
  );
}

// ------------------------------------------------------------------ restore

export interface SyncArchiveRestore {
  table: string;
  rowId: string;
  outcome: 'updated' | 'inserted';
}

/**
 * Puts an archived version back - the Conflict Log's "restore this version".
 *
 * Deliberately a NORMAL write: no `applying_origin` is set, so the table
 * triggers record it as a change of THIS device and it exports to the other
 * laptop like any edit (which is also why an unreadable archive entry throws
 * instead of half-writing). The archive row itself is kept: the log is the
 * audit trail of what happened, not a queue to drain.
 */
export function restoreSyncArchiveEntry(engine: SqliteEngine, archiveId: number): SyncArchiveRestore {
  return engine.transaction((tx) => {
    const entry = tx.get<{ table_name: string; row_id: string; loser_json: string | null }>(
      'SELECT table_name, row_id, loser_json FROM sync_archive WHERE rowid = ?',
      [archiveId],
    );
    if (!entry?.loser_json) throw new Error('This conflict has no archived version to restore.');
    if (!SAFE_TABLE.test(entry.table_name)) throw new Error(`Cannot restore into table ${entry.table_name}.`);

    let row: Record<string, unknown>;
    try {
      row = JSON.parse(entry.loser_json) as Record<string, unknown>;
    } catch {
      throw new Error('The archived version is unreadable.');
    }
    if (!row || typeof row !== 'object') throw new Error('The archived version is unreadable.');

    const keys = primaryKeyColumns(tx, entry.table_name);
    const keyValues = parseRowId(entry.row_id);
    if (!keys.length || !keyValues || keyValues.length !== keys.length) {
      throw new Error('The archived row identity does not match its table.');
    }

    const entries = writableEntries(tx, entry.table_name, row);
    if (entries.length === 0) throw new Error('The archived version has no writable columns.');

    if (rowExists(tx, entry.table_name, entry.row_id)) {
      const sets = entries.filter(([column]) => !keys.includes(column));
      if (sets.length > 0) {
        tx.run(
          `UPDATE ${entry.table_name}
              SET ${sets.map(([column]) => `${column} = ?`).join(', ')}
            WHERE ${whereClause(keys)}`,
          [...sets.map(([, value]) => value as SqlValue), ...keyValues],
        );
      }
      return { table: entry.table_name, rowId: entry.row_id, outcome: 'updated' };
    }

    tx.run(
      `INSERT INTO ${entry.table_name} (${entries.map(([column]) => column).join(', ')})
       VALUES (${entries.map(() => '?').join(', ')})`,
      entries.map(([, value]) => value as SqlValue),
    );
    return { table: entry.table_name, rowId: entry.row_id, outcome: 'inserted' };
  });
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
  // Packages only: the retention manifests share the folder and are not sealed.
  const names = (await transport.list()).filter((n) => n.endsWith('.dsync')).sort(comparePackages);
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

// ---------------------------------------------------------------- retention

/** Applied watermark per ORIGIN device, as each device publishes it. */
export type SyncManifest = Record<string, number>;

const MANIFEST_SUFFIX = '.applied.json';
const manifestName = (deviceId: string): string => `${deviceId}${MANIFEST_SUFFIX}`;

/** This device's applied watermarks, from its own peer table. */
function localManifest(engine: SqliteEngine): SyncManifest {
  const rows = engine.all<{ peer_device_id: string; applied_through_seq: number }>(
    'SELECT peer_device_id, applied_through_seq FROM sync_peers',
  );
  return Object.fromEntries(rows.map((r) => [r.peer_device_id, Number(r.applied_through_seq) || 0]));
}

/**
 * Publishes this device's watermark file so peers can decide what is safe to
 * prune. Call it after applying packages.
 */
export async function publishSyncManifest(
  transport: SyncTransport,
  engine: SqliteEngine,
): Promise<void> {
  const deviceId = ensureDeviceId(engine);
  const body = new TextEncoder().encode(JSON.stringify(localManifest(engine)));
  await transport.upload(manifestName(deviceId), body);
}

/**
 * Deletes only packages EVERY consumer has applied - never one a peer has not
 * consumed yet. A package `A-from-to` is consumable once every device other
 * than A reports `applied[A] >= to` in its manifest; an unreadable or missing
 * manifest keeps everything (fail safe: leaking a file beats losing history).
 */
export async function pruneSyncPackages(
  transport: SyncTransport,
  engine: SqliteEngine,
): Promise<number> {
  const deviceId = ensureDeviceId(engine);
  const names = await transport.list();

  const manifests = new Map<string, SyncManifest>();
  manifests.set(deviceId, localManifest(engine));
  for (const name of names.filter((n) => n.endsWith(MANIFEST_SUFFIX))) {
    const device = name.slice(0, -MANIFEST_SUFFIX.length);
    if (device === deviceId) continue; // ours is the live one above
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await transport.download(name))) as SyncManifest;
      if (!parsed || typeof parsed !== 'object') return 0;
      manifests.set(device, parsed);
    } catch {
      return 0;
    }
  }

  let removed = 0;
  for (const name of names.filter((n) => n.endsWith('.dsync'))) {
    const match = /^(.+)-(\d+)-(\d+)\.dsync$/.exec(name);
    if (!match) continue;
    const origin = match[1];
    const toSeq = Number(match[3]);
    // The origin is the producer, not a consumer of its own package.
    const consumers = [...manifests.keys()].filter((device) => device !== origin);
    if (consumers.length === 0) continue;
    const consumed = consumers.every((device) => (manifests.get(device)?.[origin] ?? -1) >= toSeq);
    if (!consumed) continue;
    await transport.remove(name);
    removed++;
  }
  return removed;
}

// ----------------------------------------------------------------- cadence

export interface SyncCycleResult {
  /** The package uploaded this cycle, if there was anything to send. */
  sent: string | null;
  applied: number;
  pruned: number;
}

/**
 * One full exchange - the unit an auto cadence repeats.
 *
 * Pull first, then push: a change applied from the peer is logged locally and
 * has to reach the other laptop as part of the same cycle when it originated
 * elsewhere; the no-echo filter drops entries that came FROM the destination,
 * so nothing bounces. Then publish this device's watermark and prune what
 * every consumer has applied.
 */
export async function runSyncCycle(
  engine: SqliteEngine,
  transport: SyncTransport,
  dek: CryptoKey,
): Promise<SyncCycleResult> {
  const peer =
    engine.get<{ peer_device_id: string }>(
      'SELECT peer_device_id FROM sync_peers ORDER BY applied_through_seq DESC LIMIT 1',
    )?.peer_device_id ?? '';

  const applied = (await pullSyncPackages(engine, transport, dek)).reduce(
    (sum, r) => sum + r.applied,
    0,
  );
  const sent = await exportSyncPackage(engine, transport, dek, peer);
  await publishSyncManifest(transport, engine);
  const pruned = await pruneSyncPackages(transport, engine);
  compactSyncBookkeeping(engine);
  return { sent: sent?.name ?? null, applied, pruned };
}

/**
 * Bounds the sync bookkeeping after a cycle: the change log keeps one entry
 * per row and the Conflict Log keeps the newest SYNC_ARCHIVE_CAP entries.
 *
 * Runs after export, so every pending change is already out; the surviving
 * newest entry per row still carries the LWW stamp, a pending change, or the
 * tombstone a delete needs. Returns how many rows were removed from each.
 */
export function compactSyncBookkeeping(engine: SqliteEngine): { logRows: number; archiveRows: number } {
  const logBefore = engine.rowCount('__sync_log');
  const archiveBefore = engine.rowCount('sync_archive');
  engine.run(SYNC_LOG_COMPACT_SQL);
  engine.run(SYNC_ARCHIVE_CAP_SQL);
  return {
    logRows: logBefore - engine.rowCount('__sync_log'),
    archiveRows: archiveBefore - engine.rowCount('sync_archive'),
  };
}

/** Local changes recorded but not exported yet - the card's "pending" count. */
export function pendingSyncChanges(engine: SqliteEngine): number {
  return Number(
    engine.scalar('SELECT COUNT(*) FROM __sync_log WHERE seq > ?', [lastExportSeq(engine)]) ?? 0,
  );
}

// ------------------------------------------------------------ auto cadence

export type AutoSyncState = 'running' | 'ok' | 'error';

export interface AutoSyncStatus {
  state: AutoSyncState;
  /** When the last run finished (ISO); null before any run. */
  at: string | null;
  /** The last successful exchange, kept across a later failure. */
  result: SyncCycleResult | null;
  error: string | null;
}

export interface AutoSyncOptions {
  /**
   * One exchange. The app passes `() => runSyncCycle(engine, transport, dek)`:
   * binding it at the call site keeps the cadence testable without a database.
   */
  run: () => Promise<SyncCycleResult>;
  /** Default: five minutes. */
  intervalMs?: number;
  /**
   * Where 'online' is listened for. Defaults to the browser window when one
   * exists - tests inject a plain EventTarget.
   */
  windowTarget?: EventTarget | null;
  onStatus?: (status: AutoSyncStatus) => void;
}

/**
 * Repeats one sync exchange: immediately, every `intervalMs`, and whenever the
 * network comes back ('online').
 *
 * Runs never overlap: a trigger while one is in flight is dropped, because the
 * next interval covers whatever it would have done. Failures stay inside this
 * function - a broken sync must never throw out of a timer - and are reported
 * through `onStatus` like success is. Returns the stop function.
 */
export function startAutoSync(opts: AutoSyncOptions): () => void {
  const intervalMs = opts.intervalMs ?? 5 * 60_000;
  const target =
    opts.windowTarget !== undefined
      ? opts.windowTarget
      : typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        ? window
        : null;

  let stopped = false;
  let running = false;
  let last: AutoSyncStatus = { state: 'ok', at: null, result: null, error: null };

  const report = (next: AutoSyncStatus): void => {
    last = next;
    try {
      opts.onStatus?.(next);
    } catch {
      /* A listener's own failure must not break the cadence. */
    }
  };

  const runOnce = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    report({ ...last, state: 'running', error: null });
    try {
      const result = await opts.run();
      report({ state: 'ok', at: new Date().toISOString(), result, error: null });
    } catch (err) {
      report({
        state: 'error',
        at: new Date().toISOString(),
        result: last.result,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      running = false;
    }
  };

  void runOnce();
  const timer = setInterval(() => void runOnce(), intervalMs);
  const onOnline = () => void runOnce();
  target?.addEventListener('online', onOnline);

  return () => {
    stopped = true;
    clearInterval(timer);
    target?.removeEventListener('online', onOnline);
  };
}
