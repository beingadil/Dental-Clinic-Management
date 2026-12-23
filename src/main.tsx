import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './components/print/printStyles.css';
import { initializeDatabase, initEngineFromBytes } from './db';
import { flushNow, isDesktop, persistEngineNow, registerCloseTask, wasLastSnapshotEncrypted } from './db/persistence';
import { isAtRestEnabled } from './db/atRestPolicy';
import { applyStoredTheme } from './theme/theme';
import { LockedSignIn, type LockedUnlockResult } from './components/auth/LockedSignIn';
import { lockAtRest, unlockAtRest } from './db/atRestSession';
import { setPendingSignIn } from './services/pendingSignIn';
import {
  applyRestoredBytes,
  parseBackupFile,
  validateBackup,
  type BackupPackage,
  type RestoreCredentials,
} from './services/backupService';
import { invoke } from '@tauri-apps/api/core';

// Re-apply from the mirror at module scope, before createRoot paints. The
// inline script in index.html already did this for the first frame; running it
// again keeps a single code path authoritative once the bundle is live, and
// covers the case where the document was restored from bfcache.
applyStoredTheme();

// sql.js WASM is vendored into public/vendor/ and served as a static asset.
// (The bundler `?url` import rewrote inconsistently between dev/preview, which
// produced 404 → HTML fallback → 'expected magic word 00 61 73 6d' crashes.)
//
// The path is built from `import.meta.env.BASE_URL` rather than hardcoded to
// '/': a root-absolute URL 404s the moment the app is hosted under a
// subpath (GitHub Pages serves a project site at /<repo>/), and the failure
// mode is the same misleading "expected magic word" WASM error. BASE_URL is
// '/' for the default build and the desktop shell, so nothing changes there.
const WASM_URL = `${import.meta.env.BASE_URL}vendor/sql-wasm.wasm`;

/**
 * The application shell is its own chunk, fetched while the database opens.
 *
 * Boot paints a splash before any data can be read, but a static `import App`
 * meant the browser had to parse and evaluate the whole shell - every view
 * module's shared services, the shell components, the context - before that
 * splash could paint. `import()` starts the fetch immediately, React only
 * evaluates the shell when <App /> actually renders (after the database is
 * ready), and the splash paints from the small entry chunk in the meantime.
 * The prefetched promise is reused, so the ready transition never waits for a
 * second round trip.
 */
const appShell = import('./App');
const App = lazy(() => appShell);

// Global uncaught error & promise rejection safety guards
if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (event) => snapshotSafe(event));
  window.addEventListener('error', (event) => snapshotSafe(event));
}

function snapshotSafe(event: any): void {
  try {
    void flushNow();
  } catch { /* best effort */ }
  // Preserve original AI Studio-era behavior: log, don't crash the SPA shell.
  console.warn('Global error captured:', event?.message || event?.reason);
  if (event?.preventDefault) event.preventDefault?.();
}

// Desktop close path: after the final database flush, upload the sealed
// backup when the operator enabled cloud auto-upload. Runs bounded and
// failure-tolerant inside the close handler - it can never block closing.
// The module is imported here rather than at boot: nothing else on the shell
// path needs it, so it stays out of the first-paint chunk.
registerCloseTask(async () => {
  const { loadCloudBackupConfig, uploadBackupNow } = await import('./services/cloudBackup');
  if (loadCloudBackupConfig().autoUpload) {
    await uploadBackupNow('close');
  }
});

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Restore refusals get the same readable sentences Settings uses. */
function restoreFailureText(reason?: 'missing-credentials' | 'unknown-user' | 'wrong-password'): string {
  switch (reason) {
    case 'missing-credentials':
      return 'Enter the password of one of the users this backup knows.';
    case 'unknown-user':
      return 'That username is not listed in this backup.';
    case 'wrong-password':
      return 'Wrong password for that backup user.';
    default:
      return 'The backup could not be restored.';
  }
}

/**
 * Recovery screen for a database that failed to initialize.
 *
 * Retry alone is a dead end when retry keeps failing, so the operator also
 * gets the two escape hatches that exist: restore a `.dentalbackup` through
 * the same validate → apply pipeline Settings uses, and open the data folder
 * to move a bad file aside by hand.
 *
 * `onReload` is injectable so tests can observe the reload without navigating.
 */
export const BootFailureScreen: React.FC<{ error: string | null; onReload?: () => void }> = ({
  error,
  onReload,
}) => {
  const reload = onReload ?? (() => window.location.reload());
  const [pending, setPending] = useState<{ pkg: BackupPackage; usernames: string[] } | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recoveryFile, setRecoveryFile] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  /**
   * Recovery startup: only on a failed boot in the desktop app, look for a
   * `.dentalbackup` in the app data folder. When it is an encrypted backup,
   * show the username/password prompt directly so the operator can decrypt it
   * and bring the database back without hunting for the file. A healthy boot
   * never renders this screen, so the panel only appears on affected laptops.
   */
  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    void (async () => {
      try {
        const found = await invoke<{ name: string; path: string; text: string } | null>('recovery_backup_find');
        if (!alive || !found?.text) return;
        const pkg = parseBackupFile(found.text);
        const verdict = await validateBackup(pkg);
        if (!alive || !verdict.ok || !verdict.manifest) return;
        const usernames = verdict.manifest.auth_index?.entries.map((e) => e.username) ?? [];
        if (!verdict.hasAuthIndex) return; // plain backup: leave the manual restore buttons
        setRecoveryFile(found.name);
        setPending({ pkg, usernames });
        setUsername(usernames[0] ?? '');
      } catch {
        /* no readable backup found: keep the normal recovery screen */
      }
    })();
    return () => {
      alive = false;
    };
    // Run once when the failure screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const restore = async (pkg: BackupPackage, credentials?: RestoreCredentials): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      // Same service boundary as Settings → Backup: it validates the payload,
      // swaps the engine, persists the result and rolls back on failure. There
      // is no live database here, so no pre-restore safety copy is expected.
      const outcome = await applyRestoredBytes(
        pkg,
        (bytes) => initEngineFromBytes(bytes),
        credentials,
      );
      if (!outcome.ok) {
        setMessage(restoreFailureText(outcome.reason));
        return;
      }
      setMessage(
        `Restored ${outcome.rowsRestored.toLocaleString()} rows from the backup. Reloading…`,
      );
      reload();
    } catch (err) {
      setMessage(`Restore not applied: ${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleFile = async (file: File): Promise<void> => {
    setPending(null);
    setPassword('');
    setMessage(null);
    try {
      const pkg = parseBackupFile(await file.text());
      const verdict = await validateBackup(pkg);
      if (!verdict.ok) {
        setMessage(verdict.errors.join(' ') || 'That backup cannot be restored.');
        return;
      }
      const usernames = verdict.manifest?.auth_index?.entries.map((e) => e.username) ?? [];
      if (verdict.hasAuthIndex) {
        // The package is sealed: ask before swapping anything.
        setPending({ pkg, usernames });
        setUsername(usernames[0] ?? '');
        return;
      }
      await restore(pkg);
    } catch (err) {
      setMessage(`Could not read that backup: ${errorText(err)}`);
    }
  };

  /**
   * `db_load` resolves (and creates if needed) the real database path, and
   * `reveal_saved_file` shows it in the OS file manager - the same pair the
   * print surfaces use. No new native surface is opened for this.
   */
  const openDataFolder = async (): Promise<void> => {
    try {
      const info = await invoke<{ path: string }>('db_load');
      await invoke('reveal_saved_file', { path: info.path });
    } catch (err) {
      setMessage(`Could not open the data folder: ${errorText(err)}`);
    }
  };

  return (
    <div className="h-screen w-screen flex flex-col items-center justify-center bg-slate-50 gap-3 px-6 text-center">
      <div className="text-ink-danger font-semibold text-lg">Database failed to initialize</div>
      <div className="text-slate-600 text-sm max-w-md font-mono break-words">{error}</div>

      <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
        <button className="px-4 py-2 ds-glass-pill text-sm font-medium" onClick={reload}>
          Retry
        </button>
        <button
          className="px-4 py-2 ds-glass-pill text-sm font-medium"
          disabled={busy}
          onClick={() => fileInputRef.current?.click()}
        >
          Restore a backup
        </button>
        {isDesktop() && (
          <button
            className="px-4 py-2 ds-glass-pill text-sm font-medium"
            onClick={() => void openDataFolder()}
          >
            Open data folder
          </button>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept=".dentalbackup,application/json"
        aria-label="Backup file"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void handleFile(file);
        }}
      />

      {pending && (
        <div className="mt-2 w-full max-w-sm rounded-lg border border-slate-200 bg-white p-3 text-left shadow-sm">
          <div className="text-slate-700 text-sm">
            {recoveryFile
              ? `Found encrypted backup "${recoveryFile}". Enter the username and password of one of its users to decrypt and restore it.`
              : 'This backup is protected. Enter the password of one of its users.'}
          </div>
          <label className="mt-2 block text-xs text-slate-500">
            Username
            <input
              className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm text-slate-800"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
            />
          </label>
          <label className="mt-2 block text-xs text-slate-500">
            Password
            <input
              type="password"
              className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm text-slate-800"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
          </label>
          <button
            className="mt-3 px-3 py-1.5 ds-glass-pill text-sm font-medium"
            disabled={busy || !username || !password}
            onClick={() => void restore(pending.pkg, { username, password })}
          >
            Restore now
          </button>
        </div>
      )}

      {message && (
        <div role="status" className="text-slate-600 text-sm max-w-md">
          {message}
        </div>
      )}
    </div>
  );
};
// Auto-logout on shutdown: the next launch always starts at the sign-in.
// The session token is tab-scoped already, but an older build could have left
// one in localStorage, and the cached user keys would survive a restart.
registerCloseTask(async () => {
  try {
    localStorage.removeItem('dsw_session_token');
    sessionStorage.removeItem('dsw_session_token');
    localStorage.removeItem('dsw_auth_user');
    localStorage.removeItem('dsw_user');
  } catch { /* storage unavailable - nothing to clear */ }
});

/** The one startup screen: database opening, or the shell chunk evaluating. */
const BootSplash: React.FC = () => (
  <div className="h-screen w-screen flex flex-col items-center justify-center bg-slate-50 gap-4">
    <div className="w-10 h-10 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
    <div className="text-slate-600 font-medium">Initializing local database…</div>
    <div className="text-ink-muted text-sm">All data stays on this computer</div>
  </div>
);

const Boot: React.FC = () => {
  /**
   * 'locked' is the state of a sealed database with no key in memory: the file
   * is intact, so this is a sign-in screen, not a failure. It is a separate
   * status so the app never boots an empty engine over it.
   */
  const [status, setStatus] = useState<'booting' | 'locked' | 'ready' | 'failed'>('booting');
  const [error, setError] = useState<string | null>(null);

  /** Work that only makes sense once a real engine is open. */
  const afterBoot = useCallback(() => {
    /* Deferred to idle: first paint belongs to the user. The daily .bak
       rotation and the monthly expense rows are due "with the day/month",
       not with the first millisecond of boot, and both are idempotent.

       initBackupScheduler: boot hook, not a Settings side effect - the daily
       rotation used to start only when someone opened Settings → Backup.
       materializeRecurring: a rent row that only exists after someone looks
       at the Expenses screen is missing from every report until then.

       Both modules are imported at idle instead of at boot: they are needed
       seconds after startup (or on close), so evaluating them must not sit in
       the first-paint chunk. */
    const idle = (task: () => void) => {
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
      if (typeof ric === 'function') ric(task, { timeout: 4000 });
      else setTimeout(task, 1500);
    };
    idle(() => {
      void import('./services/backupScheduler')
        .then(({ initBackupScheduler }) => initBackupScheduler())
        .catch((e) => {
          // eslint-disable-next-line no-console
          console.warn('[backup] scheduler failed to start', e);
        });
      void import('./services/expenseDomain')
        .then(({ loadExpenses, materializeRecurring }) => {
          try {
            materializeRecurring(loadExpenses());
          } catch (e) {
            // A failed repeat must never block the app from starting.
            // eslint-disable-next-line no-console
            console.warn('[expenses] recurring materialisation failed', e);
          }
        })
        .catch((e) => {
          // eslint-disable-next-line no-console
          console.warn('[expenses] recurring materialisation failed', e);
        });
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    initializeDatabase({ locateFile: () => WASM_URL })
      .then((outcome) => {
        if (cancelled) return;
        if (outcome.locked) {
          setStatus('locked');
          return;
        }
        afterBoot();
        setStatus('ready');
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.error('[db] boot failed', err);
        if (cancelled) return;
        // An encrypted database must never strand the operator on the failure
        // page: if the file on disk is actually sealed, show the unlock screen
        // so a password can open it instead of a dead-end error.
        if (isDesktop()) {
          void (async () => {
            try {
              const info = await invoke<{ sealed?: boolean }>('db_load');
              if (cancelled) return;
              if (info?.sealed) {
                setStatus('locked');
                return;
              }
            } catch {
              /* fall through to the failure screen */
            }
            if (cancelled) return;
            setError(err instanceof Error ? err.message : String(err));
            setStatus('failed');
          })();
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
        setStatus('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [afterBoot]);

  /**
   * The locked screen proved the password against the auth index. Open the
   * engine with the key now in memory, then hand the same credentials to the
   * ordinary sign-in (active account check, session, routing) once the app
   * mounts - the operator types the password exactly once.
   */
  const unlock = async (username: string, password: string): Promise<LockedUnlockResult> => {
    const atRest = await unlockAtRest(username, password);
    if (atRest !== 'ok') return atRest;

    setPendingSignIn({ username, password });
    setStatus('booting');
    try {
      const outcome = await initializeDatabase({ locateFile: () => WASM_URL, reuseLockedSnapshot: true });
      if (outcome.locked) {
        // The index unwrapped a key the file does not accept: stay locked
        // rather than let autosave run with the wrong key.
        lockAtRest();
        setPendingSignIn(null);
        setStatus('locked');
        return 'wrong-password';
      }
      afterBoot();
      setStatus('ready');
      /* At-rest sealing is off, and this file was opened from its sealed
         form: rewrite it as plaintext so this password prompt is the last one.
         Deferred: exporting + saving a large DB right after decrypt/migrate
         spikes memory and can crash the WebView2 renderer (STATUS_BREAKPOINT).
         The next normal autosave/close flush also writes plaintext because
         sealing is off, so this is a best-effort eager conversion only. */
      if (!isAtRestEnabled() && wasLastSnapshotEncrypted()) {
        setTimeout(() => { void persistEngineNow(outcome.engine!).catch(() => { /* next save converts it */ }); }, 8000);
      }
      return 'ok';
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[db] unlock failed', err);
      lockAtRest();
      setPendingSignIn(null);
      setStatus('locked');
      return 'open-failed';
    }
  };

  if (status === 'booting') {
    return <BootSplash />;
  }

  if (status === 'locked') {
    return <LockedSignIn onUnlock={unlock} />;
  }

  if (status === 'failed') {
    return <BootFailureScreen error={error} />;
  }

  /* The shell is a lazy chunk: the splash is the gap while it evaluates.
     It is already being fetched since module load, so this is a paint, not a
     network wait. */
  return (
    <Suspense fallback={<BootSplash />}>
      <App />
    </Suspense>
  );
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Boot />
  </StrictMode>,
);
