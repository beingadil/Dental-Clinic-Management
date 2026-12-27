/**
 * Auto-update engine — one shared phase store for every update surface in the
 * app (the floating installer panel and Settings → Updates render the same
 * state, so they can never disagree).
 *
 * Flow: check manifest → download (native, checksum-verified, database backed
 * up) → **staged** → the user is asked to restart. Only then does the app close
 * and let the installer replace files.
 *
 * The split between "stage" and "apply" is deliberate: an updater that decides
 * by itself to close a clinic's running application mid-session loses the
 * user's place (and risks unflushed work) for a change they never asked for.
 * Downloading and verifying is automatic; closing the app is always a click.
 */
import { settingsRepo } from '../db/repos';
import { checkForUpdates, checkPatch, downloadUpdate, UpdateStatus, currentVersion, isTrustedReleaseUrl, GITHUB_RELEASES_PAGE, HOT_PATCH_ENABLED } from './updateService';
import { recordUpdateHistory, getUpdateHistory } from './updateHistory';
import { listen } from '@tauri-apps/api/event';
import { flushNow, getLastSaveError } from '../db/persistence';

/*
 * The three imports above were `await import(...)` inside the functions below,
 * which read as a lazy-load boundary that never existed: this module already
 * imported `updateService` statically, `persistence` arrives via
 * `../db/repos -> ../db/index`, and `@tauri-apps/api/event` is in the entry
 * chunk because `window.js` statically re-exports it. A dynamic import of a
 * module the graph already loads eagerly just buys a microtask, so it is
 * spelled as the static edge it always was. Evaluation order is unchanged —
 * all three modules already finished evaluating before these functions ran. */

export type AutoUpdatePhase =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'up_to_date' }
  | { state: 'available'; version: string; notes?: string; released_at?: string }
  | { state: 'downloading'; version: string; received: number; total: number }
  | { state: 'verifying'; version: string }
  | { state: 'backing_up'; version: string }
  /** Installer downloaded, checksum-verified and on disk; nothing has run yet. */
  | { state: 'ready_to_apply'; version: string; bytes: number; staged_path?: string; checksum?: string }
  | { state: 'applying'; version: string }
  | {
      /** A hot patch targets the running JS version — one-click apply.
       *  Rust writes the new dist/ files + reloads the webview. */
      state: 'patch_available';
      base_version: string;
      display_version: string;
      notes?: string;
      released_at?: string;
    }
  | { state: 'patch_applying'; base_version: string }
  | { state: 'patched'; display_version: string }
  /** Hot patch failed — Rust refused, or the invoke threw. */
  | { state: 'patch_failed'; base_version: string; message: string }
  /**
   * The installer could not be applied by this build (web build, or the
   * release URL is missing/off the trusted-host allowlist), so the download
   * was handed to the system browser instead. Distinct from `failed`: the
   * hand-off itself succeeded; no error occurred.
   */
  | { state: 'handed_off'; version: string; message: string }
  | { state: 'failed'; message: string };

interface TauriApi {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<any>;
}

function tauri(): TauriApi | null {
  const w = window as any;
  const api = w.__TAURI_INTERNALS__ || w.__TAURI__;
  return api && typeof api.invoke === 'function' ? api : null;
}

export function isDesktopShell(): boolean {
  return tauri() !== null;
}

/** Same magic the Rust side writes into the stage receipt; must match exactly. */
const STAGE_RECEIPT_MAGIC = 'DENTALUPDATE-RECEIPT';

type Listener = (phase: AutoUpdatePhase) => void;

let current: AutoUpdatePhase = { state: 'idle' };
const listeners = new Set<Listener>();
/* Bumped when the user discards or applies a staged update. A background check
   that started before that moment must not overwrite the new phase when it
   finally resolves (seen as "Not now" flipping back to "up to date"). */
let phaseEpoch = 0;

function setPhase(p: AutoUpdatePhase): void {
  current = p;
  for (const l of listeners) l(p);
}

/** Subscribe to auto-update progress (installer panel, Settings card). */
export function onAutoUpdatePhase(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  return () => listeners.delete(listener);
}

export function getAutoUpdatePhase(): AutoUpdatePhase {
  return current;
}

/** True while the updater is doing work that must not be interrupted. */
export function isAutoUpdateBusy(phase: AutoUpdatePhase): boolean {
  return (
    phase.state === 'checking' ||
    phase.state === 'downloading' ||
    phase.state === 'verifying' ||
    phase.state === 'backing_up' ||
    phase.state === 'applying' ||
    phase.state === 'patch_applying'
  );
}

/** Last completed check, persisted for the Settings tab. */
export function getLastUpdateCheck(): { at: string; version: string; state: string } | null {
  try {
    // settingsRepo already JSON-parses values — no second parse here.
    const row = settingsRepo.get('updates', 'last_check');
    return row ? (row as { at: string; version: string; state: string }) : null;
  } catch {
    return null;
  }
}

function setLastUpdateCheck(version: string, state: string): void {
  try {
    settingsRepo.set('updates', 'last_check', { at: new Date().toISOString(), version, state });
  } catch { /* non-fatal */ }
}

export interface UpdateDiagnostics {
  running_version: string;
  receipt_status: 'none' | 'settled' | 'pending' | 'failed' | 'obsolete';
  /** True when the staged installer file itself still exists on disk — a pending
      receipt without it can NEVER be applied and must be re-downloaded. */
  staged_installer_present?: boolean;
  receipt: {
    magic: string;
    version: string;
    checksum: string;
    bytes: number;
    staged_at: string;
    staged_path?: string;
    relaunch_target?: string;
    previous_version?: string;
  } | null;
}

/** Reads the stage receipt without touching the phase store. */
export async function readUpdateDiagnostics(): Promise<UpdateDiagnostics | null> {
  if (!isDesktopShell()) return null;
  try {
    const api = tauri()!;
    return (await api.invoke('update_diagnostics')) as UpdateDiagnostics;
  } catch {
    return null; // diagnostics are best-effort; never block boot
  }
}

/**
 * Boot-time reconciliation — consumes the Rust stage receipt.
 *
 * Because staging no longer implies applying, the receipt has three meanings:
 * - `settled`  → the install this receipt describes landed on the build now
 *                running. Record "Updated to vX" once, then it is history.
 * - `pending` + the staged file present → an update is downloaded and waiting
 *                for the user to restart. Surface it (the panel must offer
 *                "Restart & Apply Updates" without re-downloading).
 * - `pending` + the staged file gone → it was interrupted. Say so instead of
 *                asking the user to close the app for nothing.
 */
export async function reconcileInstallReceipt(): Promise<UpdateDiagnostics | null> {
  const diag = await readUpdateDiagnostics();
  if (!diag) return null;

  /* The Rust side filters receipts on this magic before the diagnostics IPC
     reaches us; the frontend keeps its own copy of the check so the documented
     contract is pinned here too — a receipt missing it is not one of ours and
     gets no phase or history side effects. */
  if (diag.receipt && diag.receipt.magic !== STAGE_RECEIPT_MAGIC) {
    // eslint-disable-next-line no-console
    console.warn('[updates] stage receipt has an unrecognised magic — ignoring it');
    return diag;
  }

  if (diag.receipt_status === 'settled' && diag.receipt) {
    // Record once per version: `installed` is only meaningful for the build
    // that actually landed, and it must never be claimed while still pending.
    const alreadyRecorded = getUpdateHistory().some(
      (h) => h.state === 'installed' && h.version === diag.receipt!.version,
    );
    if (!alreadyRecorded) {
      recordUpdateHistory({
        version: diag.receipt.version,
        state: 'installed',
        message: `Staged ${diag.receipt.staged_at} from v${diag.receipt.previous_version || '?'}`,
      });
    }
    /* The install landed — the staged installer, the receipt and any stale
       pre-update database backups are dead weight. Native-side cleanup is
       best-effort and confined to the staging dir / the DB's directory. */
    void (async () => {
      try {
        await tauri()?.invoke('update_cleanup_settled');
      } catch { /* cleanup is optional; never block boot */ }
    })();
    return diag;
  }

  if (diag.receipt_status === 'obsolete') {
    // The receipt describes an older build than the one now running. Leave it
    // alone and let the normal update check proceed; never offer a downgrade.
    setPhase({ state: 'idle' });
    return diag;
  }

  if (diag.receipt_status === 'failed' && diag.receipt) {
    setPhase({
      state: 'failed',
      message: `The v${diag.receipt.version} installer was launched but did not complete — the app is still on v${diag.running_version}. Check for updates to try again.`,
    });
    return diag;
  }

  if (diag.receipt_status === 'pending' && diag.receipt) {
    if (diag.staged_installer_present) {
      setPhase({
        state: 'ready_to_apply',
        version: diag.receipt.version,
        bytes: diag.receipt.bytes ?? 0,
        staged_path: diag.receipt.staged_path,
        checksum: diag.receipt.checksum,
      });
    } else {
      setPhase({
        state: 'failed',
        message: `The v${diag.receipt.version} update was interrupted — its installer is no longer on disk. Check for updates to download it again.`,
      });
    }
  }
  return diag;
}



/**
 * Runs check → download → verify → backup, stopping at "ready to apply".
 * Safe to call again while running — returns the in-flight promise.
 */
let inflight: Promise<AutoUpdatePhase> | null = null;

export function runAutoUpdate(): Promise<AutoUpdatePhase> {
  if (inflight) return inflight;
  // Never let a routine check clobber a staged update that is waiting for the
  // user's explicit "Restart & Apply Updates" click. The install is already
  // on disk and verified; re-checking would only reset the phase to
  // "up_to_date" and strand the installer. The same rule applies while a
  // patch is applying; while `patch_available` we re-run the check — it is
  // idempotent and lets a changed manifest refresh the offer.
  const currentPhase = getAutoUpdatePhase();
  if (
    currentPhase.state === 'ready_to_apply' ||
    currentPhase.state === 'applying' ||
    currentPhase.state === 'patch_applying'
  ) {
    return Promise.resolve(currentPhase);
  }
  const epoch = phaseEpoch;
  inflight = (async (): Promise<AutoUpdatePhase> => {
    setPhase({ state: 'checking' });

    /* Hot-patch channel (Phase C): when the manifest's base version equals
       the running JS version, offer the patch instead of the installer path.
       Nothing is applied until the user clicks Apply Patch.
       OFF in production - see HOT_PATCH_ENABLED in updateService. */
    if (HOT_PATCH_ENABLED) {
      const patch = await checkPatch();
      if (epoch !== phaseEpoch) return getAutoUpdatePhase();
      if (patch.state === 'available') {
        setLastUpdateCheck(currentVersion(), 'patch_available');
        recordUpdateHistory({
          version: patch.display_version,
          state: 'patch_available',
          message: `Hot patch v${patch.display_version} available — no reinstall needed.`,
        });
        const phase: AutoUpdatePhase = {
          state: 'patch_available',
          base_version: patch.base_version,
          display_version: patch.display_version,
          notes: patch.notes,
          released_at: patch.released_at,
        };
        setPhase(phase);
        return phase;
      }
    }

    const status: UpdateStatus = await checkForUpdates();

    // The check can finish after the user has staged, discarded or applied an
    // update. A stale result must never pull the UI back to "up to date"
    // while the installer is waiting, dismissed or the app is closing.
    if (epoch !== phaseEpoch) return getAutoUpdatePhase();
    const afterCheck = getAutoUpdatePhase();
    if (afterCheck.state === 'ready_to_apply' || afterCheck.state === 'applying') {
      return afterCheck;
    }

    if (status.state === 'error') {
      setLastUpdateCheck(currentVersion(), 'offline');
      recordUpdateHistory({ version: currentVersion(), state: 'failed', message: status.message });
      const phase: AutoUpdatePhase = { state: 'failed', message: status.message };
      setPhase(phase);
      return phase;
    }
    if (status.state !== 'available') {
      setLastUpdateCheck(currentVersion(), 'up_to_date');
      const phase: AutoUpdatePhase = { state: 'up_to_date' };
      setPhase(phase);
      return phase;
    }

    const { version, notes, released_at, download_url: downloadUrl, payload_checksum: expectedChecksum } = status;

    // Record availability immediately so the panel can show it even if the
    // download or verification later fails.
    setLastUpdateCheck(version, 'available');
    recordUpdateHistory({ version, state: 'available' });
    setPhase({ state: 'available', version, notes, released_at });

    /* #12 — the desktop shell must never strand the user on a security
       refusal. When the manifest/API yields no usable download URL — or the
       URL is off the trusted-host allowlist (a renamed asset or a new CDN
       host) — the Rust side refuses to download BY DESIGN. Falling back to
       "not a trusted release host — refusing to download" as a dead end
       leaves every client blocked, so hand the job to the browser instead:
       the direct URL when it is trusted, the releases page otherwise. */
    const trustedDownload = isTrustedReleaseUrl(downloadUrl);
    if (!isDesktopShell() || !trustedDownload) {
      const handUrl = trustedDownload && downloadUrl ? downloadUrl : GITHUB_RELEASES_PAGE;
      const res = await downloadUpdate(handUrl);
      if (!res.ok) {
        const phase: AutoUpdatePhase = {
          state: 'failed',
          message: res.error || 'Could not open the installer download in your browser — open the Releases page manually.',
        };
        recordUpdateHistory({ version, state: 'failed', message: phase.message });
        setPhase(phase);
        return phase;
      }
      const phase: AutoUpdatePhase = {
        state: 'handed_off',
        version,
        message: !isDesktopShell()
          ? 'This build cannot install updates by itself — the installer download opened in your browser. Run it to finish the update.'
          : 'The update could not be downloaded automatically (the release link was missing or failed verification). The Releases page opened in your browser — download and run the installer to finish updating.',
      };
      recordUpdateHistory({ version, state: 'handed_off', message: phase.message });
      setPhase(phase);
      return phase;
    }

    try {
      setPhase({ state: 'downloading', version, received: 0, total: 0 });

      // Native side streams the download, verifies the checksum and backs up
      // the database. The release-asset CDN sends no CORS headers, so this
      // must run in Rust — a webview fetch of the installer throws and the
      // update silently dies (seen on v2.3.1).
      const api = tauri()!;
      const unlisten = await listen<{
        version?: string;
        received?: number;
        total?: number;
        stage?: string;
      }>('update://progress', (event) => {
        const p = event.payload;
        if (!p) return;
        if (p.stage === 'verifying') {
          setPhase({ state: 'verifying', version });
        } else if (p.stage === 'backup') {
          setPhase({ state: 'backing_up', version });
        } else if (typeof p.received === 'number' && typeof p.total === 'number') {
          setPhase({ state: 'downloading', version, received: p.received, total: p.total });
        }
      });

      let phase: AutoUpdatePhase;
      try {
        // Flush any pending SQLite writes BEFORE the app may be closed:
        // app.exit(0) on the Rust side races the 400 ms debounced flush, and an
        // exit mid-write would lose the newest clinic data. Flush is awaited,
        // not fire-and-forget.
        try {
          await flushNow();
        } catch { /* non-fatal — the pre-update backup still protects data */ }

        // Returns the stage receipt; nothing is executed and nothing exits yet.
        const receipt = await api.invoke('update_install', {
          version,
          downloadUrl: downloadUrl ?? null,
          expectedChecksum: expectedChecksum ?? null,
        });
        phase = {
          state: 'ready_to_apply',
          version,
          bytes: Number(receipt?.bytes) || 0,
          staged_path: typeof receipt?.staged_path === 'string' ? receipt.staged_path : undefined,
          checksum: typeof receipt?.checksum === 'string' ? receipt.checksum : undefined,
        };
      } finally {
        if (unlisten) unlisten();
      }

      recordUpdateHistory({
        version,
        state: 'available',
        message: 'Downloaded and verified — waiting for you to restart and apply.',
      });
      setPhase(phase);
      return phase;
    } catch (e: any) {
      const rawMessage = e?.message || String(e);
      /* Belt and braces: the pre-flight isTrustedReleaseUrl check above makes
         this unreachable in the normal case, but the Rust allowlist is the
         authority — if the two ever drift, fall back to the browser instead
         of showing the user a dead-end security refusal. */
      if (typeof rawMessage === 'string' && rawMessage.includes('not a trusted release host')) {
        const res = await downloadUpdate(GITHUB_RELEASES_PAGE);
        const phase: AutoUpdatePhase = res.ok
          ? {
              state: 'handed_off',
              version,
              message:
                'The update could not be downloaded automatically (the release link failed host verification). The Releases page opened in your browser — download and run the installer to finish updating.',
            }
          : { state: 'failed', message: res.error || rawMessage };
        recordUpdateHistory({ version, state: phase.state, message: phase.message });
        setPhase(phase);
        return phase;
      }
      const phase: AutoUpdatePhase = { state: 'failed', message: rawMessage };
      recordUpdateHistory({ version, state: 'failed', message: phase.message });
      setPhase(phase);
      return phase;
    }
  })();
  inflight.finally(() => { inflight = null; });
  return inflight;
}

/**
 * Hot-patch apply (Phase C) — the user's one-click "Apply Patch" on the
 * `patch_available` card. Rust downloads + verifies every file + writes
 * under `dist/` + reloads the webview. No database flush needed — the app
 * reloads from disk like any other page load; unflushed writes settle into
 * the sync debounce as usual (we just don't exit the process here).
 */
export async function applyPatch(): Promise<AutoUpdatePhase> {
  const phase = getAutoUpdatePhase();
  if (phase.state !== 'patch_available') return phase;
  setPhase({ state: 'patch_applying', base_version: phase.base_version });
  try {
    await tauri()!.invoke('apply_app_patch');
    const patched: AutoUpdatePhase = { state: 'patched', display_version: phase.display_version };
    setPhase(patched);
    recordUpdateHistory({
      version: phase.display_version,
      state: 'patch_applied',
      message: `Hot patch v${phase.display_version} applied — the app reloaded to the new version.`,
    });
    return patched;
  } catch (e: any) {
    const failed: AutoUpdatePhase = { state: 'patch_failed', base_version: phase.base_version, message: e?.message || String(e) };
    recordUpdateHistory({ version: phase.base_version, state: 'patch_failed', message: failed.message });
    setPhase(failed);
    return failed;
  }
}

/**
 * Restarts and applies the staged update. This is the only path that closes
 * the app — Rust re-verifies the staged checksum, spawns the silent installer
 * on our exit and relaunches on the new version.
 */
export function applyStagedUpdate(): Promise<AutoUpdatePhase> {
  return (async (): Promise<AutoUpdatePhase> => {
    const phase = current;
    if (phase.state !== 'ready_to_apply') return phase;
    const { version } = phase;
    if (!isDesktopShell()) {
      const failed: AutoUpdatePhase = {
        state: 'failed',
        message: 'This build cannot apply updates by itself — open the installer from the download page.',
      };
      setPhase(failed);
      return failed;
    }
    phaseEpoch += 1;
    setPhase({ state: 'applying', version });
    try {
      // Last flush: the installer replaces the app on the very next tick.
      // flushNow() resolves false (it never throws) when the pending writes
      // could not be saved, and closing the app on top of that would lose the
      // newest clinic data - so a failed save ABORTS the apply.
      let saved = false;
      try {
        saved = await flushNow();
      } catch {
        saved = false;
      }
      if (!saved) {
        const reason = getLastSaveError() || 'the database could not be written to storage';
        const failed: AutoUpdatePhase = {
          state: 'failed',
          message: `The latest changes could not be saved (${reason}). The update was not applied - free up disk space and try again.`,
        };
        recordUpdateHistory({ version, state: 'failed', message: failed.message });
        setPhase(failed);
        return failed;
      }
      await tauri()!.invoke('update_apply');
      // The Rust side exits the app a moment later; this state is what the UI
      // shows in the meantime so the button never looks unresponsive.
      const applying: AutoUpdatePhase = { state: 'applying', version };
      setPhase(applying);
      return applying;
    } catch (e: any) {
      const failed: AutoUpdatePhase = { state: 'failed', message: e?.message || String(e) };
      recordUpdateHistory({ version, state: 'failed', message: failed.message });
      setPhase(failed);
      return failed;
    }
  })();
}

/**
 * Throws the staged installer away ("Not now"). Declining must not leave a
 * multi-MB file on disk or a receipt that nags on every boot.
 */
export async function discardStagedUpdate(): Promise<void> {
  phaseEpoch += 1;
  if (!isDesktopShell()) {
    setPhase({ state: 'idle' });
    return;
  }
  try {
    await tauri()!.invoke('update_discard');
  } catch { /* best-effort: the temp file is disposable either way */ }
  setPhase({ state: 'idle' });
}

/** One automatic check per app session; Settings can still force a re-check. */
let sessionChecked = false;

export function ensureAutoUpdateCheck(): void {
  if (sessionChecked) return;
  sessionChecked = true;
  void reconcileInstallReceipt().finally(() => {
    // A staged installer already waits for the user's decision. Starting a
    // background check here would only race the panel's buttons (and a slow
    // check could finish after "Not now" and flip the phase back).
    const phase = getAutoUpdatePhase();
    if (
      phase.state === 'ready_to_apply' ||
      phase.state === 'applying' ||
      phase.state === 'patch_applying'
    ) {
      return;
    }
    void runAutoUpdate();
  });
}