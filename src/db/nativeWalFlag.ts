/**
 * Feature flag for the desktop native-WAL cutover path (PERF-INTEGRATION-PLAN §2.1).
 *
 * OFF by default so production behavior is unchanged. Enable only for
 * verification/rollout by setting `localStorage['dsw:native-wal'] = '1'` or
 * building with `VITE_NATIVE_WAL=1`. The flag is read lazily; invalid values
 * resolve to OFF.
 *
 * When ON (desktop only): after a successful final flush/close the app opens the
 * canonical SQLite file through the Rust WAL service for maintenance/checkpoint,
 * then closes it. This exercises the native WAL path without changing the live
 * sql.js query engine or the at-rest save format.
 */
const STORAGE_KEY = 'dsw:native-wal';
let memoryFlag: boolean | null = null;

function readEnvFlag(): boolean {
  try {
    const v = (import.meta as unknown as { env?: Record<string, unknown> }).env?.VITE_NATIVE_WAL;
    return v === '1' || v === 'true';
  } catch {
    return false;
  }
}

export function isNativeWalEnabled(): boolean {
  if (readEnvFlag()) return true;
  try {
    const stored = (globalThis as { localStorage?: Storage }).localStorage?.getItem(STORAGE_KEY);
    if (stored != null) return stored === '1';
  } catch {
    /* fall through to memory */
  }
  return memoryFlag ?? false;
}

export function setNativeWalEnabled(enabled: boolean): void {
  memoryFlag = enabled;
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return;
    if (enabled) ls.setItem(STORAGE_KEY, '1');
    else ls.removeItem(STORAGE_KEY);
  } catch {
    /* memory flag still applies this session */
  }
}

export const NATIVE_WAL_FLAG_KEY = STORAGE_KEY;
