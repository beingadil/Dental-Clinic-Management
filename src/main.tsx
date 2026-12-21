import React, { useCallback, useEffect, useState } from 'react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';
import './components/print/printStyles.css';
import { initializeDatabase } from './db';
import { flushNow, persistEngineNow, registerCloseTask, wasLastSnapshotEncrypted } from './db/persistence';
import { isAtRestEnabled } from './db/atRestPolicy';
import { initBackupScheduler } from './services/backupScheduler';
import { loadCloudBackupConfig, uploadBackupNow } from './services/cloudBackup';
import { loadExpenses, materializeRecurring } from './services/expenseDomain';
import { applyStoredTheme } from './theme/theme';
import { LockedSignIn, type LockedUnlockResult } from './components/auth/LockedSignIn';
import { lockAtRest, unlockAtRest } from './db/atRestSession';
import { setPendingSignIn } from './services/pendingSignIn';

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
registerCloseTask(async () => {
  if (loadCloudBackupConfig().autoUpload) {
    await uploadBackupNow('close');
  }
});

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
       at the Expenses screen is missing from every report until then. */
    const idle = (task: () => void) => {
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
      if (typeof ric === 'function') ric(task, { timeout: 4000 });
      else setTimeout(task, 1500);
    };
    idle(() => {
      initBackupScheduler();
      try {
        materializeRecurring(loadExpenses());
      } catch (e) {
        // A failed repeat must never block the app from starting.
        // eslint-disable-next-line no-console
        console.warn('[expenses] recurring materialisation failed', e);
      }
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
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setStatus('failed');
        }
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
      /* At-rest sealing is off, and this file was opened from its sealed
         form: rewrite it as plaintext NOW, so this password prompt is the
         last one. Without it the file would stay sealed until the next data
         change and the operator would be asked again at the next start. */
      if (!isAtRestEnabled() && wasLastSnapshotEncrypted()) {
        try { await persistEngineNow(outcome.engine!); } catch { /* next save converts it */ }
      }
      afterBoot();
      setStatus('ready');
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
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center bg-slate-50 gap-4">
        <div className="w-10 h-10 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
        <div className="text-slate-600 font-medium">Initializing local database…</div>
        <div className="text-ink-muted text-sm">All data stays on this computer</div>
      </div>
    );
  }

  if (status === 'locked') {
    return <LockedSignIn onUnlock={unlock} />;
  }

  if (status === 'failed') {
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center bg-slate-50 gap-3 px-6 text-center">
        <div className="text-ink-danger font-semibold text-lg">Database failed to initialize</div>
        <div className="text-slate-600 text-sm max-w-md font-mono break-words">{error}</div>
        <button
          className="mt-3 px-4 py-2 ds-glass-pill text-sm font-medium"
          onClick={() => window.location.reload()}
        >
          Retry
        </button>
      </div>
    );
  }

  return <App />;
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Boot />
  </StrictMode>,
);
