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

// ---------------------------------------------------------------- retention

/**
 * Tiered rotation policy (O3 item 4): keep a few copies per hour/day/week/
 * month instead of a flat count.
 *
 * A flat "newest N" sweep either keeps a week of near-identical daily copies
 * and nothing from last month, or keeps so many that the folder is unmanageable.
 * Tiers keep the newest copy of each recent hour/day/week/month, so the recent
 * past is dense (a bad migration an hour ago is recoverable) and the distant
 * past still has a monthly anchor. Pins and the newest copy are always kept on
 * top of this.
 */
export interface RetentionTiers {
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
}

/** Conservative defaults: at most 23 tier picks on top of pins. */
export const DEFAULT_RETENTION_TIERS: RetentionTiers = {
  hourly: 6,
  daily: 7,
  weekly: 4,
  monthly: 6,
};

/** A rotation entry - desktop files carry `modified`, cloud objects `updated`. */
export interface RetentionEntry {
  name: string;
  modified?: string;
  updated?: string;
}

/**
 * Epoch milliseconds for a rotation entry, or null when it cannot be dated.
 *
 * `modified` is the epoch-seconds string `backup_list` returns; cloud objects
 * carry an ISO `updated`. The file-name stamp is the last resort so a test or
 * an older listing without metadata still sorts correctly.
 */
export function backupTimestamp(entry: RetentionEntry): number | null {
  const updated = (entry.updated ?? '').trim();
  if (updated) {
    const ms = /^\d+$/.test(updated) ? Number(updated) * 1000 : Date.parse(updated);
    if (Number.isFinite(ms)) return ms;
  }
  const modified = (entry.modified ?? '').trim();
  if (modified) {
    const ms = /^\d+$/.test(modified) ? Number(modified) * 1000 : Date.parse(modified);
    if (Number.isFinite(ms)) return ms;
  }
  // `dental_solutions.sqlite.YYYYMMDD-HHMMSS.bak`
  const stamp = /(\d{8})-(\d{6})/.exec(entry.name);
  if (stamp) {
    const iso = `${stamp[1].slice(0, 4)}-${stamp[1].slice(4, 6)}-${stamp[1].slice(6, 8)}T` +
      `${stamp[2].slice(0, 2)}:${stamp[2].slice(2, 4)}:${stamp[2].slice(4, 6)}Z`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** UTC period key for one tier - deterministic across machines and tests. */
function periodKey(tier: keyof RetentionTiers, at: number): string {
  const d = new Date(at);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  if (tier === 'hourly') return `${y}-${m}-${day}-${d.getUTCHours()}`;
  if (tier === 'daily') return `${y}-${m}-${day}`;
  if (tier === 'monthly') return `${y}-${m}`;
  // ISO week: Thursday of the same week determines month/year.
  const date = new Date(Date.UTC(y, d.getUTCMonth(), day));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((date.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${week}`;
}

/**
 * Names a rotation sweep must keep.
 *
 * Always kept: pins, the newest `newestFloor` entries, and entries that cannot
 * be dated (deleting a file because its timestamp could not be read is the one
 * mistake rotation must never make). Then each tier keeps the newest entry of
 * its period, up to its limit.
 */
export function selectRetentionKeep<T extends RetentionEntry>(
  files: T[],
  tiers: RetentionTiers,
  pinned: Set<string> = new Set(),
  newestFloor = 1,
): Set<string> {
  const keep = new Set<string>(pinned);
  const dated = files
    .map((file) => ({ file, at: backupTimestamp(file) }))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

  for (const { file, at } of dated) {
    if (at === null) keep.add(file.name);
  }
  for (const { file } of dated.slice(0, Math.max(1, Math.floor(newestFloor)))) {
    keep.add(file.name);
  }

  for (const tier of ['hourly', 'daily', 'weekly', 'monthly'] as const) {
    const limit = Math.max(0, Math.floor(tiers[tier] ?? 0));
    if (!limit) continue;
    const periods = new Set<string>();
    for (const { file, at } of dated) {
      if (at === null) continue;
      const key = periodKey(tier, at);
      if (periods.has(key)) continue;
      if (periods.size >= limit) break;
      periods.add(key);
      keep.add(file.name);
    }
  }
  return keep;
}
