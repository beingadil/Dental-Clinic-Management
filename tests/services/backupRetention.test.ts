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
import {
  pinPreMigrationBackup,
  pinnedBackupFiles,
  selectRetentionKeep,
} from '../../src/services/backupPins';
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
    /* The fresh copy is part of the listing: rotation only runs once the new
       backup is visible, so a listing without it would (correctly) prune
       nothing. */
    const files = [
      { name: 'dental_solutions.sqlite.20260106-000000.bak', modified: '6' },
      { name: 'dental_solutions.sqlite.20260105-000000.bak', modified: '5' },
      { name: 'dental_solutions.sqlite.20260104-000000.bak', modified: '4' },
      { name: 'dental_solutions.sqlite.20260103-000000.bak', modified: '3' },
      { name: 'dental_solutions.sqlite.20260101-000000.bak', modified: '1' },
    ];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.20260106-000000.bak';
      if (cmd === 'backup_list') return files;
      if (cmd === 'native_db_verify_file') return { integrity: 'ok', page_count: 1, size_bytes: 1 };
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

  it('does not prune when the fresh copy is missing from the listing', async () => {
    // The copy Rust reported was not actually written: deleting older copies
    // now would remove the last good backup.
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'db_backup_file') return 'C:/data/dental_solutions.sqlite.20260106-000000.bak';
      if (cmd === 'backup_list') return [{ name: 'dental_solutions.sqlite.20260101-000000.bak', modified: '1' }];
      return null;
    });

    const run = await runScheduledBackup('manual', true);

    expect(run?.ok).toBe(true);
    expect(invokeMock).not.toHaveBeenCalledWith('backup_delete', expect.anything());
  });
});

/**
 * Tiered rotation (O3 item 4): a flat "newest N" keeps a week of daily copies
 * and nothing older; tiers keep the newest of each recent hour/day/week/month.
 * Pins, the newest copy and undatable entries always survive.
 */
describe('tiered retention selection', () => {
  const entry = (iso: string) => ({ name: iso, modified: String(Date.parse(iso) / 1000) });
  const tiers = (t: Partial<{ hourly: number; daily: number; weekly: number; monthly: number }>) => ({
    hourly: 0, daily: 0, weekly: 0, monthly: 0, ...t,
  });

  it('keeps the newest copy of each recent hour', () => {
    const files = [
      entry('2026-12-21T10:05:00Z'),
      entry('2026-12-21T10:01:00Z'),
      entry('2026-12-21T09:30:00Z'),
      entry('2026-12-21T08:00:00Z'),
    ];
    const keep = selectRetentionKeep(files, tiers({ hourly: 2 }), new Set(), 1);
    // One per hour - the newest 10:xx, the newest 09:xx; 08:xx falls outside 2 hours.
    expect(keep).toEqual(new Set(['2026-12-21T10:05:00Z', '2026-12-21T09:30:00Z']));
  });

  it('keeps one copy per day, week and month', () => {
    const files = [
      entry('2026-12-21T10:00:00Z'),
      entry('2026-12-20T10:00:00Z'),
      entry('2026-12-19T10:00:00Z'),
      entry('2026-11-20T10:00:00Z'),
      entry('2026-10-10T10:00:00Z'),
    ];
    expect([...selectRetentionKeep(files, tiers({ daily: 2 }), new Set(), 1)].sort()).toEqual([
      '2026-12-20T10:00:00Z',
      '2026-12-21T10:00:00Z',
    ]);
    // 12-21 (Mon) starts a new ISO week; 12-19 and 12-20 share the previous one.
    expect([...selectRetentionKeep(files, tiers({ weekly: 2 }), new Set(), 1)].sort()).toEqual([
      '2026-12-20T10:00:00Z',
      '2026-12-21T10:00:00Z',
    ]);
    expect([...selectRetentionKeep(files, tiers({ monthly: 2 }), new Set(), 1)].sort()).toEqual([
      '2026-11-20T10:00:00Z',
      '2026-12-21T10:00:00Z',
    ]);
  });

  it('always keeps pins, the newest copy and undatable entries', () => {
    const files = [
      entry('2026-12-21T10:00:00Z'),
      entry('2026-12-01T10:00:00Z'),
      { name: 'pinned.bak', modified: '1' },
      { name: 'no-timestamp.bak' },
    ];
    // No tiers at all: only the newest 2 (floor) plus pin and undated survive.
    const keep = selectRetentionKeep(files, tiers({}), new Set(['pinned.bak']), 2);
    expect(keep).toEqual(new Set([
      '2026-12-21T10:00:00Z',
      '2026-12-01T10:00:00Z',
      'pinned.bak',
      'no-timestamp.bak',
    ]));
  });
});
