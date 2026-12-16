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
 *   · retention keeps the newest `CLOUD_RETENTION` files and is best-effort:
 *     a failed prune must never turn a successful upload into an error, and
 *     must never delete the file that was just uploaded.
 */
import { invoke } from '@tauri-apps/api/core';
import { CLOUD_OAUTH_CLIENT_ID, CLOUD_OAUTH_CLIENT_SECRET } from '../config/cloud';
import { settingsRepo } from '../db/repos';
import { createBackup, serializeBackup } from './backupService';

/** How many cloud backups are kept; older files are pruned after upload. */
export const CLOUD_RETENTION = 30;

const SETTINGS_NAMESPACE = 'cloud_backup';
const SETTINGS_KEY = 'config';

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

/** `<device>_<ISO timestamp, ':' -> '-'>.dentalbackup`. */
function fileName(deviceLabel: string, at: Date): string {
  const stamp = at.toISOString().replace(/:/g, '-');
  return `${sanitizeDeviceLabel(deviceLabel)}_${stamp}.dentalbackup`;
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

  // Built ONCE: the package is sealed (ciphertext + wrapped keys) before it
  // is named, and the same text is what gets uploaded.
  let packageText: string;
  try {
    const pkg = await createBackup(`Cloud backup (${reason})`);
    packageText = serializeBackup(pkg);
  } catch (err) {
    if (isLocked(err)) return { ok: false, detail: 'Sign in to upload a backup.' };
    return { ok: false, detail: errorDetail(err) };
  }

  const name = fileName(config.deviceLabel, new Date());
  let uploadedId = '';
  try {
    const uploaded = await invoke<{ id?: string }>('gdrive_upload', {
      name,
      bytesB64: toBase64(new TextEncoder().encode(packageText)),
    });
    uploadedId = uploaded?.id ?? '';
  } catch (err) {
    return { ok: false, detail: errorDetail(err) };
  }

  // Best effort: the upload already succeeded and pruning never throws.
  await pruneObjects(CLOUD_RETENTION, uploadedId);
  return { ok: true, detail: 'The backup was uploaded to Google Drive.' };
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

/**
 * Deletes everything beyond `keep`, except `protect` (the file just
 * uploaded). Each failure is swallowed: one unreachable file must not stop
 * the rest, and retention must never fail an upload.
 */
async function pruneObjects(keep: number, protect: string | null): Promise<void> {
  try {
    if (!isDesktopShell()) return;
    const listed = await invoke<{ files?: CloudBackupObject[] }>('gdrive_list');
    const files = Array.isArray(listed?.files) ? listed.files : [];
    const survivors = new Set(
      [...files]
        .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))
        .slice(0, Math.max(0, keep))
        .map((file) => file.id),
    );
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
