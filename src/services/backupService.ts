import { exportDatabaseBytes, getDatabase, isDatabaseReady, setDatabase } from '../db/core';
import { createScratchEngine, createTransientEngine } from '../db';
import { SqliteEngine } from '../db/engine';
import { MIGRATIONS } from '../db/migrations';
import { sha256Hex } from '../db/crypto';
import {
  AtRestLockedError,
  decryptSnapshot,
  isEncryptedSnapshot,
  unwrapDek,
  type AuthIndex,
} from '../db/atRest';
import { decryptSnapshotOffThread, encryptSnapshotOffThread } from '../db/atRestWorkerClient';
import { adoptDek, currentDek } from '../db/atRestSession';
import { loadAuthIndex, saveAuthIndex } from '../db/authIndexStore';
import { flushNow, installAutoPersistence, persistEngineNow, rearmAutoPersistence } from '../db/persistence';
import * as syncCore from '../db/syncCore';
import { saveSafetySnapshot } from './safetySnapshotStore';
import { canManageSystem } from './permissions';
import { gzipBytes, gunzipBytes } from '../utils/compress';
import { isAtRestEnabled } from '../db/atRestPolicy';
import { getStoredAttachmentBlob, putStoredAttachmentBlob } from '../db/attachmentStore';

/**
 * Phase 8 — `.dentalbackup` package format.
 *
 * A backup is a single JSON file (versioned, checksummed) containing the
 * complete SQLite database (base64) plus metadata. Restore flow:
 * validate header + checksum → safety snapshot of current data (caller) →
 * reopen engine from restored bytes → reinstall persistence hooks.
 */

export const BACKUP_FORMAT_VERSION = 3;
export const BACKUP_MAGIC = 'DENTALBACKUP';
/**
 * Highest schema this build can read. A backup migrated further than this
 * would load tables/columns the running app does not know — it must be
 * refused, not silently loaded (older backups are fine: the normal
 * migration pass upgrades them at apply time).
 */
export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
/** Every real SQLite file starts with this 16-byte header. */
const SQLITE_MAGIC = 'SQLite format 3\x00';
/** Build-time injected from package.json (see vite.config.ts `define`).
 * Never hardcode this again — a stale duplicate caused an infinite update
 * loop where 2.12.0 installs believed they were 2.10.0. */
export const APP_VERSION: string = __APP_VERSION__;

export interface BackupManifest {
  magic: string;
  format_version: number;
  app_version: string;
  schema_version: number;
  created_at: string;
  table_counts: Record<string, number>;
  db_checksum: string;
  db_size_bytes: number;
  /*
   * The wrapped data keys that open this package's payload. Present on every
   * backup this build writes; absent in legacy plaintext files, which restore
   * without a password exactly as they always did.
   */
  auth_index?: AuthIndex;
  /**
   * How `database_b64` was encoded. Absent on legacy packages = raw base64 of
   * the sealed database. 'gzip' = base64 of the gzipped sealed database; the
   * checksum and db_size_bytes still describe the UNcompressed sealed bytes.
   */
  compression?: 'gzip';
  /**
   * 'gzip' = the plaintext database was gzipped BEFORE sealing, so the
   * incompressible AES-GCM envelope hides a compressed payload. Only the
   * sealed bytes are stored, checksummed and size-counted; restore decrypts
   * first and then gunzips. Absent on packages written before format v2.
   */
  plain_compression?: 'gzip';
  /**
   * SHA-256 (hex) of the database CONTENT, hashed before sealing.
   *
   * `db_checksum` cannot serve as an identity: the at-rest envelope uses a
   * random IV, so two backups of the same database have different sealed
   * bytes - and different checksums - every time. This hash is stable, which
   * is what lets the scheduler and the cloud skip writing/uploading an
   * identical copy. Absent on packages written before this field existed.
   */
  content_hash?: string;
  /**
   * False when the package was exported without attachment files. The database
   * still lists the files (metadata + blob_ref), but the `blobs` section is
   * absent, so those files show as missing after a restore.
   */
  attachments_included?: boolean;
  /** Total stored size of the `blobs` section in bytes (format v3). */
  blobs_total_bytes?: number;
  note?: string;
}

export interface BackupPackage {
  manifest: BackupManifest;
  database_b64: string;
  /**
   * Format v3: external attachment files, keyed by blob_ref (SHA-256 hex).
   * Each value is base64 of the stored blob (sealed when at-rest is on).
   */
  blobs?: Record<string, string>;
}

export interface RestoreValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  manifest?: BackupManifest;
  /** True when the package carries wrapped keys, so restore must ask for a password. */
  hasAuthIndex: boolean;
}

function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Cheap structural gate applied before we hand bytes to sql.js. A payload that
 * is not a SQLite file makes the WASM build throw an opaque
 * 'expected magic word 00 61 73 6d' error; catching it here turns a corrupt or
 * wrong-kind-of-file restore into a readable message.
 */
export function looksLikeSqlite(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < SQLITE_MAGIC.length) return false;
  for (let i = 0; i < SQLITE_MAGIC.length; i++) {
    if (String.fromCharCode(bytes[i]) !== SQLITE_MAGIC[i]) return false;
  }
  return true;
}

/** Tables whose counts are published in every backup manifest. */
const MANIFEST_TABLES = [
  'users', 'labs', 'case_types', 'cases', 'case_notes', 'attachments', 'invoices', 'payments',
  'payment_attachments', 'advance_payments', 'account_adjustments', 'journal_entries', 'notifications',
  'audit_events', 'saved_vouchers', 'persons', 'commission_payouts', 'expenses', 'expense_categories',
] as const;

/**
 * The database bytes with the `sessions` table emptied.
 *
 * A backup is a file that travels (USB, email, cloud) and a session token is
 * a 30-day bearer credential: whoever reads the backup could sign in as its
 * owner, Super Admin included, without a password. Restoring signs everyone
 * in again instead. Runs on a scratch copy - the live engine is untouched.
 */
async function withoutSessions(bytes: Uint8Array): Promise<Uint8Array> {
  const scratch = await createScratchEngine(bytes);
  try {
    scratch.run('DELETE FROM sessions');
    return scratch.export();
  } finally {
    closeQuietly(scratch);
  }
}

export async function createBackup(
  note?: string,
  options: { includeAttachments?: boolean } = {},
): Promise<BackupPackage> {
  const includeAttachments = options.includeAttachments !== false;
  /*
   * A backup is a restore seed, not just a database copy: it must carry the
   * SEALED payload and the wrapped keys that open it, or the restored file
   * could never be opened by anyone.
   *
   * Refusing while locked is the only safe answer. Falling back to exporting
   * plaintext "just this once" is exactly the leak the at-rest envelope
   * exists to stop, and a package without a key is a backup nobody can use.
   */
  const dek = currentDek();
  if (!dek && isAtRestEnabled()) throw new AtRestLockedError();
  const db = getDatabase();
  /* Reclaim freelist pages first when they are a real share of the file: a
     backup copies every page, including the ones left free by years of
     delete-and-reinsert syncs. Below the threshold a VACUUM would cost more
     time than the bytes it saves, so it is skipped. */
  try {
    const free = Number(db.scalar('PRAGMA freelist_count') ?? 0);
    const total = Number(db.scalar('PRAGMA page_count') ?? 0);
    if (total > 0 && free / total > 0.15) db.compact();
  } catch { /* compaction is an optimisation, never a reason to fail a backup */ }
  // Sessions are stripped while the bytes are still a database the scratch
  // engine can open; nothing readable leaves this function afterwards.
  const raw = exportDatabaseBytes();
  /* Content identity, hashed on the raw export: `withoutSessions` opens a
     scratch copy, and the identity must describe the same bytes the desktop
     file backup copies. Sealing is random-IV, so this is the only stable
     identity a package can carry. */
  /* A backup without attachment files is a different package for the same
     database: mix that choice into the identity so the scheduler/cloud do not
     treat it as an identical copy of a full backup. */
  const contentHash = includeAttachments ? await sha256Hex(raw) : await sha256Hex(`${await sha256Hex(raw)}:no-attachments`);
  const plain = await withoutSessions(raw);
  // Sealed only when at-rest is on; otherwise the package carries the plain
  // database (restore already accepts plaintext payloads).
  /* gzip only what can compress. A SEALED payload must be compressed BEFORE
     encryption: AES-GCM ciphertext is incompressible (measured 99.98% of its
     size after 3.5 s of gzip on 50 MB), while the plain SQLite pages compress
     well and base64 alone inflates by a third. Checksum and size describe the
     sealed bytes that are actually stored; the plaintext compression is
     recorded so restore knows to gunzip after decrypt. Old gzip-sealed
     packages still restore through `compression: 'gzip'`. */
  let bytes: Uint8Array;
  let packed: { bytes: Uint8Array; compressed: boolean };
  let plainCompression: 'gzip' | undefined;
  if (dek) {
    const gz = await gzipBytes(plain);
    plainCompression = gz.compressed && gz.bytes.length < plain.length ? 'gzip' : undefined;
    bytes = await encryptSnapshotOffThread(plainCompression === 'gzip' ? gz.bytes : plain, dek);
    packed = { bytes, compressed: false };
  } else {
    const gz = await gzipBytes(plain);
    packed = gz.compressed && gz.bytes.length < plain.length ? gz : { bytes: plain, compressed: false };
    bytes = packed.bytes;
  }
  const b64 = bytesToB64(packed.bytes);
  const counts: Record<string, number> = {};
  for (const t of MANIFEST_TABLES) {
    try { counts[t] = db.rowCount(t); } catch { counts[t] = -1; }
  }
  /* Format v3: attachment bytes live outside SQLite, so carry the blobs that
     the database rows refer to. The map is keyed by blob_ref and holds the
     bytes exactly as stored (sealed with the session key when at-rest is on). */
  let blobs: Record<string, string> | undefined;
  let blobsTotalBytes = 0;
  try {
    const refs = db
      .all<{ blob_ref: string | null }>("SELECT DISTINCT blob_ref FROM attachments WHERE blob_ref IS NOT NULL AND blob_ref <> ''")
      .map((r) => r.blob_ref!)
      .filter(Boolean);
    if (includeAttachments && refs.length > 0) {
      const collected: Record<string, string> = {};
      for (const ref of refs) {
        const stored = await getStoredAttachmentBlob(ref);
        if (!stored) continue; // missing blob: hydration reports it; backup stays restorable
        collected[ref] = bytesToB64(stored.bytes);
        blobsTotalBytes += stored.bytes.length;
      }
      if (Object.keys(collected).length > 0) blobs = collected;
    }
  } catch { /* pre-048 schema or no blob store: legacy inline rows still carry their files */ }

  const manifest: BackupManifest = {
    magic: BACKUP_MAGIC,
    format_version: BACKUP_FORMAT_VERSION,
    app_version: APP_VERSION,
    schema_version: Number(db.scalar('SELECT MAX(version) FROM schema_migrations') ?? 0),
    // Backup provenance is metadata, not clinic bookkeeping: UTC ISO here is
    // correct and unambiguous when a file travels between time zones.
    created_at: new Date().toISOString(),
    table_counts: counts,
    /* The checksum describes the payload AFTER transport decoding: the sealed
       envelope when the payload is sealed, or the plain SQLite bytes when a
       plaintext payload was gzipped for storage. Validation hashes the same
       bytes, so a compressed plaintext backup no longer fails its own
       checksum check. */
    db_checksum: 'sha256:' + (await sha256Hex(dek ? bytes : plain)),
    db_size_bytes: dek ? bytes.length : plain.length,
    auth_index: dek ? (await loadAuthIndex()) ?? { version: 1, entries: [] } : undefined,
    ...(packed.compressed ? { compression: 'gzip' as const } : {}),
    ...(plainCompression ? { plain_compression: plainCompression } : {}),
    content_hash: contentHash,
    attachments_included: includeAttachments,
    ...(blobs ? { blobs_total_bytes: blobsTotalBytes } : {}),
    note,
  };
  return { manifest, database_b64: b64, ...(blobs ? { blobs } : {}) };
}

/**
 * Content identity of the LIVE database - the same hash `createBackup` puts in
 * its manifest, without building a package.
 *
 * The scheduler uses it to answer "is there anything new to back up?" for the
 * desktop file copy, which is made by Rust from the file on disk and carries no
 * manifest of its own.
 */
export async function liveContentHash(): Promise<string> {
  return sha256Hex(exportDatabaseBytes());
}

export interface BackupVerification {
  ok: boolean;
  detail: string;
}

/**
 * Opens a package READ-ONLY and proves the copy is usable before anything is
 * pruned in its favour (O3 item 3): payload decodes, checksum matches,
 * `quick_check` is ok and the page count matches the payload size.
 *
 * Page count, not per-table row counts: counting every table walks the whole
 * file again (seconds on a real database with attachments), while the page
 * math already proves the file is complete and internally consistent.
 *
 * Never writes: a scratch engine on a copy of the bytes, no live engine, no
 * storage. A package that fails here must not replace an older good copy.
 */
export async function verifyBackupReadOnly(pkg: BackupPackage): Promise<BackupVerification> {
  const fail = (detail: string): BackupVerification => ({ ok: false, detail });
  if (!pkg?.manifest || !pkg.database_b64) return fail('the package has no manifest or payload');

  let bytes: Uint8Array;
  try {
    bytes = await payloadBytes(pkg);
  } catch (err: any) {
    return fail(`the payload could not be decoded (${err?.message || 'corrupt'})`);
  }
  const expected = 'sha256:' + (await sha256Hex(bytes));
  if (typeof pkg.manifest.db_checksum !== 'string' || pkg.manifest.db_checksum.toLowerCase() !== expected) {
    return fail('the payload checksum does not match the manifest');
  }

  /* A sealed payload is only openable with the session key - and a backup is
     only ever verified right after being written in that same session. */
  let plain = bytes;
  if (isEncryptedSnapshot(bytes)) {
    const dek = currentDek();
    if (!dek) return fail('the backup is sealed and no key is available to verify it');
    const opened = await decryptSnapshotOffThread(bytes, dek);
    if (!opened) return fail('the backup could not be decrypted with the session key');
    try {
      plain = await decompressPlain(opened, pkg.manifest.plain_compression);
    } catch (err: any) {
      return fail(`the payload could not be decompressed (${err?.message || 'corrupt'})`);
    }
  }
  if (!looksLikeSqlite(plain)) return fail('the payload is not a SQLite database');

  let scratch: SqliteEngine;
  try {
    scratch = await createScratchEngine(plain);
  } catch (err: any) {
    return fail(`the database could not be opened (${err?.message || 'corrupt'})`);
  }
  try {
    const quick = String(scratch.scalar('PRAGMA quick_check') ?? '');
    if (quick !== 'ok') return fail(`quick_check reported: ${quick}`);
    const pageSize = Number(scratch.scalar('PRAGMA page_size') ?? 0);
    const pages = Number(scratch.scalar('PRAGMA page_count') ?? 0);
    if (!(pageSize > 0) || pages * pageSize !== plain.length) {
      return fail(`page count ${pages} x ${pageSize} does not match the ${plain.length}-byte payload`);
    }
    /* Format v3 attachment blobs: every key must be a SHA-256 hex and every
       value must decode. An unsealed blob must hash to its key. A sealed blob
       is opened with the session key and its plaintext must hash to the key. */
    if (pkg.blobs !== undefined) {
      if (!pkg.blobs || typeof pkg.blobs !== 'object' || Array.isArray(pkg.blobs)) {
        return fail('the attachment section is malformed');
      }
      const dek = currentDek();
      for (const [ref, value] of Object.entries(pkg.blobs)) {
        if (!/^[0-9a-f]{64}$/i.test(ref) || typeof value !== 'string') {
          return fail('the attachment section is malformed');
        }
        let storedBytes: Uint8Array;
        try {
          storedBytes = b64ToBytes(value);
        } catch {
          return fail(`attachment ${ref.slice(0, 12)}… is not valid base64`);
        }
        if (isEncryptedSnapshot(storedBytes)) {
          if (!dek) return fail('the attachment files are sealed and no key is available to verify them');
          const plain = await decryptSnapshot(storedBytes, dek);
          if (!plain) return fail(`attachment ${ref.slice(0, 12)}… could not be decrypted`);
          if ((await sha256Hex(plain)) !== ref) return fail(`attachment ${ref.slice(0, 12)}… failed its checksum`);
        } else if ((await sha256Hex(storedBytes)) !== ref) {
          return fail(`attachment ${ref.slice(0, 12)}… failed its checksum`);
        }
      }
    }
    return { ok: true, detail: `${pages} pages, quick_check ok` };
  } finally {
    closeQuietly(scratch);
  }
}

/** Decode a package payload back to the sealed database bytes. */
async function payloadBytes(pkg: BackupPackage): Promise<Uint8Array> {
  const raw = b64ToBytes(pkg.database_b64);
  return gunzipBytes(raw, pkg.manifest?.compression === 'gzip');
}

/** Undo the plaintext gzip that sits INSIDE a sealed payload (format v2). */
export async function decompressPlain(bytes: Uint8Array, flag?: string): Promise<Uint8Array> {
  return flag === 'gzip' ? gunzipBytes(bytes, true) : bytes;
}

export function serializeBackup(pkg: BackupPackage): string {
  return JSON.stringify(pkg);
}

export function parseBackupFile(text: string): BackupPackage {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') throw new Error('Not a valid backup file');
  return parsed as BackupPackage;
}

/** Full pre-restore validation: structure, header, payload, checksum, compatibility. */
export async function validateBackup(pkg: BackupPackage): Promise<RestoreValidation> {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!pkg || !pkg.manifest || typeof pkg.manifest !== 'object' || !pkg.database_b64) {
    return {
      ok: false,
      errors: ['Missing manifest or database payload — this is not a valid .dentalbackup package.'],
      warnings,
      hasAuthIndex: false,
    };
  }
  const m = pkg.manifest;
  if (m.magic !== BACKUP_MAGIC) {
    errors.push('File header mismatch — this is not a Dental Solutions backup.');
  }
  if (m.format_version > BACKUP_FORMAT_VERSION) {
    errors.push(`Backup format v${m.format_version} is newer than this app supports (v${BACKUP_FORMAT_VERSION}). Update the application first.`);
  }
  if (m.format_version < BACKUP_FORMAT_VERSION) {
    warnings.push(`Backup uses older format v${m.format_version}; it will be upgraded automatically.`);
  }
  if (typeof m.schema_version !== 'number' || !Number.isFinite(m.schema_version) || m.schema_version < 0) {
    /*
     * The manifest is a plain JSON field the user can edit, but the version it
     * claims is the only thing the UI can check before the payload is opened.
     * Treating "absent" as "old enough" let a hand-edited manifest smuggle a
     * newer database in (DATA-11).
     */
    errors.push('Backup manifest has no valid schema version - it cannot be checked against this app. Restore is blocked.');
  } else if (m.schema_version > LATEST_SCHEMA_VERSION) {
    errors.push(
      `This backup was created with a newer version of Dental Management ` +
      `(database schema v${m.schema_version}, this app supports v${LATEST_SCHEMA_VERSION}). ` +
      'Update the application before restoring this backup.',
    );
  }

  const index = m.auth_index;
  const hasAuthIndex = Boolean(index && Array.isArray(index.entries) && index.entries.length > 0);

  let payload: Uint8Array | null = null;
  try {
    payload = await payloadBytes(pkg);
    const expected = 'sha256:' + (await sha256Hex(payload));
    if (typeof m.db_checksum !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(m.db_checksum)) {
      // Same reasoning as the schema version: an absent checksum used to skip
      // the comparison entirely, so any file that omitted it was accepted as
      // intact without ever being hashed (DATA-11).
      errors.push('Backup manifest has no valid SHA-256 checksum - corruption cannot be ruled out. Restore is blocked.');
    } else if (m.db_checksum.toLowerCase() !== expected) {
      errors.push('Integrity checksum mismatch — the backup is corrupt or was modified.');
    }
    if (m.db_size_bytes && m.db_size_bytes !== payload.length) {
      warnings.push('Recorded size differs slightly from payload; continuing with checksum verdict.');
    }
  } catch {
    errors.push('Integrity check failed: the database payload could not be decoded (the backup is corrupt or was modified).');
  }

  if (pkg.blobs !== undefined) {
    const wellFormed =
      pkg.blobs !== null &&
      typeof pkg.blobs === 'object' &&
      !Array.isArray(pkg.blobs) &&
      Object.entries(pkg.blobs).every(
        ([ref, value]) => /^[0-9a-f]{64}$/i.test(ref) && typeof value === 'string',
      );
    if (!wellFormed) {
      errors.push('Backup attachment section is malformed - restore is blocked.');
    }
  }
  if (m.format_version >= 3 && m.attachments_included === false) {
    warnings.push(
      'This backup was made without attachment files. Attachment files will be missing until you restore a backup that includes them.',
    );
  }

  if (payload && isEncryptedSnapshot(payload)) {
    /*
     * The payload is sealed, so a restore is impossible without a wrapped key.
     * Letting this through would replace the live database with a file nobody
     * - not even the person restoring it - could ever open again.
     */
    if (!hasAuthIndex) {
      errors.push('This backup carries no user key - nobody could open it. Restore is blocked.');
    } else if (!index!.entries.every((e) => e && typeof e.username === 'string' && typeof e.wrappedKey === 'string')) {
      errors.push('The backup key index is malformed - restore is blocked.');
    }
  } else if (payload && !index) {
    /*
     * A file from before encryption at rest. It restores without a password
     * and is encrypted by the migration afterwards; refusing it would strand
     * every clinic's existing backups, which is a data-loss decision.
     */
    warnings.push('Legacy unencrypted backup: it restores without a password and is encrypted after your next sign-in.');
  }

  if (m.app_version && m.app_version !== APP_VERSION) {
    warnings.push(`Backup created with app v${m.app_version}; running v${APP_VERSION}.`);
  }

  return { ok: errors.length === 0, errors, warnings, manifest: m, hasAuthIndex };
}

/** Safety snapshot of the CURRENT database — must be taken before restore. */
export async function createSafetySnapshot(): Promise<{ takenAt: string; data: string }> {
  const pkg = await createBackup('Automatic safety snapshot before restore');
  return { takenAt: new Date().toISOString(), data: serializeBackup(pkg) };
}

/**
 * Defense in depth for the most destructive operation in the app.
 *
 * Authorization in this codebase is UI-only (audit S2): the Settings tab is
 * hidden from non-admins, but nothing stops the service layer from being
 * called. Restore replaces the entire clinic database, so it re-checks the
 * permission at the service boundary. `currentUser` is injected rather than
 * imported to keep this module free of a React/context dependency.
 */
let currentUser: { role: string } | null = null;

/** Registers the signed-in user for the restore authorization check. */
export function setBackupAuthorizationUser(user: { role: string } | null): void {
  currentUser = user;
}

export interface RestoreOutcome {
  /** False when the package was readable but could not be opened; nothing changed. */
  ok: boolean;
  /** Why an ok:false restore stopped - the caller turns it into a sentence. */
  reason?: RestoreFailureReason;
  /** Rows now readable from the restored database (sum of manifest tables). */
  rowsRestored: number;
  /** Schema version after pending migrations were applied to the payload. */
  schemaVersion: number;
  /** True when the payload was built by a different app version. */
  crossVersion: boolean;
  /** Attachment files copied into the blob store by this restore (format v3). */
  attachmentsRestored?: number;
  /** Attachment rows whose blob is absent from the package (omitted or old backup). */
  attachmentsMissing?: number;
}

export type RestoreFailureReason = 'missing-credentials' | 'unknown-user' | 'wrong-password';

/** Who is opening an encrypted backup - one of the usernames its index lists. */
export interface RestoreCredentials {
  username: string;
  password: string;
}

const normalizeUser = (name: string): string => name.trim().toLowerCase();

const restoreFailed = (reason: RestoreFailureReason): RestoreOutcome => ({
  ok: false,
  reason,
  rowsRestored: 0,
  schemaVersion: 0,
  crossVersion: false,
});

/**
 * Every table a freshly migrated database has, computed once per session.
 *
 * Derived from the real migration set instead of a hand-kept list so it can
 * never drift from the schema: a payload migrated by this build must contain
 * every one of them. Missing tables are the signature of a truncated or
 * hand-made file whose migration ledger still looks complete.
 */
let requiredTablesCache: string[] | null = null;
async function requiredTables(): Promise<string[]> {
  if (requiredTablesCache) return requiredTablesCache;
  const reference = await createTransientEngine();
  try {
    requiredTablesCache = reference
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .map((row) => row.name);
  } finally {
    closeQuietly(reference);
  }
  return requiredTablesCache;
}

/**
 * Structural gate on the restored payload - the migration ledger and
 * `integrity_check` alone accept a file that is missing most of its tables
 * (a damaged ledger is not) or one whose child rows point nowhere (DATA-10).
 *
 * Foreign-key violations block the restore by default: the payload is an
 * untrusted file, and orphaned children can silently drop rows through later
 * cascades. `allowForeignKeyViolations` exists for the Undo path, which puts
 * back a database that was already running on this machine.
 */
/**
 * Copy the package's attachment blobs into the blob store and verify each one
 * against its key before the database is committed. Throws on a corrupt or
 * undecryptable blob so the restore aborts with the previous data intact.
 * Returns how many rows have no blob in the package (an export without files,
 * or a legacy file): those rows restore with metadata only.
 */
async function restorePackageBlobs(
  engine: SqliteEngine,
  pkg: BackupPackage,
  dek: CryptoKey | null,
): Promise<{ restored: number; missing: number }> {
  let refs: string[];
  try {
    refs = engine
      .all<{ blob_ref: string | null }>("SELECT DISTINCT blob_ref FROM attachments WHERE blob_ref IS NOT NULL AND blob_ref <> ''")
      .map((r) => r.blob_ref!)
      .filter(Boolean);
  } catch {
    return { restored: 0, missing: 0 }; // pre-048 payload: attachments are inline
  }
  const blobs = pkg.blobs ?? {};
  let restored = 0;
  let missing = 0;
  for (const ref of refs) {
    const value = blobs[ref];
    if (typeof value !== 'string') {
      missing++;
      continue;
    }
    const storedBytes = b64ToBytes(value);
    const sealed = isEncryptedSnapshot(storedBytes);
    let plain: Uint8Array | null = storedBytes;
    if (sealed) {
      if (!dek) throw new Error('attachment files in this backup are sealed and no data key is available');
      plain = await decryptSnapshot(storedBytes, dek);
      if (!plain) throw new Error('an attachment file in this backup could not be opened with its key');
    }
    if ((await sha256Hex(plain!)) !== ref) {
      throw new Error('an attachment file in this backup failed its checksum check');
    }
    await putStoredAttachmentBlob(ref, { bytes: storedBytes, sealed, size: plain!.length });
    restored++;
  }
  return { restored, missing };
}

async function assertRestorableStructure(engine: SqliteEngine, allowForeignKeyViolations: boolean): Promise<void> {
  const required = await requiredTables();
  const present = new Set(
    engine.all<{ name: string }>('SELECT name FROM sqlite_master').map((row) => row.name),
  );
  const missing = required.filter((table) => !present.has(table));
  if (missing.length > 0) {
    const shown = missing.slice(0, 8).join(', ');
    throw new Error(
      `backup database is missing ${missing.length} table(s) this app requires (${shown}${missing.length > 8 ? ', …' : ''}) - ` +
      'the file is truncated or was not produced by this application',
    );
  }

  const dangling = engine.foreignKeyCheck();
  if (dangling.length > 0 && !allowForeignKeyViolations) {
    const tables = [...new Set(dangling.map((row) => row.table))].slice(0, 8).join(', ');
    throw new Error(
      `backup database has ${dangling.length} dangling foreign-key reference(s) in: ${tables}. ` +
      'The backup is internally inconsistent, so it was not restored over the live data.',
    );
  }
}

/**
 * Sync control exposed by the collection syncer.
 *
 * Structural and optional on purpose: restore only needs to stop the syncer,
 * and it must keep working (and stay testable) independently of how the sync
 * layer is implemented. When the syncer exposes these, a restore can never be
 * overwritten by a debounced sync that was scheduled before it.
 */
interface SyncControl {
  cancelPendingSync?: () => void;
  suspendSync?: () => void;
  resumeSync?: () => void;
}

const syncControl = syncCore as unknown as SyncControl;

function suspendCollectionSync(): void {
  syncControl.cancelPendingSync?.();
  syncControl.suspendSync?.();
}

function resumeCollectionSync(): void {
  syncControl.resumeSync?.();
}

/**
 * Restore entry point. Suspends the collection syncer around the swap
 * (DATA-02), then delegates.
 *
 * React still holds the collections from BEFORE the restore while this runs.
 * A debounced sync that fires between the engine swap and the reload deletes
 * the restored rows and re-inserts the old ones, and autosave persists them -
 * the restore reports success while the clinic is back on the old database.
 *
 * A failed restore resumes the syncer, because the previous database is live
 * again. A successful one stays suspended until the page reloads: the React
 * mirror is stale until then, and not syncing is the safe direction.
 */
export async function applyRestoredBytes(
  pkg: BackupPackage,
  engineFactory: (bytes: Uint8Array) => Promise<SqliteEngine>,
  credentials?: RestoreCredentials,
  options: { allowForeignKeyViolations?: boolean } = {},
): Promise<RestoreOutcome> {
  suspendCollectionSync();
  try {
    const outcome = await applyRestoredBytesNow(pkg, engineFactory, credentials, options);
    if (!outcome.ok) resumeCollectionSync();
    return outcome;
  } catch (err) {
    resumeCollectionSync();
    throw err;
  }
}

/**
 * Swaps the live engine to the restored bytes, verifies the result is a real,
 * readable database, and — the part that used to be missing — writes it through
 * to persistent storage BEFORE returning.
 *
 * Why the write matters: the caller reloads the page so React re-reads the
 * restored data. On boot the app loads whatever is in the persistence store,
 * not whatever is in memory. Swapping the engine without persisting it means
 * the reload comes straight back up on the OLD database and the restore looks
 * like it silently did nothing.
 *
 * An encrypted package carries its own data key, wrapped per user. The key is
 * unwrapped (and the payload opened) BEFORE anything is touched, so a wrong
 * password is a plain refusal, not a half-done restore. The session then
 * switches to that key for the write-back and for the pre-restore copy, which
 * is why Undo still opens after the swap.
 *
 * If persistence fails (disk full, storage quota) we put the previous engine
 * and key back and throw, so a failed restore leaves the clinic's data
 * untouched. The pre-restore copy is never deleted here: it is the way back.
 */
async function applyRestoredBytesNow(
  pkg: BackupPackage,
  engineFactory: (bytes: Uint8Array) => Promise<SqliteEngine>,
  credentials?: RestoreCredentials,
  options: { allowForeignKeyViolations?: boolean } = {},
): Promise<RestoreOutcome> {
  const payload = await payloadBytes(pkg);
  // No registered user means no authority to destroy data (tests and the
  // restore drill pass an explicit value or exercise a different path).
  if (currentUser && !canManageSystem(currentUser as any, 'backup:restore')) {
    throw new Error('Your role is not permitted to restore a database.');
  }

  /*
   * Open the package first. This is pure crypto - no engine, no storage, no
   * session change - so every refusal below leaves the live database exactly
   * as it was.
   */
  const backupIndex = pkg.manifest?.auth_index;
  let restoreDek: CryptoKey | null = null;
  let bytes = payload;
  if (isEncryptedSnapshot(payload)) {
    if (!backupIndex || !Array.isArray(backupIndex.entries) || backupIndex.entries.length === 0) {
      // validateBackup blocks this too; the service boundary must not rely on
      // the UI having run it.
      throw new Error('This backup carries no user key - nobody could open it.');
    }
    if (!credentials) return restoreFailed('missing-credentials');
    const entry = backupIndex.entries.find((e) => normalizeUser(e.username) === normalizeUser(credentials.username));
    if (!entry) return restoreFailed('unknown-user');
    restoreDek = await unwrapDek(entry, credentials.password);
    // A failed GCM tag check: wrong password, or an entry that was tampered
    // with. Either way nothing is replaced.
    if (!restoreDek) return restoreFailed('wrong-password');
    const opened = await decryptSnapshotOffThread(payload, restoreDek);
    // The key opened its index entry but not the payload: the package is
    // inconsistent, not the password - so this is an error, not a refusal.
    if (!opened) throw new Error('The backup key does not open its database payload - the file is corrupt.');
    bytes = await decompressPlain(opened, pkg.manifest.plain_compression);
  }

  if (!looksLikeSqlite(bytes)) {
    throw new Error(
      'The backup payload is not a SQLite database (bad file header). The file is truncated or was not produced by this application.',
    );
  }

  // Pending autosave work goes to disk BEFORE the engine is swapped. A failed
  // restore puts the old engine back, but the swap resets its persistence
  // state (installAutoPersistence on the new engine clears the timer and the
  // dirty flag), so anything unflushed here would never be written.
  await flushNow();

  // Captured before the swap so a failed persist can be rolled back.
  const previous = isDatabaseReady() ? getDatabase() : null;
  const previousDek = currentDek();

  /*
   * The pre-restore copy is sealed with the INCOMING key, not the outgoing
   * one: once the restore succeeds the session holds the backup's key, and an
   * Undo sealed under the old key would be unreadable exactly when it is
   * needed. Taken before the swap, so a failure here aborts with nothing
   * replaced.
   */
  if (previous) {
    try {
      /* Seal only when the session can recover the key after the reload that
         follows a restore. With at-rest sealing OFF the login deliberately
         skips unwrapping a key, so a copy sealed with the incoming key would be
         unreadable exactly when Undo is clicked. In that mode the database
         itself is plaintext, so the safety copy is stored the same way. */
      const sealWith = isAtRestEnabled() ? restoreDek ?? currentDek() ?? undefined : null;
      if (isAtRestEnabled() && !sealWith) {
        throw new Error('the data key is not available to seal the pre-restore copy');
      }
      await saveSafetySnapshot(
        previous.export(),
        {
          takenAt: new Date().toISOString(),
          schemaVersion: Number(previous.scalar('SELECT MAX(version) FROM schema_migrations') ?? 0),
        },
        sealWith,
      );
    } catch (err: any) {
      throw new Error(`the pre-restore safety copy could not be written (${err?.message || 'storage error'})`);
    }
  }

  /*
   * Write the incoming index BEFORE the database, so a failure at any later
   * step can still roll back to a consistent pair. If the process dies in
   * between, the backup file itself still holds both halves.
   */
  const previousIndex = restoreDek ? await loadAuthIndex() : null;
  if (restoreDek && backupIndex) {
    await saveAuthIndex(backupIndex);
    adoptDek(restoreDek);
  }

  // Everything between here and the persist step runs against a candidate
  // engine that the factory may ALREADY have installed globally
  // (initEngineFromBytes calls setDatabase). Any failure in the block must
  // put the previous engine back — a failed restore must never leave the
  // half-restored database live.
  let engine: SqliteEngine | null = null;
  let schemaVersion = 0;
  let blobsRestored = 0;
  let blobsMissing = 0;
  try {
    engine = await engineFactory(bytes);

    // Prove the swap produced a usable database before committing to it:
    // migration ledger present, readable, and structurally sound.
    if (!engine.tableExists('schema_migrations')) {
      throw new Error('backup database has no migration ledger (schema_migrations missing)');
    }
    schemaVersion = Number(engine.scalar('SELECT MAX(version) FROM schema_migrations') ?? 0);
    // The same ceiling the boot path enforces (engine.migrate), re-checked on
    // the payload itself: a factory that does not migrate must not be able to
    // load a newer database and have the next sync drop its newer columns.
    if (schemaVersion > LATEST_SCHEMA_VERSION) {
      throw new Error(
        `this backup was created by a newer version of Dental Management ` +
        `(database schema v${schemaVersion}; this build supports up to v${LATEST_SCHEMA_VERSION}). ` +
        'Install the newer version to restore it.',
      );
    }
    const integrity = String(engine.scalar('PRAGMA integrity_check') ?? '');
    if (integrity !== 'ok') {
      throw new Error(`SQLite integrity_check reported: ${integrity}`);
    }
    // Last gate before the payload can become the live database: the full
    // table set and a referential check (DATA-10).
    await assertRestorableStructure(engine, options.allowForeignKeyViolations === true);
    // Attachment files (format v3) go to the blob store now, verified against
    // their content hash. A failure here aborts the restore via the catch.
    const blobResult = await restorePackageBlobs(engine, pkg, restoreDek);
    blobsRestored = blobResult.restored;
    blobsMissing = blobResult.missing;
  } catch (err: any) {
    setDatabase(previous);
    // The engine swap reset the autosave state; restore it or the previous
    // engine's pending writes are never written.
    if (previous) rearmAutoPersistence(previous);
    if (engine && engine !== previous) closeQuietly(engine);
    await rollbackKey(restoreDek, previousDek, previousIndex);
    throw new Error(
      `The backup database could not be prepared (${err?.message || 'unknown error'}). ` +
      'Your current data is untouched.',
    );
  }

  // engineFactory (initEngineFromBytes) has already made this the live engine;
  // re-assert defensively so a different factory cannot leave the old one bound.
  setDatabase(engine);
  // Re-wraps THIS engine for autosave. The old one-shot guard used to skip this
  // after the first call, leaving the restored database unwatched: nothing
  // marked it dirty, so nothing was ever saved and nothing survived a restart.
  installAutoPersistence(engine);

  // A restored database carries the sessions of the machine it was backed up
  // from. They are meaningless here (their tokens live in that machine's
  // storage) and keeping them would resurrect logins nobody on this machine
  // can see or revoke: clear them so the restored database starts signed out.
  try { engine.run('DELETE FROM sessions'); } catch { /* table absent in old payload */ }
  try { localStorage.removeItem('dsw_session_token'); } catch { /* storage unavailable */ }
  try { sessionStorage.removeItem('dsw_session_token'); } catch { /* storage unavailable */ }

  const persisted = await persistEngineNow(engine);
  if (!persisted) {
    if (previous) {
      setDatabase(previous);
      rearmAutoPersistence(previous);
    }
    closeQuietly(engine);
    await rollbackKey(restoreDek, previousDek, previousIndex);
    throw new Error(
      'The restored database could not be written to storage. It is usually out of disk or browser-storage space. ' +
      'Nothing was changed — free up space and try the restore again.',
    );
  }

  // The outgoing engine is unreachable now that the restore is committed and on
  // disk. Close it so the old copy's WASM heap is released instead of leaking
  // for the rest of the session.
  if (previous && previous !== engine) closeQuietly(previous);

  let rowsRestored = 0;
  for (const t of MANIFEST_TABLES) {
    try { rowsRestored += engine.rowCount(t); } catch { /* table absent in old payload */ }
  }

  return {
    ok: true,
    rowsRestored,
    schemaVersion,
    crossVersion: pkg.manifest?.app_version ? pkg.manifest.app_version !== APP_VERSION : false,
    attachmentsRestored: blobsRestored,
    attachmentsMissing: blobsMissing,
  };
}

/**
 * Undo the session-key switch after a failed restore.
 *
 * The index goes back first (best effort - the database file is the copy that
 * matters), then the key, so autosave of the still-live previous engine seals
 * with the key that actually opens it.
 */
async function rollbackKey(
  restoreDek: CryptoKey | null,
  previousDek: CryptoKey | null,
  previousIndex: AuthIndex | null,
): Promise<void> {
  if (!restoreDek) return;
  if (previousIndex) {
    await saveAuthIndex(previousIndex).catch(() => { /* best effort */ });
  }
  adoptDek(previousDek);
}

function closeQuietly(engine: SqliteEngine): void {
  try { engine.close(); } catch { /* already closed */ }
}
