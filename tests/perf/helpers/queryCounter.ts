/**
 * Statement counter for the sql.js engine.
 *
 * Wraps the engine's public query methods (`run`, `all`, `get`) and records
 * how many statements a section of code issues and against which SQL text.
 * This is the deterministic half of the perf harness: wall-clock numbers vary
 * with the machine, statement counts do not, so counts are what the guards
 * assert on.
 *
 * Counting rules:
 *  - `run`, `all` and `get` count once per public call;
 *  - the `all` that `get` calls internally is NOT counted again, so
 *    `statements = run + all + get` is the logical statement total;
 *  - `bySql` counts each logical call once, keyed by SQL text.
 *
 * `firstAt`/`lastAt` bracket the statements with performance.now(), which
 * gives a timing that excludes debounce delays and unrelated async work
 * interleaving between statements (a save flush cannot run mid-sync).
 */
import { SqliteEngine } from '../../../src/db/engine';

export interface QueryCountSnapshot {
  run: number;
  all: number;
  get: number;
  /** run + all + get (see the counting rules above). */
  statements: number;
  /** performance.now() of the first and last counted statement. */
  firstAt: number | null;
  lastAt: number | null;
  /** lastAt - firstAt, or 0 when nothing ran. */
  spanMs: number;
  bySql: Array<{ sql: string; count: number }>;
}

export interface QueryCounter {
  reset(): void;
  snapshot(): QueryCountSnapshot;
  stop(): QueryCountSnapshot;
}

interface MutableCounts {
  run: number;
  all: number;
  get: number;
  firstAt: number | null;
  lastAt: number | null;
  bySql: Map<string, number>;
}

function emptyCounts(): MutableCounts {
  return { run: 0, all: 0, get: 0, firstAt: null, lastAt: null, bySql: new Map() };
}

function note(counts: MutableCounts, sql: string): void {
  const now = performance.now();
  if (counts.firstAt === null) counts.firstAt = now;
  counts.lastAt = now;
  counts.bySql.set(sql, (counts.bySql.get(sql) ?? 0) + 1);
}

function snapshotOf(counts: MutableCounts): QueryCountSnapshot {
  const statements = counts.run + counts.all + counts.get;
  const spanMs = counts.firstAt !== null && counts.lastAt !== null ? counts.lastAt - counts.firstAt : 0;
  return {
    run: counts.run,
    all: counts.all,
    get: counts.get,
    statements,
    firstAt: counts.firstAt,
    lastAt: counts.lastAt,
    spanMs,
    bySql: [...counts.bySql.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([sql, count]) => ({ sql, count })),
  };
}

function resetCounts(counts: MutableCounts): void {
  counts.run = 0;
  counts.all = 0;
  counts.get = 0;
  counts.firstAt = null;
  counts.lastAt = null;
  counts.bySql.clear();
}

/** Counts every query issued through one engine instance. */
export function countEngineQueries(engine: SqliteEngine): QueryCounter {
  const counts = emptyCounts();
  const originalRun = engine.run.bind(engine);
  const originalAll = engine.all.bind(engine);
  const originalGet = engine.get.bind(engine);
  let insideGet = false;
  let stopped = false;

  engine.run = function countedRun(this: SqliteEngine, sql: string, params?: any) {
    if (!stopped) {
      counts.run += 1;
      note(counts, sql);
    }
    return originalRun(sql, params);
  } as typeof engine.run;

  engine.all = function countedAll<T>(this: SqliteEngine, sql: string, params?: any): T[] {
    if (!stopped && !insideGet) {
      counts.all += 1;
      note(counts, sql);
    }
    return originalAll<T>(sql, params);
  } as typeof engine.all;

  engine.get = function countedGet<T>(this: SqliteEngine, sql: string, params?: any): T | undefined {
    if (!stopped) {
      counts.get += 1;
      note(counts, sql);
    }
    insideGet = true;
    try {
      return originalGet<T>(sql, params);
    } finally {
      insideGet = false;
    }
  } as typeof engine.get;

  return {
    reset: () => resetCounts(counts),
    snapshot: () => snapshotOf(counts),
    stop: () => {
      stopped = true;
      engine.run = originalRun as typeof engine.run;
      engine.all = originalAll as typeof engine.all;
      engine.get = originalGet as typeof engine.get;
      return snapshotOf(counts);
    },
  };
}

/**
 * Counts every query issued by ANY engine while active, by wrapping the
 * class prototype.
 *
 * Needed for boot: the engine is created inside `initializeDatabase()`, so
 * there is no instance to wrap beforehand. `installAutoPersistence` later
 * shadows `run` with an own property on the instance; the tail after that
 * point is not counted, which is fine because it is the install itself.
 */
export function countPrototypeQueries(): QueryCounter {
  const proto = SqliteEngine.prototype as unknown as {
    run(sql: string, params?: any): void;
    all<T>(sql: string, params?: any): T[];
    get<T>(sql: string, params?: any): T | undefined;
  };
  const originalRun = proto.run;
  const originalAll = proto.all;
  const originalGet = proto.get;
  const counts = emptyCounts();
  let insideGet = false;
  let stopped = false;

  proto.run = function countedRun(this: SqliteEngine, sql: string, params?: any) {
    if (!stopped) {
      counts.run += 1;
      note(counts, sql);
    }
    return originalRun.call(this, sql, params);
  };
  proto.all = function countedAll<T>(this: SqliteEngine, sql: string, params?: any): T[] {
    if (!stopped && !insideGet) {
      counts.all += 1;
      note(counts, sql);
    }
    return originalAll.call(this, sql, params) as T[];
  };
  proto.get = function countedGet<T>(this: SqliteEngine, sql: string, params?: any): T | undefined {
    if (!stopped) {
      counts.get += 1;
      note(counts, sql);
    }
    insideGet = true;
    try {
      return originalGet.call(this, sql, params) as T | undefined;
    } finally {
      insideGet = false;
    }
  };

  return {
    reset: () => resetCounts(counts),
    snapshot: () => snapshotOf(counts),
    stop: () => {
      stopped = true;
      proto.run = originalRun;
      proto.all = originalAll;
      proto.get = originalGet;
      return snapshotOf(counts);
    },
  };
}
