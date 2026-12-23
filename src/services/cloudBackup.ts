/**
 * Cloud backup over Google Drive (frontend half).
 *
 * The Rust commands in `src-tauri/src/gdrive_backup.rs` own every network call
 * and every credential; this module owns the backup package, the file name
 * and the retention policy:
 *
 *   · the config (OAuth client id, device label, auto-upload) is ordinary
 *     non-secret settings, stored in the SQLite settings table;
 *   · an upload is the EXISTING sealed `.dentalbackup` package, base64-encoded
 *     and handed to `gdrive_upload` - no plaintext database bytes ever leave
 *     the machine;
 *   · the Rust side keeps everything in ONE folder of the user's Drive
 *     ("Dental Solutions Backups"), created on first use - there is no bucket
 *     for the operator to name;
 *   · retention is tiered (a few copies per recent hour/day/week/month, the
 *     newest always kept) and best-effort: a failed prune must never turn a
 *     successful upload into an error, and must never delete the file that
 *     was just uploaded.
 */
import { invoke } from '@tauri-apps/api/core';
import { CLOUD_OAUTH_CLIENT_ID, CLOUD_OAUTH_CLIENT_SECRET } from '../config/cloud';
import { settingsRepo } from '../db/repos';
import { createBackup, serializeBackup, type BackupPackage } from './backupService';
import { DEFAULT_RETENTION_TIERS, selectRetentionKeep } from './backupPins';

/** How many cloud backups a flat prune keeps; older files are pruned after upload. */
export const CLOUD_RETENTION = 30;

const SETTINGS_NAMESPACE = 'cloud_backup';
const SETTINGS_KEY = 'config';
/** Content-hash dedupe state (never shown or edited in Settings). */
const UPLOAD_STATE_KEY = 'upload_state';

/** Characters of the content hash appended to an object name. */
const HASH_TAG_LENGTH = 8;

export interface CloudBackupConfig {
  clientId: string;
  autoUpload: boolean;
  /** This machine's name inside the file name; sanitized when used. */
  deviceLabel: string;
}

export interface CloudBackupObject {
  /** Drive file id - what download and delete address. */
  id: string;
  name: string;
  size: number;
  updated: string;
}

export type CloudUploadReason = 'manual' | 'scheduled' | 'close';

export interface CloudUploadResult {
  ok: boolean;
  detail: string;
}

export interface CloudConnectPrompt {
  userCode: string;
  verificationUrl: string;
}

// ---- config ----

/**
 * The device label a fresh install starts with: the lab's own name from
 * branding, so backups from this machine are recognisable in Drive.
 * Settings may not be readable yet (first boot, locked database) - the
 * neutral fallback keeps the close-time upload path from throwing.
 */
function defaultDeviceLabel(): string {
  try {
    const branding = settingsRepo.get('branding', 'settings') as
      | { lab_name?: unknown; appName?: unknown }
      | undefined;
    const labName = typeof branding?.lab_name === 'string' ? branding.lab_name.trim() : '';
    if (labName) return labName;
    const appName = typeof branding?.appName === 'string' ? branding.appName.trim() : '';
    if (appName) return appName;
  } catch {
    /* Settings unavailable - fall through to the neutral label. */
  }
  return 'device';
}

function defaultConfig(): CloudBackupConfig {
  return {
    clientId: CLOUD_OAUTH_CLIENT_ID,
    autoUpload: false,
    deviceLabel: defaultDeviceLabel(),
  };
}

/** Reads the stored config, filling in defaults for anything missing. */
export function loadCloudBackupConfig(): CloudBackupConfig {
  const defaults = defaultConfig();
  try {
    const raw = settingsRepo.get(SETTINGS_NAMESPACE, SETTINGS_KEY);
    if (!raw || typeof raw !== 'object') return defaults;
    const stored = raw as Record<string, unknown>;
    return {
      // The product client is the default, so an empty stored value falls
      // back to it rather than disabling Google sign-in.
      clientId:
        typeof stored.clientId === 'string' && stored.clientId.trim()
          ? stored.clientId
          : defaults.clientId,
      autoUpload: stored.autoUpload === true,
      deviceLabel:
        typeof stored.deviceLabel === 'string' && stored.deviceLabel.trim()
          ? stored.deviceLabel
          : defaults.deviceLabel,
    };
  } catch {
    return defaults;
  }
}

/** Merges a patch into the stored config and returns the saved result. */
export function saveCloudBackupConfig(patch: Partial<CloudBackupConfig>): CloudBackupConfig {
  const merged = loadCloudBackupConfig();
  if (patch.clientId !== undefined) merged.clientId = patch.clientId;
  if (patch.autoUpload !== undefined) merged.autoUpload = patch.autoUpload;
  if (patch.deviceLabel !== undefined) merged.deviceLabel = patch.deviceLabel;
  settingsRepo.set(SETTINGS_NAMESPACE, SETTINGS_KEY, merged);
  return merged;
}

// ---- file naming ----

/**
 * Restricts the device label to `[A-Za-z0-9._-]`.
 *
 * The label is part of the file name the restore list shows and sorts by:
 * anything else is collapsed to `-`, and a label that is empty or only dots
 * becomes the neutral `device`.
 */
function sanitizeDeviceLabel(label: string): string {
  const cleaned = label
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    // A run of dots can never read as traversal, even inside a display name.
    .replace(/\.{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!cleaned) return 'device';
  return cleaned;
}

/**
 * `<device>_<ISO timestamp, ':' -> '-'>[_<hash8>].dentalbackup`.
 *
 * The content-hash tag is the object's identity: a resumed upload can look
 * for it in the folder and finish without sending the same bytes twice, even
 * when the first attempt completed after we stopped waiting for it.
 */
function fileName(deviceLabel: string, at: Date, contentHash?: string | null): string {
  const stamp = at.toISOString().replace(/:/g, '-');
  const tag = contentHash ? `_${contentHash.slice(0, HASH_TAG_LENGTH)}` : '';
  return `${sanitizeDeviceLabel(deviceLabel)}_${stamp}${tag}.dentalbackup`;
}

// ---- bytes ----

/** Text -> base64, chunked like saveFile.ts so a large backup cannot blow the stack. */
function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---- errors ----

/**
 * The cloud commands live in the desktop shell's Rust side.
 *
 * In a browser tab `invoke` is undefined at the transport level, and the raw
 * TypeError it raises ("reading 'invoke'") reaches the operator. Every cloud
 * entry point checks this first and says the plain truth instead.
 */
const DESKTOP_ONLY = 'Cloud backup is available in the desktop app.';

function isDesktopShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function isLocked(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'AtRestLockedError'
  );
}

/** Tauri rejects with the Rust command's plain string; tests throw Errors. */
function errorDetail(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  if (typeof err === 'string' && err.trim()) return err;
  return 'The cloud backup request failed.';
}

// ---- upload state (content-hash dedupe) ----

interface CloudUploadState {
  lastHash: string | null;
  lastUploadedAt: string | null;
}

function loadUploadState(): CloudUploadState {
  try {
    const raw = settingsRepo.get(SETTINGS_NAMESPACE, UPLOAD_STATE_KEY);
    if (raw && typeof raw === 'object') {
      const stored = raw as Record<string, unknown>;
      return {
        lastHash: typeof stored.lastHash === 'string' ? stored.lastHash : null,
        lastUploadedAt: typeof stored.lastUploadedAt === 'string' ? stored.lastUploadedAt : null,
      };
    }
  } catch {
    /* settings not readable yet - no dedupe, which is always safe */
  }
  return { lastHash: null, lastUploadedAt: null };
}

function rememberUploaded(contentHash: string): void {
  if (!contentHash) return;
  try {
    settingsRepo.set(SETTINGS_NAMESPACE, UPLOAD_STATE_KEY, {
      lastHash: contentHash,
      lastUploadedAt: new Date().toISOString(),
    });
  } catch {
    /* dedupe is an optimisation, never a reason to fail an upload */
  }
}

// ---- resumable upload queue ----

/**
 * A package queued for upload, stored durably before its first byte leaves.
 *
 * IndexedDB because a package is tens of megabytes - the same reason the
 * safety snapshot lives there. One job at a time: an interrupted upload is
 * finished before a newer one is queued, so an older copy is never lost.
 */
export interface PendingCloudUpload {
  name: string;
  contentHash: string;
  text: string;
  createdAt: string;
  reason: CloudUploadReason;
}

const JOB_DB = 'dsw_cloud_upload';
const JOB_STORE = 'jobs';
const JOB_KEY = 'pending';

function openJobDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!idb) {
        resolve(null);
        return;
      }
      const req = idb.open(JOB_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(JOB_STORE)) db.createObjectStore(JOB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function jobRequest<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest): Promise<T | null> {
  const db = await openJobDb();
  if (!db) return null;
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(JOB_STORE, mode);
      const req = fn(tx.objectStore(JOB_STORE));
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Queues a package; false when no durable store could hold it (upload still proceeds). */
async function savePendingCloudUpload(job: PendingCloudUpload): Promise<boolean> {
  const result = await jobRequest<string>('readwrite', (store) => store.put(job, JOB_KEY));
  // put() resolves with the key on success; null means no store or a failure.
  return result !== null;
}

/** The queued package, or null when the queue is empty or unreadable. */
export async function loadPendingCloudUpload(): Promise<PendingCloudUpload | null> {
  const job = await jobRequest<PendingCloudUpload>('readonly', (store) => store.get(JOB_KEY));
  return job && typeof job.text === 'string' && job.text ? job : null;
}

/** Drops the queued package (after it uploaded, or when it is unusable). */
export async function clearPendingCloudUpload(): Promise<void> {
  await jobRequest<undefined>('readwrite', (store) => store.delete(JOB_KEY));
}

// ---- upload ----

/** Most a close-time upload may add to shutting down. */
export const CLOSE_UPLOAD_BUDGET_MS = 4_000;

/** Settles with `onTimeout` after `ms` if the promise has not settled first. */
function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(onTimeout), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(onTimeout);
      },
    );
  });
}

/** True when an object with this content hash is already in the folder. */
async function cloudHasContent(contentHash: string): Promise<boolean> {
  if (!contentHash) return false;
  try {
    const listed = await invoke<{ files?: CloudBackupObject[] }>('gdrive_list');
    const tag = `_${contentHash.slice(0, HASH_TAG_LENGTH)}.dentalbackup`;
    return (Array.isArray(listed?.files) ? listed.files : []).some(
      (file) => typeof file?.name === 'string' && file.name.includes(tag),
    );
  } catch {
    return false;
  }
}

/**
 * Uploads one queued package.
 *
 * `checkExisting` lists the folder first: a resumed job may have actually
 * completed after we stopped waiting (a close tore the IPC down), and the
 * hash in the object name is what identifies it. On failure the job stays
 * queued - the next launch resumes it.
 */
async function finishUpload(
  job: PendingCloudUpload,
  reason: CloudUploadReason,
  checkExisting: boolean,
): Promise<CloudUploadResult> {
  const work = (async (): Promise<CloudUploadResult> => {
    if (checkExisting && (await cloudHasContent(job.contentHash))) {
      await clearPendingCloudUpload();
      rememberUploaded(job.contentHash);
      return { ok: true, detail: 'That backup was already in Google Drive - the interrupted upload is complete.' };
    }
    try {
      const payload = new TextEncoder().encode(job.text);
      const uploaded = await invoke<{ id?: string; size?: number }>('gdrive_upload', {
        name: job.name,
        bytesB64: toBase64(payload),
      });
      /* The one server-confirmed fact about the copy: its size. A truncated
         upload must not be remembered as good nor prune older backups. */
      if (typeof uploaded?.size === 'number' && uploaded.size !== payload.length) {
        return {
          ok: false,
          detail: `Google Drive stored ${uploaded.size} of ${payload.length} bytes - it will retry next time.`,
        };
      }
      await clearPendingCloudUpload();
      rememberUploaded(job.contentHash);
      // Best effort: the upload already succeeded and pruning never throws.
      await pruneObjects(tieredKeep(), uploaded?.id ?? null);
      return { ok: true, detail: 'The backup was uploaded to Google Drive.' };
    } catch (err) {
      return { ok: false, detail: `${errorDetail(err)} - it will resume next time.` };
    }
  })();

  if (reason !== 'close') return work;
  /* Closing never waits on the network beyond this window (not even for the
     folder listing): the job is already durable, so the next launch finishes
     what this one could not. */
  return withDeadline(work, CLOSE_UPLOAD_BUDGET_MS, {
    ok: false,
    detail: 'The upload did not finish before closing - it will resume next time.',
  });
}

export async function uploadBackupNow(reason: CloudUploadReason): Promise<CloudUploadResult> {
  if (!isDesktopShell()) return { ok: false, detail: DESKTOP_ONLY };

  /* An interrupted upload is finished first: it is older than anything this
     run could create, and skipping it would lose that copy. */
  const pending = await loadPendingCloudUpload();
  if (pending) return finishUpload(pending, reason, true);

  const config = loadCloudBackupConfig();
  // Built ONCE: the package is sealed (ciphertext + wrapped keys) before it
  // is named, and the same text is what gets uploaded.
  let pkg: BackupPackage;
  try {
    pkg = await createBackup(`Cloud backup (${reason})`);
  } catch (err) {
    if (isLocked(err)) return { ok: false, detail: 'Sign in to upload a backup.' };
    return { ok: false, detail: errorDetail(err) };
  }

  /* Identical content is not uploaded twice (O3 item 6). The hash is of the
     database content, so a re-sealed package of the same data still matches. */
  const contentHash = pkg.manifest.content_hash ?? '';
  if (contentHash && loadUploadState().lastHash === contentHash) {
    return { ok: true, detail: 'No changes since the last cloud backup - nothing was uploaded.' };
  }

  const job: PendingCloudUpload = {
    name: fileName(config.deviceLabel, new Date(), contentHash),
    contentHash,
    text: serializeBackup(pkg),
    createdAt: new Date().toISOString(),
    reason,
  };
  // Durable before the first byte leaves: a close or a crash resumes it.
  await savePendingCloudUpload(job);
  return finishUpload(job, reason, false);
}

/**
 * Boot hook: finishes a queued upload in the background.
 *
 * Never blocks startup (the caller does not await it) and never throws. When
 * auto-upload was turned off after the job was queued the job is still
 * finished - it represents an explicit earlier request, not the toggle.
 */
export async function resumePendingCloudUpload(): Promise<CloudUploadResult | null> {
  try {
    if (!isDesktopShell()) return null;
    const pending = await loadPendingCloudUpload();
    if (!pending) return null;
    // No close budget here: nothing is waiting on the result.
    return await finishUpload(pending, 'scheduled', true);
  } catch {
    return null;
  }
}

// ---- listing / download ----

/** The Drive folder's backups, newest first (the restore list's order). */
export async function listCloudBackups(): Promise<CloudBackupObject[]> {
  if (!isDesktopShell()) throw new Error(DESKTOP_ONLY);
  const listed = await invoke<{ files?: CloudBackupObject[] }>('gdrive_list');
  const files = Array.isArray(listed?.files) ? listed.files : [];
  return [...files].sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
}

/** Downloads one backup and returns the `.dentalbackup` JSON text. */
export async function downloadCloudBackup(fileId: string): Promise<string> {
  if (!isDesktopShell()) throw new Error(DESKTOP_ONLY);
  const file = await invoke<{ bytes_b64?: string }>('gdrive_download', { fileId });
  return new TextDecoder().decode(fromBase64(file?.bytes_b64 ?? ''));
}

// ---- retention ----

/** Picks the file ids a prune keeps out of the folder listing. */
type KeepSelector = (files: CloudBackupObject[]) => Set<string>;

/**
 * Deletes every object the selector does not keep, except `protect` (the file
 * just uploaded). Each failure is swallowed: one unreachable file must not
 * stop the rest, and retention must never fail an upload.
 */
async function pruneObjects(selectKeep: KeepSelector, protect: string | null): Promise<void> {
  try {
    if (!isDesktopShell()) return;
    const listed = await invoke<{ files?: CloudBackupObject[] }>('gdrive_list');
    const files = Array.isArray(listed?.files) ? listed.files : [];
    const survivors = selectKeep(files);
    if (protect) survivors.add(protect);
    for (const file of files) {
      if (!file?.id || survivors.has(file.id)) continue;
      survivors.add(file.id); // a repeated id is deleted once
      try {
        await invoke('gdrive_delete', { fileId: file.id });
      } catch {
        /* Best effort - the remaining files are still pruned. */
      }
    }
  } catch {
    /* Retention is best effort and never deletes local data. */
  }
}

/** Flat policy: the newest `keep` objects survive. */
function newestKeep(keep: number): KeepSelector {
  return (files) =>
    new Set(
      [...files]
        .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))
        .slice(0, Math.max(0, keep))
        .map((file) => file.id),
    );
}

/** Tiered policy: the newest copy of each recent hour/day/week/month survives. */
function tieredKeep(): KeepSelector {
  return (files) => {
    const idByName = new Map(files.map((file) => [file.name, file.id]));
    const ids = new Set<string>();
    for (const name of selectRetentionKeep(files, DEFAULT_RETENTION_TIERS, new Set(), 1)) {
      const id = idByName.get(name);
      if (id) ids.add(id);
    }
    return ids;
  };
}

/** Keeps the newest `keep` cloud backups; never throws. */
export async function pruneCloudBackups(keep: number = CLOUD_RETENTION): Promise<void> {
  await pruneObjects(newestKeep(keep), null);
}

// ---- Google connection ----

interface DeviceCodeAnswer {
  device_code?: string;
  user_code?: string;
  verification_url?: string;
  expires_in?: number;
  interval?: number;
}

/** Bumped by connect/disconnect so an abandoned poll loop stops on its own. */
let pollGeneration = 0;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function pollForConnection(
  generation: number,
  deadline: number,
  intervalMs: number,
  clientId: string,
  clientSecret: string | undefined,
  deviceCode: string,
): Promise<void> {
  while (generation === pollGeneration && Date.now() < deadline) {
    await delay(intervalMs);
    if (generation !== pollGeneration) return;
    try {
      const answer = await invoke<{ status?: string }>('gdrive_connect_poll', {
        clientId,
        clientSecret: clientSecret ?? null,
        deviceCode,
      });
      if (answer?.status === 'connected') return;
    } catch {
      // Expired, cancelled or offline: stop quietly. The Settings card asks
      // isCloudConnected() for the truth and offers Connect again.
      return;
    }
  }
}

/**
 * Starts Google's device flow and returns the code to show the operator.
 *
 * `clientSecret` is transient: some OAuth client types require one, so it is
 * handed to the poll request where Rust seals it with the refresh token. It is
 * NEVER written to the settings store - only the client id, device label and
 * auto-upload flag are.
 *
 * Polling runs in the background (the UI must show the code WHILE it waits),
 * every `interval` seconds until Google reports the connection, the code
 * expires, or disconnect/another connect stops this generation.
 */
export async function connectGoogle(clientSecret?: string): Promise<CloudConnectPrompt> {
  if (!isDesktopShell()) throw new Error(DESKTOP_ONLY);
  const config = loadCloudBackupConfig();
  const clientId = config.clientId.trim();
  /* The product-owned client's secret is the default; a caller-supplied one
     (a developer using their own client) wins. */
  const secret = (clientSecret ?? '').trim() || CLOUD_OAUTH_CLIENT_SECRET || undefined;
  const started = await invoke<DeviceCodeAnswer>('gdrive_connect_start', { clientId });
  const generation = ++pollGeneration;
  const deviceCode = started?.device_code ?? '';
  if (deviceCode) {
    const deadline = Date.now() + Math.max(1, started?.expires_in ?? 1800) * 1000;
    const intervalMs = Math.max(1, started?.interval ?? 5) * 1000;
    void pollForConnection(generation, deadline, intervalMs, clientId, secret, deviceCode);
  }
  return {
    userCode: started?.user_code ?? '',
    verificationUrl: started?.verification_url ?? 'https://www.google.com/device',
  };
}

export async function disconnectGoogle(): Promise<void> {
  pollGeneration++;
  if (!isDesktopShell()) return;
  await invoke('gdrive_disconnect');
}

/** Presence only - the token never reaches the webview. */
export async function isCloudConnected(): Promise<boolean> {
  if (!isDesktopShell()) return false;
  try {
    const status = await invoke<{ connected?: boolean }>('gdrive_status');
    return status?.connected === true;
  } catch {
    return false;
  }
}
