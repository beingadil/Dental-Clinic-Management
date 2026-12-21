/**
 * Two-way sync settings - ordinary, non-secret config in the settings table,
 * stored the same way as the cloud backup config.
 *
 * The Google credentials are NOT here: they stay sealed inside the desktop
 * backend. The only thing this module persists is whether the operator wants
 * the automatic cadence on this machine.
 */
import { settingsRepo } from '../db/repos';

const SETTINGS_NAMESPACE = 'sync';
const SETTINGS_KEY = 'config';

export interface SyncConfig {
  /** Whether the automatic cadence runs while Settings is open. */
  enabled: boolean;
}

function defaults(): SyncConfig {
  return { enabled: false };
}

/** Reads the stored config; a missing or unreadable row means "off". */
export function loadSyncConfig(): SyncConfig {
  const fallback = defaults();
  try {
    const raw = settingsRepo.get(SETTINGS_NAMESPACE, SETTINGS_KEY);
    if (!raw || typeof raw !== 'object') return fallback;
    const stored = raw as Record<string, unknown>;
    return { enabled: stored.enabled === true };
  } catch {
    // Settings may not be readable yet (first boot, locked database).
    return fallback;
  }
}

/** Merges a patch into the stored config and returns the saved result. */
export function saveSyncConfig(patch: Partial<SyncConfig>): SyncConfig {
  const merged = loadSyncConfig();
  if (patch.enabled !== undefined) merged.enabled = patch.enabled;
  settingsRepo.set(SETTINGS_NAMESPACE, SETTINGS_KEY, merged);
  return merged;
}
