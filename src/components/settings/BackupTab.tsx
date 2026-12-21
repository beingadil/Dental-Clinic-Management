import React, { useState, useMemo } from 'react';
import { TransientBanner } from '../common/useTransient';
import { getTodayStr } from '../../utils/dateUtils';
import { sha256Hex } from '../../db/crypto';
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
import {
  getBackupRuns,
  BackupRun,
} from '../../services/backupScheduler';
import {
  connectGoogle,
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
import {
  createGdriveSyncTransport,
  isDriveSyncAvailable,
} from '../../services/gdriveSyncTransport';
import {
  pendingSyncChanges,
  runSyncCycle,
  startAutoSync,
  type AutoSyncStatus,
} from '../../services/syncService';
import { loadSyncConfig, saveSyncConfig } from '../../services/syncSettings';
import { currentDek } from '../../db/atRestSession';
import { CLOUD_CLIENT_CONFIGURED } from '../../config/cloud';

import { PersistenceHealthPanel } from './PersistenceHealthPanel';
import { AtRestSecurityCard } from './AtRestSecurityCard';
import { SyncConflictLog } from './SyncConflictLog';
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
  Check,
  ChevronDown,
  Cloud,
  ArrowLeftRight,
  RefreshCw,
} from 'lucide-react';

/** `<device>_<stamp>.dentalbackup` -> `<device>`. */
function cloudDeviceOf(name: string): string {
  const stem = name.replace(/\.dentalbackup$/i, '');
  const at = stem.indexOf('_');
  return at > 0 ? stem.slice(0, at) : 'device';
}

/** Drive `modifiedTime` is an ISO time (a numeric epoch is accepted too). */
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
    user,
  } = useApp();

  const [backupRuns] = useState<BackupRun[]>(() => getBackupRuns());

  const fileInputRef = React.useRef<HTMLInputElement>(null);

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
    /** The file this pending object came from. Rendered from here - never
     *  from separate state - so the panel and the armed file cannot disagree. */
    fileName: string;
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
  /* The Google settings are a disclosure, closed by default: the page's job
     is backup and restore, and the connection fields are setup, not daily
     work. The state is local - nothing about it needs to survive a reload. */
  const [cloudOpen, setCloudOpen] = useState(false);
  /* Backup and Restore are the page's work, so they start open - but each is
     a disclosure, so a long page can be folded down to the one being used. */
  const [backupOpen, setBackupOpen] = useState(true);
  const [restoreOpen, setRestoreOpen] = useState(true);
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

  // ---- Two-way sync ----
  // The Drive commands only exist in the desktop shell; in a browser tab the
  // card is not rendered at all.
  const syncAvailable = isDriveSyncAvailable();
  const [syncConfig, setSyncConfig] = useState(() => loadSyncConfig());
  const [autoStatus, setAutoStatus] = useState<AutoSyncStatus | null>(null);
  const [syncNowBusy, setSyncNowBusy] = useState(false);
  const stopAutoSyncRef = React.useRef<null | (() => void)>(null);

  const stopSyncCadence = () => {
    stopAutoSyncRef.current?.();
    stopAutoSyncRef.current = null;
  };

  /** Starts the cadence; the data key is the session's, never re-derived here. */
  const startSyncCadence = () => {
    stopSyncCadence();
    const dek = currentDek();
    if (!dek) {
      setAutoStatus({ state: 'error', at: null, result: null, error: 'Sign in to sync.' });
      return;
    }
    stopAutoSyncRef.current = startAutoSync({
      run: () => runSyncCycle(getDatabase(), createGdriveSyncTransport(), dek),
      onStatus: setAutoStatus,
    });
  };

  // Resume a saved "on" when the tab opens, and always stop the timer when it
  // closes: the cadence lives exactly as long as this surface. Mount/unmount
  // only - the saved config is read once, the switch owns later changes.
  React.useEffect(() => {
    if (syncAvailable && loadSyncConfig().enabled) startSyncCadence();
    return stopSyncCadence;
  }, []);

  const handleToggleTwoWaySync = () => {
    const enabled = !syncConfig.enabled;
    try {
      setSyncConfig(saveSyncConfig({ enabled }));
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Could not save the sync setting: ${cloudErrorText(err)}` });
      return;
    }
    if (enabled) {
      startSyncCadence();
    } else {
      stopSyncCadence();
      setAutoStatus(null);
    }
  };

  const handleSyncNow = async () => {
    const dek = currentDek();
    if (!dek) {
      setAutoStatus({ state: 'error', at: null, result: null, error: 'Sign in to sync.' });
      return;
    }
    setSyncNowBusy(true);
    setAutoStatus((prev) => ({
      state: 'running',
      at: prev?.at ?? null,
      result: prev?.result ?? null,
      error: null,
    }));
    try {
      const result = await runSyncCycle(getDatabase(), createGdriveSyncTransport(), dek);
      setAutoStatus({ state: 'ok', at: new Date().toISOString(), result, error: null });
    } catch (err) {
      setAutoStatus((prev) => ({
        state: 'error',
        at: new Date().toISOString(),
        result: prev?.result ?? null,
        error: cloudErrorText(err),
      }));
    } finally {
      setSyncNowBusy(false);
    }
  };

  // Pending changes are a local count; recomputed whenever a run reports back.
  const pendingChanges = useMemo(() => {
    if (!syncAvailable) return 0;
    try {
      return pendingSyncChanges(getDatabase());
    } catch {
      return 0;
    }
  }, [syncAvailable, autoStatus, syncConfig]);

  const syncStatusLine = (() => {
    if (!syncConfig.enabled && !autoStatus) {
      return pendingChanges > 0
        ? `${pendingChanges} change(s) waiting to sync`
        : 'Off - turn it on to exchange changes with the other laptop.';
    }
    if (autoStatus?.state === 'running') return 'Syncing…';
    if (autoStatus?.state === 'error') return `Sync failed: ${autoStatus.error}`;
    if (autoStatus?.state === 'ok' && autoStatus.at) {
      return [
        `Last sync ${new Date(autoStatus.at).toLocaleTimeString()}`,
        autoStatus.result?.sent ? 'sent a package' : 'nothing to send',
        `${autoStatus.result?.applied ?? 0} applied`,
        `${pendingChanges} pending`,
      ].join(' · ');
    }
    return pendingChanges > 0 ? `${pendingChanges} change(s) waiting to sync` : 'No changes waiting.';
  })();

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
    // Disarm whatever the previous selection left behind BEFORE touching the
    // new file. If this one cannot be read, the old panel must not stay armed:
    // the operator would confirm a restore of a file they did not just pick.
    setPendingRestore(null);
    setRestorePassword('');
    setBusy('restore');
    try {
      const text = await file.text();
      const pkg = parseBackupFile(text);
      const verdict = await validateBackup(pkg);
      const usernames = verdict.manifest?.auth_index?.entries.map((e) => e.username) ?? [];
      setPendingRestore({
        pkg,
        fileName: file.name,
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
      setBackupMessage({ type: 'success', text: 'Google Drive disconnected on this machine.' });
    } catch (err) {
      setBackupMessage({ type: 'error', text: `Could not disconnect Google: ${cloudErrorText(err)}` });
    } finally {
      setCloudBusy(null);
    }
  };

  const handleToggleAutoUpload = () => {
    saveCloudField({ autoUpload: !cloudConfig.autoUpload });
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
      const text = await downloadCloudBackup(object.id);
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
      // Reload at once, with no dwell. Until the page is gone, React still
      // holds the collections from BEFORE the restore; any state change in a
      // 1.2 s window re-ran the collection sync and wrote them back over the
      // restored database. Nothing here may keep running after this line.
      window.location.reload();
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
      /* No pre-undo snapshot: writing the CURRENT state back over the stored
         pre-restore copy destroys the very thing being recovered if the undo
         then fails. The restored backup file is still on disk if needed. */
      const outcome = await applyRestoredBytes(
        {
          manifest: {
            magic: 'DENTALBACKUP',
            format_version: 1,
            app_version: APP_VERSION,
            schema_version: snap.meta.schemaVersion,
            created_at: snap.meta.takenAt,
            table_counts: snap.meta.tableCounts ?? {},
            // The manifest is validated like any backup: an empty checksum is
            // now refused, and ignoring that refusal lost the outgoing data.
            db_checksum: 'sha256:' + (await sha256Hex(snap.data)),
            db_size_bytes: snap.data.length,
          },
          database_b64: bytesToBase64(snap.data),
        },
        (bytes) => initEngineFromBytes(bytes),
        undefined,
        /* This database was running here moments ago: whatever referential
           state it has is pre-existing, and refusing to put it back would
           strand the operator on the restore they are undoing. */
        { allowForeignKeyViolations: true },
      );
      if (!outcome.ok) {
        // eslint-disable-next-line no-console
        console.error('[undo] refused', JSON.stringify(outcome));
        setBackupMessage({
          type: 'error',
          text: `Could not recover the previous data (${outcome.reason ?? 'restore refused'}). The pre-restore copy is still available.`,
        });
        return;
      }
      setUndoMeta(null);
      await clearSafetySnapshot();
      setBackupMessage({ type: 'success', text: 'Previous data recovered. Reloading…' });
      // Same no-dwell rule as the restore itself: the React mirror is stale
      // until the reload and must not get a chance to sync over the recovery.
      window.location.reload();
    } catch (err: any) {
      // eslint-disable-next-line no-console
      console.error('[undo] failed', err?.message || String(err));
      setBackupMessage({ type: 'error', text: `Could not recover the previous data: ${err?.message || 'unknown error'}` });
    } finally {
      setUndoBusy(false);
    }
  };

  return (      <div className="ms-panel p-6">
      {/* The page's motion vocabulary, kept local to this surface:
          - .backup-reveal is a height-agnostic disclosure (grid 0fr -> 1fr), so the
            Google settings can animate without measuring anything in JS;
          - .backup-sweep is the "work is happening" hairline under a section while
            an upload, backup or restore is in flight;
          - both are switched off for anyone who asked for reduced motion. */}
      <style>{`
        .backup-reveal { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 240ms cubic-bezier(.2,.7,.2,1); }
        .backup-reveal[data-open='true'] { grid-template-rows: 1fr; }
        .backup-reveal > .backup-reveal-inner { overflow: hidden; min-height: 0; }
        .backup-reveal > .backup-reveal-inner > * { opacity: 0; transform: translateY(-4px); transition: opacity 180ms ease-out 40ms, transform 180ms ease-out 40ms; }
        .backup-reveal[data-open='true'] > .backup-reveal-inner > * { opacity: 1; transform: none; }
        .backup-sweep { position: relative; height: 2px; overflow: hidden; border-radius: 2px; background: color-mix(in srgb, currentColor 12%, transparent); }
        .backup-sweep::after { content: ''; position: absolute; inset: 0; width: 40%; background: linear-gradient(90deg, transparent, currentColor, transparent); animation: backup-sweep 1.15s ease-in-out infinite; }
        @keyframes backup-sweep { from { transform: translateX(-100%); } to { transform: translateX(350%); } }
        @media (prefers-reduced-motion: reduce) {
          .backup-reveal, .backup-reveal > .backup-reveal-inner > * { transition: none; }
          .backup-sweep::after { animation: none; opacity: .5; }
        }
      `}</style>
      {/* Same header + section rhythm as Application Defaults. */}
      <header className="set-tab-head">
        <span className="set-tab-icon">
          <Database className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h2 className="set-tab-title">Database &amp; Backup</h2>
          <p className="set-tab-sub">Back up, restore and check the local database.</p>
        </div>
      </header>

      <div className="set-stack space-y-4">
      <TransientBanner message={backupMessage} className="p-4 rounded-2xl text-xs font-semibold shadow-xs" />

      <div className="space-y-6">
        {/* Export */}
        <section className="border-t border-ds-line pt-5" aria-labelledby="backup-heading">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
            <button
              type="button"
              onClick={() => setBackupOpen((open) => !open)}
              aria-expanded={backupOpen}
              aria-controls="backup-body"
              className="flex items-center gap-2 cursor-pointer"
            >
              <h3 id="backup-heading" className="text-xl font-black tracking-tight text-ds-ink">
                Backup
              </h3>
              <ChevronDown
                className={`w-4 h-4 text-ds-muted transition-transform duration-200 ${backupOpen ? 'rotate-180' : ''}`}
                aria-hidden
              />
            </button>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-ds-body">
              <span><strong className="text-ds-ink">{storageMetrics.casesCount}</strong> cases</span>
              <span aria-hidden className="text-ds-line">/</span>
              <span><strong className="text-ds-ink">{storageMetrics.invoicesCount}</strong> invoices</span>
              <span aria-hidden className="text-ds-line">/</span>
              <span><strong className="text-ds-ink">{storageMetrics.vouchersCount}</strong> vouchers</span>
              <span aria-hidden className="text-ds-line">/</span>
              <span><strong className="text-ds-ink">{storageMetrics.labsCount}</strong> clinics</span>
            </div>
          </div>
          <div id="backup-body" className="backup-reveal" data-open={backupOpen}>
          <div className="backup-reveal-inner">
          <div className="space-y-3 pt-1">
            <p
              className="text-xs text-slate-600"
              title="A single .dentalbackup file with the complete SQLite database and a SHA-256 integrity manifest. Restore it on any machine; backups from older app versions are upgraded automatically."
            >
              One file with the whole database and its checksum.
            </p>

          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              onClick={handleExportDentalBackup}
              disabled={busy === 'backup'}
              className="h-10 px-5 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-black rounded-lg text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer"
            >
              {/* No `text-emerald-200` here. The dark remap paints the 200
                  step as a dark SURFACE tint (emerald-200 -> #14532d), so a
                  "pale" icon collapsed to 1.70:1 on this fill. Inheriting the
                  button's text-white is also what every sibling button here
                  already does (UsersTab, TestingTab, PreferencesTab). */}
              <Download className="w-4 h-4" />
              <span>{busy === 'backup' ? 'Verifying…' : 'Export .dentalbackup'}</span>
            </button>
          </div>
          </div>
          </div>
        </section>

        {/* Restore */}
        <div className="space-y-4 border-t border-ds-line pt-5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setRestoreOpen((open) => !open)}
              aria-expanded={restoreOpen}
              aria-controls="restore-body"
              className="flex items-center gap-2 cursor-pointer"
            >
              <h3 id="restore-heading" className="text-xl font-black tracking-tight text-ds-ink">Restore</h3>
              <ChevronDown
                className={`w-4 h-4 text-ds-muted transition-transform duration-200 ${restoreOpen ? 'rotate-180' : ''}`}
                aria-hidden
              />
            </button>
          </div>
          <div id="restore-body" className="backup-reveal" data-open={restoreOpen}>
          <div className="backup-reveal-inner space-y-4">
            <p
              className="text-xs text-slate-600"
              title="The file is validated (header, schema version, SHA-256 checksum) before anything is touched, a full copy of the current data is kept for recovery, and only then is the database swapped. The app reloads into the restored data."
            >
              Checked first, with your current data kept for recovery.
            </p>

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

          {/* The two sources are peers, so they get the same weight. */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={busy === 'restore'}
            className="h-10 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-black rounded-lg text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer"
          >
            <Upload className="w-4 h-4" />
            <span>{busy === 'restore' ? 'Processing…' : 'Select & Validate Backup File'}</span>
          </button>

          {/* RESTORE FROM CLOUD - the same pipeline as a picked file, fed by a
              downloaded object. Nothing here validates or applies anything by
              itself: the text is wrapped in a File and handed to
              handleSelectRestoreFile above. */}
          <button
            onClick={handleToggleCloudRestore}
            disabled={cloudBusy === 'list'}
            aria-expanded={cloudRestoreOpen}
            className="h-10 ds-glass-pill font-black text-sm disabled:opacity-50 transition-colors flex items-center justify-center gap-2 cursor-pointer"
          >
            <Cloud className="w-4 h-4 text-indigo-600" />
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
              <p className="font-mono break-all">{pendingRestore.fileName}</p>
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
          </div>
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

      {/* CLOUD BACKUP - the sealed package leaves for one folder in the
          operator's own Google Drive, created on first use. Credentials never
          reach this page: Rust seals them, and the card only shows whether a
          connection exists. */}
      <div className="space-y-4 border-t border-ds-line pt-5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setCloudOpen((open) => !open)}
            aria-expanded={cloudOpen}
            aria-controls="cloud-backup-settings"
            className="flex items-center gap-2 cursor-pointer"
          >
            <Cloud className="w-4 h-4 text-indigo-600" />
            <h3 className="text-xl font-black tracking-tight text-ds-ink">Google Drive</h3>
            <ChevronDown
              className={`w-4 h-4 text-ds-muted transition-transform duration-200 ${cloudOpen ? 'rotate-180' : ''}`}
              aria-hidden
            />
          </button>
          <span
            className={`text-[10px] font-bold px-2 py-0.5 rounded-md border transition-colors ${
              cloudConnected
                ? 'bg-emerald-50 text-emerald-700 border-emerald-100'
                : 'bg-slate-100 text-slate-600 border-slate-200'
            }`}
          >
            {cloudConnected ? 'Connected' : 'Not connected'}
          </span>
        </div>

        {/* In-flight hairline: a quiet "working" signal shared by every long
            action on this page (upload, backup, restore, listing). */}
        {(cloudBusy || busy) && <div className="backup-sweep text-indigo-500" aria-hidden />}

        <div id="cloud-backup-settings" className="backup-reveal" data-open={cloudOpen}>
        <div className="backup-reveal-inner space-y-4">
        <p
          className="text-xs text-slate-600"
          title="Another laptop signed into the same Google account can restore it. Only the encrypted package is uploaded; the Google tokens stay in the desktop backend."
        >
          Uploads the sealed backup to one folder in your Drive, created automatically. Only the encrypted package leaves this machine.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
        </div>
      </div>

      {/* TWO-WAY SYNC - sealed change packages exchanged through the SAME
          Drive folder as the backups. Desktop only: the Drive commands live
          in the desktop shell. */}
      {syncAvailable && (
        <div className="space-y-3 border-t border-ds-line pt-5" aria-labelledby="two-way-sync-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ArrowLeftRight className="w-4 h-4 text-indigo-600" />
              <h3 id="two-way-sync-heading" className="text-xl font-black tracking-tight text-ds-ink">
                Two-way sync
              </h3>
            </div>
            <span
              className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                syncConfig.enabled
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-100'
                  : 'bg-slate-100 text-slate-600 border-slate-200'
              }`}
            >
              {syncConfig.enabled ? 'On' : 'Off'}
            </span>
          </div>
          <p
            className="text-xs text-slate-600"
            title="Sealed change packages are exchanged with the other laptop through the same Google Drive folder as the backups. The Google credential stays sealed in the desktop backend."
          >
            Exchanges sealed change packages with the other laptop through the same Google Drive folder as the backups.
          </p>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                role="switch"
                aria-checked={syncConfig.enabled}
                aria-label="Enable two-way sync"
                onClick={handleToggleTwoWaySync}
                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors cursor-pointer ${
                  syncConfig.enabled ? 'bg-fill-success' : 'bg-slate-300'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                    syncConfig.enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
                  }`}
                />
              </button>
              <span className="text-xs font-semibold text-slate-700">Sync automatically</span>
            </div>
            <button
              onClick={() => void handleSyncNow()}
              disabled={syncNowBusy || autoStatus?.state === 'running'}
              className="px-3 py-2 bg-fill-success hover:bg-emerald-700 disabled:opacity-50 text-white font-bold rounded-xl text-xs transition-all flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${syncNowBusy ? 'animate-spin' : ''}`} />
              <span>{syncNowBusy ? 'Syncing…' : 'Sync now'}</span>
            </button>
          </div>
          <p
            role="status"
            className={`text-[11px] ${
              autoStatus?.state === 'error' ? 'font-semibold text-rose-700' : 'text-slate-500'
            }`}
          >
            {syncStatusLine}
          </p>
        </div>
      )}

      {/* The sync archive: read-only conflict history with a per-row restore.
          Lives here because it is a database-safety surface, not a setting. */}
      <SyncConflictLog />

      </div>

      {/* Diagnostics last: it is reference material, not the task. Collapsed,
          so the page ends where the work does. */}
      <details className="group border-t border-ds-line pt-4">
        <summary className="flex items-center justify-between gap-3 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <div className="flex items-center gap-2.5">
            <Database className="w-4 h-4 text-indigo-600 shrink-0" />
            <span className="text-[11px] font-black uppercase tracking-[0.14em] text-ds-body">Diagnostics</span>
            <span className="text-[11px] font-semibold text-ds-muted">
              {dbStatus?.saveError ? 'Last save failed' : 'Database status, save health, integrity check'}
            </span>
          </div>
          <ChevronDown className="w-4 h-4 text-ds-muted transition-transform group-open:rotate-180" />
        </summary>
        <div className="pt-3 space-y-3">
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

          {/* DATABASE SECURITY - at-rest sealing toggle (off by default). */}
          <AtRestSecurityCard />

          {/* SAVE & SYNC HEALTH — the persisted failure journal. */}
          <PersistenceHealthPanel />

          {/* BOOT INTEGRITY SELF-CHECK */}
          <IntegrityPanel />

          {backupRuns.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-xl border border-slate-100">
              {/* DELIBERATELY NOT ON DataTable: a header-less run log, not a
                  labelled grid. DataTable always renders a `ds-th` header row,
                  which would mean inventing four column labels this log never
                  had. */}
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
      </details>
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

