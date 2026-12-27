/**
 * Typed frontend client for the native Rust SQLite WAL service
 * (`src-tauri/src/native_db.rs`). L1 foundation: no production call site
 * switches to it until L1b/L3 cutover is verified end to end; browser builds
 * and unit tests never invoke these commands.
 */
import { invoke } from '@tauri-apps/api/core';
import { isDesktop } from './persistence';

export interface NativeStatement {
  sql: string;
  params?: unknown[];
}

export interface NativeDbStats {
  path: string;
  journal_mode: string;
  page_count: number;
  freelist_count: number;
  integrity: string;
  size_bytes: number;
  vacuumed: boolean;
}

export interface NativeFileCheck {
  path: string;
  integrity: string;
  page_count: number;
  size_bytes: number;
}

export interface NativePageOptions {
  whereSql?: string;
  orderSql?: string;
  limit?: number;
  offset?: number;
}

function assertDesktop(command: string): void {
  if (!isDesktop()) {
    throw new Error(`nativeDb.${command} is desktop-only`);
  }
}

/** Open (creating if needed) a WAL-mode native SQLite file. */
export async function nativeDbOpen(path?: string): Promise<NativeDbStats> {
  assertDesktop('open');
  return invoke<NativeDbStats>('native_db_open', { path: path ?? null });
}

/** Apply a batch of parameterized DML statements atomically. */
export async function nativeDbApply(statements: NativeStatement[]): Promise<number> {
  assertDesktop('apply');
  return invoke<number>('native_db_apply', { statements });
}

/** Bounded paged read; Rust clamps limit to 500 and validates identifiers. */
export async function nativeDbQueryPage(
  table: string,
  options: NativePageOptions = {},
): Promise<Record<string, unknown>[]> {
  assertDesktop('queryPage');
  return invoke<Record<string, unknown>[]>('native_db_query_page', {
    table,
    whereSql: options.whereSql ?? null,
    orderSql: options.orderSql ?? null,
    limit: options.limit ?? 100,
    offset: options.offset ?? 0,
  });
}

export async function nativeDbStats(): Promise<NativeDbStats> {
  assertDesktop('stats');
  return invoke<NativeDbStats>('native_db_stats');
}

/** `PRAGMA optimize`, conditional VACUUM (>15% freelist), WAL checkpoint. */
export async function nativeDbMaintenance(): Promise<NativeDbStats> {
  assertDesktop('maintenance');
  return invoke<NativeDbStats>('native_db_maintenance');
}

/** Internally consistent `VACUUM INTO` copy; returns destination size. */
export async function nativeDbBackup(dest: string): Promise<number> {
  assertDesktop('backup');
  return invoke<number>('native_db_backup', { dest });
}

/** Read-only `quick_check` of a SQLite file (e.g. a desktop `.bak` copy). */
export async function nativeDbVerifyFile(path: string): Promise<NativeFileCheck> {
  assertDesktop('verifyFile');
  return invoke<NativeFileCheck>('native_db_verify_file', { path });
}

export async function nativeDbClose(): Promise<void> {
  assertDesktop('close');
  return invoke<void>('native_db_close');
}
