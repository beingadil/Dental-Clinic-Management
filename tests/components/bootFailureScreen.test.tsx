// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

/**
 * Boot-failure recovery (DATA-03 remainder).
 *
 * A database that fails to initialize used to leave the operator with a
 * single "Retry" button - a dead end when retry keeps failing. The screen now
 * also offers the existing backup restore path and a way to reach the data
 * folder. This file pins the wiring: the file input runs the same
 * parse → validate → apply pipeline Settings uses, an encrypted package asks
 * for credentials before swapping anything, and a failed restore never
 * reloads the page.
 *
 * main.tsx renders at module scope, so react-dom's createRoot is stubbed and
 * the heavy boot modules are mocked - the test only mounts the exported
 * failure screen.
 */
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: () => undefined }) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../src/App', () => ({ default: () => null }));
vi.mock('../../src/db', () => ({ initializeDatabase: vi.fn(), initEngineFromBytes: vi.fn() }));
vi.mock('../../src/db/persistence', () => ({
  flushNow: vi.fn(async () => true),
  registerCloseTask: vi.fn(),
  isDesktop: () => true,
}));
vi.mock('../../src/services/backupScheduler', () => ({ initBackupScheduler: vi.fn() }));
vi.mock('../../src/services/cloudBackup', () => ({
  loadCloudBackupConfig: () => ({ autoUpload: false }),
  uploadBackupNow: vi.fn(),
}));
vi.mock('../../src/services/expenseDomain', () => ({
  loadExpenses: () => [],
  materializeRecurring: vi.fn(),
}));
vi.mock('../../src/theme/theme', () => ({ applyStoredTheme: vi.fn() }));
vi.mock('../../src/components/auth/LockedSignIn', () => ({ LockedSignIn: () => null }));
vi.mock('../../src/db/atRestSession', () => ({ lockAtRest: vi.fn(), unlockAtRest: vi.fn() }));
vi.mock('../../src/services/pendingSignIn', () => ({ setPendingSignIn: vi.fn() }));
vi.mock('../../src/services/backupService', () => ({
  parseBackupFile: vi.fn(),
  validateBackup: vi.fn(),
  applyRestoredBytes: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';
import {
  parseBackupFile,
  validateBackup,
  applyRestoredBytes,
} from '../../src/services/backupService';
import { BootFailureScreen } from '../../src/main';

const invokeMock = vi.mocked(invoke);
const parseMock = vi.mocked(parseBackupFile);
const validateMock = vi.mocked(validateBackup);
const applyMock = vi.mocked(applyRestoredBytes);

const backupFile = (): File =>
  ({ name: 'clinic.dentalbackup', text: async () => '{"manifest":{}}' }) as unknown as File;

const pkg = { manifest: { magic: 'DENTALBACKUP' }, database_b64: 'AAAA' } as any;

beforeEach(() => {
  invokeMock.mockReset();
  parseMock.mockReset();
  validateMock.mockReset();
  applyMock.mockReset();
  parseMock.mockReturnValue(pkg);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('boot failure recovery screen', () => {
  it('offers Retry, Restore a backup and Open data folder', () => {
    const onReload = vi.fn();
    render(<BootFailureScreen error="database corrupt" onReload={onReload} />);

    fireEvent.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /restore a backup/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /open data folder/i })).toBeTruthy();
  });

  it('validates the chosen file and restores it, then reloads', async () => {
    validateMock.mockResolvedValue({ ok: true, errors: [], warnings: [], hasAuthIndex: false });
    applyMock.mockResolvedValue({ ok: true, rowsRestored: 12, schemaVersion: 3, crossVersion: false });
    const onReload = vi.fn();
    render(<BootFailureScreen error="x" onReload={onReload} />);

    fireEvent.change(screen.getByLabelText(/backup file/i), {
      target: { files: [backupFile()] },
    });

    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(parseMock).toHaveBeenCalledTimes(1);
    expect(validateMock).toHaveBeenCalledWith(pkg);
    expect(applyMock.mock.calls[0][0]).toBe(pkg);
    expect(typeof applyMock.mock.calls[0][1]).toBe('function');
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('asks for credentials first when the backup is encrypted', async () => {
    validateMock.mockResolvedValue({
      ok: true,
      errors: [],
      warnings: [],
      hasAuthIndex: true,
      manifest: { auth_index: { version: 1, entries: [{ username: 'admin', wrappedKey: 'k' }] } } as any,
    });
    applyMock.mockResolvedValue({ ok: true, rowsRestored: 1, schemaVersion: 3, crossVersion: false });
    const onReload = vi.fn();
    render(<BootFailureScreen error="x" onReload={onReload} />);

    fireEvent.change(screen.getByLabelText(/backup file/i), {
      target: { files: [backupFile()] },
    });

    // Nothing is swapped before the password is entered.
    expect(await screen.findByLabelText(/password/i)).toBeTruthy();
    expect(applyMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByRole('button', { name: /restore now/i }));

    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    expect(applyMock.mock.calls[0][2]).toEqual({ username: 'admin', password: 'hunter2' });
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('shows validation errors and restores nothing', async () => {
    validateMock.mockResolvedValue({
      ok: false,
      errors: ['Integrity checksum mismatch - the backup is corrupt.'],
      warnings: [],
      hasAuthIndex: false,
    });
    render(<BootFailureScreen error="x" onReload={vi.fn()} />);

    fireEvent.change(screen.getByLabelText(/backup file/i), {
      target: { files: [backupFile()] },
    });

    expect(await screen.findByText(/integrity checksum mismatch/i)).toBeTruthy();
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('keeps the page when the restore itself fails', async () => {
    validateMock.mockResolvedValue({ ok: true, errors: [], warnings: [], hasAuthIndex: false });
    applyMock.mockResolvedValue({
      ok: false,
      reason: 'wrong-password',
      rowsRestored: 0,
      schemaVersion: 0,
      crossVersion: false,
    });
    const onReload = vi.fn();
    render(<BootFailureScreen error="x" onReload={onReload} />);

    fireEvent.change(screen.getByLabelText(/backup file/i), {
      target: { files: [backupFile()] },
    });

    expect(await screen.findByText(/wrong password/i)).toBeTruthy();
    expect(onReload).not.toHaveBeenCalled();
  });

  it('offers the decrypt prompt for an encrypted backup found in the data folder', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'recovery_backup_find') {
        return { name: 'clinic.dentalbackup', path: 'C:/Data/Dental/clinic.dentalbackup', text: '{"manifest":{}}' };
      }
      return undefined;
    });
    validateMock.mockResolvedValue({
      ok: true,
      errors: [],
      warnings: [],
      hasAuthIndex: true,
      manifest: { auth_index: { version: 1, entries: [{ username: 'admin', wrappedKey: 'k' }] } } as any,
    });
    render(<BootFailureScreen error="database corrupt" onReload={vi.fn()} />);

    expect(await screen.findByText(/Found encrypted backup "clinic.dentalbackup"/i)).toBeTruthy();
    expect(screen.getByLabelText(/username/i)).toHaveProperty('value', 'admin');
    expect(screen.getByLabelText(/password/i)).toBeTruthy();
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('opens the data folder through the existing reveal command', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'db_load') return { path: 'C:/Data/Dental/app.db', existed: true };
      if (cmd === 'reveal_saved_file') return undefined;
      throw new Error(`unexpected IPC: ${cmd}`);
    });
    render(<BootFailureScreen error="x" onReload={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /open data folder/i }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('reveal_saved_file', {
        path: 'C:/Data/Dental/app.db',
      }),
    );
  });
});
