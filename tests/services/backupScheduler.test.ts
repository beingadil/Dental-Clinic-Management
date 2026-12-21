import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Task 5 of the Google Cloud Storage backup plan: after the daily desktop
 * backup the scheduler also feeds the cloud - but only when the operator
 * enabled auto-upload, never awaited, and a cloud failure must never turn
 * the local backup into a failed run.
 *
 * DATA-07 / DATA-08 (backup & data durability): the scheduled copy must be of
 * FRESH bytes (a successful db_backup_file while autosave is failing copies a
 * stale file and reports today's success), and rotation must never prune the
 * pre-migration safety copy.
 */

const state = vi.hoisted(() => ({
  autoUpload: false,
  flush: async (): Promise<boolean> => true,
  lastSaveError: null as string | null,
  saved: [] as Array<{ ns: string; key: string; value: any }>,
  schedule: null as any,
}));

vi.mock('../../src/db/repos', () => ({
  settingsRepo: {
    get: (_ns: string, key: string) => (key === 'schedule' ? state.schedule : null),
    set: (ns: string, key: string, value: any) => {
      state.saved.push({ ns, key, value });
    },
  },
}));

vi.mock('../../src/db/persistence', () => ({
  flushNow: () => state.flush(),
  getLastSaveError: () => state.lastSaveError,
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

function memoryShim() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  };
}

let invokeMock: ReturnType<typeof vi.fn>;

describe('scheduled backup -> cloud upload', () => {
  beforeEach(() => {
    state.autoUpload = false;
    state.flush = async () => true;
    state.lastSaveError = null;
    state.saved = [];
    state.schedule = null;
    (globalThis as any).localStorage = memoryShim();
    uploadMock.mockReset();
    uploadMock.mockResolvedValue({ ok: true, detail: 'uploaded' });
    invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.2026.bak';
      if (cmd === 'backup_list') return [];
      return null;
    });
    (globalThis as any).window = { __TAURI_INTERNALS__: { invoke: invokeMock } };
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

describe('scheduled backup must not copy a stale database (DATA-07)', () => {
  beforeEach(() => {
    state.autoUpload = false;
    state.flush = async () => true;
    state.lastSaveError = null;
    state.saved = [];
    state.schedule = null;
    (globalThis as any).localStorage = memoryShim();
    invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.2026.bak';
      if (cmd === 'backup_list') return [];
      return null;
    });
    (globalThis as any).window = { __TAURI_INTERNALS__: { invoke: invokeMock } };
  });

  it('refuses to back up (and never prunes) when pending changes cannot be saved', async () => {
    state.flush = async () => false;
    state.lastSaveError = 'disk full';

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(false);
    expect(invokeMock).not.toHaveBeenCalledWith('db_backup_file');
    expect(invokeMock).not.toHaveBeenCalledWith('backup_list');
    // A failed run must not move the "last successful backup" clock forward.
    expect(state.saved.some((c) => c.key === 'schedule' && c.value?.lastRun)).toBe(false);
  });

  it('refuses when the last save is still failing even if nothing is dirty', async () => {
    state.flush = async () => true;
    state.lastSaveError = 'permission denied';

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(false);
    expect(invokeMock).not.toHaveBeenCalledWith('db_backup_file');
    expect(state.saved.some((c) => c.key === 'schedule' && c.value?.lastRun)).toBe(false);
  });

  it('backs up and prunes once the pending changes are durably saved', async () => {
    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('db_backup_file');
    expect(state.saved.some((c) => c.key === 'schedule' && c.value?.lastRun)).toBe(true);
  });
});
