/**
 * Pre-restore safety snapshot storage.
 *
 * A restore REPLACES the live database. Before that happens we must keep one
 * recoverable copy of the outgoing data, otherwise a bad restore is
 * unrecoverable.
 *
 * Why this is not just `localStorage`: a .dentalbackup is the whole SQLite file
 * base64-encoded, so a safety copy is roughly as large as the database itself.
 * Storing it in localStorage means holding TWO full copies in a 5–10 MB quota,
 * which fails for any real clinic database — and the failure mode is the worst
 * possible one, a restore that reports "blocked" for reasons the user cannot see
 * or fix.
 *
 * IndexedDB stores binary blobs with a quota orders of magnitude larger and
 * without the 4x base64 expansion. localStorage remains as a fallback for
 * environments where IndexedDB is unavailable, and the restore stays blocked if
 * neither can hold the copy — a guardrail we want to keep.
 */

import { AtRestLockedError, isEncryptedSnapshot } from '../db/atRest';
import { decryptSnapshotOffThread, encryptSnapshotOffThread } from '../db/atRestWorkerClient';
import { isAtRestEnabled } from '../db/atRestPolicy';
import { currentDek } from '../db/atRestSession';

const DB_NAME = 'dsw_safety';
const STORE = 'snapshots';
const KEY = 'pre_restore';
/** localStorage fallback key (metadata + base64 payload). */
const LS_KEY = 'dsw_pre_restore_snapshot';
/**
 * Epoch stamp binding the IndexedDB copy to this installation's localStorage.
 *
 * A factory reset clears every `dsw_*` localStorage key but cannot reach the
 * IndexedDB record from its side of the codebase. Without a marker, the copy
 * of the PREVIOUS clinic's database stays readable - and "Recover previous
 * data" would put it back over the reset database. The stamp is written with
 * each snapshot and cleared by the reset with everything else; a stored copy
 * whose stamp is gone is stale and is discarded on read (DATA-16).
 */
const EPOCH_KEY = 'dsw_safety_epoch';

function ls(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

/** Records a fresh epoch for a snapshot about to be stored; null when localStorage cannot hold it. */
function stampEpoch(): string | null {
  try {
    const store = ls();
    if (!store) return null;
    const value = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    store.setItem(EPOCH_KEY, value);
    return value;
  } catch {
    return null;
  }
}

/** False only when the snapshot provably belongs to a cleared installation. */
function epochUsable(recordEpoch: string | undefined): boolean {
  if (!recordEpoch) return true; // legacy record written before the stamp existed
  const store = ls();
  if (!store) return true; // cannot tell - never destroy a copy that may be valid
  try {
    return store.getItem(EPOCH_KEY) === recordEpoch;
  } catch {
    return true;
  }
}

/**
 * Seals the outgoing database before it is stored anywhere.
 *
 * The safety copy is a full copy of the clinic's data - the same file the
 * at-rest envelope protects - so it must never be written in the clear. A
 * locked session has no key to seal with, and a restore cannot meaningfully
 * run while locked, so that is an error rather than a plaintext fallback.
 */
async function sealForStorage(bytes: Uint8Array, sealWith?: CryptoKey | null): Promise<Uint8Array> {
  /* `null` means "store in the clear" (sealing is off); `undefined` means
     "use the session key". They must not collapse into one another. */
  const dek = sealWith === null ? null : sealWith ?? currentDek();
  /* The policy is authoritative, exactly like the database save path: with
     sealing off, a data key may still be in memory (a restore adopts the
     backup's key) but the safety copy must stay readable after the reload
     that follows - and that reload may have no key to open a sealed copy
     with. With sealing on, a locked session stays an error. */
  if (!isAtRestEnabled()) return bytes;
  if (!dek) throw new AtRestLockedError();
  return encryptSnapshotOffThread(bytes, dek);
}

/** Opens a stored safety copy; legacy plaintext copies stay readable. */
async function openFromStorage(data: Uint8Array): Promise<Uint8Array> {
  if (!isEncryptedSnapshot(data)) return data;
  const dek = currentDek();
  if (!dek) throw new AtRestLockedError();
  const plain = await decryptSnapshotOffThread(data, dek);
  if (!plain) throw new Error('The safety copy could not be decrypted with this account.');
  return plain;
}

export interface SafetySnapshotMeta {
  takenAt: string;
  bytes: number;
  schemaVersion: number;
  /** Counts captured before the restore, for the "undo" summary line. */
  tableCounts?: Record<string, number>;
}

export interface SafetySnapshot {
  meta: SafetySnapshotMeta;
  data: Uint8Array;
  /** Installation epoch the copy belongs to (see EPOCH_KEY). */
  epoch?: string;
}

function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
  });
}

async function idbPut(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
  } finally {
    db.close();
  }
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openDb();
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
    });
  } finally {
    db.close();
  }
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB delete failed'));
    });
  } finally {
    db.close();
  }
}

/**
 * Persists the outgoing database. Throws only when NO backend could hold it —
 * callers must treat that as a hard block on restore.
 */
export async function saveSafetySnapshot(
  bytes: Uint8Array,
  meta: Omit<SafetySnapshotMeta, 'bytes'>,
  /**
   * Seal with this key instead of the session's.
   *
   * A restore switches the session to the backup's key BEFORE the restored
   * database is written. The pre-restore copy is the only way back from a bad
   * restore, so it must be sealed with the INCOMING key - the one the session
   * will hold when someone clicks Undo afterwards.
   */
  sealWith?: CryptoKey | null,
): Promise<'indexeddb' | 'localstorage'> {
  // The sealed buffer is fresh, so sql.js reusing its WASM heap on the next
  // export() cannot mutate what we store.
  const sealed = await sealForStorage(bytes, sealWith);
  // Stamp BEFORE storing: a record that exists while its stamp does not can
  // then only mean the reset cleared the stamp (or a failed write left it
  // unstamped, in which case the record is legacy-readable).
  const epoch = stampEpoch();
  const record: SafetySnapshot = {
    meta: { ...meta, bytes: bytes.length },
    data: sealed,
    ...(epoch ? { epoch } : {}),
  };

  try {
    await idbPut(KEY, record);
    safeRemoveLocalStorage();
    return 'indexeddb';
  } catch {
    // fall through to localStorage
  }

  localStorage.setItem(LS_KEY, JSON.stringify({
    meta: record.meta,
    b64: bytesToB64(sealed),
  }));
  return 'localstorage';
}

/** Reads back the pre-restore copy, or null when there is none. */
export async function loadSafetySnapshot(): Promise<SafetySnapshot | null> {
  let stored: SafetySnapshot | null = null;
  try {
    const record = await idbGet<SafetySnapshot>(KEY);
    if (record?.data?.length && epochUsable(record.epoch)) {
      stored = record;
    } else if (record?.data?.length) {
      // Belongs to an installation that was reset: drop it rather than keep
      // offering the previous clinic's database.
      await idbDelete(KEY).catch(() => undefined);
    }
  } catch {
    // fall through to localStorage
  }
  if (!stored) {
    try {
      const raw = localStorage.getItem(LS_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed?.b64) stored = { meta: parsed.meta, data: b64ToBytes(parsed.b64) };
    } catch {
      return null;
    }
  }
  if (!stored) return null;
  return { meta: stored.meta, data: await openFromStorage(stored.data) };
}

/** Metadata only — safe to call during render/bootstrap. */
export async function readSafetySnapshotMeta(): Promise<SafetySnapshotMeta | null> {
  try {
    const record = await idbGet<SafetySnapshot>(KEY);
    if (record?.meta) {
      if (!epochUsable(record.epoch)) {
        await idbDelete(KEY).catch(() => undefined);
        return null;
      }
      return record.meta;
    }
  } catch {
    // fall through
  }
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    return JSON.parse(raw)?.meta ?? null;
  } catch {
    return null;
  }
}

export async function clearSafetySnapshot(): Promise<void> {
  try {
    await idbDelete(KEY);
  } catch {
    /* best effort — localStorage removal below is the important part */
  }
  safeRemoveLocalStorage();
  try {
    ls()?.removeItem(EPOCH_KEY);
  } catch {
    /* non-fatal */
  }
}

function safeRemoveLocalStorage(): void {
  try {
    localStorage.removeItem(LS_KEY);
  } catch {
    /* non-fatal */
  }
}
