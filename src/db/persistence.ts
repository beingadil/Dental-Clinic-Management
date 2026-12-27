import { SqliteEngine } from './engine';
import { getDatabase } from './core';
import { hasPendingSync } from './syncCore';
import { recordFailure, recordSuccess, type FailureCause } from './failureLog';
// Static, not `await import(...)`: `@tauri-apps/api/core` is already in the
// entry chunk (window.js and the dialog plugin re-export it statically), so it
// evaluates at startup either way. Deferring the binding bought nothing and
// only warned. Both APIs are inert outside Tauri — `invoke` touches
// `window.__TAURI_INTERNALS__` when *called*, not at import time.
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { AtRestLockedError, encryptSnapshot, isEncryptedSnapshot } from './atRest';
import { decryptSnapshotOffThread, encryptSnapshotOffThread } from './atRestWorkerClient';
import { isAtRestEnabled } from './atRestPolicy';
import { currentDek } from './atRestSession';
import { pinPreMigrationBackup } from '../services/backupPins';
import { startSpan, endSpan } from '../dev/perf';

/** The key to seal with, or null when the policy is off (plaintext is intended). */
const currentSealingDek = (): CryptoKey | null => (isAtRestEnabled() ? currentDek() : null);

/**
 * Local persistence for the SQLite database.
 *
 * - Browser: snapshots serialize the full SQLite file into IndexedDB under a
 *   single binary-safe base64 key (zero-config, survives restarts), falling
 *   back to localStorage only when IndexedDB is unavailable.
 *
 *   IndexedDB, not localStorage, is the primary browser store on purpose. A
 *   localStorage origin quota is ~5 MB and base64 inflates the database by
 *   4/3, so a real clinic database (~3.7 MB) hits the ceiling and every
 *   subsequent save throws QuotaExceededError — persistence stops silently
 *   and the banner reports "changes are not being written to disk". IndexedDB
 *   is quota'd against free disk instead, so the same snapshot simply fits.
 * - Desktop (Tauri): the exact same engine bytes are written to a real
 *   `dental_solutions.sqlite` file in the OS app-data directory via IPC,
 *   atomically (tmp file + fsync + rename). Same engine, same file format.
 */

const SNAPSHOT_KEY = 'dsw_sqlite_snapshot';
const DIRTY_KEY = 'dsw_sqlite_dirty';
const MAGIC = 'DSDB1';

/** IndexedDB location for the browser snapshot. */
const IDB_NAME = 'dsw_sqlite';
const IDB_STORE = 'snapshots';
const IDB_KEY = 'database';

/**
 * Retry backoff after a failed save, in ms.
 *
 * A permanently failing save used to be retried every 5 s by the checkpoint
 * timer, and each attempt re-serialized the WHOLE database (export + base64
 * over megabytes) before throwing the same QuotaExceededError. That is what
 * made the app "become slow" once the snapshot outgrew localStorage: a
 * multi-megabyte re-encode every five seconds, forever, on the UI thread.
 */
const SAVE_BACKOFF_MS = [0, 1_000, 5_000, 15_000, 60_000, 300_000];
/**
 * Consecutive failed saves. Mirrored from the PERSISTED journal in failureLog
 * rather than owned here: as a plain module variable it reset to 0 on every
 * reload, so a save that had been failing for a week looked brand new — and
 * healthy — each morning when the clinic reopened the app.
 */
let saveFailures = 0;
let lastSaveAttemptAt = 0;

/**
 * Fingerprint of the last snapshot that reached disk. A save that exports the
 * same bytes (same length + FNV-1a) under the same sealing mode/key needs no
 * seal and no write: the file on disk is already correct. This is what makes
 * an autosave triggered by a no-op state change cheap instead of re-sealing
 * 46 MB on every debounce.
 */
interface SnapshotFingerprint {
  length: number;
  hash: number;
  sealed: boolean;
  dek: CryptoKey | null;
}
let lastSavedFingerprint: SnapshotFingerprint | null = null;

/** FNV-1a 32-bit: a single pass over the export, far cheaper than SHA-256. */
function fnv1a(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
/** Where the last snapshot actually landed. Reported by Settings > Database & Backup. */
let lastBackend: SnapshotBackend | null = null;
/** Serialized size of the last snapshot, so a quota message can state it. */
let lastSnapshotBytes = 0;
/**
 * In-memory time of the last successful save in THIS session. The journal only
 * writes a success timestamp when it is clearing a streak (to stay off the
 * checkpoint path), so without this a perfectly healthy app reported "last save
 * OK never", which reads like a bug to the person relying on it.
 */
let lastSaveAt: string | null = null;

export type SnapshotBackend = 'desktop' | 'indexeddb' | 'localstorage' | 'none' | 'unchanged';

function backoffDelay(failures: number): number {
  return SAVE_BACKOFF_MS[Math.min(failures, SAVE_BACKOFF_MS.length - 1)];
}

/**
 * Tag an error with the cause known at the throw site. The save path can see
 * WHY it failed (quota vs blocked IndexedDB vs missing storage) but only as a
 * local condition; without this tag the catch below could only report a string.
 */
function withCause(err: Error, cause: FailureCause): Error {
  (err as Error & { failureCause?: FailureCause }).failureCause = cause;
  return err;
}

function causeOf(err: unknown): FailureCause | undefined {
  return (err as { failureCause?: FailureCause } | null)?.failureCause;
}

/** Chromium reports this as a name; Safari and jsdom only set `code`. */
function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number };
  return e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22;
}

function formatBytes(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * localStorage is not merely quota-limited: in Node (tests), in jsdom, and in
 * some private-mode browsers it is absent entirely, and touching it threw out
 * of an otherwise successful save. The dirty flag is an optimisation hint —
 * it must never be able to fail a save.
 */
function ls(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function lsSet(key: string, value: string): void {
  try {
    ls()?.setItem(key, value);
  } catch {
    /* quota or unavailable — the snapshot itself is what matters */
  }
}

function lsRemove(key: string): void {
  try {
    ls()?.removeItem(key);
  } catch {
    /* nothing to reclaim */
  }
}

/** Every real SQLite database file starts with this 16-byte header. */
const SQLITE_MAGIC = 'SQLite format 3\x00';

/** Guards the engine against parsing non-SQLite bytes (HTML 404 bodies,
 *  truncated writes, 0-length files). Feeding those to sql.js throws
 *  'expected magic word 00 61 73 6d' style errors and bricks the boot. */
function asSqliteBytes(bytes: Uint8Array | null): Uint8Array | null {
  if (!bytes || bytes.length === 0) return null;
  let header = '';
  for (let i = 0; i < SQLITE_MAGIC.length; i++) header += String.fromCharCode(bytes[i]);
  if (header !== SQLITE_MAGIC) {
    // Not a database file — never feed it to the engine. Starting empty is
    // safe: a non-SQLite file contains no recoverable clinic data, and the
    // next autosave replaces it with a real database.
    console.error(
      `[db] persisted snapshot is not a SQLite database (got ${bytes.length} bytes, ` +
      `bad magic) — starting from a fresh database`,
    );
    return null;
  }
  return bytes;
}

/**
 * Opens stored snapshot bytes: decrypts an at-rest envelope, returns legacy
 * plaintext untouched.
 *
 * Throws - never returns null - when the bytes are ours but cannot be opened
 * in this session. A null here would boot an empty engine, and the next
 * autosave would write it over the only copy of the clinic's database.
 */
async function openSnapshotBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (!isEncryptedSnapshot(bytes)) return bytes; // legacy plaintext until the migration runs
  const dek = currentDek();
  if (!dek) throw new AtRestLockedError();
  const plain = await decryptSnapshotOffThread(bytes, dek);
  if (!plain) throw new Error('The database could not be decrypted with this account.');
  return plain;
}

/** True when running inside the Tauri desktop shell. */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Absolute path of the desktop database file, once db_load has resolved it. */
let desktopDbPath: string | null = null;

/** The live database file location (desktop only; null in the browser). */
export function getDesktopDatabasePath(): string | null {
  return desktopDbPath;
}

/** Desktop IPC bindings (only callable when isDesktop()). */
async function desktopDb(): Promise<{
  // db_load takes no arguments. The Rust command used to accept a `path` override
// that bypassed every containment check - and because `Connection::open`
// CREATES a missing file, that was an arbitrary-file-write primitive handed to
// the webview. Nothing in src/ ever passed one (restore goes through
// db_save_bytes), so the parameter was removed rather than validated.
  db_load: () => Promise<{ path: string; existed: boolean; sealed: boolean; bytes?: number }>;
  /* Raw binary over IPC: the Rust side answers with the file bytes as an
     ArrayBuffer (mocked bridges in tests may still answer base64 text, which
     the caller accepts) and takes the bytes as the raw request body. */
  db_read_bytes: () => Promise<ArrayBuffer | string>;
  /* Chunked read used for large sealed databases so the whole file is never
     held in WebView2 memory as one buffer. */
  db_read_bytes_range: (offset: number, length: number) => Promise<ArrayBuffer | string>;
  db_save_bytes: (bytes: Uint8Array) => Promise<{ path: string; bytes: number }>;
  // db_backup_file takes no arguments either. The Rust side used to take a
  // caller-supplied `dest` and `fs::copy` straight into it, overwriting
  // whatever sat there with the clinic's database. BackupTab exports via
  // save_file_bytes + the native save dialog instead, which is where a
  // user-chosen destination actually belongs.
  db_backup_file: () => Promise<string>;
  // The auth index (per-user wrapped data keys) must live beside the database
  // so a restore carries both halves. Rust owns the path; the webview only
  // sends text.
  auth_index_load: () => Promise<string | null>;
  auth_index_save: (args: { text: string }) => Promise<void>;
  // The plaintext copy kept across the one-time migration. Rust owns both
  // paths for the same reason: the webview never chooses where a copy of the
  // clinic's database lands, and the copy is removed only after the sealed
  // file has actually opened once.
  db_premigration_save: () => Promise<string | null>;
  db_premigration_delete: () => Promise<boolean>;
}> {
  return {
    db_load: () => invoke('db_load'),
    db_read_bytes: () => invoke('db_read_bytes'),
    db_read_bytes_range: (offset, length) => invoke('db_read_bytes_range', { offset, length }),
    /* Raw binary first; if the webview/Tauri pair does not deliver it as a raw
       body the command still accepts { bytesB64 }, so a save is never lost. */
    db_save_bytes: async (bytes) => {
      try {
        return await invoke('db_save_bytes', bytes);
      } catch (rawError) {
        try {
          return await invoke('db_save_bytes', { bytesB64: b64encode(bytes) });
        } catch {
          throw rawError;
        }
      }
    },
    db_backup_file: () => invoke('db_backup_file'),
    auth_index_load: () => invoke('auth_index_load'),
    auth_index_save: (args) => invoke('auth_index_save', args),
    db_premigration_save: () => invoke('db_premigration_save'),
    db_premigration_delete: () => invoke('db_premigration_delete'),
  };
}

/**
 * The auth index as raw text, or null when none was written yet.
 *
 * Kept here rather than in authIndexStore so the store never touches IPC
 * directly: browser builds have no bridge, and a null there means "no index",
 * not "an empty index" - the caller decides whether to rebuild one.
 */
export async function loadAuthIndexText(): Promise<string | null> {
  if (!isDesktop()) return null;
  const tauri = await desktopDb();
  return tauri.auth_index_load();
}

/** Persist the auth index beside the database (desktop only; no-op on web). */
export async function saveAuthIndexText(text: string): Promise<void> {
  if (!isDesktop()) return;
  const tauri = await desktopDb();
  await tauri.auth_index_save({ text });
}

/**
 * Copies the on-disk database to a timestamped `.bak` right now (desktop).
 * Returns the backup path, or null when unavailable or failed.
 *
 * Used before migrations run: a migration can rewrite rows, the daily
 * rotation may not have run, and a failure would otherwise leave no copy of
 * the pre-migration database.
 */
export async function backupDesktopFileNow(): Promise<string | null> {
  if (!isDesktop()) return null;
  try {
    const tauri = await desktopDb();
    const path = await tauri.db_backup_file();
    /* Pin it out of the scheduled rotation: this is the only copy of the
       database as it was BEFORE the migration that is about to run, and the
       retention sweep would otherwise delete it within `keep` days. */
    pinPreMigrationBackup(path.split(/[\\/]/).pop() || path);
    return path;
  } catch (err) {
    console.warn('[db] pre-migration backup failed', err);
    return null;
  }
}

/**
 * Every byte value as its own one-character string, built once.
 *
 * `String.fromCharCode(...bytes)` is the obvious way to widen bytes to a
 * binary string and it is the slow one: spreading an 8.8 MB snapshot in 32 KB
 * slices measures 582 ms on V8, which is more than the whole autosave debounce
 * and lands directly on the UI thread, every save. Indexing a prebuilt table
 * is the same output with no argument splat: 217 ms for the same bytes,
 * byte-identical result (asserted by tests/db/base64.test.ts).
 */
const LATIN1_CHARS: string[] = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i));

/**
 * base64 of `bytes`, chunked at a MULTIPLE OF 3 bytes (base64 is a 3-byte
 * group encoding, so only a 3-aligned split produces chunks that concatenate
 * into the same string as one pass would).
 */
const B64_CHUNK = 0xc000; // 49152 = 3 * 16384
export function b64encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    const end = Math.min(i + B64_CHUNK, bytes.length);
    let binary = '';
    for (let j = i; j < end; j += 4096) {
      const stop = Math.min(j + 4096, end);
      let s = '';
      for (let k = j; k < stop; k++) s += LATIN1_CHARS[bytes[k]];
      binary += s;
    }
    out += btoa(binary);
  }
  return out;
}

export function b64decode(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ------------------------------------------------------------- IndexedDB store
let idbPromise: Promise<IDBDatabase | null> | null = null;

/**
 * Opens the snapshot database, or resolves null when IndexedDB is missing or
 * blocked (Node tests, jsdom, private-mode browsers). Cached: the open is a
 * round trip to the browser and runs on every load and every save.
 */
function openIdb(): Promise<IDBDatabase | null> {
  if (idbPromise) return idbPromise;
  const attempt = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!idb) {
        resolve(null);
        return;
      }
      const req = idb.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };        req.onsuccess = () => resolve(req.result);
      // A blocked or unavailable IndexedDB must degrade to localStorage, not
      // take the whole boot down.
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  }).then((db) => {
    // Runs a microtask later, so the assignment below has already happened and
    // clearing the cache here actually sticks.
    if (db === null) forgetIdbFailure();
    return db;
  });
  idbPromise = attempt;
  return attempt;
}

/**
 * Forgets the cached open result after ANY non-success, so "blocked right now"
 * does not become "unavailable forever".
 *
 * The realistic case: two app windows, one of them mid-version-change, so the
 * open fires `onblocked`. Caching that null meant this session silently wrote
 * to the ~5 MB localStorage fallback instead — and, once the database outgrew
 * it, silently stopped persisting at all — for a condition that clears by
 * itself a second later. Retrying costs one promise allocation per save.
 */
function forgetIdbFailure(): void {
  idbPromise = null;
}

function idbRequest<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest): Promise<T | null> {
  return openIdb().then(
    (db) =>
      new Promise<T | null>((resolve, reject) => {
        if (!db) {
          resolve(null);
          return;
        }
        let req: IDBRequest;
        try {
          req = fn(db.transaction(IDB_STORE, mode).objectStore(IDB_STORE));
        } catch (err) {
          reject(err);
          return;
        }
        req.onsuccess = () => resolve(req.result as T);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
      }),
  );
}

/**
 * Reads the browser snapshot from IndexedDB; null when absent/unavailable.
 *
 * The snapshot is stored as the RAW sealed bytes (a Uint8Array). Older builds
 * stored `MAGIC:base64` text, which inflated every save and load by a third
 * and spent main-thread time in a JavaScript base64 loop on every write; both
 * shapes are accepted so upgrades keep their data.
 */
async function readIdbSnapshot(): Promise<string | Uint8Array | null> {
  const value = await idbRequest<unknown>('readonly', (s) => s.get(IDB_KEY) as IDBRequest);
  if (typeof value === 'string') return value;
  /* Binary values survive structured clone, but the CLONE's prototype can
     belong to another realm (jsdom, workers, older engines), where
     `instanceof Uint8Array` is false. Accept any binary view. */
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/** Writes the browser snapshot to IndexedDB. Throws on a real write failure. */
async function writeIdbSnapshot(value: string | Uint8Array): Promise<void> {
  await idbRequest('readwrite', (s) => s.put(value, IDB_KEY) as IDBRequest);
}

/**
 * Drops the legacy localStorage snapshot once IndexedDB holds the same data.
 * Without this the app carries two full copies of the database, which on a
 * near-quota origin is the difference between fitting and not.
 */
function dropLegacySnapshot(): void {
  lsRemove(SNAPSHOT_KEY);
}

/** Raw stored bytes plus whether a stored file/record actually existed. */
interface StoredSnapshot {
  bytes: Uint8Array;
  existed: boolean;
}

/**
 * Bytes read on a locked boot, kept for the unlock that follows.
 *
 * The locked boot has to read the sealed file to discover that it is sealed.
 * Without this the unlock reads the same file over IPC a second time (13 MB
 * on a real clinic database, base64-encoded across the boundary). The bytes
 * are only kept while nothing could have written them: a locked app cannot
 * save, and the cache is consumed by the next read.
 */
let lockedBootBytes: Uint8Array | null = null;
/** Set for the ONE load that belongs to the unlock right after a locked boot. */
let reuseLockedBytes = false;

/**
 * Reads the snapshot exactly as stored - the at-rest envelope, or a legacy
 * plaintext SQLite file - and nothing else. Deciding what those bytes MEAN is
 * loadSnapshot's job; the migration needs the raw bytes so it can seal the
 * very file it read instead of a re-export that may differ from it.
 */
async function readStoredSnapshot(): Promise<StoredSnapshot | null> {
  if (isDesktop()) {
    const tauri = await desktopDb();
    const info = await tauri.db_load();
    desktopDbPath = info.path;
    // eslint-disable-next-line no-console
    console.info(`[db] desktop database file: ${info.path} (${info.existed ? 'existing' : 'new'})`);

    /* FAIL CLOSED once a database file exists.
     *
     * This used to return null on any read error or bad magic, which boots a
     * FRESH empty engine - and autosave then writes it over the original file
     * within seconds. A transient read failure (antivirus holding the file), a
     * 0-byte file or a corrupt header would silently destroy the clinic's only
     * copy. Starting empty is only correct when there is nothing to lose: a
     * genuinely new install (no file) or an unreadable file that does not
     * exist yet.
     */
    try {
      /* The unlock after a locked boot reuses what that boot already read:
         same process, and nothing could have written the file meanwhile.
         Only that one load opts in (see loadSnapshot). */
      const cached = reuseLockedBytes ? lockedBootBytes : null;
      lockedBootBytes = null;
      if (cached) return { bytes: cached, existed: info.existed };
      // Sealed DB, no key in memory: don't pull the whole file into the
      // WebView2 heap (large DBs crash the renderer before the lock screen).
      // The unlock reads it after setting the DEK.
      if (info.sealed && !currentDek()) {
        lastSnapshotWasEncrypted = true;
        throw new AtRestLockedError();
      }
      /* Read in chunks so a large sealed database never lands in WebView2 as
         one giant buffer. When db_load reports the file size, read straight
         into one preallocated buffer: each chunk is copied in and dropped, so
         peak memory stays at ~1x the file instead of the 2x a chunks array +
         joined copy needs. Falls back to the whole-file read when the chunked
         command is unavailable (older bridges / test mocks). */
      let bytes: Uint8Array;
      try {
        const CHUNK = 4 * 1024 * 1024;
        const total = typeof info.bytes === 'number' && info.bytes > 0 ? info.bytes : 0;
        if (total > 0) {
          const target = new Uint8Array(total);
          let offset = 0;
          while (offset < total) {
            const want = Math.min(CHUNK, total - offset);
            const part = await tauri.db_read_bytes_range(offset, want);
            if (part == null) throw new Error('db_read_bytes_range unavailable');
            const chunk =
              typeof part === 'string' ? b64decode(part) : new Uint8Array(part);
            if (chunk.length === 0) break;
            const take = Math.min(chunk.length, total - offset);
            target.set(take === chunk.length ? chunk : chunk.subarray(0, take), offset);
            offset += take;
            if (chunk.length < want) break;
          }
          // The file can shrink between db_load and this read (external edit):
          // keep only the bytes that were actually read.
          bytes = offset < total ? target.subarray(0, offset) : target;
        } else {
          const chunks: Uint8Array[] = [];
          let offset = 0;
          // eslint-disable-next-line no-constant-condition
          while (true) {
            const part = await tauri.db_read_bytes_range(offset, CHUNK);
            // A null answer means the bridge does not implement the chunked
            // command (older builds / test mocks): fall back to the whole-file read.
            if (part == null) throw new Error('db_read_bytes_range unavailable');
            const chunk =
              typeof part === 'string' ? b64decode(part) : new Uint8Array(part);
            if (chunk.length === 0) break;
            chunks.push(chunk);
            offset += chunk.length;
            if (chunk.length < CHUNK) break;
          }
          const sum = chunks.reduce((s, c) => s + c.length, 0);
          bytes = new Uint8Array(sum);
          let pos = 0;
          for (const c of chunks) {
            bytes.set(c, pos);
            pos += c.length;
          }
        }
      } catch {
        const raw = await tauri.db_read_bytes();
        if (!raw || (typeof raw === 'string' && raw.length === 0)) return null;
        bytes = typeof raw === 'string' ? b64decode(raw) : new Uint8Array(raw);
      }
      /* An EMPTY file holds nothing to protect. SQLite leaves the file at 0
         bytes after db_load creates it until the first write, so a first boot
         that failed before saving would otherwise make every later boot
         refuse - unbootable forever, with no restore UI reachable. */
      if (bytes.length === 0) return null;
      return { bytes, existed: info.existed };
    } catch (err) {
      if (err instanceof AtRestLockedError) throw err;
      // A sealed database that could not be read is still a locked database:
      // show the unlock screen rather than a dead-end failure page.
      if (info.sealed) throw new AtRestLockedError();
      if (!info.existed) return null;
      throw new Error(
        `The database at ${info.path} exists but could not be read. The app stopped ` +
          'instead of starting empty and overwriting it. Move the file aside or restore a ' +
          'backup, then retry.',
        { cause: err },
      );
    }
  }

  let raw: string | Uint8Array | null = null;
  let fromIdb = false;
  /* Same reuse as desktop, and only for the unlock load. */
  const cachedBytes = reuseLockedBytes ? lockedBootBytes : null;
  lockedBootBytes = null;
  if (cachedBytes) return { bytes: cachedBytes, existed: true };
  try {
    raw = await readIdbSnapshot();
    fromIdb = raw !== null;
    if (raw === null) raw = ls()?.getItem(SNAPSHOT_KEY) ?? null;
  } catch (err) {
    console.error('[db] failed to load snapshot — starting from empty database', err);
    return null;
  }
  if (!raw) return null;
  /* Raw-bytes form (current): the sealed envelope or a legacy plaintext
     SQLite file, stored without the MAGIC:base64 wrapper. */
  if (raw instanceof Uint8Array) return { bytes: raw, existed: true };
  if (!raw.startsWith(MAGIC + ':')) {
    console.warn('[db] snapshot header mismatch — starting from empty database');
    if (fromIdb) await idbRequest('readwrite', (s) => s.delete(IDB_KEY) as IDBRequest).catch(() => null);
    else lsRemove(SNAPSHOT_KEY);
    return null;
  }
  try {
    return { bytes: b64decode(raw.slice(MAGIC.length + 1)), existed: true };
  } catch (err) {
    console.error('[db] failed to load snapshot — starting from empty database', err);
    return null;
  }
}

/**
 * Whether the snapshot the last loadSnapshot() read was sealed.
 *
 * Recorded here, at the one place that sees the raw bytes, so the boot can
 * decide to drop the pre-migration copy only once the sealed file has
 * actually opened - never before.
 */
let lastSnapshotWasEncrypted = false;
export function wasLastSnapshotEncrypted(): boolean {
  return lastSnapshotWasEncrypted;
}

/** Loads the persisted engine bytes: real file on desktop, IndexedDB (or localStorage) in browser. */
export async function loadSnapshot(opts: { reuseLockedBytes?: boolean } = {}): Promise<Uint8Array | null> {
  lastSnapshotWasEncrypted = false;
  reuseLockedBytes = !!opts.reuseLockedBytes;
  try {
    return await loadSnapshotInner();
  } finally {
    reuseLockedBytes = false;
  }
}

async function loadSnapshotInner(): Promise<Uint8Array | null> {
  const stored = await readStoredSnapshot();
  if (!stored) return null;
  lastSnapshotWasEncrypted = isEncryptedSnapshot(stored.bytes);
  // Outside any catch: a locked or undecryptable file is not a read error,
  // and folding it in would tell the user to restore a backup when all they
  // need is to sign in.
  let opened: Uint8Array;
  try {
    opened = await openSnapshotBytes(stored.bytes);
  } catch (err) {
    /* Sealed and no key yet. Don't hold the bytes in the JS heap while the
       lock screen is shown - a large DB would sit in memory for the whole
       password prompt (and on very large DBs that crashes WebView2). The
       unlock reads the file again; the extra IPC read is cheap vs an OOM. */
    if (err instanceof AtRestLockedError) lockedBootBytes = null;
    throw err;
  }
  const bytes = asSqliteBytes(opened);
  if (bytes) return bytes;
  if (!stored.existed) return null;
  throw new Error(
    `The database at ${desktopDbPath ?? 'the app data folder'} exists but is not a readable SQLite ` +
      'database. The app stopped instead of starting empty and overwriting it. Move the file aside ' +
      'or restore a backup, then retry.',
  );
}

/**
 * The stored bytes without opening them (sealed stays sealed).
 * Used by the migration, which must seal exactly what is on disk.
 */
export async function loadRawSnapshot(): Promise<Uint8Array | null> {
  return (await readStoredSnapshot())?.bytes ?? null;
}

/**
 * Replaces the stored snapshot with bytes that are already in their final
 * form. The migration is the only caller: it writes the envelope it just
 * verified, and every ordinary save keeps going through saveSnapshot, which
 * seals first. After a successful migration the plaintext database is never
 * written again.
 */
export async function saveRawSnapshot(bytes: Uint8Array): Promise<void> {
  if (isDesktop()) {
    const tauri = await desktopDb();
    await tauri.db_save_bytes(bytes);
    return;
  }

  const encoded = MAGIC + ':' + b64encode(bytes);
  if (await openIdb()) {
    // A failing IndexedDB write must not fall back to localStorage: the stale
    // IndexedDB copy wins on the next load and would shadow the newer bytes.
    await writeIdbSnapshot(bytes);
    dropLegacySnapshot();
  } else {
    if (!ls()) throw new Error('This browser exposes no storage for the database snapshot.');
    localStorage.setItem(SNAPSHOT_KEY, encoded);
  }
  lsSet(DIRTY_KEY, 'false');
}

const IDB_PREMIGRATION_KEY = 'database.premigration';
const LEGACY_PREMIGRATION_KEY = 'dsw_sqlite_snapshot.premigration';

/**
 * Keeps the pre-migration plaintext snapshot beside the database.
 *
 * Deliberately NOT under the live snapshot key: the migration is about to
 * replace that one, and a copy there would be overwritten by the sealed
 * bytes. It is deleted only after a later boot opens the sealed database
 * successfully (see wasLastSnapshotEncrypted) - until that boot proves the
 * envelope opens, this copy is the only recoverable database.
 */
export async function keepPreMigrationSnapshot(plain: Uint8Array): Promise<void> {
  if (isDesktop()) {
    const tauri = await desktopDb();
    await tauri.db_premigration_save();
    return;
  }
  const encoded = MAGIC + ':' + b64encode(plain);
  try {
    if (await openIdb()) {
      await idbRequest('readwrite', (s) => s.put(encoded, IDB_PREMIGRATION_KEY) as IDBRequest);
      return;
    }
  } catch {
    /* fall through to localStorage */
  }
  if (!ls()) throw new Error('No storage is available to keep a copy of the database.');
  localStorage.setItem(LEGACY_PREMIGRATION_KEY, encoded);
}

/** Drops the pre-migration copy now that the sealed database has opened. */
export async function dropPreMigrationSnapshot(): Promise<void> {
  if (isDesktop()) {
    try {
      const tauri = await desktopDb();
      await tauri.db_premigration_delete();
    } catch (err) {
      console.warn('[db] could not remove the pre-migration copy', err);
    }
    return;
  }
  try {
    await idbRequest('readwrite', (s) => s.delete(IDB_PREMIGRATION_KEY) as IDBRequest);
  } catch {
    /* IndexedDB unavailable - the localStorage copy is the only one */
  }
  lsRemove(LEGACY_PREMIGRATION_KEY);
}

/**
 * Last persistence failure, or null when the last write succeeded.
 *
 * A failed save used to be a console.error and nothing else: the app kept
 * running happily on in-memory data that no longer had a copy anywhere, and
 * the clinic only found out when the work was gone at close. Surfacing this
 * is the whole point of tracking it (audit D6).
 */
let lastSaveError: string | null = null;

function noteSaveFailure(err: unknown, detail?: string): void {
  lastSaveError = err instanceof Error ? err.message : String(err);
  // The streak comes back from the persisted journal, so backoff resumes (and
  // the panel can report "failing since <date>") across restarts.
  saveFailures = recordFailure('save', err, { cause: causeOf(err), detail }).streak;
  emitSaveStatus();
}

function noteSaveSuccess(): void {
  lastSaveAt = new Date().toISOString();
  // Stay a no-op while healthy: this runs on every checkpoint, and the journal
  // write is a localStorage round trip we must not pay for 17,280 times a day.
  const recovering = saveFailures > 0 || lastSaveError !== null;
  saveFailures = 0;
  if (!recovering) return;
  lastSaveError = null;
  recordSuccess('save');
  emitSaveStatus();
}

function emitSaveStatus(): void {
  try {
    window.dispatchEvent(new Event('db:save-status'));
  } catch {
    /* no DOM (tests/Node) — nothing to notify */
  }
}

export function getLastSaveError(): string | null {
  return lastSaveError;
}

/** Where the last successful snapshot was written (null before the first save). */
export function getLastSaveBackend(): SnapshotBackend | null {
  return lastBackend;
}

/** Byte length of the last snapshot handed to the store, 0 before the first save. */
export function getLastSnapshotBytes(): number {
  return lastSnapshotBytes;
}

/** When this session last wrote a snapshot successfully; null before then. */
export function getLastSaveAt(): string | null {
  return lastSaveAt;
}

/**
 * Writes the engine's bytes to disk / storage.
 *
 * Browser order of preference:
 *   1. IndexedDB — quota is disk-backed, so it holds any realistic database.
 *   2. localStorage — legacy fallback, ~5 MB origin quota.
 * A failure at either level keeps the in-memory truth, records a message the
 * banner can act on, and backs off so the 5 s checkpoint does not re-encode
 * megabytes forever.
 */
/**
 * Every snapshot write runs through this chain, one at a time, in call order.
 *
 * The 400 ms debounce, the 5 s checkpoint, the visibility handler and the
 * close path can each start a save while an earlier IPC write is still in
 * flight. Each save exports the engine at call time, but the writes can
 * COMPLETE out of order - and then the older snapshot is the one left on
 * disk. Chaining also moves the export into the queued task, so the last
 * queued save always writes the newest state.
 */
let saveChain: Promise<unknown> = Promise.resolve();
/** The one queued (not yet started) save; later calls ride on it. */
let queuedSave: Promise<boolean> | null = null;

/**
 * Save generations (DATA-19).
 *
 * The IPC timeout unblocks the chain but cannot cancel the Rust command: an
 * abandoned `db_save_bytes` can still finish later and rename its OLD
 * snapshot over a newer one. Every dispatched write carries a generation;
 * when a timed-out write finally settles and a newer generation has already
 * committed, the newest state is written again so the stale bytes never stay
 * on disk. `abandonedWrites` keeps those writes visible until they settle -
 * while one is out, what is on disk is not trustworthy, so the close path
 * must still treat the snapshot as dirty.
 */
let saveGeneration = 0;
let committedGeneration = 0;
const abandonedWrites = new Set<Promise<unknown>>();

function watchAbandonedWrite(generation: number, write: Promise<unknown>): void {
  abandonedWrites.add(write);
  const settled = () => abandonedWrites.delete(write);
  write.then(
    () => {
      settled();
      // The write DID land. If a newer save committed meanwhile, these older
      // bytes may now be the ones on disk: rewrite the current state.
      if (generation < committedGeneration) {
        /* The older bytes may now be on disk, so the saved-fingerprint no
           longer proves the store matches memory. Force the rewrite below to
           export and write again instead of taking the identical-snapshot
           skip. */
        lastSavedFingerprint = null;
        dirty = true;
        armFlush();
      }
    },
    settled,
  );
}

function serializeSave<T>(task: () => Promise<T>): Promise<T> {
  const run = saveChain.then(task, task);
  // Keep the chain alive after a failed save: one rejected write must not
  // block every later one.
  saveChain = run.then(() => undefined, () => undefined);
  return run;
}

export function saveSnapshot(engine: SqliteEngine, opts: { force?: boolean } = {}): Promise<boolean> {
  /* Coalesce: a queued save exports at RUN time, so it already covers every
     write made since it was queued. Without this, sustained writes during a
     slow save queued one full database export per debounce tick. A forced
     save (restore) never rides on someone else's engine. */
  if (!opts.force && queuedSave) return queuedSave;
  const run = serializeSave(() => {
    if (queuedSave === run) queuedSave = null;
    return saveSnapshotNow(engine, opts);
  });
  queuedSave = run;
  return run;
}

/** Longest one IPC write may hang before the chain reports failure instead. */
const SAVE_IPC_TIMEOUT_MS = 30_000;

/** A timeout rejection, distinguishable from a write that actually failed. */
type SaveIpcTimeout = Error & { ipcTimeout?: boolean };

function withIpcTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        const err: SaveIpcTimeout = new Error(
          `${label} did not answer within ${SAVE_IPC_TIMEOUT_MS / 1000}s`,
        );
        err.ipcTimeout = true;
        reject(err);
      },
      SAVE_IPC_TIMEOUT_MS,
    );
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

async function saveSnapshotNow(engine: SqliteEngine, opts: { force?: boolean } = {}): Promise<boolean> {
  const span = startSpan('saveSnapshotNow');
  try {
    return await saveSnapshotNowInner(engine, opts);
  } finally {
    endSpan(span, 'saveSnapshotNow');
  }
}

async function saveSnapshotNowInner(engine: SqliteEngine, opts: { force?: boolean } = {}): Promise<boolean> {
  /* Locked is not a storage failure: there is no key to seal with, so the only
     thing this save could write is the plaintext database. Refuse loudly when
     at-rest sealing is on instead of returning a `false` that reads like a
     quota problem. With the policy off, plaintext IS the intended format. */
  const dek = currentDek();
  if (!dek && isAtRestEnabled()) throw new AtRestLockedError();
  if (!opts.force) {
    const wait = backoffDelay(saveFailures) - (Date.now() - lastSaveAttemptAt);
    if (saveFailures > 0 && wait > 0) return false;
  }
  lastSaveAttemptAt = Date.now();
  try {
    // engine.export() re-asserts PRAGMA foreign_keys itself (see SqliteEngine.export)
    const exportSpan = startSpan('engine.export');
    let bytes = engine.export();
    endSpan(exportSpan, 'engine.export');
    lastSnapshotBytes = bytes.length;
    const sealedMode = isAtRestEnabled() && !!dek;
    const fingerprint: SnapshotFingerprint = {
      length: bytes.length,
      hash: fnv1a(bytes),
      sealed: sealedMode,
      dek: sealedMode ? dek : null,
    };
    if (
      lastSavedFingerprint &&
      lastSavedFingerprint.length === fingerprint.length &&
      lastSavedFingerprint.hash === fingerprint.hash &&
      lastSavedFingerprint.sealed === fingerprint.sealed &&
      lastSavedFingerprint.dek === fingerprint.dek
    ) {
      // Nothing changed since the last successful write. Do not seal or write
      // the same bytes again; the stored snapshot is already exact.
      lastBackend = 'unchanged';
      lastSavedFingerprint = fingerprint;
      lsSet(DIRTY_KEY, 'false');
      noteSaveSuccess();
      return true;
    }
    /* With sealing on, the file is the envelope: magic ‖ IV ‖ ciphertext.
       With it off, the plain database is written as-is EVEN IF a data key
       happens to be in memory (the login still unwraps one for sync/restore):
       otherwise the next save would re-seal the file and the password stage
       would come back. */
    let sealed = bytes;
    if (isAtRestEnabled() && dek) {
      const sealSpan = startSpan('encryptSnapshot');
      sealed = await encryptSnapshotOffThread(bytes, dek);
      endSpan(sealSpan, 'encryptSnapshot');
      // Drop the plaintext export now: with sealing on, both buffers would
      // otherwise stay live through the IPC write (2x the DB in memory).
      bytes = sealed;
    }
    if (isDesktop()) {
      let abandoned: { generation: number; write: Promise<unknown> } | null = null;
      try {
        const tauri = await desktopDb();
        const generation = ++saveGeneration;
        const write = tauri.db_save_bytes(sealed);
        abandoned = { generation, write };
        // A hung IPC would otherwise block every later save for good.
        const res = await withIpcTimeout(write, 'Saving the database');
        abandoned = null;
        committedGeneration = Math.max(committedGeneration, generation);
        lastSavedFingerprint = fingerprint;
        lastBackend = 'desktop';
        lsSet(DIRTY_KEY, 'false');
        noteSaveSuccess();
        // eslint-disable-next-line no-console
        console.info(`[db] saved ${res.bytes} bytes to ${res.path}`);
        return true;
      } catch (err) {
        // The write timed out but is still in flight: if it lands after a
        // newer save, its older bytes must not be the ones left on disk.
        if (abandoned && (err as SaveIpcTimeout).ipcTimeout) {
          watchAbandonedWrite(abandoned.generation, abandoned.write);
        }
        // File write failed (disk full, permissions, revoked access).
        if (err instanceof Error) throw withCause(err, 'disk-io');
        throw err;
      }
    }

    let stored = false;
    let idbError: unknown = null;
    try {
      if (await openIdb()) {
        /* Store the sealed bytes as-is: IndexedDB holds binary natively, so
           the base64 text (a third more bytes, encoded in a JS loop on every
           save) is only needed by the localStorage fallback below. */
        await writeIdbSnapshot(sealed);
        stored = true;
        lastBackend = 'indexeddb';
        // IndexedDB now owns the only copy; reclaim the legacy one.
        dropLegacySnapshot();
      }
    } catch (err) {
      // A failing IndexedDB must not lose the save — fall through to
      // localStorage rather than reporting an error we can still recover from.
      idbError = err;
      console.warn('[db] IndexedDB snapshot write failed — falling back to localStorage', err);
    }
    if (!stored && !idbError) {
      // IndexedDB unavailable entirely: the legacy path is all we have.
      if (!ls()) {
        throw withCause(
          new Error(
            'This browser exposes no storage for the database snapshot (IndexedDB and localStorage ' +
              'are both unavailable). Export a .dentalbackup from Settings > Database & Backup now to protect this work.',
          ),
          'no-storage',
        );
      }
      try {
        // Encode only when IndexedDB is not there to take the raw bytes: the
        // base64 text costs a third more memory and a main-thread JS loop on
        // every save that would otherwise never be built.
        const encoded = MAGIC + ':' + b64encode(sealed);
        localStorage.setItem(SNAPSHOT_KEY, encoded);
        stored = true;
        lastBackend = 'localstorage';
      } catch (err) {
        if (isQuotaError(err)) {
          throw withCause(
            new Error(
              `Browser storage is full: this database snapshot is ${formatBytes(bytes.length)} ` +
                `(${formatBytes(Math.ceil(sealed.length / 3) * 4 + MAGIC.length + 1)} encoded) and the site can hold about 5 MB. ` +
                'Export a .dentalbackup from Settings > Database & Backup now to protect this work.',
            ),
            'storage-full',
          );
        }
        throw err;
      }
    } else if (!stored && idbError) {
      // A blocked or failing IndexedDB with no usable fallback. The cause is
      // usually the same quota — the same snapshot that overflows localStorage
      // is simply too large for a quota-limited IndexedDB in a private window.
      throw withCause(
        new Error(
          `Snapshot could not be saved (${idbError instanceof Error ? idbError.message : String(idbError)}). ` +
            'Export a .dentalbackup from Settings > Database & Backup now to protect this work.',
        ),
        isQuotaError(idbError) ? 'storage-full' : 'indexeddb',
      );
    }

    lastSavedFingerprint = fingerprint;
    lsSet(DIRTY_KEY, 'false');
    noteSaveSuccess();
    return true;
  } catch (err) {
    // Quota/IO: keep in-memory truth intact; surface clearly instead of failing silently.
    console.error('[db] SNAPSHOT SAVE FAILED — data still live in memory', err);
    noteSaveFailure(
      err,
      `backend=${lastBackend ?? 'none'} snapshot=${formatBytes(lastSnapshotBytes)}`,
    );
    return false;
  }
}

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let dirty = false;
/**
 * Bumped on every write. A flush that finishes after a write landed must not
 * clear `dirty` - the write it never saw would then wait for the next one.
 */
let dirtyGeneration = 0;
/**
 * Engines already wrapped, tracked per-instance rather than by a one-shot flag.
 * A backup restore swaps in a brand-new engine that must be watched exactly
 * like the first one; the old boolean guard made the restored database
 * silently unwatched, so nothing marked it dirty, nothing was ever written
 * back, and the reload that follows a restore re-read the STALE snapshot.
 */
const hookedEngines = new WeakSet<SqliteEngine>();
let lifecycleInstalled = false;

/** One close task may run this long before the close path abandons it. */
const CLOSE_TASK_TIMEOUT_MS = 5_000;
/** Budget for the whole close path (flush + every task): past it, close anyway. */
const CLOSE_PATH_BUDGET_MS = 20_000;

/** Work to run on the desktop close path, after the last flush. */
const closeTasks: Array<() => Promise<void>> = [];

/**
 * Registers work to run when the desktop window closes (for example the
 * cloud backup upload). Tasks run in registration order after the final
 * flush, each bounded, and a failing task never blocks the close.
 */
export function registerCloseTask(task: () => Promise<void>): void {
  closeTasks.push(task);
}

/** Settles when `promise` settles or `ms` elapses, whichever comes first. */
function boundedWait(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Drains the registered close tasks sequentially. Each task is bounded to
 * 5 s (or what is left of the total budget) and its failure is logged and
 * skipped. The list is drained so a re-fired close event cannot re-run it.
 */
export async function runCloseTasks(budgetMs: number = CLOSE_PATH_BUDGET_MS): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (closeTasks.length > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      closeTasks.length = 0;
      break;
    }
    const task = closeTasks.shift()!;
    try {
      await boundedWait(task(), Math.min(CLOSE_TASK_TIMEOUT_MS, remaining));
    } catch (err) {
      console.warn('[db] close task failed - closing anyway', err);
    }
  }
}

/**
 * Arm the flush debounce unless a flush is already scheduled.
 *
 * 1200 ms, not 400: every flush exports and seals the WHOLE database, which on
 * a real clinic file is the single most expensive thing the UI thread does. The
 * 5 s checkpoint in installLifecycleHooks still bounds the at-risk window, so a
 * longer debounce trades no durability for roughly a third of the saves.
 */
function armFlush(): void {
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushNow();
    }, 1200);
  }
}

function markDirty(): void {
  const wasDirty = dirty;
  dirty = true;
  dirtyGeneration += 1;
  // The flag is a crash-recovery HINT, not a per-statement journal: once it is
  // durably 'true' in localStorage, rewriting the identical value changes
  // nothing about recovery but costs a synchronous storage write on EVERY
  // statement. engine.run is wrapped, and one collection sync issues ~22k
  // statements at 2500 cases — so the old unconditional write performed 22k
  // blocking localStorage writes per logical save (~105 ms of pure main-thread
  // I/O, measured at 4.67 us per write in Chromium). Write only on the
  // false -> true edge, which is the only transition that carries information.
  if (!wasDirty) lsSet(DIRTY_KEY, 'true');
  armFlush();
}

/**
 * Marks the live engine dirty again and arms a flush.
 *
 * A failed restore puts the previous engine back, but swapping engines resets
 * the module's persistence state (dirty flag and timer). Without this, writes
 * that were pending before the restore would never be written.
 */
export function rearmAutoPersistence(engine: SqliteEngine): void {
  if (!hookedEngines.has(engine)) {
    installAutoPersistence(engine);
    return;
  }
  dirty = true;
  dirtyGeneration += 1;
  armFlush();
}

export async function flushNow(): Promise<boolean> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  // A pending collection sync means the engine is missing mirror changes (the
  // last sync failed and rolled back): never report clean for it.
  if (!dirty) return !hasPendingSync();
  const generation = dirtyGeneration;
  try {
    const ok = await saveSnapshot(getDatabase());
    // Only clear when nothing was written while the save was in flight; a
    // newer write keeps `dirty` set and its timer flushes it. A pending sync
    // keeps it set too: the snapshot just written does not contain it.
    const pending = hasPendingSync();
    if (ok && generation === dirtyGeneration && !pending) dirty = false;
    return ok && !pending;
  } catch {
    return false;
  }
}

/**
 * Writes `engine`'s bytes straight through to the OS file (desktop) or
 * localStorage (browser) right now, bypassing the debounce.
 *
 * This is the seam a backup restore MUST use: the restored engine is
 * persisted BEFORE the app reloads, otherwise the reload re-reads the previous
 * snapshot and the restore appears to have done nothing at all.
 */
export async function persistEngineNow(engine: SqliteEngine): Promise<boolean> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  // force: a restore must write through even inside the failure backoff,
  // otherwise the reload after the restore re-reads the pre-restore snapshot.
  const generation = dirtyGeneration;
  const ok = await saveSnapshot(engine, { force: true });
  // Same guard as flushNow: a write that landed meanwhile stays dirty.
  if (ok && generation === dirtyGeneration) dirty = false;
  return ok;
}

/** Wraps engine mutation methods to schedule persistence. Re-runnable per engine. */
export function installAutoPersistence(engine: SqliteEngine): void {
  if (hookedEngines.has(engine)) return;
  hookedEngines.add(engine);
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  dirty = false;

  const originalRun = engine.run.bind(engine);
  engine.run = function (sql: string, params?: any) {
    markDirty();
    return originalRun(sql, params);
  } as typeof engine.run;

  // Page lifecycle hooks — flush synchronously on hide/unload.
  if (typeof window !== 'undefined') installLifecycleHooks();
}

/** One-time page/OS lifecycle wiring. Safe to call repeatedly; runs once. */
function installLifecycleHooks(): void {
  if (lifecycleInstalled) return;
  lifecycleInstalled = true;

  window.addEventListener('beforeunload', () => {
    if (dirty) {
      try {
        // Best-effort fallback only: this async save races webview teardown.
        // The reliable path is the onCloseRequested interception below, which
        // awaits the flush BEFORE the window is allowed to close.
        const engineNow = getDatabase();
        const bytes = engineNow.export();
        if (isDesktop()) {
          // Through the save chain: a direct IPC write could complete AFTER a
          // queued newer save and overwrite it. Still best effort - the webview
          // can tear down first - but it can never write older bytes last.
          void saveSnapshot(engineNow);
        } else {
          // IndexedDB first (it holds any realistic size); the localStorage
          // write stays as the synchronous fallback for engines that tear the
          // page down before an async store transaction settles.
          //
          // Sealed like every other write when at-rest is on: a locked page
          // has no key, so there is nothing safe to write and the encrypted
          // snapshot already on disk stays untouched. With the policy off the
          // plain bytes are the intended format.
          const dek = currentSealingDek();
          if (dek || !isAtRestEnabled()) {
            void Promise.resolve(dek ? encryptSnapshot(bytes, dek) : bytes)
              .then((sealed) => {
                const encoded = MAGIC + ':' + b64encode(sealed);
                return writeIdbSnapshot(sealed).catch(() => {
                  try {
                    localStorage.setItem(SNAPSHOT_KEY, encoded);
                    localStorage.setItem(DIRTY_KEY, 'false');
                  } catch { /* best effort */ }
                });
              })
              .catch(() => { /* best effort */ });
            lsSet(DIRTY_KEY, 'false');
          }
        }
      } catch { /* best effort */ }
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && dirty) {
      void flushNow();
    }
  });
  // Periodic checkpoint: cap the at-risk window at 5 s even when the user
  // never triggers the visibility/close paths (crash, power loss). Cheap:
  // no-op when not dirty; flushNow clears any pending debounce first.
  setInterval(() => {
    if (dirty) void flushNow();
  }, 5000);
  // Desktop quit path: intercept window close (X button, WindowControls,
  // Alt+F4) and finish the debounced SQLite write FIRST, then close. The
  // plain beforeunload handler cannot do this — its fire-and-forget IPC
  // save is killed mid-flight by webview teardown, losing the newest
  // writes (the 'my data did not save' class of reports).
  if (isDesktop()) {
    void (async () => {
      try {
        const win = getCurrentWindow();
        await win.onCloseRequested(async (event) => {
          // Nothing pending and no close work (cloud upload) - close now.
          // A pending collection sync counts as pending: the mirror has rows
          // SQLite does not, so closing silently would lose them (DATA-01).
          if (!isSnapshotDirty() && closeTasks.length === 0) return;
          event.preventDefault();
          const startedAt = Date.now();
          try {
            // Bound the wait: a hung IPC must never make the app
            // unclosable. 3 s covers the largest realistic snapshot.
            await Promise.race([
              flushNow(),
              new Promise((r) => setTimeout(r, 3000)),
            ]);
          } catch { /* still close — an unclosable app is worse than a
                        bounded loss, and periodic flushes cap it */ }
          // Close tasks run after the flush and before the window goes
          // away (destroy kills the webview). They share the 20 s budget
          // with the flush that already elapsed.
          await runCloseTasks(Math.max(0, CLOSE_PATH_BUDGET_MS - (Date.now() - startedAt)));
          win.destroy();
        });
      } catch { /* not a Tauri context — beforeunload fallback applies */ }
    })();
  }
}

export function isSnapshotDirty(): boolean {
  // The collection sync's pending state counts as dirty: a failed sync leaves
  // mirror changes that are in neither SQLite nor the snapshot (DATA-01).
  // An abandoned IPC write also counts: until it settles, it can still
  // overwrite whatever was saved after it (DATA-19).
  return hasPendingSync() || dirty || abandonedWrites.size > 0 || ls()?.getItem(DIRTY_KEY) === 'true';
}
