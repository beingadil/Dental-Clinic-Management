/**
 * Cloud backup over Google Cloud Storage (frontend half).
 *
 * The Rust commands in `src-tauri/src/gcs_backup.rs` own every network call
 * and every credential; this module owns the backup package, the object name
 * and the retention policy:
 *
 *   · the config (bucket, OAuth client id, device label, auto-upload) is
 *     ordinary non-secret settings, stored in the SQLite settings table;
 *   · an upload is the EXISTING sealed `.dentalbackup` package, base64-encoded
 *     and handed to `gcs_upload` - no plaintext database bytes ever leave the
 *     machine;
 *   · object names are `dental-backups/<device>/<timestamp>.dentalbackup`, so
 *     one prefix holds every laptop's backups and sorts by time;
 *   · retention keeps the newest `CLOUD_RETENTION` objects and is best-effort:
 *     a failed prune must never turn a successful upload into an error, and
 *     must never delete the object that was just uploaded.
 */
import { invoke } from '@tauri-apps/api/core';
import { CLOUD_OAUTH_CLIENT_ID, CLOUD_OAUTH_CLIENT_SECRET } from '../config/cloud';
import { settingsRepo } from '../db/repos';
import { createBackup, serializeBackup } from './backupService';

/** How many cloud backups are kept; older objects are pruned after upload. */
export const CLOUD_RETENTION = 30;

/** Every cloud backup lives under this prefix - the only prefix listed. */
const CLOUD_PREFIX = 'dental-backups/';

const SETTINGS_NAMESPACE = 'cloud_backup';
const SETTINGS_KEY = 'config';

export interface CloudBackupConfig {
  bucket: string;
  clientId: string;
  /** Google Cloud project that owns the bucket; only for creating it. */
  projectId: string;
  autoUpload: boolean;
  /** This machine's name inside the object path; sanitized when used. */
  deviceLabel: string;
}

export interface CloudBackupObject {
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
 * branding, so backups from this machine are recognisable in the bucket.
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
    bucket: '',
    clientId: CLOUD_OAUTH_CLIENT_ID,
    projectId: '',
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
      bucket: typeof stored.bucket === 'string' ? stored.bucket : defaults.bucket,
      // The product client is the default, so an empty stored value falls
      // back to it rather than disabling Google sign-in.
      clientId:
        typeof stored.clientId === 'string' && stored.clientId.trim()
          ? stored.clientId
          : defaults.clientId,
      projectId: typeof stored.projectId === 'string' ? stored.projectId : defaults.projectId,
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
  if (patch.bucket !== undefined) merged.bucket = patch.bucket;
  if (patch.clientId !== undefined) merged.clientId = patch.clientId;
  if (patch.projectId !== undefined) merged.projectId = patch.projectId;
  if (patch.autoUpload !== undefined) merged.autoUpload = patch.autoUpload;
  if (patch.deviceLabel !== undefined) merged.deviceLabel = patch.deviceLabel;
  settingsRepo.set(SETTINGS_NAMESPACE, SETTINGS_KEY, merged);
  return merged;
}

// ---- object naming ----

/**
 * Restricts the device label to `[A-Za-z0-9._-]`.
 *
 * The label is a path segment: a raw `/` would move the backup out of this
 * device's folder, and a `..` segment would move it out of the lab prefix
 * entirely. Anything else is collapsed to `-`; a label that is empty or only
 * dots becomes the neutral `device` (a segment of `..` is never produced).
 */
function sanitizeDeviceLabel(label: string): string {
  const cleaned = label
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || /^\.+$/.test(cleaned)) return 'device';
  return cleaned;
}

/** `dental-backups/<device>/<ISO timestamp, ':' -> '-'>.dentalbackup`. */
function objectName(deviceLabel: string, at: Date): string {
  const stamp = at.toISOString().replace(/:/g, '-');
  return `${CLOUD_PREFIX}${sanitizeDeviceLabel(deviceLabel)}/${stamp}.dentalbackup`;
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

// ---- upload ----

export async function uploadBackupNow(reason: CloudUploadReason): Promise<CloudUploadResult> {
  if (!isDesktopShell()) return { ok: false, detail: DESKTOP_ONLY };
  const config = loadCloudBackupConfig();
  const bucket = config.bucket.trim();
  if (!bucket) return { ok: false, detail: 'Set the bucket name in Settings first.' };

  // Built ONCE: the package is sealed (ciphertext + wrapped keys) before it
  // is named, and the same text is what gets uploaded and verified above.
  let packageText: string;
  try {
    const pkg = await createBackup(`Cloud backup (${reason})`);
    packageText = serializeBackup(pkg);
  } catch (err) {
    if (isLocked(err)) return { ok: false, detail: 'Sign in to upload a backup.' };
    return { ok: false, detail: errorDetail(err) };
  }

  const object = objectName(config.deviceLabel, new Date());
  try {
    await invoke('gcs_upload', {
      bucket,
      object,
      bytesB64: toBase64(new TextEncoder().encode(packageText)),
    });
  } catch (err) {
    return { ok: false, detail: errorDetail(err) };
  }

  // Best effort: the upload already succeeded and pruning never throws.
  await pruneObjects(CLOUD_RETENTION, object);
  return { ok: true, detail: 'The backup was uploaded to Google Cloud Storage.' };
}

// ---- listing / download ----

async function listObjects(): Promise<CloudBackupObject[]> {
  if (!isDesktopShell()) throw new Error(DESKTOP_ONLY);
  const bucket = loadCloudBackupConfig().bucket.trim();
  if (!bucket) return [];
  const listed = await invoke<{ objects?: CloudBackupObject[] }>('gcs_list', {
    bucket,
    prefix: CLOUD_PREFIX,
  });
  const objects = Array.isArray(listed?.objects) ? listed.objects : [];
  return [...objects].sort(newestFirst);
}

/** The bucket's backups, newest first (the restore list's order). */
export async function listCloudBackups(): Promise<CloudBackupObject[]> {
  return listObjects();
}

/** Downloads one object and returns the `.dentalbackup` JSON text. */
export async function downloadCloudBackup(name: string): Promise<string> {
  if (!isDesktopShell()) throw new Error(DESKTOP_ONLY);
  const bucket = loadCloudBackupConfig().bucket.trim();
  if (!bucket) throw new Error('Set the bucket name in Settings first.');
  const file = await invoke<{ bytes_b64?: string }>('gcs_download', { bucket, object: name });
  return new TextDecoder().decode(fromBase64(file?.bytes_b64 ?? ''));
}

// ---- retention ----

function timestampOf(updated: string): number | null {
  const value = (updated ?? '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Newest first by GCS `updated`; the timestamped name breaks ties. */
function newestFirst(a: CloudBackupObject, b: CloudBackupObject): number {
  const ta = timestampOf(a.updated);
  const tb = timestampOf(b.updated);
  if (ta !== null && tb !== null && ta !== tb) return tb - ta;
  return b.name.localeCompare(a.name);
}

/**
 * Deletes everything beyond `keep`, except `protect` (the object just
 * uploaded). Each failure is swallowed: one unreachable object must not stop
 * the rest, and retention must never fail an upload.
 */
async function pruneObjects(keep: number, protect: string | null): Promise<void> {
  try {
    const bucket = loadCloudBackupConfig().bucket.trim();
    if (!bucket) return;
    const listed = await invoke<{ objects?: CloudBackupObject[] }>('gcs_list', {
      bucket,
      prefix: CLOUD_PREFIX,
    });
    const objects = Array.isArray(listed?.objects) ? listed.objects : [];
    const survivors = new Set(
      [...objects]
        .sort(newestFirst)
        .slice(0, Math.max(0, keep))
        .map((object) => object.name),
    );
    if (protect) survivors.add(protect);
    for (const object of objects) {
      if (!object?.name || survivors.has(object.name)) continue;
      survivors.add(object.name); // a repeated name is deleted once
      try {
        await invoke('gcs_delete', { bucket, object: object.name });
      } catch {
        /* Best effort - the remaining objects are still pruned. */
      }
    }
  } catch {
    /* Retention is best effort and never deletes local data. */
  }
}

/** Keeps the newest `keep` cloud backups; never throws. */
export async function pruneCloudBackups(keep: number = CLOUD_RETENTION): Promise<void> {
  await pruneObjects(keep, null);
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
      const answer = await invoke<{ status?: string }>('gcs_connect_poll', {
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
 * NEVER written to the settings store - only the bucket, client id, device
 * label and auto-upload flag are.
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
  const started = await invoke<DeviceCodeAnswer>('gcs_connect_start', { clientId });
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
  await invoke('gcs_disconnect');
}

/** Presence only - the token never reaches the webview. */
export async function isCloudConnected(): Promise<boolean> {
  if (!isDesktopShell()) return false;
  try {
    const status = await invoke<{ connected?: boolean }>('gcs_status');
    return status?.connected === true;
  } catch {
    return false;
  }
}

// ---- bucket ----

/**
 * Makes the bucket usable without a trip to the Google Cloud Console.
 *
 * Checks it first; only when it is missing does it create it in the
 * operator's project (the bucket name is globally unique, so the project is
 * what the create call needs). The final check is what reports success - a
 * create can answer "already existed" for a name someone else owns.
 */
export async function createBucketIfMissing(): Promise<{ ok: boolean; detail: string }> {
  if (!isDesktopShell()) return { ok: false, detail: DESKTOP_ONLY };
  const config = loadCloudBackupConfig();
  const bucket = config.bucket.trim();
  const project = config.projectId.trim();
  if (!bucket) return { ok: false, detail: 'Enter a bucket name first.' };
  try {
    const check = await invoke<{ ok?: boolean; message?: string }>('gcs_check_bucket', { bucket });
    if (check?.ok) return { ok: true, detail: 'The bucket is ready.' };
    if (!project) {
      return { ok: false, detail: 'Enter the Google Cloud project id so the bucket can be created.' };
    }
    const created = await invoke<{ created?: boolean }>('gcs_create_bucket', { bucket, project });
    const after = await invoke<{ ok?: boolean; message?: string }>('gcs_check_bucket', { bucket });
    if (after?.ok) {
      return {
        ok: true,
        detail: created?.created === false ? 'The bucket already existed and is ready.' : 'The bucket was created.',
      };
    }
    return { ok: false, detail: after?.message || 'The bucket is still not reachable.' };
  } catch (err) {
    return { ok: false, detail: errorDetail(err) };
  }
}
