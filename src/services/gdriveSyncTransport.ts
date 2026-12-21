/**
 * Google Drive implementation of the two-way sync transport.
 *
 * Every network call and every Google credential stays in Rust
 * (`src-tauri/src/gdrive_backup.rs`): this file only converts bytes to the
 * base64 IPC shape the commands take, resolves object names to Drive file ids
 * (download and delete address ids, not names), and caches that listing. It
 * never sees a token.
 *
 * The sync objects live in the SAME Drive folder as the backups - there is
 * one folder per install ("Dental Solutions Backups"), created on first use -
 * so no second folder is created. Sync packages are named `*.dsync` and the
 * retention manifests `*.applied.json`; every consumer filters by those
 * suffixes, so the backup list and the sync listing never mix (the Rust list
 * command takes kind='sync' to ask Drive for exactly the sync family, since
 * its backup query matches `.dentalbackup` only).
 */
import { invoke } from '@tauri-apps/api/core';
import type { SyncTransport } from './syncService';

/** One Drive object as `gdrive_list` serializes it. */
interface DriveFile {
  id?: string;
  name?: string;
}

interface DriveFileList {
  files?: DriveFile[];
}

interface DownloadedFile {
  bytes_b64?: string;
}

/** True in the Tauri desktop shell, where the Drive commands exist. */
export function isDriveSyncAvailable(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/* Chunked like cloudBackup's helpers: a big package must not blow the stack
   through String.fromCharCode(...bytes). */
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

/**
 * A SyncTransport over the Drive IPC commands.
 *
 * The listing is cached for the life of the transport: a cycle lists once for
 * pull and reuses it while resolving names, and every write invalidates it so
 * the next lookup sees the change. A name missing from the cache is retried
 * against a fresh listing once - the other laptop may have uploaded since.
 */
export function createGdriveSyncTransport(): SyncTransport {
  let cache: DriveFile[] | null = null;

  const listFiles = async (fresh = false): Promise<DriveFile[]> => {
    if (fresh || !cache) {
      const listed = await invoke<DriveFileList>('gdrive_list', { kind: 'sync' });
      cache = Array.isArray(listed?.files) ? listed.files : [];
    }
    return cache;
  };

  const idFor = async (name: string): Promise<string> => {
    const find = (files: DriveFile[]): string | undefined =>
      files.find((file) => file.name === name)?.id;
    const id = find(await listFiles()) ?? find(await listFiles(true));
    if (!id) throw new Error(`"${name}" is not in Google Drive.`);
    return id;
  };

  return {
    async upload(name, data) {
      await invoke('gdrive_upload', { name, bytesB64: toBase64(data) });
      cache = null;
    },

    async list() {
      const files = await listFiles(true);
      return files
        .map((file) => file.name)
        .filter((name): name is string => Boolean(name));
    },

    async download(name) {
      const fileId = await idFor(name);
      const file = await invoke<DownloadedFile>('gdrive_download', { fileId });
      return fromBase64(file?.bytes_b64 ?? '');
    },

    async remove(name) {
      const fileId = await idFor(name);
      await invoke('gdrive_delete', { fileId });
      cache = null;
    },
  };
}
