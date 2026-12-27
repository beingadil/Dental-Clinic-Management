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
  lastSaveAt: null as string | null,
  saved: [] as Array<{ ns: string; key: string; value: any }>,
  schedule: null as any,
  dbReady: false,
  contentHash: 'hash-1',
  quickCheck: 'ok',
  verify: { ok: true, detail: 'stub verification' },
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
  getLastSaveAt: () => state.lastSaveAt,
}));

vi.mock('../../src/db/core', () => ({
  isDatabaseReady: () => state.dbReady,
  getDatabase: () => ({
    scalar: (sql: string) => (sql.includes('quick_check') ? state.quickCheck : 0),
    export: () => new Uint8Array([1, 2, 3]),
  }),
}));

vi.mock('../../src/services/backupService', () => ({
  createBackup: async () => ({
    manifest: { table_counts: {}, content_hash: state.contentHash },
    database_b64: 'AA==',
  }),
  serializeBackup: () => '{"manifest":{},"database_b64":"AA=="}',
  verifyBackupReadOnly: async () => state.verify,
  liveContentHash: vi.fn(async () => state.contentHash),
}));

vi.mock('../../src/services/cloudBackup', () => ({
  loadCloudBackupConfig: () => ({
    bucket: 'test-bucket',
    clientId: 'client-id',
    autoUpload: state.autoUpload,
    deviceLabel: 'workshop-pc',
  }),
  uploadBackupNow: vi.fn(async () => ({ ok: true, detail: 'uploaded' })),
  resumePendingCloudUpload: vi.fn(async () => null),
}));

import { uploadBackupNow } from '../../src/services/cloudBackup';
import { liveContentHash } from '../../src/services/backupService';
import { runScheduledBackup } from '../../src/services/backupScheduler';

const uploadMock = uploadBackupNow as unknown as ReturnType<typeof vi.fn>;
const hashMock = liveContentHash as unknown as ReturnType<typeof vi.fn>;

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
      if (cmd === 'native_db_verify_file') return { integrity: 'ok', page_count: 1, size_bytes: 1 };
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
      if (cmd === 'native_db_verify_file') return { integrity: 'ok', page_count: 1, size_bytes: 1 };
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

/**
 * O3 items 2/3/6: an unchanged database is not written again, the copy is
 * verified before older ones are pruned, and the browser package replaces the
 * stored copy only after it verifies.
 */
describe('backup dedupe and verify-before-prune', () => {
  beforeEach(() => {
    state.autoUpload = false;
    state.flush = async () => true;
    state.lastSaveError = null;
    state.lastSaveAt = null;
    state.saved = [];
    state.schedule = {
      frequency: 'daily',
      keep: 7,
      lastRun: '2026-12-20T10:00:00Z',
      lastResult: null,
      lastContentHash: 'hash-1',
    };
    state.dbReady = true;
    state.contentHash = 'hash-1';
    state.quickCheck = 'ok';
    state.verify = { ok: true, detail: 'stub verification' };
    hashMock.mockClear();
    (globalThis as any).localStorage = memoryShim();
    invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.20260106-000000.bak';
      if (cmd === 'backup_list') return [{ name: 'dental_solutions.sqlite.20260106-000000.bak', modified: '6' }];
      if (cmd === 'native_db_verify_file') return { integrity: 'ok', page_count: 1, size_bytes: 1 };
      return null;
    });
    (globalThis as any).window = { __TAURI_INTERNALS__: { invoke: invokeMock } };
  });

  it('does not write an identical desktop backup', async () => {
    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(run?.detail).toMatch(/skipped/);
    expect(invokeMock).not.toHaveBeenCalledWith('db_backup_file');
    expect(hashMock).toHaveBeenCalledTimes(1);
  });

  it('skips without hashing when nothing was saved since the last backup', async () => {
    state.lastSaveAt = '2026-12-20T09:00:00Z';

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(run?.detail).toMatch(/skipped/);
    expect(hashMock).not.toHaveBeenCalled();
  });

  it('records the content hash when the database changed', async () => {
    state.contentHash = 'hash-2';

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('db_backup_file');
    expect(state.saved.some((c) => c.key === 'schedule' && c.value?.lastContentHash === 'hash-2')).toBe(true);
  });

  it('does not rotate when the database fails quick_check', async () => {
    state.contentHash = 'hash-2';
    state.quickCheck = 'database disk image is malformed';

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('db_backup_file');
    expect(invokeMock).not.toHaveBeenCalledWith('backup_list');
    expect(run?.detail).toMatch(/rotation skipped/);
  });

  it('browser: does not store an identical package', async () => {
    (globalThis as any).window = {};

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(run?.detail).toMatch(/skipped/);
    expect(localStorage.getItem('dsw_autobackup_latest')).toBeNull();
  });

  it('browser: keeps the previous copy when the new package fails verification', async () => {
    (globalThis as any).window = {};
    localStorage.setItem('dsw_autobackup_latest', 'previous-good-copy');
    state.contentHash = 'hash-2';
    state.verify = { ok: false, detail: 'quick_check reported: malformed' };

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(false);
    expect(run?.detail).toMatch(/verification/);
    // The old copy is pruned only by a verified replacement.
    expect(localStorage.getItem('dsw_autobackup_latest')).toBe('previous-good-copy');
  });

  it('browser: skips verification when there is nothing to protect yet', async () => {
    (globalThis as any).window = {};
    state.contentHash = 'hash-2';
    state.verify = { ok: false, detail: 'would have failed' };

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(localStorage.getItem('dsw_autobackup_latest')).not.toBeNull();
  });
});
