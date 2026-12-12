// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Task 3 of the Google Cloud Storage backup plan: the frontend service.
 *
 * The Rust commands are the only network edge, so the whole service is
 * exercised against a mocked `invoke`: what matters here is the object name
 * (it must stay inside the lab prefix), the locked-session refusal, the
 * retention maths, and that Google failures become `{ ok: false }` results
 * rather than exceptions that could block a close or a scheduled backup.
 */

const state = vi.hoisted(() => ({
  connected: true,
  config: {
    bucket: 'test-bucket',
    clientId: 'client-id.apps.googleusercontent.com',
    autoUpload: false,
    deviceLabel: 'workshop-pc',
  } as Record<string, unknown>,
  uploaded: [] as Array<{ bucket: string; object: string; bytesB64: string }>,
  listed: [] as Array<{ name: string; size: number; updated: string }>,
  deleted: [] as string[],
  bucketOk: false,
  createdBuckets: [] as string[],
  downloadB64: '',
  failUpload: false,
  failList: false,
  backupError: null as Error | null,
}));

vi.mock('../../src/db/repos', () => ({
  settingsRepo: {
    get: (namespace: string, key: string) =>
      namespace === 'cloud_backup' && key === 'config' ? state.config : null,
    set: (namespace: string, key: string, value: unknown) => {
      if (namespace === 'cloud_backup' && key === 'config') {
        state.config = value as Record<string, unknown>;
      }
    },
  },
}));

vi.mock('../../src/services/backupService', () => ({
  createBackup: async () => {
    if (state.backupError) throw state.backupError;
    return { manifest: { table_counts: {} }, database_b64: 'AA==' };
  },
  serializeBackup: () => '{"manifest":{},"database_b64":"AA=="}',
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: any) => {
    if (cmd === 'gcs_upload') {
      if (state.failUpload) throw 'The bucket does not exist or this account cannot see it (404).';
      state.uploaded.push(args);
      return { name: args.object, size: 1 };
    }
    if (cmd === 'gcs_list') {
      if (state.failList) throw 'Cannot reach Google Cloud Storage: network down';
      return { objects: state.listed };
    }
    if (cmd === 'gcs_delete') {
      state.deleted.push(args.object);
      return null;
    }
    if (cmd === 'gcs_download') return { bytes_b64: state.downloadB64 };
    if (cmd === 'gcs_status') return { connected: state.connected };
    if (cmd === 'gcs_check_bucket') {
      return state.bucketOk
        ? { ok: true, message: 'The bucket is reachable.' }
        : { ok: false, message: 'The bucket does not exist or this account cannot see it (404).' };
    }
    if (cmd === 'gcs_create_bucket') {
      state.createdBuckets.push(args.bucket);
      state.bucketOk = true;
      return { created: true };
    }
    return null;
  }),
}));

import {
  CLOUD_RETENTION,
  connectGoogle,
  createBucketIfMissing,
  downloadCloudBackup,
  isCloudConnected,
  pruneCloudBackups,
  uploadBackupNow,
} from '../../src/services/cloudBackup';

const isoStamp = (dayOffset: number): string =>
  new Date(Date.UTC(2026, 0, 1 + dayOffset)).toISOString().replace(/:/g, '-');

describe('cloud backup', () => {
  beforeEach(() => {
    // The cloud commands live in the desktop shell; jsdom has no Tauri
    // transport, so the tests declare the shell they exercise.
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    state.connected = true;
    state.config = {
      bucket: 'test-bucket',
      clientId: 'client-id.apps.googleusercontent.com',
      autoUpload: false,
      deviceLabel: 'workshop-pc',
    };
    state.uploaded = [];
    state.listed = [];
    state.deleted = [];
    state.bucketOk = false;
    state.createdBuckets = [];
    state.downloadB64 = '';
    state.failUpload = false;
    state.failList = false;
    state.backupError = null;
  });

  it('says the cloud backup is desktop-only instead of leaking an invoke TypeError', async () => {
    /* In a browser tab the Tauri transport does not exist: the raw failure is
       "Cannot read properties of undefined (reading 'invoke')", which tells an
       operator nothing. Every entry point must answer plainly instead. */
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    const result = await uploadBackupNow('manual');
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/desktop app/i);
    await expect(connectGoogle()).rejects.toThrow(/desktop app/i);
    await expect(downloadCloudBackup('x.dentalbackup')).rejects.toThrow(/desktop app/i);
    expect(await isCloudConnected()).toBe(false);
  });

  it('creates the bucket only when the check says it is missing', async () => {
    state.config = { ...state.config, bucket: 'lab-backups', projectId: 'lab-project' };
    state.bucketOk = true;
    expect((await createBucketIfMissing()).ok).toBe(true);
    expect(state.createdBuckets).toHaveLength(0);

    state.bucketOk = false;
    const result = await createBucketIfMissing();
    expect(result.ok).toBe(true);
    expect(state.createdBuckets).toEqual(['lab-backups']);
  });

  it('asks for the project id instead of creating a bucket without one', async () => {
    state.config = { ...state.config, bucket: 'lab-backups', projectId: '' };
    state.bucketOk = false;
    const result = await createBucketIfMissing();
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/project/i);
    expect(state.createdBuckets).toHaveLength(0);
  });

  it('uploads the sealed package under dental-backups/<device>/<timestamp>.dentalbackup', async () => {
    const result = await uploadBackupNow('manual');

    expect(result.ok).toBe(true);
    expect(state.uploaded).toHaveLength(1);
    const { bucket, object, bytesB64 } = state.uploaded[0];
    expect(bucket).toBe('test-bucket');
    expect(object).toMatch(
      /^dental-backups\/workshop-pc\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.dentalbackup$/,
    );
    // A ':' in an object name is legal but awkward everywhere it is copied;
    // the timestamp is normalised before it becomes a path segment.
    expect(object).not.toContain(':');
    // The bytes that leave the machine are exactly the serialized package.
    expect(atob(bytesB64)).toBe('{"manifest":{},"database_b64":"AA=="}');
  });

  it('sanitizes the device label so the object cannot leave the lab prefix', async () => {
    state.config = { ...state.config, deviceLabel: '../../other lab\\..' };

    const result = await uploadBackupNow('manual');

    expect(result.ok).toBe(true);
    const object = state.uploaded[0].object;
    const segments = object.split('/');
    expect(segments[0]).toBe('dental-backups');
    expect(segments).toHaveLength(3);
    expect(segments.some((segment) => segment === '..' || segment === '.')).toBe(false);
    expect(segments[1]).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it('turns a device label of only dots into a safe segment', async () => {
    state.config = { ...state.config, deviceLabel: '..' };

    await uploadBackupNow('manual');

    expect(state.uploaded[0].object).toMatch(/^dental-backups\/device\//);
  });

  it('refuses a locked session instead of throwing', async () => {
    const locked = new Error('The database is locked - sign in to open it.');
    locked.name = 'AtRestLockedError';
    state.backupError = locked;

    const result = await uploadBackupNow('manual');

    expect(result).toEqual({ ok: false, detail: 'Sign in to upload a backup.' });
    expect(state.uploaded).toHaveLength(0);
  });

  it('asks for a bucket instead of calling Google when none is configured', async () => {
    state.config = { ...state.config, bucket: '  ' };

    const result = await uploadBackupNow('manual');

    expect(result).toEqual({ ok: false, detail: 'Set the bucket name in Settings first.' });
    expect(state.uploaded).toHaveLength(0);
  });

  it('reports a failed upload as ok:false rather than throwing', async () => {
    state.failUpload = true;

    const result = await uploadBackupNow('manual');

    expect(result.ok).toBe(false);
    expect(result.detail).toContain('bucket');
  });

  it(`prunes all but the newest ${CLOUD_RETENTION} backups`, async () => {
    state.listed = Array.from({ length: CLOUD_RETENTION + 5 }, (_, i) => ({
      name: `dental-backups/workshop-pc/${isoStamp(i)}.dentalbackup`,
      size: 1,
      updated: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    }));

    await pruneCloudBackups();

    expect(state.deleted).toHaveLength(5);
    const oldestFive = state.listed.slice(0, 5).map((o) => o.name);
    expect([...state.deleted].sort()).toEqual([...oldestFive].sort());
  });

  it('never deletes the object just uploaded, even when its timestamp sorts old', async () => {
    vi.useFakeTimers();
    try {
      // The device clock runs behind: the upload's own timestamp is the
      // OLDEST object in the bucket, so plain retention would delete the
      // backup that just succeeded. Pruning after an upload must keep it.
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const justUploaded = 'dental-backups/workshop-pc/2026-01-01T00-00-00.000Z.dentalbackup';
      state.listed = [
        { name: justUploaded, size: 1, updated: '2025-12-31T00:00:00Z' },
        ...Array.from({ length: CLOUD_RETENTION }, (_, i) => ({
          name: `dental-backups/workshop-pc/${isoStamp(i + 1)}.dentalbackup`,
          size: 1,
          updated: new Date(Date.UTC(2026, 0, 2 + i)).toISOString(),
        })),
      ];

      const result = await uploadBackupNow('manual');

      expect(result.ok).toBe(true);
      expect(state.uploaded[0].object).toBe(justUploaded);
      expect(state.deleted).not.toContain(justUploaded);
      // 31 objects, keep 30: without the protection exactly one delete.
      expect(state.deleted).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never throws when pruning cannot list the bucket', async () => {
    state.failList = true;

    await expect(pruneCloudBackups()).resolves.toBeUndefined();
    expect(state.deleted).toHaveLength(0);
  });

  it('downloads a backup and returns its text', async () => {
    state.downloadB64 = btoa('{"manifest":{"magic":"DENTALBACKUP"}}');

    const text = await downloadCloudBackup('dental-backups/workshop-pc/one.dentalbackup');

    expect(text).toBe('{"manifest":{"magic":"DENTALBACKUP"}}');
  });
});
