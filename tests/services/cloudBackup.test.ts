// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

/**
 * The Google Drive backup service.
 *
 * The Rust commands are the only network edge, so the whole service is
 * exercised against a mocked `invoke`: what matters here is the backup file
 * name, the locked-session refusal, the retention maths (by Drive file id),
 * content-hash dedupe and the resumable upload queue, and that Google
 * failures become `{ ok: false }` results rather than exceptions that could
 * block a close or a scheduled backup.
 */

const state = vi.hoisted(() => ({
  connected: true,
  config: {
    clientId: 'client-id.apps.googleusercontent.com',
    autoUpload: false,
    deviceLabel: 'workshop-pc',
  } as Record<string, unknown>,
  uploadState: null as Record<string, unknown> | null,
  contentHash: 'abcdef0123456789' as string | null,
  uploaded: [] as Array<{ name: string; bytesB64: string }>,
  listed: [] as Array<{ id: string; name: string; size: number; updated: string }>,
  deleted: [] as string[],
  downloadB64: '',
  failUpload: false,
  failList: false,
  hangUpload: false,
  uploadSizeOverride: null as number | null,
  backupError: null as Error | null,
}));

vi.mock('../../src/db/repos', () => ({
  settingsRepo: {
    get: (namespace: string, key: string) =>
      namespace === 'cloud_backup' && key === 'config'
        ? state.config
        : namespace === 'cloud_backup' && key === 'upload_state'
          ? state.uploadState
          : null,
    set: (namespace: string, key: string, value: unknown) => {
      if (namespace !== 'cloud_backup') return;
      if (key === 'config') state.config = value as Record<string, unknown>;
      if (key === 'upload_state') state.uploadState = value as Record<string, unknown>;
    },
  },
}));

vi.mock('../../src/services/backupService', () => ({
  createBackup: async () => {
    if (state.backupError) throw state.backupError;
    return {
      manifest: { table_counts: {}, ...(state.contentHash ? { content_hash: state.contentHash } : {}) },
      database_b64: 'AA==',
    };
  },
  serializeBackup: () => '{"manifest":{},"database_b64":"AA=="}',
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: any) => {
    if (cmd === 'gdrive_upload') {
      if (state.hangUpload) return new Promise(() => { /* never settles */ });
      if (state.failUpload) throw 'Google Drive refused the request (403).';
      state.uploaded.push(args);
      // Drive reports the stored size; it must equal what was sent.
      const size = state.uploadSizeOverride ?? (args.bytesB64 ? atob(args.bytesB64).length : 0);
      return { id: 'just-uploaded', name: args.name, size };
    }
    if (cmd === 'gdrive_list') {
      if (state.failList) throw 'Cannot reach Google Drive: network down';
      return { files: state.listed };
    }
    if (cmd === 'gdrive_delete') {
      state.deleted.push(args.fileId);
      return null;
    }
    if (cmd === 'gdrive_download') return { bytes_b64: state.downloadB64 };
    if (cmd === 'gdrive_status') return { connected: state.connected };
    return null;
  }),
}));

import {
  CLOUD_RETENTION,
  CLOSE_UPLOAD_BUDGET_MS,
  clearPendingCloudUpload,
  connectGoogle,
  downloadCloudBackup,
  isCloudConnected,
  loadPendingCloudUpload,
  pruneCloudBackups,
  resumePendingCloudUpload,
  uploadBackupNow,
} from '../../src/services/cloudBackup';

describe('cloud backup', () => {
  beforeEach(() => {
    // The cloud commands live in the desktop shell; jsdom has no Tauri
    // transport, so the tests declare the shell they exercise.
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    state.connected = true;
    state.config = {
      clientId: 'client-id.apps.googleusercontent.com',
      autoUpload: false,
      deviceLabel: 'workshop-pc',
    };
    state.uploadState = null;
    state.contentHash = 'abcdef0123456789';
    state.uploaded = [];
    state.listed = [];
    state.deleted = [];
    state.downloadB64 = '';
    state.failUpload = false;
    state.failList = false;
    state.hangUpload = false;
    state.backupError = null;
  });

  it('says the cloud backup is desktop-only instead of leaking an invoke TypeError', async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    const result = await uploadBackupNow('manual');
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/desktop app/i);
    await expect(connectGoogle()).rejects.toThrow(/desktop app/i);
    await expect(downloadCloudBackup('abc')).rejects.toThrow(/desktop app/i);
    expect(await isCloudConnected()).toBe(false);
  });

  it('uploads the sealed package as <device>_<timestamp>.dentalbackup', async () => {
    const result = await uploadBackupNow('manual');

    expect(result.ok).toBe(true);
    expect(state.uploaded).toHaveLength(1);
    const { name, bytesB64 } = state.uploaded[0];
    // The content-hash tag is the object's identity, so a resumed upload can
    // recognise a copy that actually landed.
    expect(name).toMatch(/^workshop-pc_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z_abcdef01\.dentalbackup$/);
    // A ':' in a name is legal but awkward everywhere it is copied.
    expect(name).not.toContain(':');
    // The bytes that leave the machine are exactly the serialized package.
    expect(atob(bytesB64)).toBe('{"manifest":{},"database_b64":"AA=="}');
  });

  it('sanitizes the device label so it cannot read as a path', async () => {
    state.config = { ...state.config, deviceLabel: '../../other lab\\..' };

    await uploadBackupNow('manual');

    const name = state.uploaded[0].name;
    expect(name.split(/[\\/]/)).toHaveLength(1);
    expect(name).not.toContain('..');
  });

  it('turns a device label of only dots into a safe name', async () => {
    state.config = { ...state.config, deviceLabel: '..' };

    await uploadBackupNow('manual');

    expect(state.uploaded[0].name).toMatch(/^device_/);
  });

  it('refuses a locked session instead of throwing', async () => {
    const locked = new Error('The database is locked - sign in to open it.');
    locked.name = 'AtRestLockedError';
    state.backupError = locked;

    const result = await uploadBackupNow('manual');
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/sign in/i);
    expect(state.uploaded).toHaveLength(0);
  });

  it('reports a failed upload as ok:false rather than throwing', async () => {
    state.failUpload = true;
    const result = await uploadBackupNow('manual');
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/Drive/);
  });

  it('prunes all but the newest 30 backups, by file id', async () => {
    state.listed = Array.from({ length: CLOUD_RETENTION + 5 }, (_, i) => ({
      id: `file-${i}`,
      name: `device_2026-01-${String(i + 1).padStart(2, '0')}T00-00-00.000Z.dentalbackup`,
      size: 1,
      updated: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    }));

    await pruneCloudBackups();

    // The five oldest are gone; the newest 30 stay.
    expect(state.deleted.sort()).toEqual(['file-0', 'file-1', 'file-2', 'file-3', 'file-4']);
    expect(state.listed.length - state.deleted.length).toBe(CLOUD_RETENTION);
  });

  it('never deletes the file just uploaded, even when its timestamp sorts old', async () => {
    state.listed = [
      ...Array.from({ length: CLOUD_RETENTION }, (_, i) => ({
        id: `file-${i}`,
        name: `device_${i}.dentalbackup`,
        size: 1,
        updated: new Date(Date.UTC(2026, 0, 10 + i)).toISOString(),
      })),
      // An old clock on this machine would sort the fresh upload last.
      { id: 'just-uploaded', name: 'device_old.dentalbackup', size: 1, updated: '2020-01-01T00:00:00Z' },
    ];

    await uploadBackupNow('manual');

    expect(state.deleted).not.toContain('just-uploaded');
  });

  it('never throws when pruning cannot list the folder', async () => {
    state.failList = true;
    await expect(pruneCloudBackups()).resolves.toBeUndefined();
  });

  it('downloads a backup by id and returns its text', async () => {
    state.downloadB64 = btoa('{"manifest":{}}');
    expect(await downloadCloudBackup('file-7')).toBe('{"manifest":{}}');
  });
});

/**
 * O3 items 5/6 - content-hash dedupe and a resumable upload queue: identical
 * content is never uploaded twice, a failed or interrupted upload survives in
 * IndexedDB and is finished on the next launch, and closing never waits on the
 * network for longer than its budget.
 */
describe('cloud upload dedupe and resume', () => {
  beforeEach(async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    state.config = { clientId: 'client-id', autoUpload: true, deviceLabel: 'workshop-pc' };
    state.uploadState = null;
    state.contentHash = 'abcdef0123456789';
    state.uploaded = [];
    state.listed = [];
    state.deleted = [];
    state.failUpload = false;
    state.failList = false;
    state.hangUpload = false;
    state.uploadSizeOverride = null;
    state.backupError = null;
    (globalThis as any).indexedDB = new IDBFactory(); // fresh queue per test
    await clearPendingCloudUpload();
  });

  it('keeps the queued job when Drive stored fewer bytes than were sent', async () => {
    state.uploadSizeOverride = 3;

    const result = await uploadBackupNow('scheduled');

    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/stored 3 of/);
    // Not remembered as uploaded, not pruned around, still queued.
    expect(state.uploadState).toBeNull();
    expect(await loadPendingCloudUpload()).not.toBeNull();
  });

  it('does not upload content that was already uploaded', async () => {
    const first = await uploadBackupNow('manual');
    expect(first.ok).toBe(true);
    expect(state.uploaded).toHaveLength(1);

    const second = await uploadBackupNow('manual');

    expect(second.ok).toBe(true);
    expect(second.detail).toMatch(/nothing was uploaded/i);
    expect(state.uploaded).toHaveLength(1);
    expect(state.uploadState?.lastHash).toBe('abcdef0123456789');
  });

  it('queues a failed upload and resumes it on the next launch', async () => {
    state.failUpload = true;
    const first = await uploadBackupNow('scheduled');

    expect(first.ok).toBe(false);
    const queued = await loadPendingCloudUpload();
    expect(queued?.contentHash).toBe('abcdef0123456789');

    state.failUpload = false;
    const resumed = await resumePendingCloudUpload();

    expect(resumed?.ok).toBe(true);
    expect(await loadPendingCloudUpload()).toBeNull();
    expect(state.uploaded).toHaveLength(1);
    expect(state.uploaded[0].name).toContain('_abcdef01.dentalbackup');
  });

  it('finishes a resumed upload without re-sending when the object is already in Drive', async () => {
    state.failUpload = true;
    await uploadBackupNow('scheduled');
    state.failUpload = false;
    // The first attempt actually completed after we stopped waiting.
    state.listed = [
      { id: 'cloud-1', name: 'workshop-pc_2026-12-21T10-00-00.000Z_abcdef01.dentalbackup', size: 1, updated: '2026-12-21T10:00:00Z' },
    ];

    const resumed = await resumePendingCloudUpload();

    expect(resumed?.ok).toBe(true);
    expect(resumed?.detail).toMatch(/already/i);
    expect(state.uploaded).toHaveLength(0); // nothing sent twice
    expect(await loadPendingCloudUpload()).toBeNull();
  });

  it('never blocks close past its budget, and leaves the job queued', async () => {
    state.hangUpload = true;
    const started = Date.now();

    const result = await uploadBackupNow('close');

    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(CLOSE_UPLOAD_BUDGET_MS + 2_000);
    expect(await loadPendingCloudUpload()).not.toBeNull();
  }, 15_000);
});
