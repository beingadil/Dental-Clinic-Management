// @vitest-environment jsdom
/**
 * Cloud backup card + restore-from-cloud.
 *
 * The contract these tests pin: the cloud card can list what is in the bucket,
 * and choosing one of those objects feeds the EXISTING restore pipeline (the
 * same validate → password → confirm → undo path a picked file uses). So the
 * download is stubbed at the service boundary, and the restore flow is checked
 * by the pending-restore block it produces.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

/* Two files, newest first, exactly as listCloudBackups promises them. The
   device is the prefix of the file name, so the UI has to read it from there;
   the id is what download and delete address. */
const CLOUD_BACKUPS = vi.hoisted(() => [
  {
    id: 'drive-file-1',
    name: 'workshop-pc_2026-12-12T18-04-05.000Z.dentalbackup',
    size: 2048,
    updated: '2026-12-12T18:04:05Z',
  },
  {
    id: 'drive-file-2',
    name: 'reception-pc_2026-12-11T09-00-00.000Z.dentalbackup',
    size: 1024,
    updated: '2026-12-11T09:00:00Z',
  },
]);

const PACKAGE_TEXT = '{"manifest":{"magic":"DENTALBACKUP"},"database_b64":"AA=="}';

const cloud = vi.hoisted(() => ({
  connected: true,
  download: vi.fn(async (_name: string) => PACKAGE_TEXT),
  connect: vi.fn(async (_clientSecret?: string) => ({
    userCode: 'ABCD-EFGH',
    verificationUrl: 'https://www.google.com/device',
  })),
  save: vi.fn(),
}));

vi.mock('../../src/services/cloudBackup', () => ({
  loadCloudBackupConfig: () => ({
    bucket: 'lab-backups',
    clientId: 'client.apps.googleusercontent.com',
    autoUpload: true,
    deviceLabel: 'workshop-pc',
  }),
  saveCloudBackupConfig: cloud.save,
  connectGoogle: cloud.connect,
  disconnectGoogle: vi.fn(async () => {}),
  isCloudConnected: async () => cloud.connected,
  uploadBackupNow: vi.fn(async () => ({
    ok: true,
    detail: 'The backup was uploaded to Google Cloud Storage.',
  })),
  listCloudBackups: async () => CLOUD_BACKUPS,
  downloadCloudBackup: cloud.download,
}));

/* The real restore pipeline (seal/unseal, sql.js) is not what this test is
   about: the card's job is to hand it a package. So parse/validate are stubs,
   and the assertion is that the downloaded TEXT reaches them. */
const backup = vi.hoisted(() => ({
  parse: vi.fn((_text: string) => ({
    manifest: {
      magic: 'DENTALBACKUP',
      format_version: 1,
      app_version: '2.44.0',
      schema_version: 3,
      created_at: '2026-12-12T18:04:05Z',
      table_counts: { cases: 2 },
      db_checksum: '',
      db_size_bytes: 10,
    },
    database_b64: 'AA==',
  })),
  validate: vi.fn(async (pkg: { manifest: Record<string, unknown> }) => ({
    ok: true,
    errors: [],
    warnings: [],
    manifest: {
      ...pkg.manifest,
      auth_index: { version: 1, entries: [{ username: 'adil' }] },
    },
    hasAuthIndex: true,
  })),
}));

vi.mock('../../src/services/backupService', () => ({
  APP_VERSION: '2.44.0',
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
    getBackupData: () => ({ tables: { brandingSettings: { appName: 'Dental Solutions' } } }),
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
  getDatabase: () => ({ scalar: () => 3, export: () => new Uint8Array() }),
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

/**
 * jsdom 25's File has no `text()`, and the point of the File wrapper is its
 * NAME: the restore flow must receive the object name, not a generic label.
 * This stub records every constructed File name and serves the text the
 * component wrote into it.
 */
const fileNames: string[] = [];
class CapturedFile {
  readonly name: string;
  private readonly body: string;
  constructor(parts: BlobPart[], name: string) {
    this.name = name;
    this.body = parts.map((part) => String(part)).join('');
    fileNames.push(name);
  }
  text(): Promise<string> {
    return Promise.resolve(this.body);
  }
}

beforeEach(() => {
  fileNames.length = 0;
  vi.stubGlobal('File', CapturedFile);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  cloud.download.mockClear();
  backup.parse.mockClear();
  backup.validate.mockClear();
});

describe('the cloud backup card', () => {
  it('lists cloud backups and hands the chosen one to the restore flow', async () => {
    render(<BackupTab backupMessage={null} setBackupMessage={() => {}} />);

    // Connected state comes back from Rust asynchronously.
    await screen.findByText('Disconnect Google');

    fireEvent.click(screen.getByText('Restore from cloud'));

    // Both objects are listed, each identified by the device folder in its name.
    expect(await screen.findByText('workshop-pc')).toBeTruthy();
    expect(screen.getByText('reception-pc')).toBeTruthy();
    expect(screen.getAllByText('Restore this backup')).toHaveLength(CLOUD_BACKUPS.length);

    fireEvent.click(screen.getAllByText('Restore this backup')[0]);

    await waitFor(() => expect(cloud.download).toHaveBeenCalledWith(CLOUD_BACKUPS[0].id));
    // The restore selection receives a File named after the object...
    expect(fileNames).toEqual([CLOUD_BACKUPS[0].name]);
    // ...carrying the downloaded text into the existing pipeline.
    expect(backup.parse).toHaveBeenCalledWith(PACKAGE_TEXT);
    // And the existing confirmation block is what the operator sees next.
    expect(await screen.findByText('Backup valid — ready to restore.')).toBeTruthy();
    expect(screen.getByText(/This backup is encrypted/)).toBeTruthy();
  });
});
