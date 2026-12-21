import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * DATA-08 - retention must not prune the pre-migration safety copy.
 *
 * The copy taken before a migration is written through the same
 * `db_backup_file` rotation as the scheduled backups, so a plain "keep the
 * newest N" sweep deletes it within a week - usually before anyone notices a
 * migration corrupted something. It is pinned out of rotation instead.
 */

const state = vi.hoisted(() => ({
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

vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => null }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { invoke } from '@tauri-apps/api/core';
import { pinPreMigrationBackup, pinnedBackupFiles } from '../../src/services/backupPins';
import { backupDesktopFileNow } from '../../src/db/persistence';
import { runScheduledBackup } from '../../src/services/backupScheduler';

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>;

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

describe('pre-migration copies survive rotation (DATA-08)', () => {
  beforeEach(() => {
    state.saved = [];
    state.schedule = { frequency: 'daily', keep: 2, lastRun: null, lastResult: null };
    (globalThis as any).localStorage = memoryShim();
    (globalThis as any).window = { __TAURI_INTERNALS__: { invoke: invokeMock } };
    invokeMock.mockReset();
  });

  it('pins the copy taken before a migration and prunes only the rest', async () => {
    const files = [
      { name: 'dental_solutions.sqlite.20260105-000000.bak', modified: '5' },
      { name: 'dental_solutions.sqlite.20260104-000000.bak', modified: '4' },
      { name: 'dental_solutions.sqlite.20260103-000000.bak', modified: '3' },
      { name: 'dental_solutions.sqlite.20260101-000000.bak', modified: '1' },
    ];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.20260106-000000.bak';
      if (cmd === 'backup_list') return files;
      return null;
    });

    // What backupDesktopFileNow records when it takes the pre-migration copy.
    pinPreMigrationBackup('dental_solutions.sqlite.20260101-000000.bak');

    const run = await runScheduledBackup('manual', true);
    expect(run?.ok).toBe(true);

    const deleted = invokeMock.mock.calls
      .filter(([cmd]) => cmd === 'backup_delete')
      .map(([, args]) => args.name);
    expect(deleted).not.toContain('dental_solutions.sqlite.20260101-000000.bak');
    expect(deleted).toContain('dental_solutions.sqlite.20260103-000000.bak');
  });

  it('pins the file when backupDesktopFileNow takes a pre-migration copy', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.20260201-120000.bak';
      return null;
    });

    const saved = await backupDesktopFileNow();

    expect(saved).toBe('C:/data/dental_solutions.sqlite.20260201-120000.bak');
    expect([...pinnedBackupFiles()]).toContain('dental_solutions.sqlite.20260201-120000.bak');
  });

  it('keeps only the newest pre-migration copy pinned', async () => {
    pinPreMigrationBackup('dental_solutions.sqlite.20260101-000000.bak');
    pinPreMigrationBackup('dental_solutions.sqlite.20260201-000000.bak');

    expect([...pinnedBackupFiles()]).toEqual(['dental_solutions.sqlite.20260201-000000.bak']);
  });
});
