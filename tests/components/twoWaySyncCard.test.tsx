// @vitest-environment jsdom
/**
 * The "Two-way sync" card in Settings -> Database & Backup.
 *
 * The transport, the cadence and the settings store are stubbed at their
 * module boundaries: what the card owns is the wiring - the switch persists
 * the choice and starts/stops the cadence, and "Sync now" runs one exchange
 * and shows its outcome. The desktop-only guard is mocked to true (jsdom has
 * no Tauri shell).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  save: vi.fn(),
  syncNow: vi.fn(async () => ({ sent: 'dev-a-1-2.dsync', applied: 2, pruned: 0 })),
}));

vi.mock('../../src/services/syncService', () => ({
  startAutoSync: h.start,
  pendingSyncChanges: () => 4,
  runSyncCycle: h.syncNow,
  restoreSyncArchiveEntry: vi.fn(),
}));

vi.mock('../../src/services/syncSettings', () => ({
  loadSyncConfig: () => ({ enabled: false }),
  saveSyncConfig: h.save,
}));

vi.mock('../../src/services/gdriveSyncTransport', () => ({
  createGdriveSyncTransport: () => ({}),
  isDriveSyncAvailable: () => true,
}));

vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => ({ fake: 'key' }) }));

vi.mock('../../src/services/cloudBackup', () => ({
  loadCloudBackupConfig: () => ({ clientId: '', autoUpload: false, deviceLabel: 'test-pc' }),
  saveCloudBackupConfig: vi.fn(),
  connectGoogle: vi.fn(),
  disconnectGoogle: vi.fn(),
  isCloudConnected: async () => false,
  uploadBackupNow: vi.fn(),
  listCloudBackups: vi.fn(),
  downloadCloudBackup: vi.fn(),
}));

vi.mock('../../src/context/AppContext', () => ({
  useApp: () => ({
    cases: [],
    labs: [],
    invoices: [],
    caseTypes: [],
    savedVouchers: [],
    caseNotes: {},
    caseAttachments: {},
    user: { id: 'u-1', name: 'Tester', role: 'Super Admin' },
    integrityReport: { ok: true, ranAt: '2026-12-17T10:00:00Z', findings: [] },
  }),
}));

vi.mock('../../src/services/backupService', () => ({
  APP_VERSION: '2.46.0',
  createBackup: vi.fn(),
  serializeBackup: vi.fn(),
  parseBackupFile: vi.fn(),
  validateBackup: vi.fn(),
  applyRestoredBytes: vi.fn(),
}));

vi.mock('../../src/services/safetySnapshotStore', () => ({
  saveSafetySnapshot: vi.fn(),
  loadSafetySnapshot: vi.fn(),
  readSafetySnapshotMeta: async () => null,
  clearSafetySnapshot: vi.fn(),
}));

vi.mock('../../src/services/backupScheduler', () => ({ getBackupRuns: () => [] }));
vi.mock('../../src/db', () => ({
  initEngineFromBytes: vi.fn(),
  getDatabase: () => ({ scalar: () => 0, export: () => new Uint8Array() }),
}));
vi.mock('../../src/db/persistence', () => ({
  getDesktopDatabasePath: () => null,
  getLastSaveError: () => null,
}));
vi.mock('../../src/components/settings/PersistenceHealthPanel', () => ({
  PersistenceHealthPanel: () => null,
}));
vi.mock('../../src/lib/saveFile', () => ({ saveFile: vi.fn() }));

import { BackupTab } from '../../src/components/settings/BackupTab';

beforeEach(() => {
  h.start.mockReset().mockReturnValue(h.stop);
  h.stop.mockReset();
  h.save
    .mockReset()
    .mockImplementation((patch: { enabled?: boolean }) => ({ enabled: patch.enabled === true }));
  h.syncNow.mockClear();
});

afterEach(() => {
  cleanup();
});

const renderTab = () =>
  render(<BackupTab backupMessage={null} setBackupMessage={() => {}} />);

const twoWaySwitch = () => screen.getByRole('switch', { name: 'Enable two-way sync' });

describe('the two-way sync card', () => {
  it('toggles the setting, starting and stopping the cadence', () => {
    renderTab();
    expect(twoWaySwitch().getAttribute('aria-checked')).toBe('false');
    expect(h.start).not.toHaveBeenCalled();

    fireEvent.click(twoWaySwitch());
    expect(twoWaySwitch().getAttribute('aria-checked')).toBe('true');
    expect(h.save).toHaveBeenCalledWith({ enabled: true });
    expect(h.start).toHaveBeenCalledTimes(1);

    fireEvent.click(twoWaySwitch());
    expect(twoWaySwitch().getAttribute('aria-checked')).toBe('false');
    expect(h.save).toHaveBeenLastCalledWith({ enabled: false });
    // The cadence's own stop function was called.
    expect(h.stop).toHaveBeenCalledTimes(1);
  });

  it('runs one exchange from Sync now and shows the outcome', async () => {
    renderTab();

    fireEvent.click(screen.getByText('Sync now'));

    await waitFor(() => expect(h.syncNow).toHaveBeenCalledTimes(1));
    // Applied changes and the pending count are both reported.
    expect(await screen.findByText(/2 applied/)).toBeTruthy();
    expect(screen.getByText(/4 pending/)).toBeTruthy();
  });
});
