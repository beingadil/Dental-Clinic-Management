// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { seedDatabase } from '../../src/db/seeds';
import { settingsRepo } from '../../src/db/repos';

/**
 * Applying a staged update closes the app, so the last database flush is a
 * gate, not a formality: if pending clinic data cannot be written, invoking
 * `update_apply` would lose it. `flushNow()` resolves `false` on failure (it
 * never throws), and the installer used to ignore that answer entirely.
 */
vi.mock('../../src/db/persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/persistence')>();
  return { ...actual, flushNow: vi.fn(), getLastSaveError: vi.fn() };
});

import { flushNow, getLastSaveError } from '../../src/db/persistence';
import {
  applyStagedUpdate,
  getAutoUpdatePhase,
  reconcileInstallReceipt,
} from '../../src/services/updateInstaller';

let engine: SqliteEngine;

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  await seedDatabase();
});

function pendingReceipt() {
  return {
    running_version: '2.16.0',
    receipt_status: 'pending',
    staged_installer_present: true,
    receipt: {
      magic: 'DENTALUPDATE-RECEIPT',
      version: '9.9.9',
      checksum: 'sha256:abc123',
      bytes: 5_242_880,
      staged_at: '2026-10-07T10:00:00Z',
      staged_path: 'C:/Temp/dental-solutions-update/setup.exe',
      previous_version: '2.16.0',
    },
  };
}

function mockTauri(handler: (cmd: string) => Promise<unknown>) {
  const invoke = vi.fn(handler);
  (window as any).__TAURI_INTERNALS__ = { invoke };
  return invoke;
}

beforeEach(() => {
  settingsRepo.set('updates', 'history', []);
  vi.mocked(flushNow).mockReset();
  vi.mocked(getLastSaveError).mockReset();
});

afterEach(() => {
  delete (window as any).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe('applyStagedUpdate flush gate', () => {
  it('applies the staged update when the last flush succeeds', async () => {
    const invoke = mockTauri(async (cmd) => (cmd === 'update_diagnostics' ? pendingReceipt() : true));
    await reconcileInstallReceipt();
    expect(getAutoUpdatePhase().state).toBe('ready_to_apply');
    vi.mocked(flushNow).mockResolvedValue(true);

    const phase = await applyStagedUpdate();

    expect(phase.state).toBe('applying');
    expect(invoke).toHaveBeenCalledWith('update_apply');
  });

  it('aborts with the save error instead of applying when the flush fails', async () => {
    const invoke = mockTauri(async (cmd) => (cmd === 'update_diagnostics' ? pendingReceipt() : true));
    await reconcileInstallReceipt();
    expect(getAutoUpdatePhase().state).toBe('ready_to_apply');
    vi.mocked(flushNow).mockResolvedValue(false);
    vi.mocked(getLastSaveError).mockReturnValue('disk quota exceeded');

    const phase = await applyStagedUpdate();

    expect(phase.state).toBe('failed');
    if (phase.state === 'failed') {
      expect(phase.message).toContain('disk quota exceeded');
      expect(phase.message).toMatch(/not applied/i);
    }
    // Closing the app now would lose the unflushed clinic data.
    expect(invoke).not.toHaveBeenCalledWith('update_apply');
    expect(getAutoUpdatePhase().state).toBe('failed');
  });

  it('aborts when the flush throws (treated as a failed save)', async () => {
    const invoke = mockTauri(async (cmd) => (cmd === 'update_diagnostics' ? pendingReceipt() : true));
    await reconcileInstallReceipt();
    vi.mocked(flushNow).mockRejectedValue(new Error('engine closed'));
    vi.mocked(getLastSaveError).mockReturnValue(null);

    const phase = await applyStagedUpdate();

    expect(phase.state).toBe('failed');
    expect(invoke).not.toHaveBeenCalledWith('update_apply');
  });
});
