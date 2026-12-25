import { getDatabase } from './index';
import { SqliteEngine, TransactionApi } from './engine';
import { maxDocumentSeq } from '../services/ledgerDomain';

/**
 * SQLite-backed document number generators. Formats preserved from the original app:
 *   DS-0001 (cases), INV-0001, PAY-0001, REC-0001 (mirrors payment number), ADV-0001,
 *   CR-0001 / DR-0001 / REF-0001 / WO-0001 (adjustments), JE-0001 (journal), TPL-0001.
 * Sequential via a dedicated counter table; safe inside caller transactions (savepoints).
 */

export const SEQ_KEYS = {
  case: 'case',
  invoice: 'invoice',
  payment: 'payment',
  advance: 'advance',
  adjustmentCreditNote: 'adjustment_cr',
  adjustmentDebit: 'adjustment_dr',
  adjustmentRefund: 'adjustment_ref',
  adjustmentWriteOff: 'adjustment_wo',
  journal: 'journal',
  template: 'template',
} as const;

const TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS doc_sequences (
    seq_key TEXT PRIMARY KEY,
    next_value INTEGER NOT NULL DEFAULT 1
  )
`;

interface SequenceSource {
  table: string;
  column: string;
  prefix: string;
  /** Narrows a shared table (adjustments) to the rows carrying this prefix. */
  where?: string;
}

/**
 * Where each document-number series really lives.
 *
 * `doc_sequences` is only a counter; the DOCUMENTS are the truth. A restore
 * can carry the documents without the counter row, and the legacy import
 * re-aligned only three keys. Deriving the floor from the table a key protects
 * is what stops the counter re-issuing a number that already exists.
 * `template` has no numbered document table, so it stays a pure counter.
 */
const SEQ_SOURCES: Record<string, SequenceSource> = {
  [SEQ_KEYS.case]: { table: 'cases', column: 'case_number', prefix: 'DS' },
  [SEQ_KEYS.invoice]: { table: 'invoices', column: 'invoice_number', prefix: 'INV' },
  [SEQ_KEYS.payment]: { table: 'payments', column: 'payment_number', prefix: 'PAY' },
  [SEQ_KEYS.advance]: { table: 'advance_payments', column: 'payment_number', prefix: 'ADV' },
  [SEQ_KEYS.adjustmentCreditNote]: { table: 'account_adjustments', column: 'adjustment_number', prefix: 'CR', where: "type = 'credit_note'" },
  [SEQ_KEYS.adjustmentDebit]: { table: 'account_adjustments', column: 'adjustment_number', prefix: 'DR', where: "type = 'debit_adjustment'" },
  [SEQ_KEYS.adjustmentRefund]: { table: 'account_adjustments', column: 'adjustment_number', prefix: 'REF', where: "type = 'refund'" },
  [SEQ_KEYS.adjustmentWriteOff]: { table: 'account_adjustments', column: 'adjustment_number', prefix: 'WO', where: "type = 'write_off'" },
  [SEQ_KEYS.journal]: { table: 'journal_entries', column: 'journal_number', prefix: 'JE' },
};

/**
 * Highest sequence number the documents of one series already carry, computed
 * in SQL instead of streaming every number column into JS. All prefixes are
 * ASCII letters, so `PREFIX- <= v < PREFIX.` is an index range scan; the CASE
 * mirrors `maxDocumentSeq` for year-prefixed (`PAY-2026-0009-2 -> 9`) and
 * legacy/sliced (`PAY-0012-1 -> 12`) forms.
 */
function maxInDocuments(tx: TransactionApi, source: SequenceSource): number {
  const { table, column, prefix, where } = source;
  const row = tx.all<{ value: number | null }>(
    `SELECT MAX(
       CASE WHEN ${column} GLOB '${prefix}-[0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9]*'
            THEN CAST(SUBSTR(${column}, ${prefix.length + 7}) AS INTEGER)
            ELSE CAST(SUBSTR(${column}, ${prefix.length + 2}) AS INTEGER)
       END
     ) AS value FROM ${table}
      WHERE ${column} >= '${prefix}-' AND ${column} < '${prefix}.'` +
      (where ? ` AND ${where}` : ''),
  )[0];
  return Number(row?.value ?? 0);
}

/** Smallest value a counter may take without colliding with a document. */
function floorFor(tx: TransactionApi, key: string): number {
  const source = SEQ_SOURCES[key];
  return source ? maxInDocuments(tx, source) + 1 : 1;
}

export function ensureSequenceTable(engine?: SqliteEngine): void {
  (engine ?? getDatabase()).run(TABLE_DDL);
}

/** Allocates the next document number for a key (e.g. key='case', prefix='DS'). */
export function nextNumber(engineOrTx: SqliteEngine | TransactionApi, key: string, prefix: string): string {
  const tx = engineOrTx as TransactionApi;
  const floor = floorFor(tx, key);
  tx.run(
    `INSERT INTO doc_sequences (seq_key, next_value) VALUES (?, ?) ON CONFLICT(seq_key) DO NOTHING`,
    [key, floor]
  );
  // A stale counter (below the documents) is raised, never lowered: an
  // already-higher counter is a deliberate reserve and must be kept.
  tx.run(`UPDATE doc_sequences SET next_value = ? WHERE seq_key = ? AND next_value < ?`, [floor, key, floor]);
  const row = tx.get<{ next_value: number }>(`SELECT next_value FROM doc_sequences WHERE seq_key = ?`, [key]);
  const value = Number(row?.next_value ?? floor);
  tx.run(`UPDATE doc_sequences SET next_value = ? WHERE seq_key = ?`, [value + 1, key]);
  return `${prefix}-${String(value).padStart(4, '0')}`;
}

/** Standalone (auto-transaction) allocation. */
export function nextNumberStandalone(key: string, prefix: string): string {
  const engine = getDatabase();
  ensureSequenceTable(engine);
  return engine.transaction((tx) => nextNumber(tx, key, prefix));
}

/**
 * Allocates a replacement number for a document whose incoming number is
 * already carried by another document of the same series.
 *
 * The replacement is the first free number ABOVE the series' documents, and
 * `doc_sequences` is raised past it so nothing else can reissue it. It
 * deliberately does not consume the counter's reserve the way `nextNumber`
 * does: the duplicate healer runs on every sync of the same React mirror, and
 * consuming the reserve would hand the same row a new number on every autosave
 * (PAY-0002, then PAY-0003, …) - the document would keep changing identity.
 * Above the documents the assignment is stable.
 */
export function nextFreeNumber(
  tx: TransactionApi,
  key: string,
  prefix: string,
  taken: Set<string>,
): string {
  const source = SEQ_SOURCES[key];
  /* The healer runs inside the incremental transaction, where rows written
     earlier in this same sync are still buffered and invisible to a query.
     Numbers already assigned in this pass live in `taken`, so the floor is the
     max of the stored documents and `taken` - never a number below a live one. */
  const takenMax = [...taken].reduce((max, n) => Math.max(max, maxDocumentSeq([n], prefix)), 0);
  let value = Math.max(source ? maxInDocuments(tx, source) : 0, takenMax) + 1;
  const format = (n: number): string => `${prefix}-${String(n).padStart(4, '0')}`;
  while (taken.has(format(value))) value += 1;
  ensureCounterAtLeast(tx, key, value + 1);
  return format(value);
}

/**
 * The number a document row already carries, if any. Used by the duplicate
 * healer to keep its earlier assignment: re-running the same mirror must not
 * hand the same row a new identity on every autosave.
 */
export function storedDocumentNumber(tx: TransactionApi, key: string, rowId: string): string | null {
  const source = SEQ_SOURCES[key];
  if (!source) return null;
  const rows = tx.all<Record<string, unknown>>(
    `SELECT ${source.column} AS value FROM ${source.table} WHERE id = ?`,
    [rowId]
  );
  const value = rows[0]?.value;
  return typeof value === 'string' && value ? value : null;
}

/** Peeks without consuming (used for UI preview). Applies the same document
 *  floor as nextNumber, so the preview can never disagree with the allocation. */
export function peekNumber(key: string, prefix: string): string {
  const engine = getDatabase();
  ensureSequenceTable(engine);
  const row = engine.get<{ next_value: number }>(`SELECT next_value FROM doc_sequences WHERE seq_key = ?`, [key]);
  const value = Math.max(Number(row?.next_value ?? 1), floorFor(engine, key));
  return `${prefix}-${String(value).padStart(4, '0')}`;
}

/** Re-aligns a counter after legacy import so new numbers never collide. */
export function ensureCounterAtLeast(engineOrTx: SqliteEngine | TransactionApi, key: string, minValue: number): void {
  const tx = engineOrTx as TransactionApi;
  tx.run(
    `INSERT INTO doc_sequences (seq_key, next_value) VALUES (?, ?) ON CONFLICT(seq_key) DO NOTHING`,
    [key, minValue]
  );
  tx.run(
    `UPDATE doc_sequences SET next_value = ? WHERE seq_key = ? AND next_value < ?`,
    [minValue, key, minValue]
  );
}

/**
 * Re-aligns EVERY known counter with the documents it protects.
 *
 * The legacy import only did this for case/invoice/payment, so advances,
 * adjustments and journals could hand out numbers that already existed.
 * Safe to call after an import or before a standalone allocation.
 */
export function realignSequences(engineOrTx: SqliteEngine | TransactionApi): void {
  const tx = engineOrTx as TransactionApi;
  tx.run(TABLE_DDL);
  for (const key of Object.keys(SEQ_SOURCES)) {
    ensureCounterAtLeast(tx, key, maxInDocuments(tx, SEQ_SOURCES[key]) + 1);
  }
}
