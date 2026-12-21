/**
 * Pins for backup files that automatic rotation must never delete.
 *
 * The pre-migration copy is written through the same `db_backup_file`
 * rotation as the scheduled backups, so a plain "keep the newest N" sweep
 * removes it within `keep` runs (default 7 = a week) - usually before anyone
 * notices that a migration corrupted something. Its file name is recorded
 * here and the rotation skips it.
 *
 * Stored in localStorage on purpose: the copy is taken at boot, before the
 * migrated engine is installed, so the settings table inside the database is
 * not reachable yet. A factory reset clears every `dsw_*` key, which releases
 * the pin and lets the old file rotate away - the reset is meant to leave no
 * trace of the previous clinic.
 */
const PIN_KEY = 'dsw_pinned_backup_files';

function storage(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function readPins(): string[] {
  try {
    const raw = storage()?.getItem(PIN_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === 'string' && name.length > 0)
      : [];
  } catch {
    return [];
  }
}

/** File names rotation must keep, whatever the retention count says. */
export function pinnedBackupFiles(): Set<string> {
  return new Set(readPins());
}

/**
 * Pins the copy taken before a migration. Only the newest one stays pinned:
 * a later migration supersedes it (the audit's "pin until the next
 * successful migration"), which also bounds the extra disk this can cost to
 * one database copy.
 */
export function pinPreMigrationBackup(name: string): void {
  const clean = (name || '').trim();
  if (!clean) return;
  try {
    storage()?.setItem(PIN_KEY, JSON.stringify([clean]));
  } catch {
    /* rotation is best effort - an unpinned copy is still a copy */
  }
}

/** Releases every pin (used by tests and by a factory reset). */
export function clearBackupPins(): void {
  try {
    storage()?.removeItem(PIN_KEY);
  } catch {
    /* nothing to clear */
  }
}
