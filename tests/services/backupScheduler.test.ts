import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Task 5 of the Google Cloud Storage backup plan: after the daily desktop
 * backup the scheduler also feeds the cloud - but only when the operator
 * enabled auto-upload, never awaited, and a cloud failure must never turn
 * the local backup into a failed run.
 */

const state = vi.hoisted(() => ({
  autoUpload: false,
}));

vi.mock('../../src/db/repos', () => ({
  settingsRepo: {
    get: () => null,
    set: () => {},
  },
}));

vi.mock('../../src/services/cloudBackup', () => ({
  loadCloudBackupConfig: () => ({
    bucket: 'test-bucket',
    clientId: 'client-id',
    autoUpload: state.autoUpload,
    deviceLabel: 'workshop-pc',
  }),
  uploadBackupNow: vi.fn(async () => ({ ok: true, detail: 'uploaded' })),
}));

import { uploadBackupNow } from '../../src/services/cloudBackup';
import { runScheduledBackup } from '../../src/services/backupScheduler';

const uploadMock = uploadBackupNow as unknown as ReturnType<typeof vi.fn>;

describe('scheduled backup -> cloud upload', () => {
  beforeEach(() => {
    state.autoUpload = false;
    uploadMock.mockReset();
    uploadMock.mockResolvedValue({ ok: true, detail: 'uploaded' });
    (globalThis as any).window = {
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.2026.bak';
          if (cmd === 'backup_list') return [];
          return null;
        }),
      },
    };
  });

  it('uploads after a successful desktop backup when auto-upload is on', async () => {
    state.autoUpload = true;

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(uploadMock).toHaveBeenCalledWith('scheduled');
  });

  it('does not upload when auto-upload is off', async () => {
    state.autoUpload = false;

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('never fails the backup run when the upload rejects', async () => {
    state.autoUpload = true;
    uploadMock.mockRejectedValueOnce(new Error('offline'));

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
  });
});
