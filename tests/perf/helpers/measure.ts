/**
 * Formatting and byte-measurement helpers shared by the perf tests.
 *
 * Nothing here asserts on wall-clock time: timings are logged so a human (or
 * the PERF-JOURNAL) can compare them, while counts and byte sizes - which are
 * deterministic - are what the guards assert on.
 */

const MB = 1024 * 1024;

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function mb(bytes: number): number {
  return bytes / MB;
}

export function formatMb(bytes: number): string {
  return `${(bytes / MB).toFixed(2)} MB`;
}

export function formatPct(part: number, whole: number): string {
  if (whole <= 0) return 'n/a';
  return `${((part / whole) * 100).toFixed(1)}%`;
}

/** One perf line, in a stable grep-able shape: `[perf] <label>: <value> <unit>`. */
export function logMetric(label: string, value: number, unit: string, detail?: string): void {
  const shown = unit === 'ms' ? value.toFixed(1) : Math.round(value).toLocaleString('en-US');
  // eslint-disable-next-line no-console
  console.info(`[perf] ${label}: ${shown} ${unit}${detail ? ` (${detail})` : ''}`);
}

/** Top statements of a counter snapshot, for the log line. */
export function topSql(bySql: Array<{ sql: string; count: number }>, n = 5): string {
  return bySql
    .slice(0, n)
    .map((s) => `${s.count}x ${s.sql.replace(/\s+/g, ' ').slice(0, 70)}`)
    .join(' | ');
}
