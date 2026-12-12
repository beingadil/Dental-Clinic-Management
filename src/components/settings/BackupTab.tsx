import React, { useState, useMemo } from 'react';
import { TransientBanner } from '../common/useTransient';
import { getTodayStr } from '../../utils/dateUtils';
import { saveFile } from '../../lib/saveFile';
import { useApp } from '../../context/AppContext';
import { canManageSystem, deniedTooltip } from '../../services/permissions';
import {
  createBackup,
  serializeBackup,
  parseBackupFile,
  validateBackup,
  applyRestoredBytes,
  APP_VERSION,
} from '../../services/backupService';
import {
  saveSafetySnapshot,
  loadSafetySnapshot,
  readSafetySnapshotMeta,
  clearSafetySnapshot,
  SafetySnapshotMeta,
} from '../../services/safetySnapshotStore';
import { exportSqliteFile } from '../../services/sqliteStorage';
import {
  analyzeSqlDumpFile,
  importSqlDump,
  SqlDumpAnalysis,
} from '../../services/sqlDumpImport';
import {
  getBackupRuns,
  BackupRun,
} from '../../services/backupScheduler';
import {
  connectGoogle,
  createBucketIfMissing,
  disconnectGoogle,
  downloadCloudBackup,
  isCloudConnected,
  listCloudBackups,
  loadCloudBackupConfig,
  saveCloudBackupConfig,
  uploadBackupNow,
  type CloudBackupConfig,
  type CloudBackupObject,
  type CloudConnectPrompt,
} from '../../services/cloudBackup';
import { CLOUD_CLIENT_CONFIGURED } from '../../config/cloud';

import { PersistenceHealthPanel } from './PersistenceHealthPanel';
import { initEngineFromBytes, getDatabase } from '../../db';
import { getDesktopDatabasePath, getLastSaveError } from '../../db/persistence';
import {
  Settings,
  Database,
  Download,
  Upload,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  XCircle,
  RotateCcw,
  FileCode,
  Check,
  ChevronDown,
  Cloud,
} from 'lucide-react';

/** `dental-backups/<device>/<stamp>.dentalbackup` -> `<device>`. */
function cloudDeviceOf(name: string): string {
  const segments = name.split('/');
  return segments.length >= 3 && segments[1] ? segments[1] : 'device';
}

/** GCS `updated` is an ISO time (a numeric epoch is accepted too). */
function cloudBackupWhen(updated: string): string {
  const raw = (updated ?? '').trim();
  const ms = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : raw || 'unknown date';
}

function cloudBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** TAB: BACKUP & RESTORE (+ boot integrity self-check) — extracted from
    SettingsView (P3 split); backupMessage is shared with the container via
    props. */
export const BackupTab: React.FC<{
  backupMessage: { type: 'success' | 'error'; text: string } | null;
  /* The optional duration lets a call site ask for a longer dwell than the
   shared default — the export flow wants 6s because it is a long job the
   operator needs to read the outcome of, while a dump result uses 5s. Passing
   `null` dismisses immediately. The timer itself is owned by the container
   (SettingsView) so an unmount cannot leave one running. */
  setBackupMessage: (m: { type: 'success' | 'error'; text: string } | null, durationMs?: number) => void;
}> = ({ backupMessage, setBackupMessage }) => {
  const {
    cases,
    labs,
    invoices,
    caseTypes,
    savedVouchers,
    caseNotes,
    caseAttachments,
    getBackupData,
    user,
  } = useApp();

  const [backupRuns] = useState<BackupRun[]>(() => getBackupRuns());

  const fileInputRef = React.useRef<HTMLInputElement>(null);
  // The .sql dump importer has its own input and its own pending state: a
  // half-validated SQL dump and a half-validated .dentalbackup must never be
  // confusable, because the two buttons do the same destructive thing.
  const sqlInputRef = React.useRef<HTMLInputElement>(null);
  const [sqlBusy, setSqlBusy] = useState(false);
  const [pendingSql, setPendingSql] = useState<SqlDumpAnalysis | null>(null);
  const [sqlFileName, setSqlFileName] = useState<string | null>(null);

  // Pre-restore copy, surfaced as an explicit escape hatch after any restore.
  const [undoMeta, setUndoMeta] = React.useState<SafetySnapshotMeta | null>(null);
  const [undoBusy, setUndoBusy] = React.useState(false);
  React.useEffect(() => {
    void readSafetySnapshotMeta().then(setUndoMeta);
  }, []);

  function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  // ---- Backup / restore state (Phase 8) ----
  const [busy, setBusy] = useState<null | 'backup' | 'restore'>(null);
  const [pendingRestore, setPendingRestore] = useState<{
    pkg: ReturnType<typeof parseBackupFile>;
    errors: string[];
    warnings: string[];
    created_at?: string;
    app_version?: string;
    schema_version?: number;
    table_counts?: Record<string, number>;
    /** The payload is sealed, so restore must open one of the wrapped keys. */
    hasAuthIndex?: boolean;
    /** Usernames the backup's index can unwrap the data key for. */
    usernames?: string[];
  } | null>(null);
  // The password is never part of pendingRestore: clearing it on cancel or
  // success must not leave a copy in an object that outlives the dialog.
  const [restoreUsername, setRestoreUsername] = useState('');
  const [restorePassword, setRestorePassword] = useState('');

  // ---- Cloud backup (Google Cloud Storage) ----
  // The page holds only ordinary config. The Google credentials live in Rust,
  // sealed; `clientSecret` is transient state that is handed to the backend and
  // cleared - it is never written to the settings store.
  const [cloudConfig, setCloudConfig] = useState<CloudBackupConfig>(() => loadCloudBackupConfig());
  const [cloudConnected, setCloudConnected] = useState(false);
  const [connectPrompt, setConnectPrompt] = useState<CloudConnectPrompt | null>(null);
  const [clientSecret, setClientSecret] = useState('');
  const [cloudBusy, setCloudBusy] = useState<null | 'connect' | 'bucket' | 'upload' | 'list' | 'download'>(null);
  const [cloudBackups, setCloudBackups] = useState<CloudBackupObject[] | null>(null);
  const [cloudListError, setCloudListError] = useState<string | null>(null);
  const [cloudRestoreOpen, setCloudRestoreOpen] = useState(false);
  const [cloudRestoreName, setCloudRestoreName] = useState<string | null>(null);

  // Connection state is a fact owned by Rust; the page only learns whether it is on.
  React.useEffect(() => {
    let alive = true;
    void isCloudConnected().then((connected) => {
      if (alive) setCloudConnected(connected);
    });
    return () => {
      alive = false;
    };
  }, []);

  // The service polls Google in the background, so the card re-asks until the
  // connection lands (or the operator hides the code).
  React.useEffect(() => {
    if (!connectPrompt) return;
    const timer = setInterval(() => {
      void isCloudConnected().then((connected) => {
        if (connected) {
          setCloudConnected(true);
          setConnectPrompt(null);
        }
      });
    }, 5000);
    return () => clearInterval(timer);
  }, [connectPrompt]);

  // Database status — the facts a backup decision depends on: where the data
  // lives, which schema it is on, and whether the last snapshot save reached
  // disk. Computed once per mount; export() is deliberately NOT called here
  // (it re-serializes the whole database).
  const dbStatus = useMemo(() => {
    try {
      return {
        schemaVersion: Number(getDatabase().scalar('SELECT MAX(version) FROM schema_migrations') ?? 0),
        path: getDesktopDatabasePath(),
        saveError: getLastSaveError(),
      };
    } catch {
      return null;
    }
  }, []);

  // Storage metrics (shared with the System Reset tab diagnostics in the
  // original monolith — kept local here; reset tab computes its own counts)
  const storageMetrics = useMemo(() => {
    const notesCount = Object.values(caseNotes).reduce((acc: number, curr: any) => acc + (Array.isArray(curr) ? curr.length : 0), 0);
    const attachmentsCount = Object.values(caseAttachments).reduce((acc: number, curr: any) => acc + (Array.isArray(curr) ? curr.length : 0), 0);
    return {
      casesCount: cases.length,
      labsCount: labs.length,
      invoicesCount: invoices.length,
      vouchersCount: savedVouchers.length,
      catalogCount: caseTypes.length,
      notesCount,
      attachmentsCount,
    };
  }, [cases, labs, invoices, savedVouchers, caseTypes, caseNotes, caseAttachments]);

  // ---- Phase 8: portable .dentalbackup export ----
  const handleExportDentalBackup = async () => {
    setBusy('backup');
    try {
      const pkg = await createBackup();
      // Routed through saveFile: the previous Blob-URL click was silently
      // ignored by the Tauri shell, so "Export backup" appeared to succeed and
      // left no file anywhere. That is the worst possible failure for a data
      // safety feature, so the outcome is checked and reported.
      const saved = await saveFile(
        `dentalsolutions_${APP_VERSION}_${getTodayStr()}.dentalbackup`,
        serializeBackup(pkg),
        {
          extension: '.dentalbackup',
          mimeType: 'application/json',
          dialogTitle: 'Save backup file',
        },
      );
      if (saved.status === 'cancelled') {
        setBackupMessage({ type: 'error', text: 'Backup export cancelled — nothing was written.' }, 6000);
        return;
      }
      if (saved.status !== 'saved') {
        setBackupMessage({
          type: 'error',
          text: `Backup could not be written: ${saved.status === 'error' ? saved.message : saved.status}`,
        }, 6000);
        return;
      }
      const tables = Object.entries(pkg.manifest.table_counts).filter(([, n]) => n > 0);
      setBackupMessage({
        type: 'success',
        text: `Backup verified (checksum OK) — ${tables.length} tables, ${(pkg.manifest.db_size_bytes / 1024).toFixed(1)} KB. Saved to ${saved.path}`,
      }, 6000);
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: `Backup failed: ${err?.message || 'unknown error'}` }, 6000);
    } finally {
      setBusy(null);
      /* The `finally` used to arm `setTimeout(() => setBackupMessage(null), 6000)`.
         That is now redundant: every `setBackupMessage(...)` call above re-arms
         the timer owned by `useTransientMessage` in SettingsView, which also
         clears it on unmount — so nothing is left to cancel here, and a failed
         export still shows its own error rather than being overwritten. The 6s
         dwell it wanted is passed at the set sites below. */
    }
  };

  // ---- Phase 8: restore pipeline (validate → confirm → safety snapshot → swap engine) ----
  const handleSelectRestoreFile = async (file: File) => {
    setBusy('restore');
    try {
      const text = await file.text();
      const pkg = parseBackupFile(text);
      const verdict = await validateBackup(pkg);
      const usernames = verdict.manifest?.auth_index?.entries.map((e) => e.username) ?? [];
      setPendingRestore({
        pkg,
        errors: verdict.errors,
        warnings: verdict.warnings,
        created_at: verdict.manifest?.created_at,
        app_version: verdict.manifest?.app_version,
        schema_version: verdict.manifest?.schema_version,
        table_counts: verdict.manifest?.table_counts,
        hasAuthIndex: verdict.hasAuthIndex,
        usernames,
      });
      setRestoreUsername(usernames[0] ?? '');
      setRestorePassword('');
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: `Could not read backup: ${err?.message || 'invalid file'}` });
    } finally {
      setBusy(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  // ---- Cloud backup handlers ----
  const cloudErrorText = (err: unknown): string =>
    err instanceof Error && err.message
      ? err.message
      : typeof err === 'string' && err
        ? err
        : 'unknown error';

  const saveCloudField = (patch: Partial<CloudBackupConfig>) => {
    try {
      setCloudConfig(saveCloudBackupConfig(patch));
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Could not save the cloud settings: ${cloudErrorText(err)}` });
    }
  };

  const handleConnectGoogle = async () => {
    setCloudBusy('connect');
    try {
      const prompt = await connectGoogle(clientSecret.trim() || undefined);
      // Transient: Rust seals the secret with the refresh token; this page forgets it.
      setClientSecret('');
      setConnectPrompt(prompt);
      if (!prompt.userCode) {
        setBackupMessage({ type: 'error', text: 'Google did not return a device code. Check the OAuth client id.' });
      }
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Could not connect Google: ${cloudErrorText(err)}` });
    } finally {
      setCloudBusy(null);
    }
  };

  const handleDisconnectGoogle = async () => {
    setCloudBusy('connect');
    try {
      await disconnectGoogle();
      setCloudConnected(false);
      setConnectPrompt(null);
      setBackupMessage({ type: 'success', text: 'Google Cloud Storage disconnected on this machine.' });
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Could not disconnect Google: ${cloudErrorText(err)}` });
    } finally {
      setCloudBusy(null);
    }
  };

  const handleToggleAutoUpload = () => {
    saveCloudField({ autoUpload: !cloudConfig.autoUpload });
  };

  const handleCreateBucket = async () => {
    setCloudBusy('bucket');
    try {
      const result = await createBucketIfMissing();
      setBackupMessage({ type: result.ok ? 'success' : 'error', text: result.detail });
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Could not prepare the bucket: ${cloudErrorText(err)}` });
    } finally {
      setCloudBusy(null);
    }
  };

  const handleUploadNow = async () => {
    setCloudBusy('upload');
    try {
      const result = await uploadBackupNow('manual');
      setBackupMessage({ type: result.ok ? 'success' : 'error', text: result.detail });
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Upload failed: ${cloudErrorText(err)}` });
    } finally {
      setCloudBusy(null);
    }
  };

  const handleToggleCloudRestore = async () => {
    if (cloudRestoreOpen) {
      setCloudRestoreOpen(false);
      return;
    }
    setCloudRestoreOpen(true);
    setCloudBackups(null);
    setCloudListError(null);
    setCloudBusy('list');
    try {
      setCloudBackups(await listCloudBackups());
    } catch (err) {
      setCloudListError(`Could not list the cloud backups: ${cloudErrorText(err)}`);
    } finally {
      setCloudBusy(null);
    }
  };

  const handleRestoreCloudBackup = async (object: CloudBackupObject) => {
    setCloudBusy('download');
    setCloudRestoreName(object.name);
    try {
      const text = await downloadCloudBackup(object.name);
      // The same entry point as a picked file: validation, password prompt,
      // safety copy and undo all stay exactly as they are.
      await handleSelectRestoreFile(new File([text], object.name, { type: 'application/json' }));
      setCloudRestoreOpen(false);
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Could not download the cloud backup: ${cloudErrorText(err)}` });
    } finally {
      setCloudBusy(null);
      setCloudRestoreName(null);
    }
  };

  /** A failed restore must say what to do next, not just that it failed. */
  const restoreFailureText = (reason?: string): string => {
    switch (reason) {
      case 'wrong-password':
        return 'Restore not applied: that password does not open this backup. Your current data is untouched.';
      case 'unknown-user':
        return 'Restore not applied: this backup has no key for that user. Your current data is untouched.';
      case 'missing-credentials':
        return 'Restore not applied: choose a user and enter their password for this encrypted backup.';
      default:
        return 'Restore not applied: the backup could not be opened. Your current data is untouched.';
    }
  };

  const handleConfirmRestore = async () => {
    if (!canManageSystem(user, 'backup:restore')) {
      setBackupMessage({ type: 'error', text: deniedTooltip });
      return;
    }
    if (!pendingRestore || pendingRestore.errors.length > 0) return;
    if (pendingRestore.hasAuthIndex && (!restoreUsername || !restorePassword)) {
      setBackupMessage({ type: 'error', text: 'Enter the password of one of the users this backup knows.' });
      return;
    }
    setBusy('restore');
    try {
      // ENFORCED, not just promised: the outgoing database is copied somewhere
      // durable BEFORE anything is replaced. A restore that cannot be undone
      // must not run. IndexedDB holds this copy because a second full base64
      // database does not fit in localStorage's quota alongside the live one.
      const currentBytes = getDatabase().export();
      await saveSafetySnapshot(currentBytes, {
        takenAt: new Date().toISOString(),
        schemaVersion: Number(getDatabase().scalar('SELECT MAX(version) FROM schema_migrations') ?? 0),
      }).catch((snapErr: any) => {
        throw new Error(
          `the pre-restore safety copy could not be written (${snapErr?.message || 'storage error'})`,
        );
      });

      // For an encrypted backup the service unwraps the backup's key first
      // and re-seals the outgoing copy under it, so Undo survives the swap.
      const outcome = await applyRestoredBytes(
        pendingRestore.pkg,
        (bytes) => initEngineFromBytes(bytes),
        pendingRestore.hasAuthIndex
          ? { username: restoreUsername, password: restorePassword }
          : undefined,
      );
      if (!outcome.ok) {
        setBackupMessage({ type: 'error', text: restoreFailureText(outcome.reason) });
        return;
      }
      setPendingRestore(null);
      setRestorePassword('');
      setUndoMeta(await readSafetySnapshotMeta());
      setBackupMessage({
        type: 'success',
        text:
          `Restored ${outcome.rowsRestored.toLocaleString()} rows from the backup (schema v${outcome.schemaVersion})` +
          `${outcome.crossVersion ? ', upgraded from an older app version' : ''}. Reloading…`,
      });
      setTimeout(() => window.location.reload(), 1200);
    } catch (err: any) {
      setBackupMessage({
        type: 'error',
        text: `Restore not applied: ${err?.message || 'unknown error'}`,
      });
    } finally {
      setBusy(null);
    }
  };

  // Undo — puts the pre-restore copy back. Same enforced-write discipline as
  // the restore itself: a copy is taken first, so undo is itself reversible.
  const handleUndoRestore = async () => {
    setUndoBusy(true);
    try {
      const snap = await loadSafetySnapshot();
      if (!snap) {
        setBackupMessage({ type: 'error', text: 'No pre-restore copy is available to recover.' });
        return;
      }
      try {
        await saveSafetySnapshot(getDatabase().export(), {
          takenAt: new Date().toISOString(),
          schemaVersion: Number(getDatabase().scalar('SELECT MAX(version) FROM schema_migrations') ?? 0),
        });
      } catch {
        /* best effort — the restore below still has its own copy available */
      }
      await applyRestoredBytes(
        {
          manifest: {
            magic: 'DENTALBACKUP',
            format_version: 1,
            app_version: APP_VERSION,
            schema_version: snap.meta.schemaVersion,
            created_at: snap.meta.takenAt,
            table_counts: snap.meta.tableCounts ?? {},
            db_checksum: '',
            db_size_bytes: snap.data.length,
          },
          database_b64: bytesToBase64(snap.data),
        },
        (bytes) => initEngineFromBytes(bytes),
      );
      setUndoMeta(null);
      await clearSafetySnapshot();
      setBackupMessage({ type: 'success', text: 'Previous data recovered. Reloading…' });
      setTimeout(() => window.location.reload(), 1200);
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: `Could not recover the previous data: ${err?.message || 'unknown error'}` });
    } finally {
      setUndoBusy(false);
    }
  };

  // SQLite .SQL Dump Export — dumps every table from the live database, so the
  // script carries the same row data as a .dentalbackup. `data` is only used
  // for the header's laboratory name; the rows are read from SQLite.
  const handleExportSqliteDump = () => {
    try {
      // getBackupData() nests the collections under `tables`; the branding
      // name is a default empty string until the clinic sets one.
      const data = getBackupData();
      const filename = exportSqliteFile({ labName: data?.tables?.brandingSettings?.appName });
      setBackupMessage({
        type: 'success',
        text: `Successfully exported SQLite database script: ${filename}`
      });
    } catch (err) {
      setBackupMessage({
        type: 'error',
        text: `Failed to generate SQLite SQL dump: ${err instanceof Error ? err.message : 'unknown error'}`
      });
    }
  };

  // ---- .SQL dump importer ----------------------------------------------------
  // A `.sql` dump is what you get when someone opens the database with the
  // sqlite3 CLI, so clinics receive them by email and USB with no `.dentalbackup`
  // in sight. Reading the file is itself untrusted input, hence the validate →
  // confirm → safety copy → swap sequence below, mirroring handleConfirmRestore.
  const handleSelectSqlFile = async (file: File) => {
    setSqlBusy(true);
    setSqlFileName(file.name);
    try {
      // Analysis replays the whole script into a THROWAWAY database, so a
      // malformed or hostile file never reaches the live engine.
      setPendingSql(await analyzeSqlDumpFile(file));
    } catch (err: any) {
      setBackupMessage({ type: 'error', text: `Could not read SQL dump: ${err?.message || 'invalid file'}` });
    } finally {
      setSqlBusy(false);
      if (sqlInputRef.current) sqlInputRef.current.value = '';
    }
  };

  const handleConfirmSqlImport = async () => {
    if (!pendingSql?.ok) return;
    setSqlBusy(true);
    try {
      const outcome = await importSqlDump(pendingSql);
      setPendingSql(null);
      setSqlFileName(null);
      setUndoMeta(await readSafetySnapshotMeta());
      setBackupMessage({
        type: 'success',
        text:
          `Imported ${outcome.rowsImported.toLocaleString()} rows from the SQL dump (schema v${outcome.schemaVersion}` +
          `${outcome.upgraded ? ', upgraded to the current schema' : ''}). Reloading…`,
      });
      setTimeout(() => window.location.reload(), 1200);
    } catch (err: any) {
      setBackupMessage({
        type: 'error',
        text: `Import not applied: ${err?.message || 'unknown error'}`,
      });
    } finally {
      setSqlBusy(false);
    }
  };

  // Row counts only \u2014 the longest tables are the ones worth eyeballing.
  const sqlTableSummary = pendingSql
    ? Object.entries(pendingSql.tableCounts)
        .filter(([, n]) => n > 0)
        .slice(0, 12)
        .map(([t, n]) => `${t}: ${n}`)
        .join(' \u00b7 ')
    : '';

  return (      <div className="ms-panel p-6">
      {/* Same header + section rhythm as Application Defaults. */}
      <header className="set-tab-head">
        <span className="set-tab-icon">
          <Database className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h2 className="set-tab-title">Database &amp; Backup</h2>
          <p className="set-tab-sub">
            Export a portable copy of the local database, restore one, and check that saves are landing.
          </p>
        </div>
      </header>

      <div className="set-stack space-y-4">
      {/* DIAGNOSTICS — collapsed by default so the primary actions (export,
          import, restore) stay in view. Three separate cards stacked here made
          the page look like a dashboard of warnings; a single toggle keeps the
          diagnostics one click away without crowding the actions. */}
      <details className="group set-inset-flush">
        <summary className="flex items-center justify-between gap-3 px-4 py-3 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <div className="flex items-center gap-2.5">
            <Database className="w-4 h-4 text-indigo-600 shrink-0" />
            <span className="text-xs font-bold text-slate-800 uppercase tracking-wider">Diagnostics</span>
            <span className="text-[11px] text-slate-500">
              {dbStatus?.saveError ? 'Last save failed' : 'Database status, save health, integrity check'}
            </span>
          </div>
          <ChevronDown className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-180" />
        </summary>
        <div className="px-4 pb-4 pt-1 space-y-3">
          {/* DATABASE STATUS — location, schema version, last-save verdict. */}
          {dbStatus && (
            <div className={`p-4 rounded-2xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
              dbStatus.saveError
                ? 'bg-rose-50 border-rose-300 text-rose-900'
                : 'bg-slate-50 border-slate-200 text-slate-700'
            }`}>
              <div className="flex items-center gap-2 min-w-0">
                <Database className="w-4 h-4 text-indigo-600 shrink-0" />
                <div className="min-w-0">
                  <span className="font-bold block">Database status{dbStatus.saveError ? ' — LAST SAVE FAILED' : ''}</span>
                  <span className="text-[11px] font-mono break-all">
                    {dbStatus.path ?? 'Browser local storage (no file on this device)'} · schema v{dbStatus.schemaVersion}
                  </span>
                </div>
              </div>
              {dbStatus.saveError ? (
                <span className="font-semibold">{dbStatus.saveError} — data is live in memory only; export a backup now.</span>
              ) : (
                <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-full whitespace-nowrap">
                  Last save OK
                </span>
              )}
            </div>
          )}

          {/* SAVE & SYNC HEALTH — the persisted failure journal. */}
          <PersistenceHealthPanel />

          {/* BOOT INTEGRITY SELF-CHECK */}
          <IntegrityPanel />
        </div>
      </details>

      <TransientBanner message={backupMessage} className="p-4 rounded-2xl text-xs font-semibold shadow-xs" />

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Export */}
        <div className="set-inset space-y-4 flex flex-col justify-between">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-indigo-600 font-bold text-xs uppercase tracking-wider">
                <Database className="w-4 h-4" /> SQLite & Offline Database Export
              </div>
              <span className="text-[10px] font-bold bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-md border border-indigo-100">
                Offline Engine
              </span>
            </div>

            <h3 className="font-bold text-slate-900 text-base">Export Portable Backup</h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              Downloads a single <code>.dentalbackup</code> file holding the complete SQLite database with a SHA-256
              integrity manifest. Copy it to any machine — another clinic PC, a laptop, a USB stick — and restore it
              from this app's Database &amp; Backup tab there. Backups taken by an older app version are upgraded
              automatically on restore.
            </p>

            <div className="p-3 bg-white border border-slate-200 rounded-xl space-y-1 text-[11px] text-slate-600">
              <div className="flex justify-between font-semibold">
                <span>Dental Cases & Notes:</span>
                <strong className="text-slate-900">{storageMetrics.casesCount} cases ({storageMetrics.notesCount} notes)</strong>
              </div>
              <div className="flex justify-between font-semibold">
                <span>Billing & Vouchers:</span>
                <strong className="text-slate-900">{storageMetrics.invoicesCount} invoices, {storageMetrics.vouchersCount} vouchers</strong>
              </div>
              <div className="flex justify-between font-semibold">
                <span>Partner Labs & Catalog:</span>
                <strong className="text-slate-900">{storageMetrics.labsCount} labs, {storageMetrics.catalogCount} items</strong>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2">
            <button
              onClick={handleExportDentalBackup}
              disabled={busy === 'backup'}
              className="w-full py-2.5 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-bold rounded-xl text-xs transition-all flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
            >
              {/* No `text-emerald-200` here. The dark remap paints the 200
                  step as a dark SURFACE tint (emerald-200 -> #14532d), so a
                  "pale" icon collapsed to 1.70:1 on this fill. Inheriting the
                  button's text-white is also what every sibling button here
                  already does (UsersTab, TestingTab, PreferencesTab). */}
              <Download className="w-4 h-4" />
              <span>{busy === 'backup' ? 'Verifying…' : 'Export .dentalbackup'}</span>
            </button>
            <button
              onClick={handleExportSqliteDump}
              className="w-full py-2.5 ds-glass-pill font-bold text-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer"
            >
              {/* Same reason as the .dentalbackup button above; blue-200
                  remaps to #1c3f66, which was 1.58:1 on this blue fill. */}
              <Download className="w-4 h-4" />
              <span>Export SQLite (.SQL)</span>
            </button>
          </div>
        </div>

        {/* Import / Restore */}
        <div className="set-inset space-y-4 flex flex-col justify-between">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-ink-success font-bold text-xs uppercase tracking-wider">
                <Upload className="w-4 h-4" /> Restore Database State
              </div>
              <span className="text-[10px] font-bold bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-md border border-emerald-100">
                Offline Sync
              </span>
            </div>

            <h3 className="font-bold text-slate-900 text-base">Restore From Backup</h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              Import a <code>.dentalbackup</code> package from this or any other machine. The file is validated
              (header, schema version, SHA-256 checksum) before anything is touched, a full copy of the current data is
              kept for recovery, and only then is the database swapped and written to disk. The app reloads into the
              restored data.
            </p>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".dentalbackup,.json"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleSelectRestoreFile(f);
            }}
            className="hidden"
          />

          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={busy === 'restore'}
            className="w-full py-3 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-bold rounded-xl text-xs transition-all flex items-center justify-center gap-2 shadow-md cursor-pointer"
          >
            <Upload className="w-4 h-4" />
            <span>{busy === 'restore' ? 'Processing…' : 'Select & Validate Backup File'}</span>
          </button>

          {/* RESTORE FROM CLOUD - the same pipeline as a picked file, fed by a
              downloaded object. Nothing here validates or applies anything by
              itself: the text is wrapped in a File and handed to
              handleSelectRestoreFile above. */}
          <div className="pt-3 mt-1 border-t border-slate-200 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-bold text-slate-900 text-sm">Restore From Cloud</h3>
              <button
                onClick={handleToggleCloudRestore}
                disabled={cloudBusy === 'list'}
                className="px-3 py-1.5 ds-glass-pill font-bold text-[11px] disabled:opacity-50 cursor-pointer"
              >
                {cloudRestoreOpen ? 'Hide cloud backups' : 'Restore from cloud'}
              </button>
            </div>

            {cloudRestoreOpen && (
              <div className="space-y-2">
                {cloudBusy === 'list' && <p className="text-[11px] text-slate-500">Loading cloud backups…</p>}
                {cloudListError && (
                  <p className="text-[11px] font-semibold text-rose-700 flex items-start gap-1">
                    <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {cloudListError}
                  </p>
                )}
                {cloudBackups?.length === 0 && (
                  <p className="text-[11px] text-slate-500">No cloud backups are in this bucket yet.</p>
                )}
                {cloudBackups?.map((object) => (
                  <div
                    key={object.name}
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-white border border-slate-200 rounded-xl"
                  >
                    <div className="min-w-0">
                      <span className="block text-[11px] font-bold text-slate-800">{cloudDeviceOf(object.name)}</span>
                      <span className="block text-[10px] text-slate-500 font-mono truncate" title={object.name}>
                        {cloudBackupWhen(object.updated)} · {cloudBackupSize(object.size)}
                      </span>
                    </div>
                    <button
                      onClick={() => handleRestoreCloudBackup(object)}
                      disabled={cloudBusy === 'download'}
                      className="px-3 py-1.5 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-bold rounded-lg text-[11px] cursor-pointer"
                    >
                      {cloudBusy === 'download' && cloudRestoreName === object.name
                        ? 'Downloading…'
                        : 'Restore this backup'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {pendingRestore && (
            <div className={`p-3 rounded-xl border text-[11px] space-y-2 ${
              pendingRestore.errors.length > 0
                ? 'bg-rose-50 border-rose-300 text-rose-900'
                : 'bg-emerald-50 border-emerald-300 text-emerald-900'
            }`}>
              <p className="font-bold">
                {pendingRestore.errors.length > 0
                  ? 'Validation failed — restore blocked.'
                  : 'Backup valid — ready to restore.'}
              </p>
              {pendingRestore.created_at && (
                <p>Created: {new Date(pendingRestore.created_at).toLocaleString()} · App v{pendingRestore.app_version} · Schema v{pendingRestore.schema_version}</p>
              )}
              {pendingRestore.table_counts && (
                <p className="font-mono">
                  {Object.entries(pendingRestore.table_counts).filter(([, n]) => (n ?? 0) > 0).map(([t, n]) => `${t}: ${n}`).join(' · ') || 'Empty database'}
                </p>
              )}
              {pendingRestore.warnings.map((w, i) => <p key={i} className="text-amber-700 font-semibold flex items-start gap-1"><AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {w}</p>)}
              {pendingRestore.errors.map((er, i) => <p key={i} className="font-semibold text-rose-700 flex items-start gap-1"><XCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {er}</p>)}
              {pendingRestore.errors.length === 0 && (
                <>
                  {/* An encrypted backup is opened with one of its own wrapped
                      keys, so the operator must say WHO they are and prove it.
                      A legacy plaintext package shows neither field. */}
                  {pendingRestore.hasAuthIndex && (
                    <div className="space-y-2 pt-2 border-t border-emerald-200">
                      <p className="font-bold">
                        This backup is encrypted. It can be opened by:{' '}
                        {(pendingRestore.usernames ?? []).join(', ') || 'no listed user'}
                      </p>
                      <label className="block text-[10px] font-bold uppercase tracking-wide text-emerald-800">
                        User
                      </label>
                      <select
                        value={restoreUsername}
                        onChange={(e) => setRestoreUsername(e.target.value)}
                        className="w-full rounded-lg border border-emerald-300 bg-white px-2 py-1.5 text-[11px] font-semibold text-slate-800"
                      >
                        {(pendingRestore.usernames ?? []).map((u) => (
                          <option key={u} value={u}>{u}</option>
                        ))}
                      </select>
                      <label className="block text-[10px] font-bold uppercase tracking-wide text-emerald-800">
                        Password
                      </label>
                      <input
                        type="password"
                        value={restorePassword}
                        onChange={(e) => setRestorePassword(e.target.value)}
                        placeholder="Password for the selected user"
                        autoComplete="off"
                        className="w-full rounded-lg border border-emerald-300 bg-white px-2 py-1.5 text-[11px] font-semibold text-slate-800"
                      />
                      <p className="text-[10px] text-emerald-800">
                        Forgot it? The backup cannot be opened without one of these passwords.
                      </p>
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      onClick={() => {
                        setPendingRestore(null);
                        setRestorePassword('');
                      }}
                      className="px-3 py-1.5 bg-white/70 hover:bg-white text-slate-700 font-bold rounded-lg cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handleConfirmRestore}
                      disabled={
                        busy === 'restore' ||
                        (pendingRestore.hasAuthIndex && (!restoreUsername || !restorePassword))
                      }
                      className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-bold rounded-lg shadow cursor-pointer"
                    >
                      {busy === 'restore' ? 'Restoring…' : 'Restore & Reload (replaces all data)'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* SQL DUMP IMPORTER — the sibling of the .dentalbackup restore above,
              for clinics handed a raw `sqlite3 .dump` script. */}
          <div className="pt-3 mt-1 border-t border-slate-200 space-y-3">
            <h3 className="font-bold text-slate-900 text-sm">Restore From a SQL Dump (.sql)</h3>
            <p className="text-[11px] text-slate-600 leading-relaxed">
              For a plain <code>.sql</code> dump — the file you get from{' '}
              <code>sqlite3 clinic.sqlite .dump</code> or from this app's SQLite export button. The file is replayed
              into a throwaway database first and you get a full report of what it contains before anything is
              replaced. Statements that would reach outside the sandbox (<code>ATTACH</code>, <code>VACUUM INTO</code>,{' '}
              <code>load_extension</code>) are refused rather than run. A copy of your current data is kept for
              recovery before the swap.
            </p>

            <input
              ref={sqlInputRef}
              type="file"
              accept=".sql,.sqlite,.txt"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleSelectSqlFile(f);
              }}
              className="hidden"
            />

            <button
              onClick={() => sqlInputRef.current?.click()}
              disabled={sqlBusy}
              className="w-full py-2.5 ds-glass-pill disabled:opacity-50 font-bold text-xs transition-all flex items-center justify-center gap-2 cursor-pointer"
            >
              <FileCode className="w-4 h-4" />
              <span>{sqlBusy ? 'Analysing…' : 'Select & Validate a .sql Dump'}</span>
            </button>

            {pendingSql && (
              <div className={`p-3 rounded-xl border text-[11px] space-y-2 ${
                pendingSql.ok ? 'bg-blue-50 border-blue-300 text-blue-950' : 'bg-rose-50 border-rose-300 text-rose-900'
              }`}>
                <p className="font-bold">
                  {sqlFileName ? `${sqlFileName} — ` : ''}
                  {pendingSql.ok ? 'Valid dump, ready to import.' : 'Validation failed — import blocked.'}
                </p>
                <p className="font-mono">
                  {pendingSql.schemaVersion > 0 && `schema v${pendingSql.schemaVersion} · `}
                  {Object.keys(pendingSql.tableCounts).length} tables ·{' '}
                  {pendingSql.totalRows.toLocaleString()} rows
                </p>
                {sqlTableSummary && (
                  <p className="font-mono break-words">{sqlTableSummary}</p>
                )}
                {/* Counts and schema facts only — a dump carries users.password_hash,
                    so no cell value is ever rendered here. */}
                {pendingSql.warnings.map((w, i) => (
                  <p key={i} className="text-amber-700 font-semibold flex items-start gap-1">
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {w}
                  </p>
                ))}
                {pendingSql.errors.map((er, i) => (
                  <p key={i} className="font-semibold text-rose-700 flex items-start gap-1">
                    <XCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {er}
                  </p>
                ))}
                {pendingSql.rejected.length > 0 && (
                  <details className="text-rose-800">
                    <summary className="cursor-pointer font-semibold">
                      {pendingSql.rejected.length} refused statement{pendingSql.rejected.length === 1 ? '' : 's'}
                    </summary>
                    <ul className="mt-1 space-y-1 font-mono text-[10px]">
                      {pendingSql.rejected.slice(0, 20).map((r, i) => (
                        <li key={i}>
                          #{r.index} {r.reason}
                          <span className="block text-slate-500 truncate">{r.snippet}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {pendingSql.ok && (
                  <>
                    <p className="font-bold text-rose-700">
                      This replaces every case, invoice, lab and user currently in the app.
                    </p>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        onClick={() => {
                          setPendingSql(null);
                          setSqlFileName(null);
                        }}
                        className="px-3 py-1.5 bg-white/70 hover:bg-white text-slate-700 font-bold rounded-lg cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleConfirmSqlImport}
                        disabled={sqlBusy}
                        className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-bold rounded-lg shadow cursor-pointer"
                      >
                        {sqlBusy ? 'Importing…' : 'Import & Reload (replaces all data)'}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Undo — the copy taken immediately before the last restore. */}
      {undoMeta && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl text-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2 min-w-0">
            <RotateCcw className="w-4 h-4 text-ink-warning mt-0.5 shrink-0" />
            <div>
              <span className="font-bold text-amber-900">A pre-restore copy is available</span>
              <span className="block text-amber-800">
                {(undoMeta.bytes / 1024).toFixed(0)} KB taken {new Date(undoMeta.takenAt).toLocaleString()}.
                Use it to roll back if the restored data is not what you expected.
              </span>
            </div>
          </div>
          <button
            onClick={handleUndoRestore}
            disabled={undoBusy}
            className="px-3 py-1.5 bg-amber-700 hover:bg-amber-800 disabled:opacity-50 text-white font-bold rounded-lg shadow cursor-pointer"
          >
            {undoBusy ? 'Recovering…' : 'Recover previous data'}
          </button>
        </div>
      )}

      {/* CLOUD BACKUP - the sealed package leaves for the operator's own bucket.
          Credentials never reach this page: Rust seals them, and the card only
          shows whether a connection exists. */}
      <div className="set-inset space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-indigo-600 font-bold text-xs uppercase tracking-wider">
            <Cloud className="w-4 h-4" /> Cloud backup (Google Cloud Storage)
          </div>
          <span
            className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
              cloudConnected
                ? 'bg-emerald-50 text-emerald-700 border-emerald-100'
                : 'bg-slate-100 text-slate-600 border-slate-200'
            }`}
          >
            {cloudConnected ? 'Connected' : 'Not connected'}
          </span>
        </div>

        <p className="text-xs text-slate-600 leading-relaxed">
          Uploads the same sealed <code>.dentalbackup</code> to your own private bucket, so another laptop signed
          into the same Google account can restore it. Only the encrypted package is uploaded; the Google tokens
          stay in the desktop backend.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block">
            <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500 mb-1">Bucket name</span>
            <input
              value={cloudConfig.bucket}
              onChange={(e) => setCloudConfig((c) => ({ ...c, bucket: e.target.value }))}
              onBlur={() => saveCloudField({ bucket: cloudConfig.bucket })}
              placeholder="my-clinic-backups"
              className="set-input"
            />
            <button
              type="button"
              onClick={() => void handleCreateBucket()}
              disabled={cloudBusy === 'bucket'}
              className="mt-1.5 text-[11px] font-bold text-indigo-600 hover:text-indigo-800 disabled:opacity-50 cursor-pointer"
            >
              {cloudBusy === 'bucket' ? 'Checking the bucket…' : 'Create the bucket if it does not exist'}
            </button>
          </label>
          <label className="block">
            <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500 mb-1">
              Google Cloud project id
            </span>
            <input
              value={cloudConfig.projectId}
              onChange={(e) => setCloudConfig((c) => ({ ...c, projectId: e.target.value }))}
              onBlur={() => saveCloudField({ projectId: cloudConfig.projectId })}
              placeholder="my-lab-project"
              className="set-input"
            />
            <span className="block mt-1 text-[10px] text-slate-500">
              Only needed to create the bucket - it is the project the bucket will belong to.
            </span>
          </label>
          {!CLOUD_CLIENT_CONFIGURED && (
            <>
              <label className="block">
                <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500 mb-1">
                  OAuth client id
                </span>
                <input
                  value={cloudConfig.clientId}
                  onChange={(e) => setCloudConfig((c) => ({ ...c, clientId: e.target.value }))}
                  onBlur={() => saveCloudField({ clientId: cloudConfig.clientId })}
                  placeholder="xxxx.apps.googleusercontent.com"
                  className="set-input"
                />
              </label>
              <label className="block">
                <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500 mb-1">
                  OAuth client secret (optional)
                </span>
                <input
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder="Only if your OAuth client requires one"
                  autoComplete="off"
                  className="set-input"
                />
                <span className="block mt-1 text-[10px] text-slate-500">
                  Never stored in settings - sealed by the desktop backend when you connect.
                </span>
              </label>
            </>
          )}
          <label className="block">
            <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500 mb-1">
              This device&apos;s label
            </span>
            <input
              value={cloudConfig.deviceLabel}
              onChange={(e) => setCloudConfig((c) => ({ ...c, deviceLabel: e.target.value }))}
              onBlur={() => saveCloudField({ deviceLabel: cloudConfig.deviceLabel })}
              placeholder="workshop-pc"
              className="set-input"
            />
            <span className="block mt-1 text-[10px] text-slate-500">Used in the object path for this machine.</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {cloudConnected ? (
            <button
              onClick={handleDisconnectGoogle}
              disabled={cloudBusy === 'connect'}
              className="px-3 py-2 ds-glass-pill font-bold text-xs disabled:opacity-50 cursor-pointer"
            >
              {cloudBusy === 'connect' ? 'Disconnecting…' : 'Disconnect Google'}
            </button>
          ) : !connectPrompt ? (
            <button
              onClick={handleConnectGoogle}
              disabled={cloudBusy === 'connect'}
              className="px-3 py-2 ds-glass-pill font-bold text-xs disabled:opacity-50 cursor-pointer"
            >
              {cloudBusy === 'connect' ? 'Connecting…' : 'Connect Google'}
            </button>
          ) : null}

          {connectPrompt && (
            <div className="w-full p-3 bg-white border border-slate-200 rounded-xl text-[11px] text-slate-700 space-y-1">
              <p className="font-semibold">
                Enter <span className="font-mono font-bold text-slate-900">{connectPrompt.userCode}</span> at{' '}
                <a
                  href={connectPrompt.verificationUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-indigo-600 font-bold underline"
                >
                  google.com/device
                </a>
              </p>
              <p className="text-slate-500">This card updates by itself once the Google account approves the code.</p>
              <button
                onClick={() => setConnectPrompt(null)}
                className="font-bold text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Hide
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-200">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              role="switch"
              aria-checked={cloudConfig.autoUpload}
              onClick={handleToggleAutoUpload}
              className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors cursor-pointer ${
                cloudConfig.autoUpload ? 'bg-fill-success' : 'bg-slate-300'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                  cloudConfig.autoUpload ? 'translate-x-[18px]' : 'translate-x-[3px]'
                }`}
              />
            </button>
            <span className="text-xs font-semibold text-slate-700">Upload when closing</span>
          </div>
          <button
            onClick={handleUploadNow}
            disabled={cloudBusy === 'upload'}
            className="px-3 py-2 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-bold rounded-xl text-xs transition-all flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
          >
            <Upload className="w-4 h-4" />
            <span>{cloudBusy === 'upload' ? 'Uploading…' : 'Upload now'}</span>
          </button>
        </div>
      </div>

        {backupRuns.length > 0 && (
          <div className="max-h-40 overflow-y-auto rounded-xl border border-slate-100">
            {/* DELIBERATELY NOT ON DataTable.

                This is a header-less run log, not a labelled grid — it has no
                <thead> at all. DataTable always renders a `ds-th` header row,
                so adopting it would either bolt on an empty grey bar above the
                log or require inventing four column labels the view never had.
                Both are visible changes to a diagnostics panel, so it stays
                hand-rolled. See common/ui/DataTable for what the primitive owns. */}
            <table className="w-full text-[11px]">
              <tbody>
                {backupRuns.slice(0, 8).map((r, i) => (
                  <tr key={i} className="border-b border-slate-50 last:border-0">
                    <td className="px-3 py-1.5 text-slate-500 font-mono whitespace-nowrap">{new Date(r.at).toLocaleString()}</td>
                    <td className="px-2 py-1.5">
                      <span className={`px-1.5 py-0.5 rounded font-bold ${r.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                        {r.ok ? 'OK' : 'FAILED'}
                      </span>
                    </td>
                    <td className="px-2 py-1.5 text-slate-600">{r.reason}</td>
                    <td className="px-3 py-1.5 text-slate-500 truncate max-w-[220px]" title={r.detail || ''}>{r.detail || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      </div>
  );
};

/** Boot integrity verdict panel — reads the AppContext-computed report. */
function IntegrityPanel() {
  const { integrityReport } = useApp();

  if (!integrityReport) {
    return (
      <div className="p-3.5 rounded-2xl border border-slate-200 bg-slate-50 text-xs text-slate-500 flex items-center gap-2">
        <Settings className="w-4 h-4 animate-spin" />
        <span>Running boot integrity self-check…</span>
      </div>
    );
  }

  return (
    <div className={`p-4 rounded-2xl border text-xs space-y-2 ${
      integrityReport.ok
        ? 'bg-emerald-50/70 border-emerald-200'
        : 'bg-rose-50 border-rose-300'
    }`}>
      <div className="flex items-center justify-between flex-wrap gap-2">
        <span className={`font-bold flex items-center gap-2 ${
          integrityReport.ok ? 'text-emerald-800' : 'text-rose-800'
        }`}>
          {integrityReport.ok ? <CheckCircle2 className="w-4 h-4 text-ink-success" /> : <AlertCircle className="w-4 h-4 text-ink-danger" />}
          Database integrity self-check — {integrityReport.ok ? 'ALL CHECKS PASSED' : 'ISSUES FOUND'}
        </span>
        <span className="text-[10px] font-mono text-slate-500">
          {new Date(integrityReport.ranAt).toLocaleString()}
        </span>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
        {integrityReport.findings.map((f) => (
          <div key={f.check} className="flex items-start gap-2 p-2 bg-white/70 rounded-lg border border-slate-100">
            {f.ok ? <Check className="w-3.5 h-3.5 text-ink-success mt-0.5 shrink-0" /> : <AlertTriangle className="w-3.5 h-3.5 text-ink-danger mt-0.5 shrink-0" />}
            <div className="min-w-0">
              <span className="font-bold text-slate-800 block">{f.check}</span>
              <span className="text-slate-600 break-words">{f.detail}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

