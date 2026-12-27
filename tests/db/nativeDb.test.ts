import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  nativeDbOpen,
  nativeDbApply,
  nativeDbQueryPage,
  nativeDbStats,
  nativeDbMaintenance,
  nativeDbBackup,
  nativeDbVerifyFile,
  nativeDbClose,
} from '../../src/db/nativeDb';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }));

describe('nativeDb IPC client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps each operation to its registered Rust command', async () => {
    await nativeDbOpen('C:/tmp/test.sqlite');
    expect(invoke).toHaveBeenLastCalledWith('native_db_open', { path: 'C:/tmp/test.sqlite' });

    const statements = [{ sql: 'INSERT INTO items VALUES (?1)', params: [7] }];
    await nativeDbApply(statements);
    expect(invoke).toHaveBeenLastCalledWith('native_db_apply', { statements });

    await nativeDbQueryPage('items', { whereSql: 'id > 1', orderSql: 'id ASC', limit: 25, offset: 5 });
    expect(invoke).toHaveBeenLastCalledWith('native_db_query_page', {
      table: 'items',
      whereSql: 'id > 1',
      orderSql: 'id ASC',
      limit: 25,
      offset: 5,
    });

    await nativeDbStats();
    expect(invoke).toHaveBeenLastCalledWith('native_db_stats');
    await nativeDbMaintenance();
    expect(invoke).toHaveBeenLastCalledWith('native_db_maintenance');
    await nativeDbBackup('C:/tmp/backup.sqlite');
    expect(invoke).toHaveBeenLastCalledWith('native_db_backup', { dest: 'C:/tmp/backup.sqlite' });
    await nativeDbVerifyFile('C:/tmp/backup.sqlite');
    expect(invoke).toHaveBeenLastCalledWith('native_db_verify_file', { path: 'C:/tmp/backup.sqlite' });
    await nativeDbClose();
    expect(invoke).toHaveBeenLastCalledWith('native_db_close');
  });

  it('refuses every command outside the desktop shell', async () => {
    vi.stubGlobal('window', {});
    await expect(nativeDbOpen()).rejects.toThrow('desktop-only');
    await expect(nativeDbApply([])).rejects.toThrow('desktop-only');
    await expect(nativeDbQueryPage('items')).rejects.toThrow('desktop-only');
    await expect(nativeDbStats()).rejects.toThrow('desktop-only');
    await expect(nativeDbMaintenance()).rejects.toThrow('desktop-only');
    await expect(nativeDbBackup('x')).rejects.toThrow('desktop-only');
    await expect(nativeDbVerifyFile('x')).rejects.toThrow('desktop-only');
    await expect(nativeDbClose()).rejects.toThrow('desktop-only');
    expect(invoke).not.toHaveBeenCalled();
  });
});
