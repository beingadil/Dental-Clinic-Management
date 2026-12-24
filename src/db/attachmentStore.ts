import type { SqliteEngine } from './engine';
import { sha256Hex } from './crypto';
import { decryptSnapshot, encryptSnapshot } from './atRest';
import { currentDek } from './atRestSession';
import { isAtRestEnabled } from './atRestPolicy';
import type { AttachmentRow } from './repos';
import type { CaseAttachment } from '../types';

/**
 * Attachment bytes live outside SQLite, in an IndexedDB blob store keyed by
 * the SHA-256 of the raw file. The database keeps only the metadata row and
 * `blob_ref` (the hash). When encryption at rest is on, each blob is sealed
 * with the session data key before it is written.
 *
 * See docs/ATTACHMENTS_EXTERNALIZATION_PLAN.md.
 */

const IDB_NAME = 'dsw_attachments';
const IDB_STORE = 'blobs';
const IDB_VERSION = 1;

export const ATTACHMENTS_EXTERNALIZED_META_KEY = 'attachments_externalized_at';

export interface StoredAttachmentBlob {
  /** Bytes exactly as stored: sealed envelope when `sealed` is true. */
  bytes: Uint8Array;
  sealed: boolean;
  /** Plaintext size in bytes. */
  size: number;
}

/** The key to seal new blobs with, or null when at-rest policy is off. */
export function attachmentSealDek(): CryptoKey | null {
  return isAtRestEnabled() ? currentDek() : null;
}

function hasIdb(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    return false;
  }
}

function openBlobDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!hasIdb()) {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Could not open the attachment store'));
    req.onblocked = () => reject(new Error('The attachment store is blocked by another window'));
  });
}

function reqResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Attachment store request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Attachment store transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('Attachment store transaction aborted'));
  });
}

async function withDb<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => T | Promise<T>): Promise<T> {
  const db = await openBlobDb();
  try {
    const tx = db.transaction(IDB_STORE, mode);
    const done = txDone(tx);
    const result = await fn(tx.objectStore(IDB_STORE));
    await done;
    return result;
  } finally {
    db.close();
  }
}

/** Raw stored record, or null when the blob is absent. */
export async function getStoredAttachmentBlob(hash: string): Promise<StoredAttachmentBlob | null> {
  if (!hash || !hasIdb()) return null;
  try {
    const rec = await withDb('readonly', async (store) => reqResult(store.get(hash)));
    if (!rec || !(rec.bytes instanceof Uint8Array)) return null;
    return rec as StoredAttachmentBlob;
  } catch {
    return null;
  }
}

/** Write a stored record as-is (used by restore). */
export async function putStoredAttachmentBlob(hash: string, rec: StoredAttachmentBlob): Promise<void> {
  await withDb('readwrite', async (store) => {
    store.put(rec, hash);
    return null;
  });
}

async function storedKeys(): Promise<string[]> {
  if (!hasIdb()) return [];
  try {
    return await withDb('readonly', async (store) => {
      const keys = await reqResult(store.getAllKeys());
      return keys.filter((k): k is string => typeof k === 'string');
    });
  } catch {
    return [];
  }
}

/**
 * Store raw bytes and return their content hash. The write is read back and
 * verified before the function returns. An existing blob is reused.
 */
export async function putAttachmentBlob(bytes: Uint8Array, dek: CryptoKey | null): Promise<string> {
  const hash = await sha256Hex(bytes);
  const db = await openBlobDb();
  try {
    const txRead = db.transaction(IDB_STORE, 'readonly');
    const existing = await reqResult(txRead.objectStore(IDB_STORE).get(hash));
    if (existing && existing.bytes instanceof Uint8Array) return hash;

    const stored: StoredAttachmentBlob = dek
      ? { bytes: await encryptSnapshot(bytes, dek), sealed: true, size: bytes.length }
      : { bytes, sealed: false, size: bytes.length };
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(stored, hash);
    await txDone(tx);
  } finally {
    db.close();
  }
  // Read back and verify, so a row is never pointed at an unreadable blob.
  const readBack = await getStoredAttachmentBlob(hash);
  if (!readBack) throw new Error('attachment blob could not be read back after writing');
  let plain: Uint8Array | null = readBack.bytes;
  if (readBack.sealed) {
    if (!dek) throw new Error('attachment blob is sealed but no key is available');
    plain = await decryptSnapshot(readBack.bytes, dek);
  }
  if (!plain || (await sha256Hex(plain)) !== hash) {
    throw new Error('attachment blob failed its checksum check after writing');
  }
  return hash;
}

/** Load and open a blob, or null when it is missing or cannot be opened. */
export async function getAttachmentBlob(hash: string, dek: CryptoKey | null): Promise<Uint8Array | null> {
  const rec = await getStoredAttachmentBlob(hash);
  if (!rec) return null;
  if (!rec.sealed) return rec.bytes;
  if (!dek) return null;
  try {
    return await decryptSnapshot(rec.bytes, dek);
  } catch {
    return null;
  }
}

/** Delete every stored blob whose hash is not in `referenced`. Returns count removed. */
export async function pruneAttachmentBlobs(referenced: ReadonlySet<string>): Promise<number> {
  if (!hasIdb()) return 0;
  try {
    const keys = await storedKeys();
    const orphans = keys.filter((k) => !referenced.has(k));
    if (orphans.length === 0) return 0;
    await withDb('readwrite', async (store) => {
      for (const k of orphans) store.delete(k);
      return null;
    });
    return orphans.length;
  } catch {
    return 0;
  }
}

/** Delete blobs that no attachments row references (idle garbage collection). */
export async function pruneOrphanAttachmentBlobs(engine: SqliteEngine): Promise<number> {
  let referenced: Set<string>;
  try {
    const rows = engine.all<{ blob_ref: string | null }>(
      "SELECT DISTINCT blob_ref FROM attachments WHERE blob_ref IS NOT NULL AND blob_ref <> ''",
    );
    referenced = new Set(rows.map((r) => r.blob_ref!).filter(Boolean));
  } catch {
    return 0; // column absent on pre-048 schemas
  }
  return pruneAttachmentBlobs(referenced);
}

export function parseDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  if (!dataUrl || !dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const meta = dataUrl.slice(5, comma);
  const isBase64 = /;base64/i.test(meta);
  const mime = meta.split(';')[0] || 'application/octet-stream';
  try {
    if (isBase64) {
      const binary = atob(dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return { mime, bytes };
    }
    return { mime, bytes: new TextEncoder().encode(decodeURIComponent(dataUrl.slice(comma + 1))) };
  } catch {
    return null;
  }
}

export function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mime || 'application/octet-stream'};base64,${btoa(binary)}`;
}

/**
 * Move inline attachment bytes (`data_url`) into the blob store.
 *
 * Resumable and safe to call on every boot: rows whose bytes already moved
 * have an empty `data_url` and are skipped. A row keeps its `data_url` until
 * its blob is written, read back and verified; only then is it cleared. The
 * database is compacted after at least one row moved.
 */
export async function externalizeAttachments(
  engine: SqliteEngine,
  opts: { dek?: CryptoKey | null } = {},
): Promise<{ moved: number; skipped: number; failed: number; error?: string }> {
  const dek = opts.dek === undefined ? attachmentSealDek() : opts.dek;
  let rows: { id: string; data_url: string | null }[];
  try {
    rows = engine.all<{ id: string; data_url: string | null }>(
      "SELECT id, data_url FROM attachments WHERE (blob_ref IS NULL OR blob_ref = '') AND data_url IS NOT NULL AND data_url <> ''",
    );
  } catch {
    return { moved: 0, skipped: 0, failed: 0 }; // pre-048 schema
  }
  if (rows.length === 0) return { moved: 0, skipped: 0, failed: 0 };
  if (!hasIdb()) return { moved: 0, skipped: rows.length, failed: 0, error: 'IndexedDB is not available' };

  let moved = 0;
  let skipped = 0;
  let failed = 0;
  let firstError: string | undefined;
  for (const row of rows) {
    const parsed = row.data_url ? parseDataUrl(row.data_url) : null;
    if (!parsed) {
      skipped++; // not inline base64 (for example a blob: URL) - leave it inline
      continue;
    }
    try {
      const hash = await sha256Hex(parsed.bytes);
      const db = await openBlobDb();
      try {
        const txRead = db.transaction(IDB_STORE, 'readonly');
        const existing = await reqResult(txRead.objectStore(IDB_STORE).get(hash));
        if (!existing) {
          const stored: StoredAttachmentBlob = dek
            ? { bytes: await encryptSnapshot(parsed.bytes, dek), sealed: true, size: parsed.bytes.length }
            : { bytes: parsed.bytes, sealed: false, size: parsed.bytes.length };
          const tx = db.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).put(stored, hash);
          await txDone(tx);
        }
      } finally {
        db.close();
      }
      // Verify what a later load will read.
      const verified = await getAttachmentBlob(hash, dek);
      if (!verified || (await sha256Hex(verified)) !== hash) {
        throw new Error('blob verification failed');
      }
      engine.run('UPDATE attachments SET blob_ref = ?, checksum = ?, data_url = NULL WHERE id = ?', [
        hash,
        hash,
        row.id,
      ]);
      moved++;
    } catch (err) {
      failed++;
      firstError ??= err instanceof Error ? err.message : String(err);
    }
  }

  if (moved > 0) {
    try {
      engine.compact();
    } catch { /* compaction is an optimisation */ }
    try {
      engine.run(
        "INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [ATTACHMENTS_EXTERNALIZED_META_KEY, new Date().toISOString()],
      );
    } catch { /* app_meta absent on very old schemas */ }
  }
  return { moved, skipped, failed, ...(firstError ? { error: firstError } : {}) };
}

/**
 * Reverse migration: copy blob bytes back into `data_url` and clear
 * `blob_ref`. Used for rollback to a build that reads only inline data.
 */
export async function internalizeAttachments(
  engine: SqliteEngine,
  opts: { dek?: CryptoKey | null } = {},
): Promise<{ restored: number; missing: number; failed: number }> {
  const dek = opts.dek === undefined ? attachmentSealDek() : opts.dek;
  let rows: { id: string; blob_ref: string | null; mime_type: string | null }[];
  try {
    rows = engine.all<{ id: string; blob_ref: string | null; mime_type: string | null }>(
      "SELECT id, blob_ref, mime_type FROM attachments WHERE blob_ref IS NOT NULL AND blob_ref <> ''",
    );
  } catch {
    return { restored: 0, missing: 0, failed: 0 }; // pre-048 schema
  }
  let restored = 0;
  let missing = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const bytes = await getAttachmentBlob(row.blob_ref!, dek);
      if (!bytes) {
        missing++;
        continue;
      }
      const dataUrl = bytesToDataUrl(bytes, row.mime_type || 'application/octet-stream');
      engine.run('UPDATE attachments SET data_url = ?, blob_ref = NULL WHERE id = ?', [dataUrl, row.id]);
      restored++;
    } catch {
      failed++;
    }
  }
  if (restored > 0) {
    try {
      engine.compact();
    } catch { /* best effort */ }
    try {
      engine.run('DELETE FROM app_meta WHERE key = ?', [ATTACHMENTS_EXTERNALIZED_META_KEY]);
    } catch { /* best effort */ }
  }
  return { restored, missing, failed };
}

/** DB attachment row + resolved `file_url` → the CaseAttachment state shape. */
export function attachmentRowToCaseAttachment(r: AttachmentRow, fileUrl: string): CaseAttachment {
  const format = (bytes: number | null | undefined): string | undefined => {
    if (bytes === null || bytes === undefined) return undefined;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${bytes} B`;
  };
  return {
    id: r.id,
    case_id: r.entity_id,
    filename: r.original_filename,
    file_type: r.mime_type,
    file_url: fileUrl,
    uploaded_at: r.created_at,
    uploaded_by: r.uploaded_by || 'System',
    file_size: r.description ?? format(r.size_bytes),
    size_bytes: r.size_bytes ?? undefined,
    checksum: r.checksum ?? undefined,
    description: r.description ?? undefined,
    blob_ref: r.blob_ref ?? undefined,
  };
}

/**
 * Build the per-case attachment map, loading external blobs. Rows with inline
 * `data_url` keep it; rows with `blob_ref` load and decrypt their blob. A row
 * whose blob is missing stays in the map with an empty `file_url` and is
 * counted in `missing`.
 */
export async function attachmentRowsToMirror(
  rows: AttachmentRow[],
  opts: { dek?: CryptoKey | null } = {},
): Promise<{ map: Record<string, CaseAttachment[]>; missing: number }> {
  const dek = opts.dek === undefined ? attachmentSealDek() : opts.dek;
  const map: Record<string, CaseAttachment[]> = {};
  let missing = 0;
  for (const r of rows) {
    let fileUrl = r.data_url || '';
    if (!fileUrl && r.blob_ref) {
      const bytes = await getAttachmentBlob(r.blob_ref, dek);
      if (bytes) fileUrl = bytesToDataUrl(bytes, r.mime_type || 'application/octet-stream');
      else missing++;
    }
    (map[r.entity_id] ||= []).push(attachmentRowToCaseAttachment(r, fileUrl));
  }
  return { map, missing };
}

/**
 * Metadata-only mirror: rows load without touching the blob store. Inline
 * rows keep their `data_url`; external rows keep an empty `file_url`.
 *
 * The attachment store is the largest part of the database, so boot must not
 * turn every file into a base64 data URL inside React state. The attachments
 * panel resolves the bytes for the case that is open instead.
 */
export function attachmentRowsToMirrorMeta(rows: AttachmentRow[]): Record<string, CaseAttachment[]> {
  const map: Record<string, CaseAttachment[]> = {};
  for (const r of rows) {
    (map[r.entity_id] ||= []).push(attachmentRowToCaseAttachment(r, r.data_url || ''));
  }
  return map;
}

/** Load and decrypt one external attachment as a data URL (null when missing). */
export async function attachmentUrlFor(
  blobRef: string,
  mimeType: string,
  opts: { dek?: CryptoKey | null } = {},
): Promise<string | null> {
  if (!blobRef) return null;
  const dek = opts.dek === undefined ? attachmentSealDek() : opts.dek;
  const bytes = await getAttachmentBlob(blobRef, dek);
  return bytes ? bytesToDataUrl(bytes, mimeType || 'application/octet-stream') : null;
}
