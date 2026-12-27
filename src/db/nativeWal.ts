/**
 * Desktop-only native WAL maintenance bridge (§2.1 gated rollout).
 *
 * Opens the canonical SQLite file through the Rust WAL service, runs a
 * checkpoint/optimize pass, and closes the connection. It is deliberately
 * short-lived: db_save_bytes atomically replaces the file, so holding a
 * second rusqlite connection open across saves would be unsafe on Windows.
 *
 * No-op when the native-WAL flag is off, when not on desktop, or on any error
 * (maintenance is an optimization, never a correctness requirement).
 */
import { isDesktop } from './persistence';
import { isNativeWalEnabled } from './nativeWalFlag';
import { nativeDbClose, nativeDbMaintenance, nativeDbOpen } from './nativeDb';

export interface NativeWalMaintenanceResult {
  ran: boolean;
  reason?: string;
  pageCount?: number;
  freelistCount?: number;
  integrity?: string;
}

export async function runNativeWalMaintenance(dbPath?: string | null): Promise<NativeWalMaintenanceResult> {
  if (!isNativeWalEnabled()) return { ran: false, reason: 'flag-off' };
  if (!isDesktop()) return { ran: false, reason: 'not-desktop' };
  const path = dbPath ?? undefined;
  try {
    await nativeDbOpen(path);
    const stats = await nativeDbMaintenance();
    return {
      ran: true,
      pageCount: stats.page_count,
      freelistCount: stats.freelist_count,
      integrity: stats.integrity,
    };
  } catch (err) {
    return { ran: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    try { await nativeDbClose(); } catch { /* best effort */ }
  }
}
