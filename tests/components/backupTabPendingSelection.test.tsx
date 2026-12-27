// @vitest-environment jsdom
/**
 * 08-002: a backup that validated stays armed after the next selection fails.
 *
 * The operator picks a good file, then a corrupt one. The error banner appears,
 * but the panel for the FIRST file is still rendered with its Restore button
 * enabled - so confirming restores a file they did not just choose. The fix
 * disarms the pending restore at the START of every selection and renders the
 * file name from the pending object itself.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const VALID_TEXT =
  '{"manifest":{"magic":"DENTALBACKUP","format_version":1,"app_version":"2.46.0",' +
  '"schema_version":39,"created_at":"2026-12-01T00:00:00Z","table_counts":{"cases":3},' +
  '"db_checksum":"","db_size_bytes":10},"database_b64":"AA=="}';
const SECOND_VALID_TEXT = VALID_TEXT.replace('"cases":3', '"cases":5');

const backup = vi.hoisted(() => ({
  parse: vi.fn((text: string) => {
    if (!text.startsWith('{')) throw new Error('Unexpected token in JSON');
    return JSON.parse(text);
  }),
  validate: vi.fn(async (pkg: { manifest: Record<string, unknown> }) => ({
    ok: true,
    errors: [],
    warnings: [],
    manifest: pkg.manifest,
    hasAuthIndex: false,
  })),
}));

vi.mock('../../src/services/backupService', () => ({
  APP_VERSION: '2.46.0',
  createBackup: vi.fn(),
  serializeBackup: vi.fn(),
  parseBackupFile: backup.parse,
  validateBackup: backup.validate,
  applyRestoredBytes: vi.fn(),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    cases: [],
    labs: [],
    invoices: [],
    caseTypes: [],
    savedVouchers: [],
    caseNotes: {},
    caseAttachments: {},
    user: { id: 'u-1', name: 'Tester', role: 'Super Admin' },
    integrityReport: { ok: true, ranAt: '2026-12-12T10:00:00Z', findings: [] },
  }),
};
  return {
    ...__app,
    useAppData: __app.useAppData ?? __app.useApp,
    useAppCases: __app.useAppCases ?? __app.useAppData ?? __app.useApp,

    useAppBilling: __app.useAppBilling ?? __app.useAppData ?? __app.useApp,

    useAppLabs: __app.useAppLabs ?? __app.useAppData ?? __app.useApp,

    useAppNotifications: __app.useAppNotifications ?? __app.useAppData ?? __app.useApp,

    useAppAudit: __app.useAppAudit ?? __app.useAppData ?? __app.useApp,

    useAppCascade: __app.useAppCascade ?? __app.useAppData ?? __app.useApp,

    useAppSettings: __app.useAppSettings ?? __app.useAppData ?? __app.useApp,

    useAppAuth: __app.useAppAuth ?? __app.useApp,
    useAppActions: __app.useAppActions ?? __app.useApp,
    useAppUi: __app.useAppUi ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

vi.mock('../../src/services/safetySnapshotStore', () => ({
  saveSafetySnapshot: vi.fn(),
  loadSafetySnapshot: vi.fn(),
  readSafetySnapshotMeta: async () => null,
  clearSafetySnapshot: vi.fn(),
}));

vi.mock('../../src/services/backupScheduler', () => ({ getBackupRuns: () => [] }));
vi.mock('../../src/db', () => ({
  initEngineFromBytes: vi.fn(),
  getDatabase: () => ({ scalar: () => 39, export: () => new Uint8Array() }),
}));
vi.mock('../../src/db/persistence', () => ({
  getDesktopDatabasePath: () => null,
  getLastSaveError: () => null,
}));
vi.mock('../../src/components/settings/PersistenceHealthPanel', () => ({
  PersistenceHealthPanel: () => null,
}));
vi.mock('../../src/lib/saveFile', () => ({ saveFile: vi.fn() }));
vi.mock('../../src/services/cloudBackup', () => ({
  loadCloudBackupConfig: () => ({ bucket: '', clientId: '', autoUpload: false, deviceLabel: '' }),
  saveCloudBackupConfig: vi.fn(),
  connectGoogle: vi.fn(),
  disconnectGoogle: vi.fn(),
  isCloudConnected: async () => false,
  uploadBackupNow: vi.fn(),
  listCloudBackups: async () => [],
  downloadCloudBackup: vi.fn(),
}));

import { BackupTab } from '../../src/components/settings/BackupTab';

/** jsdom's File has no text(); the component only needs name + text(). */
const file = (name: string, text: string) => ({ name, text: async () => text }) as unknown as File;

function selectFile(f: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [f] } });
}

afterEach(() => {
  cleanup();
  backup.parse.mockClear();
  backup.validate.mockClear();
});

describe('restore file selection', () => {
  it('disarms the previous backup when the next selection cannot be read', async () => {
    const setMessage = vi.fn();
    render(<BackupTab backupMessage={null} setBackupMessage={setMessage} />);

    selectFile(file('clinic-good.dentalbackup', VALID_TEXT));
    expect(await screen.findByText('Backup valid — ready to restore.')).toBeTruthy();
    // The armed file is named by the pending object itself.
    expect(screen.getByText('clinic-good.dentalbackup')).toBeTruthy();

    selectFile(file('clinic-corrupt.dentalbackup', 'not a backup'));
    await waitFor(() => expect(backup.parse).toHaveBeenCalledTimes(2));

    // The first file must NOT still be armed behind the error banner.
    await waitFor(() => expect(screen.queryByText('Backup valid — ready to restore.')).toBeNull());
    expect(screen.queryByText('Restore & Reload (replaces all data)')).toBeNull();
    expect(screen.queryByText('clinic-good.dentalbackup')).toBeNull();
    expect(setMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
    );
  });

  it('replaces the named file when the next selection is valid', async () => {
    render(<BackupTab backupMessage={null} setBackupMessage={vi.fn()} />);

    selectFile(file('clinic-good.dentalbackup', VALID_TEXT));
    await screen.findByText('clinic-good.dentalbackup');

    selectFile(file('clinic-second.dentalbackup', SECOND_VALID_TEXT));
    expect(await screen.findByText('clinic-second.dentalbackup')).toBeTruthy();
    expect(screen.queryByText('clinic-good.dentalbackup')).toBeNull();
    expect(screen.getAllByText('Backup valid — ready to restore.')).toHaveLength(1);
  });
});
