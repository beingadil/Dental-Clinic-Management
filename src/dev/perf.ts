/**
 * Dev-only performance spans.
 *
 * Every body is guarded by `import.meta.env.DEV`, so Vite replaces the
 * condition with `false` in production and the functions become no-ops.
 * Hot paths call `startSpan` / `endSpan`; the snapshot is exposed by
 * `installPerfProbe` (dynamically imported only in dev).
 */

export interface PerfSpan {
  name: string;
  start: number;
  end: number;
  durationMs: number;
}

const spans: PerfSpan[] = [];
const starts = new Map<string, number>();
let seq = 0;

/** Returns a token to pass to `endSpan`, or '' in production. */
export function startSpan(name: string): string {
  if (!import.meta.env.DEV) return '';
  const token = `${name}:${++seq}`;
  starts.set(token, performance.now());
  return token;
}

/** Records the span and returns its duration in ms (0 in production). */
export function endSpan(token: string, name: string): number {
  if (!import.meta.env.DEV || !token) return 0;
  const start = starts.get(token);
  starts.delete(token);
  if (start === undefined) return 0;
  const end = performance.now();
  const durationMs = end - start;
  spans.push({ name, start, end, durationMs });
  if (spans.length > 500) spans.shift();
  return durationMs;
}

export function getPerfSpans(): PerfSpan[] {
  return spans.slice();
}

export function clearPerfSpans(): void {
  spans.length = 0;
  starts.clear();
}
