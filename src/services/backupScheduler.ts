/**
 * Scheduled automatic backups. On a configurable cadence (off / daily /
 * weekly) the app writes a verified backup without anyone clicking anything:
 *
 * - Desktop: flushes pending writes and refuses the run while persistence is
 *   failing (a copy of a stale file that reports success is worse than no
 *   copy), then copies the live SQLite file (`db_backup_file`) into the app
 *   data directory as `dental_solutions.sqlite.<stamp>.bak`, and prunes old
 *   copies beyond the retention count. Cheap, exact, no base64. The
 *   pre-migration safety copy is pinned out of that pruning.
 * - Browser: serializes a checksummed `.dentalbackup` JSON package and keeps
 *   the newest one in localStorage (the only headless-capable store there).
 *
 * State (schedule, last run, history) lives in the SQLite settings store via
 * settingsRepo, so it rides the normal backup/restore path.
 */
import { settingsRepo } from '../db/repos';
import { flushNow, getLastSaveAt, getLastSaveError } from '../db/persistence';
import { nativeDbVerifyFile } from '../db/nativeDb';
import { isDatabaseReady, getDatabase } from '../db/core';
import {
  DEFAULT_RETENTION_TIERS,
  pinnedBackupFiles,
  selectRetentionKeep,
  type RetentionTiers,
} from './backupPins';
import { createBackup, liveContentHash, serializeBackup, verifyBackupReadOnly } from './backupService';
import { loadCloudBackupConfig, resumePendingCloudUpload, uploadBackupNow } from './cloudBackup';

export type BackupFrequency = 'off' | 'daily' | 'weekly';

export interface BackupRun {
  at: string;                 // ISO timestamp
  reason: 'boot' | 'interval' | 'manual';
  kind: 'file' | 'browser';
  ok: boolean;
  detail?: string;            // file name/size or error message
}

export interface BackupScheduleState {
  frequency: BackupFrequency;
  keep: number;               // minimum newest copies the rotation always keeps
  tiers?: RetentionTiers;     // hourly/daily/weekly/monthly retention
  lastRun: string | null;     // ISO timestamp of last successful run
  lastResult: BackupRun | null;
  /**
   * Content hash of the database the last successful backup captured.
   * Unchanged since then means there is nothing new to copy - the run is still
   * recorded as healthy, but no bytes are written.
   */
  lastContentHash?: string | null;
}

export const DEFAULT_BACKUP_SCHEDULE: BackupScheduleState = {
  frequency: 'daily',
  keep: 7,
  tiers: DEFAULT_RETENTION_TIERS,
  lastRun: null,
  lastResult: null,
};

/** The effective tier policy: stored overrides on top of the defaults. */
export function retentionTiersFor(state: Pick<BackupScheduleState, 'tiers'>): RetentionTiers {
  return { ...DEFAULT_RETENTION_TIERS, ...(state.tiers ?? {}) };
}

const SCHEDULE_KEY = 'schedule';
const RUNS_KEY = 'runs';
const BROWSER_LATEST_KEY = 'dsw_autobackup_latest';
const MAX_RUNS = 20;

const INTERVAL_MS: Record<Exclude<BackupFrequency, 'off'>, number> = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

let timer: ReturnType<typeof setTimeout> | null = null;

function tauri(): { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<any> } | null {
  const api = (window as any).__TAURI_INTERNALS__;
  return api && typeof api.invoke === 'function' ? api : null;
}

export function getBackupSchedule(): BackupScheduleState {
  try {
    const row = settingsRepo.get('backups', SCHEDULE_KEY); // already JSON-parsed
    if (row && typeof row === 'object') {
      return { ...DEFAULT_BACKUP_SCHEDULE, ...row };
    }
  } catch { /* database not ready yet — defaults are safe */ }
  return { ...DEFAULT_BACKUP_SCHEDULE };
}

export function saveBackupSchedule(next: Partial<BackupScheduleState>): BackupScheduleState {
  const merged = { ...getBackupSchedule(), ...next };
  settingsRepo.set('backups', SCHEDULE_KEY, merged);
  return merged;
}

export function getBackupRuns(): BackupRun[] {
  try {
    const row = settingsRepo.get('backups', RUNS_KEY);
    return Array.isArray(row) ? (row as BackupRun[]) : [];
  } catch {
    return [];
  }
}

function recordRun(run: BackupRun): void {
  const runs = [run, ...getBackupRuns()].slice(0, MAX_RUNS);
  settingsRepo.set('backups', RUNS_KEY, runs);
}

function isDue(state: BackupScheduleState, now: number): boolean {
  if (state.frequency === 'off') return false;
  if (!state.lastRun) return true;
  return now - new Date(state.lastRun).getTime() >= INTERVAL_MS[state.frequency];
}

/**
 * Prunes desktop `.bak` files with the tiered policy (hourly/daily/weekly/
 * monthly, a newest-copy floor, and pins).
 *
 * `freshCopy` is the file just written: it is protected explicitly (the sweep
 * must never delete the copy it is pruning around) and its presence in the
 * listing is what proves the new copy exists before older ones go.
 */
async function pruneDesktopBackups(state: BackupScheduleState, freshCopy?: string): Promise<void> {
  const api = tauri();
  if (!api) return;
  try {
    const files: Array<{ name: string; modified: string }> = await api.invoke('backup_list');
    /* The pre-migration safety copy is not part of the rotation: it is the
       only copy of the database from before a migration and must survive the
       sweep however old it is (DATA-08). */
    const pinned = pinnedBackupFiles();
    if (freshCopy) pinned.add(freshCopy);
    const keep = selectRetentionKeep(files, retentionTiersFor(state), pinned, state.keep);
    for (const f of files) {
      if (keep.has(f.name)) continue;
      await api.invoke('backup_delete', { name: f.name });
    }
  } catch { /* non-fatal: rotation is best-effort */ }
}

/**
 * Read-only health check of the live database, run before any rotation.
 *
 * Verifies the source the copy was taken from plus the fresh `.bak` itself via
 * `native_db_verify_file` (read-only `quick_check` in Rust): a database or copy
 * that fails `quick_check` must not cause older, possibly good copies to be
 * deleted. Returns true when no engine is bound (there is nothing to check
 * against - never the case in a running app, where the scheduler starts after
 * boot).
 */
function liveDatabaseHealthy(): boolean {
  if (!isDatabaseReady()) return true;
  try {
    const quick = String(getDatabase().scalar('PRAGMA quick_check') ?? '');
    return quick === 'ok';
  } catch {
    return false;
  }
}

/** Read-only quick_check of the fresh `.bak` copy before rotating older ones. */
async function freshBackupHealthy(absolutePath: string): Promise<boolean> {
  try {
    const check = await nativeDbVerifyFile(absolutePath);
    return check.integrity === 'ok' && check.page_count > 0;
  } catch {
    return false;
  }
}

/**
 * Why a scheduled backup must not run right now, or null when it may.
 *
 * A desktop backup copies the file on disk, not the engine in memory: while
 * autosave is failing (disk full, permissions, hung IPC) that file can be days
 * old. Recording the run as successful would show a green "last backup: today"
 * over backups that are all equally stale, and the prune step would then delete
 * the older ones (DATA-07).
 */
async function unsavedWorkBlocker(): Promise<string | null> {
  try {
    const flushed = await flushNow();
    const saveError = getLastSaveError();
    if (!flushed) return saveError || 'pending changes could not be written to storage';
    if (saveError) return saveError;
    return null;
  } catch (err: any) {
    return String(err?.message || err);
  }
}

/**
 * Run one automatic backup pass. Returns the run record (or null when the
 * schedule is off / not due and force=false).
 */
export async function runScheduledBackup(reason: 'boot' | 'interval' | 'manual', force = false): Promise<BackupRun | null> {
  const state = getBackupSchedule();
  if (state.frequency === 'off' && !force) return null;
  if (!force && !isDue(state, Date.now())) return null;

  const api = tauri();
  let run: BackupRun;
  /** Content hash captured by this run, recorded with the run's success. */
  let capturedHash: string | null = null;
  if (api) {
    const blocker = await unsavedWorkBlocker();
    if (blocker) {
      run = {
        at: new Date().toISOString(),
        reason,
        kind: 'file',
        ok: false,
        detail: `not backed up - changes are not saved to disk: ${blocker}`,
      };
    } else {
      /*
       * Skip an identical copy (O3 item 2). The file backup has no manifest,
       * so the identity is the hash of the live database bytes. Two cheap
       * proofs come first: a successful save timestamp older than the last
       * backup means nothing was written since, and a hash equal to the last
       * backup's means the copy would be byte-for-byte the same content.
       */
      let unchanged = false;
      if (isDatabaseReady()) {
        try {
          const lastSave = getLastSaveAt();
          if (state.lastRun && lastSave && Date.parse(lastSave) <= Date.parse(state.lastRun)) {
            unchanged = true;
          } else {
            capturedHash = await liveContentHash();
            unchanged = Boolean(state.lastContentHash && state.lastContentHash === capturedHash);
          }
        } catch {
          // Hashing is an optimisation: if it fails, back up anyway.
          capturedHash = null;
          unchanged = false;
        }
      }
      if (unchanged) {
        run = {
          at: new Date().toISOString(),
          reason,
          kind: 'file',
          ok: true,
          detail: 'unchanged since the last backup - skipped',
        };
      } else {
        try {
          const path: string = await api.invoke('db_backup_file');
          const name = path.split(/[\\/]/).pop() || path;
          run = { at: new Date().toISOString(), reason, kind: 'file', ok: true, detail: name };
          /* Verify before prune (O3 item 3): a healthy source, and the fresh
             copy actually present in the listing. Only then may older copies
             be deleted - a prune around a copy that failed would destroy the
             last good backup. */
          if (liveDatabaseHealthy()) {
            const listed: Array<{ name: string }> = await api.invoke('backup_list');
            if (Array.isArray(listed) && listed.some((f) => f.name === name)) {
              if (await freshBackupHealthy(path)) {
                await pruneDesktopBackups(state, name);
              } else {
                run.detail = `${name} (rotation skipped: fresh backup failed quick_check)`;
              }
            }
          } else {
            run.detail = `${name} (rotation skipped: the database did not pass quick_check)`;
          }
        } catch (err: any) {
          run = { at: new Date().toISOString(), reason, kind: 'file', ok: false, detail: String(err?.message || err) };
        }
      }
    }
  } else {
    try {
      const pkg = await createBackup('automatic');
      const hash = pkg.manifest.content_hash ?? null;
      if (hash && state.lastContentHash === hash) {
        // Identical content: keep the existing copy, report the healthy check.
        run = { at: new Date().toISOString(), reason, kind: 'browser', ok: true, detail: 'unchanged since the last backup - skipped' };
      } else {
        /* Verify read-only BEFORE the stored copy is replaced: the package is
           the only backup in the browser, so a corrupt new one must not prune
           the previous good one. Nothing stored yet means nothing to protect,
           and verification (a full quick_check) is skipped. */
        let previousStored: string | null = null;
        try { previousStored = localStorage.getItem(BROWSER_LATEST_KEY); } catch { /* storage unavailable */ }
        const verified = previousStored ? await verifyBackupReadOnly(pkg) : { ok: true, detail: 'first copy' };
        if (!verified.ok) {
          run = { at: new Date().toISOString(), reason, kind: 'browser', ok: false, detail: `the new backup failed verification (${verified.detail}) - the previous copy was kept` };
        } else {
          const json = serializeBackup(pkg);
          try {
            localStorage.setItem(BROWSER_LATEST_KEY, json);
            run = { at: new Date().toISOString(), reason, kind: 'browser', ok: true, detail: `${(json.length / 1024).toFixed(0)} KB` };
            capturedHash = hash;
          } catch {
            run = { at: new Date().toISOString(), reason, kind: 'browser', ok: false, detail: 'browser storage full — export a .dentalbackup manually' };
          }
        }
      }
    } catch (err: any) {
      run = { at: new Date().toISOString(), reason, kind: 'browser', ok: false, detail: String(err?.message || err) };
    }
  }

  recordRun(run);
  if (run.ok) saveBackupSchedule({ lastRun: run.at, lastResult: run, ...(capturedHash ? { lastContentHash: capturedHash } : {}) });
  else saveBackupSchedule({ lastResult: run });

  // Feed the cloud after a successful DESKTOP backup, when the operator
  // enabled it. Never awaited: the local backup already succeeded, and a
  // network failure must neither fail this run nor delay the scheduler.
  if (run.ok && api) {
    try {
      if (loadCloudBackupConfig().autoUpload) {
        void uploadBackupNow('scheduled').catch(() => { /* best effort */ });
      }
    } catch { /* a config read must never fail the backup run */ }
  }
  return run;
}

/**
 * Boot hook: first pass a minute after startup (lets the DB finish loading),
 * then re-check hourly. Hourly re-checks keep the cadence honest even when
 * the app runs for days without a restart.
 */
export function initBackupScheduler(): void {
  if (timer) return; // already running
  const tick = (reason: 'boot' | 'interval') => {
    runScheduledBackup(reason).catch(() => { /* never crash the app over a backup */ });
  };
  setTimeout(() => tick('boot'), 60 * 1000);
  timer = setInterval(() => tick('interval'), 60 * 60 * 1000);
  /* A cloud upload interrupted by a close is resumed here, in the background:
     it was durably queued before its first byte left, so nothing is lost and
     the boot path never waits for the network. */
  void Promise.resolve()
    .then(() => resumePendingCloudUpload())
    .catch(() => { /* resume is best effort - the next run retries */ });
}
