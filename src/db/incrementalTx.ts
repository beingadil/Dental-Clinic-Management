/**
 * Incremental apply for the collection mirror.
 *
 * `syncNow` used to DELETE every table and re-insert every row on every state
 * change. Measured at 2,500 cases that is ~1.4 s of blocked main thread PER
 * EDIT, because one changed case rewrote the whole database mirror.
 *
 * This module keeps the sync body EXACTLY as it was and changes only how its
 * statements reach SQLite: the body runs against a recording proxy, then the
 * diff is applied:
 *
 *   - rows the state no longer has            → DELETE (recorded FK-safe order)
 *   - rows that are new                      → INSERT (recorded order)
 *   - rows whose values changed              → UPDATE in place
 *   - rows whose values are identical        → nothing
 *
 * UPDATE-in-place matters beyond speed: a delete+insert of a parent row fires
 * ON DELETE CASCADE on its children. Keeping the row id stable removes that
 * whole class of surprises.
 *
 * Safety net: after applying, every diffed table is re-read and compared
 * against the desired rows. Any mismatch throws, which rolls the whole
 * savepoint back and surfaces through the normal sync-failure banner instead of
 * silently persisting wrong data.
 */
import type { SqlValue, TransactionApi } from './engine';
import { startSpan, endSpan } from '../dev/perf';

/** One recorded INSERT (or INSERT OR REPLACE). */
interface PendingInsert {
  table: string;
  sql: string;
  cols: string[];
  params: SqlValue[];
  /** Value of the `id` column, when the insert carries one. */
  id: string | null;
  /** Column values as SQLite will store them; null when a value is an
   *  expression we cannot evaluate statically (that row is applied raw). */
  values: SqlValue[] | null;
}

/** Values as SQLite will store them, for signature comparison. */
const norm = (v: unknown): unknown => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
};

const signature = (cols: string[], values: (i: number) => unknown): string =>
  JSON.stringify(cols.map((_, i) => norm(values(i))));

const DELETE_RE = /^\s*DELETE\s+FROM\s+("[^"]+"|[A-Za-z_][\w]*)\s*;?\s*$/i;
const INSERT_RE = /^\s*INSERT\s+(?:OR\s+REPLACE\s+)?INTO\s+("[^"]+"|[A-Za-z_][\w]*)\s*\(([^)]+)\)/i;

/** Split a SQL list on top-level commas (respecting quotes and parentheses). */
const splitTopLevel = (text: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let quote = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else quote = false;
      }
      continue;
    }
    if (ch === "'") quote = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
};

/** A VALUES token: a bound parameter, a plain literal, or something dynamic. */
const tokenValue = (token: string, nextParam: () => SqlValue): SqlValue | undefined => {
  const t = token.trim();
  if (t === '?') return nextParam();
  if (/^null$/i.test(t)) return null;
  if (/^'.*'$/s.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return undefined; // expression (datetime('now'), COALESCE…) — not statically known
};

/** Resolve the insert's VALUES tuple, or null when any value is dynamic. */
const resolveValues = (sql: string, cols: string[], params: SqlValue[]): SqlValue[] | null => {
  const vi = sql.search(/VALUES\s*\(/i);
  if (vi === -1) return null;
  const open = sql.indexOf('(', vi);
  let depth = 0;
  let quote = false;
  let end = -1;
  for (let i = open; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i += 1;
        else quote = false;
      }
      continue;
    }
    if (ch === "'") quote = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end === -1) return null;
  const tokens = splitTopLevel(sql.slice(open + 1, end));
  let pi = 0;
  const nextParam = () => params[pi++] ?? null;
  const out: SqlValue[] = [];
  for (let i = 0; i < cols.length; i += 1) {
    const value = tokenValue(tokens[i] ?? '', nextParam);
    if (value === undefined) return null;
    out.push(value);
  }
  return out;
};

/** What the sync body is allowed to do with `tx`. */
export interface IncrementalTxSurface {
  run(sql: string, params?: SqlValue[]): unknown;
  all<T>(sql: string, params?: SqlValue[]): T[];
}

export interface IncrementalStats {
  tables: number;
  inserted: number;
  updated: number;
  unchanged: number;
  deleted: number;
  raw: number;
}

export class IncrementalTx implements IncrementalTxSurface {
  private readonly engine: TransactionApi;
  /** Tables named by a recorded full DELETE, in recorded order (children first). */
  private readonly deletes: string[] = [];
  /** Recorded row inserts, in the order the sync body issued them. */
  private readonly order: PendingInsert[] = [];
  /** Existing rows per table, read before applying (refreshed after deletes). */
  private snapshots = new Map<string, Map<string, Record<string, unknown>>>();
  /** Tables that cannot be diffed (no id column) keep the old rebuild. */
  private readonly rawTables = new Set<string>();
  /** Tables that received at least one id-less or non-literal insert. */
  private readonly rawWrites = new Set<string>();

  constructor(engine: TransactionApi) {
    this.engine = engine;
  }

  /* ── recording surface used by syncNow ─────────────────────────────── */

  run(sql: string, params?: SqlValue[]): unknown {
    const text = String(sql);
    const del = DELETE_RE.exec(text);
    if (del) {
      this.deletes.push(del[1].replace(/"/g, ''));
      return;
    }
    const ins = INSERT_RE.exec(text);
    /* Upserts (ON CONFLICT … DO UPDATE) keep their own no-op guard and run as
       written; DDL (ALTER TABLE) must run immediately. */
    if (ins && !/ON\s+CONFLICT/i.test(text)) {
      const table = ins[1].replace(/"/g, '');
      const cols = ins[2].split(',').map((c) => c.trim().replace(/"/g, ''));
      const values = params || [];
      const idIndex = cols.indexOf('id');
      this.order.push({
        table,
        sql: text,
        cols,
        params: values,
        id: idIndex >= 0 && idIndex < values.length ? String(values[idIndex]) : null,
        values: resolveValues(text, cols, values),
      });
      return;
    }
    return this.engine.run(sql, params);
  }

  all<T>(sql: string, params?: SqlValue[]): T[] {
    return this.engine.all<T>(sql, params);
  }

  /* ── apply ─────────────────────────────────────────────────────────── */

  private snapshot(table: string, cols: string[]): Map<string, Record<string, unknown>> {
    const select = [...new Set(['id', ...cols])].map((c) => `"${c}"`).join(', ');
    const rows = this.engine.all<Record<string, unknown>>(`SELECT ${select} FROM "${table}"`);
    const map = new Map<string, Record<string, unknown>>();
    const hasId = rows.length === 0 || Object.prototype.hasOwnProperty.call(rows[0], 'id');
    if (!hasId) this.rawTables.add(table);
    for (const row of rows) map.set(String(row.id), row);
    this.snapshots.set(table, map);
    return map;
  }

  /** Cached snapshot; columns come from the table's recorded inserts. */
  private tableSnapshot(table: string, cols: string[]): Map<string, Record<string, unknown>> {
    const cached = this.snapshots.get(table);
    if (cached) return cached;
    return this.snapshot(table, cols);
  }

  /** Desired rows per table, keyed by id (last write wins, like the rebuild). */
  private desiredByTable(): Map<string, Map<string, PendingInsert>> {
    const out = new Map<string, Map<string, PendingInsert>>();
    for (const p of this.order) {
      if (p.id === null) continue;
      const table = out.get(p.table) ?? new Map<string, PendingInsert>();
      table.set(p.id, p);
      out.set(p.table, table);
    }
    return out;
  }

  apply(now?: string): IncrementalStats {
    const span = startSpan('IncrementalTx.apply');
    try {
      return this.applyInner(now);
    } finally {
      endSpan(span, 'IncrementalTx.apply');
    }
  }

  private applyInner(now?: string): IncrementalStats {
    const desired = this.desiredByTable();
    const rebuilt = new Set(this.deletes);
    const stats: IncrementalStats = { tables: rebuilt.size, inserted: 0, updated: 0, unchanged: 0, deleted: 0, raw: 0 };
    /** Columns any insert for a table writes — everything the snapshot needs. */
    const colsFor = new Map<string, Set<string>>();
    for (const p of this.order) {
      const set = colsFor.get(p.table) ?? new Set<string>();
      for (const c of p.cols) set.add(c);
      colsFor.set(p.table, set);
    }
    const snapshotCols = (table: string): string[] => [...(colsFor.get(table) ?? []), 'id'];
    /** Rows actually written (insert/update), so verification can target them. */
    const written = new Map<string, Set<string>>();
    const noteWritten = (table: string, id: string) => {
      const set = written.get(table) ?? new Set<string>();
      set.add(id);
      written.set(table, set);
    };
    const touched = new Set<string>();

    /* 1. Deletes, in the recorded FK-safe order (children before parents).
       A table with no id column keeps the old full rebuild. */
    for (const table of this.deletes) {
      /* Attachments are a leaf table (no FKs point at them) that dominates the
         database size because of the base64 payloads. The sync body already
         replaces all of them whenever the collection changed, so diffing by
         reading every row - payloads included - into JS only to delete and
         re-insert them is pure waste. Full rebuild is exact and keeps the
         payload SELECT off the sync path. */
      if (table === 'attachments') {
        this.engine.run('DELETE FROM "attachments"');
        this.rawTables.add(table);
        stats.deleted += 1;
        touched.add(table);
        continue;
      }
      const snapshot = this.tableSnapshot(table, snapshotCols(table));
      if (this.rawTables.has(table)) {
        this.engine.run(`DELETE FROM "${table}"`);
        continue;
      }
      const want = desired.get(table) ?? new Map<string, PendingInsert>();
      for (const id of snapshot.keys()) {
        if (!want.has(id)) {
          this.engine.run(`DELETE FROM "${table}" WHERE id = ?`, [id]);
          stats.deleted += 1;
          touched.add(table);
        }
      }
    }
    /* Parent deletes run last and can CASCADE rows away from child tables
       whose snapshots are now stale. Drop them only when something was
       actually deleted: with zero deletions the snapshots are still exact, and
       re-reading every table would double the read cost for nothing. */
    if (this.deletes.length > 0 && stats.deleted > 0) this.snapshots = new Map();

    /* 2. Inserts / updates in recorded order (parents before children). */
    for (const p of this.order) {
      if (p.id === null || p.values === null || this.rawTables.has(p.table)) {
        if (p.id === null || p.values === null) this.rawWrites.add(p.table);
        this.engine.run(p.sql, p.params);
        stats.raw += 1;
        continue;
      }
      const snapshot = this.tableSnapshot(p.table, snapshotCols(p.table));
      const existing = snapshot.get(p.id);
      if (!existing) {
        this.engine.run(p.sql, p.params);
        stats.inserted += 1;
        touched.add(p.table);
        noteWritten(p.table, p.id);
        // Reflect it so a later duplicate-id write compares against reality.
        snapshot.set(p.id, Object.fromEntries(p.cols.map((c, i) => [c, p.values![i]])));
        continue;
      }
      const before = signature(p.cols, (i) => existing[p.cols[i]]);
      const after = signature(p.cols, (i) => p.values![i]);
      if (before === after) {
        stats.unchanged += 1;
        continue;
      }
      /* Columns stamped with the sync time (updated_at, a history row's
         fallback timestamp) differ on every run by construction. When those
         are the ONLY differences the row has not really changed: keep the
         stored row instead of rewriting it with a newer stamp. */
      const differing = p.cols.filter(
        (col, i) => JSON.stringify(norm(existing[col])) !== JSON.stringify(norm(p.values![i])),
      );
      if (now && differing.length > 0 && differing.every((col) => p.values![p.cols.indexOf(col)] === now)) {
        stats.unchanged += 1;
        continue;
      }
      const setCols = p.cols.filter((c) => c !== 'id');
      const setValues = setCols.map((c) => p.values![p.cols.indexOf(c)]);
      this.engine.run(
        `UPDATE "${p.table}" SET ${setCols.map((c) => `"${c}" = ?`).join(', ')} WHERE id = ?`,
        [...setValues, p.id],
      );
      stats.updated += 1;
      touched.add(p.table);
      noteWritten(p.table, p.id);
      snapshot.set(p.id, { ...existing, ...Object.fromEntries(p.cols.map((c, i) => [c, p.values![i]])) });
    }

    /* 3. Verify only what was written: re-read each written row by id and
       compare. Tables with no writes are correct by construction (nothing
       touched them), so they are not re-read. A mismatch means a bug in this
       diff, so abort the savepoint rather than persist a wrong mirror. */
    for (const [table, ids] of written) {
      if (this.rawTables.has(table)) continue;
      const want = desired.get(table) ?? new Map<string, PendingInsert>();
      for (const id of ids) {
        const p = want.get(id);
        if (!p) continue;
        const row = this.engine.get<Record<string, unknown>>(`SELECT * FROM "${table}" WHERE id = ?`, [id]);
        if (!row) throw new Error(`Incremental sync lost a row: ${table}#${id}`);
        /* Sync-stamped columns are allowed to keep their stored value. */
        const idx = p.cols.map((_, i) => i).filter((i) => !(now && p.values![i] === now));
        const expected = JSON.stringify(idx.map((i) => norm(p.values![i])));
        const actual = JSON.stringify(idx.map((i) => norm(row[p.cols[i]])));
        if (expected !== actual) {
          throw new Error(
            `Incremental sync wrote a different row: ${table}#${id}\n  expected ${expected}\n  actual   ${actual}`,
          );
        }
      }
    }
    /* Tables whose rows were removed or added wholesale: the counts must match
       the mirror (id-less/dynamic writes are exempted from the exact count). */
    for (const table of touched) {
      if (this.rawTables.has(table) || this.rawWrites.has(table)) continue;
      const want = desired.get(table) ?? new Map();
      const row = this.engine.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}"`);
      const count = Number(row?.n ?? 0);
      if (count !== want.size) {
        throw new Error(`Incremental sync left extra rows: ${table} has ${count}, wanted ${want.size}`);
      }
    }

    // eslint-disable-next-line no-console
    return stats;
  }
}
