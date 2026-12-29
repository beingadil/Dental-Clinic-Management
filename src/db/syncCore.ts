import { getDatabase, isDatabaseReady } from './core';
import { getFailureSummary, recordFailure, recordSuccess } from './failureLog';
import { encodeAuditState } from './auditState';
import { toStoredNeedsTeeth } from '../utils/catalogToothRequirement';
import { nextFreeNumber, realignSequences, SEQ_KEYS, storedDocumentNumber } from './sequences';
import { normalizeTimestamp } from '../utils/dateUtils';
import { IncrementalTx } from './incrementalTx';
import type { SqlValue } from './engine';
import { AUDIT_RETENTION_CUTOFF_KEY, AUDIT_RETENTION_PASS_KEY } from './migrations';
import { startSpan, endSpan } from '../dev/perf';
import type { TransactionApi } from './engine';

/**
 * Collection syncer: persists the AppContext collections into SQLite inside
 * ONE transaction (delete-and-replace per table, FK-safe ordering). This is
 * the write-through engine for the cutover: React state remains the UI
 * mirror, SQLite is the authoritative store, and the old parallel
 * localStorage writes are gone.
 *
 * Users are intentionally NOT synced here — credential rows are managed
 * exclusively through usersRepo with proper async hashing.
 */

/** Read/archived notifications kept by the sync retention pass (O6). */
export const NOTIFICATION_CAP = 500;
/** Newest audit events kept by the sync retention pass (O6). Older ones are
 *  dropped so the append-only trail cannot grow without bound. */
export const AUDIT_EVENT_CAP = 10_000;
/** Newest audit events mirrored in React state. The database keeps
 *  AUDIT_EVENT_CAP; the mirror carries the same rows on every audit change and
 *  each row can hold before/after snapshots, so only the newest are loaded. */
export const AUDIT_MIRROR_CAP = 500;

export interface SyncCollections {
  cases: any[];
  labs: any[];
  caseTypes: any[];
  invoices: any[];
  advancePayments: any[];
  accountAdjustments: any[];
  journalEntries: any[];
  reconciliationItems: any[];
  notifications: any[];
  savedVouchers: any[];
  auditEvents: any[];
  templates: any[];
  labContacts: any[];
  labAddresses: any[];
  pricingOverrides: any[];
  labReviews: any[];
  doctorPreferences: any[];
  caseNotes: Record<string, any[]>;
  caseAttachments: Record<string, any[]>;
  qcInspections: any[];
}

let syncTimer: ReturnType<typeof setTimeout> | null = null;
const SYNC_DEBOUNCE_MS = 150;
/** Collections whose sync is a small targeted write, not a full rebuild. */
const FAST_SYNC_KEYS = new Set([
  'cases', 'notifications', 'reconciliationItems', 'savedVouchers', 'auditEvents',
]);

/* Pending collections: the latest mirror that has not yet reached SQLite.
   Kept so a failed sync keeps the dirty flag set and the restore path can
   re-arm the newest mirror (DATA-02). */
let pendingCollections: SyncCollections | null = null;

/* ---- sync control (DATA-02) ----
   A restore swaps the engine while React still mirrors the PRE-restore
   collections. A debounced sync - or an armed retry - firing in that window
   deletes the restored rows, re-inserts the old ones, and autosave persists
   them: the restore reports success and the clinic is back on the old
   database. backupService suspends the syncer around the swap and resumes it
   only when the restore was refused (the previous database is live again). */
let syncSuspended = false;

/** Drops the debounced sync. Pending collections stay pending - they are
 *  still not in SQLite, so hasPendingSync() must keep reporting them. */
export function cancelPendingSync(): void {
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
}

/** Stops the syncer for the duration of a restore. */
export function suspendSync(): void {
  syncSuspended = true;
  cancelPendingSync();
}

/** Re-arms the newest mirror after a refused restore. A successful restore
 *  stays suspended until the page reloads: the React mirror is stale then. */
export function resumeSync(): void {
  syncSuspended = false;
  if (!pendingCollections || !isDatabaseReady()) return;
  if (syncTimer) return; // already armed
  syncTimer = setTimeout(() => {
    syncTimer = null;
    if (syncSuspended || !pendingCollections) return;
    attemptSync(pendingCollections);
  }, SYNC_DEBOUNCE_MS);
}

/**
 * True while the latest collections have NOT reached SQLite (a sync is
 * scheduled, or the last attempt failed). Callers that decide whether pending
 * state is safe to discard (dirty flag, close path) must treat this as dirty.
 */
export function hasPendingSync(): boolean {
  return pendingCollections !== null;
}

/** Debounced entry point (called from a useEffect on every state change). */
/**
 * The collections of the last SUCCESSFUL sync. The provider re-runs the sync
 * effect on any state change - a toast, a keystroke in search - while the
 * rebuild costs tens of thousands of statements on a real database. Every
 * collection is replaced immutably, so an unchanged input is the same array
 * reference: comparing references is enough, and a failed sync leaves this
 * untouched so the next change retries.
 */
let lastSyncedCollections: SyncCollections | null = null;

const sameCollections = (a: SyncCollections, b: SyncCollections): boolean =>
  Object.keys(a).every(
    (k) =>
      (a as unknown as Record<string, unknown>)[k] === (b as unknown as Record<string, unknown>)[k],
  );

/**
 * Declares collections already in sync.
 *
 * Boot reads every collection FROM SQLite and then the mount effect used to
 * write them all back: a full rebuild plus a full-database save before the
 * user had touched anything. The state just came from the store, so the first
 * write-through is redundant by definition. Priming records that fact; the
 * next real state change diffs against it as usual (and a change to any
 * collection still triggers a sync, so nothing is lost).
 */
export function primeSyncedCollections(collections: SyncCollections): void {
  if (!lastSyncedCollections) lastSyncedCollections = collections;
}

/**
 * Adopts freshly hydrated collections into the synced baseline without
 * writing them back. Used for collections that load after first paint (audit
 * events, case attachments): the rows came straight from SQLite, so treating
 * them as already persisted keeps the load from triggering a full save.
 */
export function markCollectionsSynced(patch: Partial<SyncCollections>): void {
  if (!lastSyncedCollections) return;
  lastSyncedCollections = { ...lastSyncedCollections, ...patch };
}

export function syncCollectionsToDb(collections: SyncCollections): void {
  if (!isDatabaseReady()) return;
  if (lastSyncedCollections && sameCollections(collections, lastSyncedCollections)) {
    // The mirror is back at the last persisted state.
    pendingCollections = null;
    return;
  }
  // A newer mirror supersedes whatever failed before: React state still holds
  // the unsaved rows, so retrying THIS state (not the stale failed one) is
  // what eventually persists them.
  pendingCollections = collections;
  // While a restore owns the database, record the newest mirror but arm
  // nothing: resumeSync() re-arms it if the restore is refused.
  if (syncSuspended) return;
  if (syncTimer) clearTimeout(syncTimer);
  /* A fast-path change (case edit, notification, audit append) is a handful of
     statements; waiting the full 150 ms money-write debounce only adds latency.
     Yield once with a 0 ms timer so the DB work still happens off the render. */
  const changedKeys = lastSyncedCollections
    ? Object.keys(collections).filter(
        (key) => (collections as unknown as Record<string, unknown>)[key]
          !== (lastSyncedCollections as unknown as Record<string, unknown>)[key],
      )
    : [];
  const fast = changedKeys.length > 0 && changedKeys.every((key) => FAST_SYNC_KEYS.has(key));
  syncTimer = setTimeout(() => {
    syncTimer = null;
    attemptSync(collections);
  }, fast ? 0 : SYNC_DEBOUNCE_MS);
}

/** One sync attempt; on failure keeps the collections pending and re-arms. */
function attemptSync(collections: SyncCollections): void {
  try {
    syncNow(collections, lastSyncedCollections);
    lastSyncedCollections = collections;
    pendingCollections = null;
    // Only touch the journal when there is a streak to clear. This runs on
    // every debounced state change, and a localStorage write per tick would
    // be a real cost for a counter that is normally already zero.
    if (getFailureSummary().sync.streak > 0) recordSuccess('sync');
  } catch (e: any) {
    // Keep the data pending: the next autosave must not look like a successful
    // save of this rolled-back state.
    pendingCollections = collections;
    // The message from SqliteEngine already carries SQLite's own wording plus
    // the offending statement ([sql: INSERT INTO …]), which is exactly what
    // is needed to find the one row that aborted the whole transaction.
    recordFailure('sync', e, {
      cause: e?.code === 'CONSTRAINT' ? 'data-constraint' : undefined,
      detail:
        `rows cases=${collections.cases.length} labs=${collections.labs.length} ` +
        `invoices=${collections.invoices.length} journal=${collections.journalEntries.length} ` +
        `notes=${Object.values(collections.caseNotes ?? {}).reduce((n, a) => n + a.length, 0)}`,
    });
    // eslint-disable-next-line no-console
    console.error('[sync] SQLite collection sync failed:', e?.message || e);
  }
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Parse the human file_size strings the UI stores ("2.34 MB", "812 KB", "512")
 *  into the INTEGER the schema actually declares. */
function parseBytes(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  if (typeof value !== 'string') return null;
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(kb|mb|gb|b)?\s*$/i.exec(value);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const mult: Record<string, number> = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 };
  return Math.round(n * mult[(m[2] || 'b').toLowerCase()]);
}

/** Writes one case row (UPDATE for an existing id, INSERT for a new one). */
function writeCaseRow(
  tx: TransactionApi,
  cse: any,
  caseNumber: string,
  now: string,
  exists: boolean,
): void {
  const values = [
    caseNumber, cse.patient_name ?? null, cse.lab_id, cse.lab_name, cse.case_type_id ?? null,
    cse.case_type_name ?? null, cse.units_count ?? null, cse.doctor_name ?? '',
    JSON.stringify(cse.selected_teeth ?? []), cse.tooth_details ? JSON.stringify(cse.tooth_details) : null,
    cse.shade ?? null, cse.material ?? null, cse.department ?? null, cse.delivery_date,
    cse.received_date ?? null, cse.aligner_upper_count ?? null, cse.aligner_lower_count ?? null,
    cse.priority ?? 'normal', cse.price ?? 0, cse.discount ?? 0, cse.final_price ?? 0,
    cse.instructions ?? null, cse.photo_url ?? null, cse.status ?? 'received', cse.archived_at ?? null,
    cse.created_at ?? now, cse.updated_at ?? now,
  ];
  if (exists) {
    tx.run(
      `UPDATE cases SET
         case_number = ?, patient_name = ?, lab_id = ?, lab_name = ?, case_type_id = ?, case_type_name = ?,
         units_count = ?, doctor_name = ?, selected_teeth = ?, tooth_details = ?, shade = ?, material = ?,
         department = ?, delivery_date = ?, received_date = ?, aligner_upper_count = ?, aligner_lower_count = ?,
         priority = ?, price = ?, discount = ?, final_price = ?, instructions = ?, photo_url = ?, status = ?,
         archived_at = ?, created_at = ?, updated_at = ?
       WHERE id = ?`,
      [...values, cse.id],
    );
    return;
  }
  tx.run(
    `INSERT INTO cases (id, case_number, patient_name, lab_id, lab_name, case_type_id, case_type_name, units_count, doctor_name,
                        selected_teeth, tooth_details, shade, material, department, delivery_date, received_date,
                        aligner_upper_count, aligner_lower_count, priority, price, discount, final_price,
                        instructions, photo_url, status, archived_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [cse.id, ...values],
  );
}

/**
 * Case-only sync: update the cases whose object identity changed, and rebuild
 * only their teeth and history. Unchanged cases keep their rows, so a 10,000
 * case edit no longer rewrites the whole table.
 */
function syncCasesOnly(
  db: ReturnType<typeof getDatabase>,
  c: SyncCollections,
  prev: SyncCollections,
  now: string,
): void {
  const prevById = new Map(prev.cases.map((x) => [x.id, x]));
  const nextById = new Map(c.cases.map((x) => [x.id, x]));
  const changed = c.cases.filter((x) => prevById.get(x.id) !== x);
  const deletedIds = prev.cases.filter((x) => !nextById.has(x.id)).map((x) => x.id);

  db.withTransaction((tx) => {
    const owners = new Map<string, string>();
    for (const row of tx.all<{ id: string; case_number: string }>(
      'SELECT id, case_number FROM cases',
    )) owners.set(row.case_number, row.id);

    for (const id of deletedIds) tx.run('DELETE FROM cases WHERE id = ?', [id]);

    for (const cse of changed) {
      let caseNumber = String(cse.case_number || 'DS-LEGACY');
      const owner = owners.get(caseNumber);
      if (owner && owner !== cse.id) {
        caseNumber = nextFreeNumber(tx, SEQ_KEYS.case, 'DS', new Set(owners.keys()));
      }
      owners.set(caseNumber, cse.id);

      writeCaseRow(tx, cse, caseNumber, now, prevById.has(cse.id));

      /* Teeth and history are pure functions of this one case. Rebuild only
         this case's rows; every other case keeps its existing rows. */
      tx.run('DELETE FROM case_teeth WHERE case_id = ?', [cse.id]);
      const details = cse.tooth_details || {};
      const seenTeeth = new Set<number>();
      for (const rawTooth of cse.selected_teeth || []) {
        const tooth = Number(rawTooth);
        if (!Number.isInteger(tooth) || tooth < 11 || tooth > 48) continue;
        if (seenTeeth.has(tooth)) continue;
        seenTeeth.add(tooth);
        const d = details[tooth] || {};
        tx.run(
          `INSERT INTO case_teeth (case_id, tooth_number, shade, prep_type, material, notes, implant_brand, implant_size)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [cse.id, tooth, d.shade ?? null, d.prep_type ?? null, d.material ?? null,
           d.notes ?? null, d.implant_brand ?? null, d.implant_size ?? null],
        );
      }

      tx.run('DELETE FROM case_status_history WHERE case_id = ?', [cse.id]);
      for (const h of cse.history || []) {
        const hid = h.id || genId('h');
        tx.run(
          `INSERT INTO case_status_history (id, case_id, status, notes, timestamp, updated_by) VALUES (?, ?, ?, ?, ?, ?)`,
          [hid, cse.id, h.status, h.notes ?? null, h.timestamp ?? now, h.updated_by ?? 'System'],
        );
      }
    }
  });
}

/** Merge mirrored audit events into the append-only table and apply retention. */
function syncAuditOnly(
  db: ReturnType<typeof getDatabase>,
  c: SyncCollections,
  now: string,
): void {
  db.withTransaction((tx) => {
    const auditCutoff = tx.all<{ value: string }>(
      'SELECT value FROM app_meta WHERE key = ?', [AUDIT_RETENTION_CUTOFF_KEY],
    )[0]?.value;
    const existing = new Set(
      tx.all<{ id: string }>('SELECT id FROM audit_events').map((row) => row.id),
    );
    for (const a of c.auditEvents) {
      if (existing.has(a.id)) continue;
      const stamp = normalizeTimestamp(a.timestamp);
      if (auditCutoff && stamp && stamp < auditCutoff) continue;
      tx.run(
        `INSERT INTO audit_events (id, timestamp, actor, action, entity_type, entity_id, entity_ref, reason, old_state, new_state, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
        [a.id, normalizeTimestamp(a.timestamp) || now, a.actor, a.action, a.entity_type, a.entity_id, a.entity_ref || null,
         a.reason || null, encodeAuditState(a.old_state), encodeAuditState(a.new_state), a.notes || null],
      );
    }
    const auditCount = Number(tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events')?.n ?? 0);
    if (auditCount > AUDIT_EVENT_CAP) {
      tx.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)', [AUDIT_RETENTION_PASS_KEY, '1']);
      try {
        tx.run(
          `DELETE FROM audit_events WHERE id NOT IN ` +
          `(SELECT id FROM audit_events ORDER BY timestamp DESC, rowid DESC LIMIT ${AUDIT_EVENT_CAP})`,
        );
        const oldestKept = tx.get<{ t: string | null }>('SELECT MIN(timestamp) AS t FROM audit_events')?.t;
        if (oldestKept) {
          tx.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)', [AUDIT_RETENTION_CUTOFF_KEY, oldestKept]);
        }
      } finally {
        tx.run('DELETE FROM app_meta WHERE key = ?', [AUDIT_RETENTION_PASS_KEY]);
      }
    }
  });
}

/** Id-diff helper for the leaf tables: unchanged rows are left untouched. */
function leafDiff<T extends { id: string }>(prev: T[] | undefined, rows: T[]): {
  upserts: T[];
  deletedIds: string[];
} {
  const prevById = new Map((prev || []).map((row) => [row.id, row]));
  const upserts: T[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) continue; // first occurrence wins, same as the full path
    seen.add(row.id);
    const before = prevById.get(row.id);
    if (!before || JSON.stringify(before) !== JSON.stringify(row)) upserts.push(row);
  }
  const deletedIds = (prev || []).filter((row) => !seen.has(row.id)).map((row) => row.id);
  return { upserts, deletedIds };
}

function deleteByIds(tx: TransactionApi, table: string, ids: string[]): void {
  for (const id of ids) tx.run(`DELETE FROM ${table} WHERE id = ?`, [id]);
}

/** Writes the independent leaf tables touched by a leaf-only sync. */
function syncLeafCollections(
  db: ReturnType<typeof getDatabase>,
  c: SyncCollections,
  prev: SyncCollections,
  changedKeys: string[],
  now: string,
): void {
  db.withTransaction((tx) => {
    if (changedKeys.includes('reconciliationItems')) {
      const { upserts, deletedIds } = leafDiff(prev.reconciliationItems, c.reconciliationItems);
      deleteByIds(tx, 'reconciliation_items', deletedIds);
      for (const r of upserts) {
        tx.run(
          `INSERT OR REPLACE INTO reconciliation_items (id, payment_id, reference_number, method, amount, date, lab_id, lab_name, invoice_id, invoice_number, status, exception_reason, notes, proof_url, verified_at, verified_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [r.id, r.payment_id || null, r.reference_number || null, r.method, r.amount, r.date,
           r.lab_id || null, r.lab_name || null, r.invoice_id || null, r.invoice_number || null,
           r.status ?? 'unmatched', r.exception_reason || null, r.notes || null, r.proof_url || null,
           r.verified_at || null, r.verified_by || null, r.created_at ?? now],
        );
      }
    }

    if (changedKeys.includes('savedVouchers')) {
      const { upserts, deletedIds } = leafDiff(prev.savedVouchers, c.savedVouchers);
      deleteByIds(tx, 'saved_vouchers', deletedIds);
      for (const v of upserts) {
        tx.run(
          `INSERT OR REPLACE INTO saved_vouchers (id, voucher_number, voucher_type, case_id, case_number, lab_name, doctor_name, patient_name, case_type_name, amount, saved_by, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [v.id, v.voucher_number, v.voucher_type, v.case_id, v.case_number || null, v.lab_name || null,
           v.doctor_name || null, v.patient_name || null, v.case_type_name ?? null, v.amount ?? null,
           v.saved_by, v.notes || null, v.created_at ?? now],
        );
      }
    }

    if (changedKeys.includes('notifications')) {
      const seenNotificationIds = new Set<string>();
      const NOTIFICATION_TYPES = new Set([
        'overdue_case', 'pending_payment', 'escalation', 'status_change', 'unpaid_invoice', 'system',
      ]);
      const { upserts, deletedIds } = leafDiff(prev.notifications, c.notifications);
      deleteByIds(tx, 'notifications', deletedIds);
      for (const n of upserts) {
        if (seenNotificationIds.has(n.id)) continue;
        seenNotificationIds.add(n.id);
        tx.run(
          `INSERT OR REPLACE INTO notifications (id, type, title, message, case_id, case_number, invoice_id, lab_id, read, is_archived, priority, link_url, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [n.id, NOTIFICATION_TYPES.has(n.type) ? n.type : 'system', n.title, n.message, n.case_id || null, n.case_number || null,
           n.invoice_id || null, n.lab_id || null, (n.is_read || n.read) ? 1 : 0,
           n.is_archived ? 1 : 0, n.priority || null, n.link_url || null, n.created_at ?? now],
        );
      }
      /* Same O6 retention as the full path: unread alerts are never dropped,
         read/archived rows beyond the newest cap are pruned. */
      tx.run(
        `DELETE FROM notifications WHERE read = 1 AND id NOT IN ` +
        `(SELECT id FROM notifications WHERE read = 1 ORDER BY created_at DESC, id DESC LIMIT ${NOTIFICATION_CAP})`,
      );
    }
  });
}

function syncNow(c: SyncCollections, prev?: SyncCollections | null): void {
  const span = startSpan('syncNow');
  try {
    syncNowInner(c, prev);
  } finally {
    endSpan(span, 'syncNow');
  }
}

function syncNowInner(c: SyncCollections, prev?: SyncCollections | null): void {
  const db = getDatabase();
  const now = new Date().toISOString();
  /* Per-collection change test for tables that NOTHING references (no FK
     points at them): when the collection is the same array reference as the
     last successful sync, its rows on disk are already correct and the whole
     delete-and-reinsert can be skipped. Collections are replaced immutably,
     so reference equality is exact. `prev` absent (first sync of the session)
     rebuilds everything, exactly as before. */
  const changed = (key: keyof SyncCollections): boolean =>
    !prev || (prev as unknown as Record<string, unknown>)[key as string]
      !== (c as unknown as Record<string, unknown>)[key as string];
  /* case_teeth rows are a pure function of the cases collection (they are
     built from each case's selected_teeth / tooth_details), and the table has
     a composite PK instead of an id, so the incremental diff cannot collapse
     its rewrite: every sync re-inserted all teeth rows one by one. When the
     cases reference is unchanged the rows on disk are already exact - the
     same immutable-replacement assumption `changed()` and the whole-sync skip
     above already rest on - so the delete and the re-insert are skipped too.
     Any case change (add, edit, delete) still rebuilds the whole table. */
  const casesChanged = changed('cases');
  /* Attachments load after first paint, and their rows dominate the database
     size. The table is deleted and rebuilt from the mirror only when that
     mirror actually changed - otherwise a sync triggered by any other
     collection (or before the deferred load finished) would wipe the rows. */
  const attachmentsChanged = changed('caseAttachments');
  const notificationsChanged = changed('notifications');
  /* L3: gate every collection's delete-and-reinsert on its immutable array
     reference. `lastSyncedCollections` advances only after a successful sync,
     so an unchanged collection is already persisted exactly as-is. Without
     these gates a 500-row notification save still fed ~250k rows into
     IncrementalTx (whole-table snapshots + per-row signatures) on every
     autosave. Parent/child shared tables (payment_attachments,
     advance_allocations, lab children) gate on EACH writer so a child-only
     change is never lost. */
  const labsChanged = changed('labs');
  const caseTypesChanged = changed('caseTypes');
  const invoicesChanged = changed('invoices');
  const advancesChanged = changed('advancePayments');
  const adjustmentsChanged = changed('accountAdjustments');
  const journalsChanged = changed('journalEntries');
  const caseNotesChanged = changed('caseNotes');
  const qcChanged = changed('qcInspections');
  const templatesChanged = changed('templates');
  const doctorPrefsChanged = changed('doctorPreferences');
  const labContactsChanged = changed('labContacts');
  const labAddressesChanged = changed('labAddresses');
  const labReviewsChanged = changed('labReviews');
  const pricingOverridesChanged = changed('pricingOverrides');
  /* Parent/child guard must be symmetric: `lab_pricing_overrides` is deleted
     when ANY of labs / caseTypes / pricingOverrides changes, so the re-insert
     must run on the same condition. v2.48.26-29 deleted the table on
     labsChanged alone while gating the re-insert on caseTypesChanged ||
     pricingOverridesChanged, wiping every clinic's custom pricing on the next
     lab edit. Also refuse to wipe persisted overrides when the mirror is
     empty for an unrelated reason without an explicit overrides change. */
  const pricingOverridesRebuild =
    pricingOverridesChanged || ((labsChanged || caseTypesChanged) && c.pricingOverrides.length > 0);

  /* Leaf-only fast path.
     Notifications, reconciliation rows and saved vouchers are independent
     tables: nothing references them, and they reference nothing. A state
     change to one of them used to enter the full rebuild, record every write
     for every other table, diff it, and then apply the handful of real
     statements. The recorded writes and the verification reads dominated the
     cost - a leaf-only sync measured ~1.1 s with only 31 counted SQL
     statements. When the changed set is exactly these leaves, write just them
     in their own short transaction and return. */
  if (prev) {
    const changedKeys = Object.keys(c).filter(
      (key) => (c as unknown as Record<string, unknown>)[key]
        !== (prev as unknown as Record<string, unknown>)[key],
    );
    const LEAF_KEYS = new Set(['notifications', 'reconciliationItems', 'savedVouchers']);
    if (changedKeys.length > 0 && changedKeys.every((key) => FAST_SYNC_KEYS.has(key))) {
      /* Case edits also append an audit event and often a notification. Those
         three collections can be written independently, so a real status edit
         stays on the fast path instead of falling back to the full rebuild. */
      if (changedKeys.includes('cases')) syncCasesOnly(db, c, prev, now);
      const leafKeys = changedKeys.filter((key) => LEAF_KEYS.has(key));
      if (leafKeys.length > 0) syncLeafCollections(db, c, prev, leafKeys, now);
      if (changedKeys.includes('auditEvents')) syncAuditOnly(db, c, now);
      return;
    }
  }

  /* Duplicate-document-number healer. Pre-fix state can contain two payments
     sharing one PAY- number (one receipt split across several invoices) or two
     advances sharing one ADV- number (count-based generation after a
     deletion). A single duplicate aborts this whole transaction and silently
     stops ALL persistence, so the first occurrence keeps its number and later
     ones are re-numbered from the series itself (see healDocumentNumber below)
     instead of blocking the save. */
  const usedPaymentNumbers = new Set<string>();
  const usedAdvanceNumbers = new Set<string>();
  const usedPaymentIds = new Set<string>();
  // DEDUP (multi-invoice receipts): a single receipt can hit several invoices,
  // and syncCore stores one payments row per invoice-nested slice. Each slice
  // carries the SAME allocation list and the SAME attachment list, so without
  // dedup the same row is inserted once per invoice — UNIQUE constraint
  // failure. These sets persist across invoices (unlike the per-payment sets
  // they replaced, which were reset for every payment and never saw the
  // sibling slices).
  const writtenAllocIds = new Set<string>();
  const writtenAttachmentIds = new Set<string>();
  const seenAttachmentIds = new Set<string>();
  const seenAuditEventIds = new Set<string>();
  const usedAdvanceIds = new Set<string>();
  const usedCaseNumbers = new Set<string>();
  const usedInvoiceNumbers = new Set<string>();
  const usedHistoryIds = new Set<string>();
  const usedJournalNumbers = new Set<string>();
  const usedNoteIds = new Set<string>();
  const usedQcIds = new Set<string>();
  const usedQcKeys = new Set<string>();

  /* Parent-existence guards. Every one of these tables carries a REAL foreign
     key, and this whole function is a single SAVEPOINT — so ONE row whose
     parent is not in state (a case whose lab was deleted, an allocation
     pointing at an invoice that no longer exists) aborts the transaction and
     silently stops ALL persistence for the whole app. Skip the orphan instead
     of saving nothing. The live-parent sets are computed from the collections
     themselves, so they stay correct as the rebuild deletes rows below. */
  const liveLabIds = new Set<string>(c.labs.map((l: any) => l.id));
  const liveCaseIds = new Set<string>(c.cases.map((x: any) => x.id));
  const liveInvoiceIds = new Set<string>(c.invoices.map((i: any) => i.id));
  const livePaymentIds = new Set<string>();
  for (const inv of c.invoices || []) for (const p of inv.payments || []) livePaymentIds.add(p.id);
  const liveAdvanceIds = new Set<string>((c.advancePayments || []).map((a: any) => a.id));
  const liveAdjustmentIds = new Set<string>((c.accountAdjustments || []).map((a: any) => a.id));
  const liveCaseTypeIds = new Set<string>(c.caseTypes.map((t: any) => t.id));
  /** Dedupe keys (QC inspections) are not document numbers; a suffixed key is fine there. */
  const uniqueKey = (value: string, used: Set<string>): string => {
    if (!used.has(value)) { used.add(value); return value; }
    let n = 2;
    while (used.has(`${value}-D${n}`)) n++;
    const healed = `${value}-D${n}`;
    used.add(healed);
    return healed;
  };

  db.withTransaction((realTx) => {
    /* The body below is unchanged: it runs against a recording proxy that
       captures row writes, then applies only the diff (see incrementalTx.ts).
       DDL and upserts still execute immediately. */
    const inc = new IncrementalTx(realTx);
    const tx = inc as unknown as typeof realTx;
    /* Document-number collisions healed in this sync, surfaced through
       app_meta below. A collision used to be renamed to a synthetic -D2 in
       SQLite only: the UI, the printed receipt and the audit log kept the
       original number while the stored row carried a second identity nobody
       could see (DATA-13). */
    const documentCollisions: Array<{ series: string; row_id: string; original: string; healed: string }> = [];
    /**
     * Returns a number no other document of the series carries. A duplicate is
     * re-numbered from the series (doc_sequences is raised past it), never by
     * appending a suffix. The allocation is stable for a stable mirror, so the
     * same row keeps the same number on every autosave.
     */
    const healDocumentNumber = (
      value: string,
      used: Set<string>,
      series: string,
      key: string,
      prefix: string,
      rowId: string,
    ): string => {
      if (!used.has(value)) { used.add(value); return value; }
      /* A previous sync may already have healed this row. Keep that number:
         the incoming mirror still carries the duplicate, so re-allocating
         would rename the document on every autosave. */
      const stored = storedDocumentNumber(tx, key, rowId);
      if (stored && stored !== value && !used.has(stored)) { used.add(stored); return stored; }
      const healed = nextFreeNumber(tx, key, prefix, used);
      used.add(healed);
      documentCollisions.push({ series, row_id: rowId, original: value, healed });
      return healed;
    };
    // FK-aware delete order: children BEFORE parents. With PRAGMA
    // foreign_keys ON (enforced since the export() reset fix), deleting the
    // labs parent while case/invoice rows still reference it fails outright.
    // case_teeth is skipped when the cases collection is unchanged: the rows
    // are rebuilt from that collection and would be identical.
    if (casesChanged) {
      tx.run('DELETE FROM case_teeth');
      tx.run('DELETE FROM case_status_history');
    }
    if (casesChanged || caseNotesChanged) tx.run('DELETE FROM case_notes');
    if (casesChanged || qcChanged) tx.run('DELETE FROM qc_inspections');
    if (invoicesChanged || advancesChanged || adjustmentsChanged) tx.run('DELETE FROM payment_attachments');
    // payment_allocations belongs to the payments rebuild below (mirroring
    // advance_allocations). The table has NO foreign key and NO cascade, so
    // nothing else ever cleared it: every allocation survived a payment delete,
    // and — worse — survived a system reset, leaving money rows pointing at
    // invoices and payments that no longer exist.
    if (invoicesChanged) {
      tx.run('DELETE FROM payment_allocations');
      tx.run('DELETE FROM payments');
    }
    // advance_allocations references invoices (no cascade) — rewritten only by
    // the advancePayments loop, so gate on that collection alone.
    if (advancesChanged) tx.run('DELETE FROM advance_allocations');
    /* invoice_items is owned by invoicesRepo, not by the React mirror: no
       SyncCollection carries the lines, and this rebuild used to DELETE them
       without ever writing one back, so every itemized invoice lost its lines
       (description, teeth, quantity, price) within one debounce window and the
       next autosave persisted the loss. Snapshot them first - the invoices
       DELETE below would cascade them anyway - and restore the ones whose
       invoice still exists afterwards. */
    const savedInvoiceItems = invoicesChanged
      ? (() => {
          try {
            return tx.all<{
              id: string; invoice_id: string; description: string; teeth_numbers: string | null;
              quantity: number; unit_price: number; total_price: number;
            }>('SELECT id, invoice_id, description, teeth_numbers, quantity, unit_price, total_price FROM invoice_items');
          } catch { return []; } // pre-001 snapshot: no invoice_items table yet
        })()
      : [];
    if (invoicesChanged) {
      tx.run('DELETE FROM invoice_items');
      tx.run('DELETE FROM invoices');
    }
    if (advancesChanged) tx.run('DELETE FROM advance_payments');
    if (adjustmentsChanged) tx.run('DELETE FROM account_adjustments');
    // `attachments` has no FK to cases (entity_id is free text), so nothing
    // else ever clears it — and this block INSERTs every row back below.
    // Without the DELETE here the SECOND sync of any case that owns a file
    // dies on `UNIQUE constraint failed: attachments.id`, the SAVEPOINT rolls
    // back, and ALL persistence in the app stops (audit F1). Case attachments
    // are the only entity type this table carries.
    if (attachmentsChanged) tx.run('DELETE FROM attachments');
    if (casesChanged) tx.run('DELETE FROM cases');
    if (labsChanged || doctorPrefsChanged) tx.run('DELETE FROM doctor_preferred_labs');
    if (labsChanged || labContactsChanged) tx.run('DELETE FROM lab_contacts');
    if (labsChanged || labAddressesChanged) tx.run('DELETE FROM lab_addresses');
    if (pricingOverridesRebuild) tx.run('DELETE FROM lab_pricing_overrides');
    if (labsChanged || labReviewsChanged) tx.run('DELETE FROM lab_reviews');
    // ── labs — parents of cases/invoices ──
    /* Ownership is written to the database by Partners & Commission, behind the
       React mirror. Rewriting every lab from that mirror carried the mirror's
       stale person_id/commission_rate, so a saved clinic assignment was erased
       by the very next sync and vanished on restart. The database is the source
       of truth for these two columns: keep what is on disk and let the mirror
       supply only labs that are new. */
    const savedAssignment = new Map<string, { person_id: string | null; commission_rate: number | null }>();
    if (labsChanged) try {
      for (const row of tx.all<{ id: string; person_id: string | null; commission_rate: number | null }>(
        'SELECT id, person_id, commission_rate FROM labs',
      )) savedAssignment.set(row.id, row);
    } catch { /* pre-032 snapshot: the columns are added below */ }
    /* user_clinics.lab_id is ON DELETE CASCADE and this rebuild deletes every
       lab: without this snapshot the next debounced save silently wiped every
       clinic scope, and an empty scope means "unrestricted" (RBAC v2). Keep
       the assignments whose user still exists; ones pointing at a clinic that
       is genuinely gone are dropped below like the cascade would. */
    const savedClinicScopes = ((): { user_id: string; lab_id: string; created_at: string }[] => {
      if (!labsChanged) return [];
      try {
        return tx.all<{ user_id: string; lab_id: string; created_at: string }>(
          `SELECT uc.user_id, uc.lab_id, uc.created_at
             FROM user_clinics uc JOIN users u ON u.id = uc.user_id`,
        );
      } catch { return []; } // pre-026 snapshot: no user_clinics table yet
    })();
    if (labsChanged) tx.run('DELETE FROM labs');
    // Ensure the labs table has the opening_balance columns. The browser's
    // IndexedDB may carry a snapshot from a code version where the labs table
    // predates migration 025. In that case, add the columns inline before
    // syncing so the data is never silently dropped.
    //
    // One PRAGMA decides every ALTER: an `ADD COLUMN` for a column that already
    // exists throws, and the throw used to be the normal path on every sync
    // (two guaranteed-failing ALTERs per autosave). The columns are checked
    // individually, so an old snapshot still gets exactly the missing ones.
    if (labsChanged) {
      const labColumns = ((): Set<string> => {
        try {
          return new Set(tx.all<{ name: string }>('PRAGMA table_info("labs")').map((c) => c.name));
        } catch {
          return new Set();
        }
      })();
      if (!labColumns.has('opening_balance')) {
        try { tx.run('ALTER TABLE labs ADD COLUMN opening_balance REAL NOT NULL DEFAULT 0'); } catch { /* already exists */ }
      }
      if (!labColumns.has('opening_balance_type')) {
        try { tx.run("ALTER TABLE labs ADD COLUMN opening_balance_type TEXT NOT NULL DEFAULT 'debit'"); } catch { /* already exists */ }
      }
      // Ensure the person columns exist (migration 032) for older snapshots.
      if (!labColumns.has('person_id')) {
        try { tx.run('ALTER TABLE labs ADD COLUMN person_id TEXT'); } catch { /* already exists */ }
      }
      if (!labColumns.has('commission_rate')) {
        try { tx.run('ALTER TABLE labs ADD COLUMN commission_rate REAL'); } catch { /* already exists */ }
      }
    }

    if (labsChanged || labContactsChanged || labAddressesChanged || labReviewsChanged)
    for (const l of c.labs) {
      const saved = savedAssignment.get(l.id);
      if (labsChanged) tx.run(
        `INSERT INTO labs (id, name, code, contact_person, phone, email, address, city, doctor_name, notes, rating, reviews_count, opening_balance, opening_balance_type, created_at, updated_at, person_id, commission_rate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [l.id, l.name, l.code ?? null, l.contact_person ?? null, l.phone ?? null, l.email ?? null,
         l.address ?? null, l.city ?? null, l.doctor_name ?? null, l.notes ?? null,
         l.rating ?? 5, l.reviews_count ?? 0, l.opening_balance ?? 0, l.opening_balance_type ?? 'debit', l.created_at ?? now, now,
         saved ? saved.person_id : (l.person_id ?? null),
         saved ? saved.commission_rate : (l.commission_rate ?? null)]
      );
      if (labsChanged || labContactsChanged)
      for (const ct of c.labContacts.filter((x) => x.lab_id === l.id)) {
        tx.run(
          `INSERT OR REPLACE INTO lab_contacts (id, lab_id, name, phone, email, role, notes, is_primary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [ct.id, l.id, ct.name ?? '', ct.phone ?? '', ct.email ?? null, ct.role ?? null,
           ct.notes ?? null, ct.is_primary ? 1 : 0, ct.created_at ?? now]
        );
      }
      if (labsChanged || labAddressesChanged)
      for (const ad of c.labAddresses.filter((x) => x.lab_id === l.id)) {
        tx.run(
          `INSERT OR REPLACE INTO lab_addresses (id, lab_id, type, street, city, state, postal_code, country, is_default, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [ad.id, l.id, ad.type ?? 'lab_location', ad.street ?? '', ad.city ?? '', ad.state ?? '',
           ad.postal_code ?? '', ad.country ?? '', ad.is_default ? 1 : 0, ad.created_at ?? now]
        );
      }
      // Pricing overrides used to be inserted here, inside the labs loop. That
      // is before `case_types` is rewritten below, and lab_pricing_overrides
      // has a REAL FK to case_types — so the insert either violated the FK (and
      // aborted everything) or pointed at rows the very next statement
      // cascade-deleted, silently losing every pricing override on every save.
      // They are written in the catalog block instead, once case_types exist.
      if (labsChanged || labReviewsChanged)
      for (const rv of c.labReviews.filter((x) => x.lab_id === l.id)) {
        tx.run(
          `INSERT OR REPLACE INTO lab_reviews (id, lab_id, rating, review_text, reviewer_name, case_number, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [rv.id, l.id, rv.rating ?? 5, rv.review_text ?? null, rv.reviewer_name ?? 'Unknown',
           rv.case_number ?? null, rv.created_at ?? now]
        );
      }
    }
    // Re-insert the clinic scopes the labs rebuild cascade-deleted. A scope
    // for a clinic no longer in the mirror is a real deletion and stays gone.
    for (const s of savedClinicScopes) {
      if (!liveLabIds.has(s.lab_id)) continue;
      tx.run(
        'INSERT OR REPLACE INTO user_clinics (user_id, lab_id, created_at) VALUES (?, ?, ?)',
        [s.user_id, s.lab_id, s.created_at],
      );
    }
    // (doctor_preferred_labs already emptied up front for FK-safe ordering)
    if (labsChanged || doctorPrefsChanged)
    for (const d of c.doctorPreferences) {
      // REAL FK to labs (ON DELETE CASCADE): a preference whose lab is not in
      // state aborts the one sync transaction and stops ALL persistence.
      if (!liveLabIds.has(d.lab_id)) continue;
      tx.run(
        `INSERT OR REPLACE INTO doctor_preferred_labs (id, doctor_name, lab_id, lab_name, created_at) VALUES (?, ?, ?, ?, ?)`,
        [d.id, d.doctor_name ?? '', d.lab_id, d.lab_name ?? '', d.created_at ?? now]
      );
    }

    // ── catalog ──
    if (caseTypesChanged) tx.run('DELETE FROM case_types');
    if (caseTypesChanged)
    for (const ct of c.caseTypes) {
      // Every column must be listed here. This block DELETEs all of case_types and
      // rebuilds it from React state, so any column omitted here is not merely left
      // stale — it is destroyed on every autosave and silently lost on reload.
      // Keep in step with caseTypesRepo.insert in repos.ts.
      tx.run(
        `INSERT INTO case_types (id, name, base_price, category, lead_time_days, warranty_months, description,
                                 material_system, unit_basis, shade_guide, indications, contraindications,
                                 needs_teeth, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [ct.id, ct.name, ct.base_price ?? 0, ct.category ?? null, ct.lead_time_days ?? null,
         ct.warranty_months ?? null, ct.description ?? null,
         ct.material_system ?? null, ct.unit_basis ?? null, ct.shade_guide ?? null,
         ct.indications ?? null, ct.contraindications ?? null,
         toStoredNeedsTeeth(ct.needs_teeth), ct.created_at ?? now, now]
      );
    }
    // Catalog children — written here, once every case_types row exists in this
    // transaction. lab_pricing_overrides.case_type_id is a REAL FK to
    // case_types(id) ON DELETE CASCADE: inserted earlier it either aborted the
    // whole save or was cascade-deleted by the catalog rewrite itself.
    if (pricingOverridesRebuild)
    for (const po of c.pricingOverrides) {
      if (!liveLabIds.has(po.lab_id)) continue;
      if (po.case_type_id && !liveCaseTypeIds.has(po.case_type_id)) continue;
      tx.run(
        `INSERT OR REPLACE INTO lab_pricing_overrides (id, lab_id, case_type_id, case_type_name, standard_price, custom_price, discount_percentage, effective_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [po.id, po.lab_id, po.case_type_id ?? null, po.case_type_name ?? null, po.standard_price ?? 0,
         po.custom_price ?? 0, po.discount_percentage ?? null, po.effective_date ?? null, po.created_at ?? now]
      );
    }

    // ── cases (+ teeth, history, notes, attachments) ──
    // (already emptied up front for FK-safe ordering; this DELETE is a no-op)
    // Child tables are wiped explicitly: the rebuild below re-inserts every row,
    // and FK cascade cannot be relied upon on every engine/connection.
    // (children already emptied up front for FK-safe ordering)
    // Batch case_teeth into multi-row INSERTs: one statement per 100 teeth
    // instead of one per tooth (25,000 -> 250 statements at 10k cases).
    const toothRows: SqlValue[][] = [];
    if (casesChanged || caseNotesChanged || attachmentsChanged)
    for (const cse of c.cases) {
      if (!liveLabIds.has(cse.lab_id)) continue; // cases.lab_id FK -> labs
      const caseNumber = casesChanged
        ? healDocumentNumber(
            String(cse.case_number || 'DS-LEGACY'), usedCaseNumbers, 'case', SEQ_KEYS.case, 'DS', cse.id,
          )
        : String(cse.case_number || 'DS-LEGACY');
      if (casesChanged) tx.run(
        // `department` was added to the schema in migration 015 and is written
        // by casesRepo, but this rebuild omitted it: the bench-department panel
        // grouped cases under "Unassigned" after one debounce window, with no
        // error anywhere. Same trap as needs_teeth — omitted here means erased.
        // The aligner stage counts joined it in migration 031: every rebuild
        // must carry them or the aligner series silently loses its trays.
        `INSERT INTO cases (id, case_number, patient_name, lab_id, lab_name, case_type_id, case_type_name, units_count, doctor_name,
                            selected_teeth, tooth_details, shade, material, department, delivery_date, received_date, aligner_upper_count, aligner_lower_count, priority, price, discount, final_price,
                            instructions, photo_url, status, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [cse.id, caseNumber, cse.patient_name ?? null, cse.lab_id, cse.lab_name,
         cse.case_type_id ?? null, cse.case_type_name ?? null, cse.units_count ?? null, cse.doctor_name ?? '',
         JSON.stringify(cse.selected_teeth ?? []), cse.tooth_details ? JSON.stringify(cse.tooth_details) : null,
         cse.shade ?? null, cse.material ?? null, cse.department ?? null,
         cse.delivery_date, cse.received_date ?? null,
         cse.aligner_upper_count ?? null, cse.aligner_lower_count ?? null, cse.priority ?? 'normal',
         cse.price ?? 0, cse.discount ?? 0, cse.final_price ?? 0, cse.instructions ?? null,
         cse.photo_url ?? null, cse.status ?? 'received', cse.archived_at ?? null, cse.created_at ?? now, cse.updated_at ?? now]
      );
      if (casesChanged) {
        const details = cse.tooth_details || {};
        const seenTeeth = new Set<number>();
        for (const rawTooth of cse.selected_teeth || []) {
          // case_teeth.tooth_number is INTEGER with CHECK (11..48): a string
          // "18" from an import or a stray 99 aborted the whole sync.
          const tooth = Number(rawTooth);
          if (!Number.isInteger(tooth) || tooth < 11 || tooth > 48) continue;
          if (seenTeeth.has(tooth)) continue; // PK (case_id, tooth_number): one row per tooth
          seenTeeth.add(tooth);
          const d = details[tooth] || {};
          toothRows.push([cse.id, tooth, d.shade ?? null, d.prep_type ?? null, d.material ?? null,
            d.notes ?? null, d.implant_brand ?? null, d.implant_size ?? null]);
        }
      }
      if (casesChanged)
      for (const h of cse.history || []) {
        let hid = h.id || genId('h');
        if (usedHistoryIds.has(hid)) hid = genId('h');
        usedHistoryIds.add(hid);
        tx.run(
          `INSERT INTO case_status_history (id, case_id, status, notes, timestamp, updated_by) VALUES (?, ?, ?, ?, ?, ?)`,
          [hid, cse.id, h.status, h.notes ?? null, h.timestamp ?? now, h.updated_by ?? 'System']
        );
      }
      if (casesChanged || caseNotesChanged)
      for (const n of c.caseNotes[cse.id] || []) {
        let nid = n.id || genId('note');
        if (usedNoteIds.has(nid)) nid = genId('note');
        usedNoteIds.add(nid);
        tx.run(
          // updated_at carries the "edited" stamp set by editCaseNote; it was
          // dropped here, so every edit looked freshly authored after a reload.
          `INSERT INTO case_notes (id, case_id, note_text, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [nid, cse.id, n.note_text ?? '', n.author ?? 'System', n.created_at ?? now, n.updated_at ?? null]
        );
      }
      if (attachmentsChanged) for (const a of c.caseAttachments[cse.id] || []) {
        // The table has real `size_bytes` (INTEGER) and `checksum` columns.
        // This block used to write NULL into both and park the human-readable
        // size in `description`, which meant: quota/dedupe features (attachment
        // Service) saw 0 bytes for every file uploaded through the UI, checksums
        // computed at upload were wiped on the next save, and any row inserted
        // through attachmentsRepo with a REAL description had that description
        // overwritten with NULL by the next whole-table sync.
        if (seenAttachmentIds.has(a.id)) continue; // dedup: one row per attachment
        seenAttachmentIds.add(a.id);
        const description = a.description ?? a.file_size ?? null;
        /* Externalized files keep only their blob reference (and checksum) in
           SQLite. Rows without a blob_ref are legacy/unmigrated and keep the
           inline data URL so nothing is lost if the blob store is absent. */
        const blobRef = typeof a.blob_ref === 'string' && a.blob_ref ? a.blob_ref : null;
        tx.run(
          `INSERT INTO attachments (id, entity_type, entity_id, original_filename, stored_filename, mime_type, size_bytes, checksum, description, storage_path, data_url, uploaded_by, created_at, blob_ref)
           VALUES (?, 'case', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [a.id, cse.id, a.filename ?? 'file', a.filename ?? 'file', a.file_type ?? 'application/octet-stream',
           a.size_bytes ?? parseBytes(a.file_size), blobRef ?? a.checksum ?? null, description,
           `cases/${cse.id}/${a.id}`, blobRef ? '' : (a.file_url ?? ''), a.uploaded_by ?? null, a.uploaded_at ?? now, blobRef]
        );
      }
    }
    // 100 rows x 8 columns = 800 bound parameters, safely under SQLite's
    // 999-variable floor on older builds. Case rows are already inserted, so
    // the case_teeth FK is satisfied by every chunk.
    for (let i = 0; i < toothRows.length; i += 100) {
      const chunk = toothRows.slice(i, i + 100);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      tx.run(
        `INSERT INTO case_teeth (case_id, tooth_number, shade, prep_type, material, notes, implant_brand, implant_size)
         VALUES ${placeholders}`,
        chunk.flat(),
      );
    }

    // ── QC inspections (append-only stream, child of cases) — after cases ──
    // Rows are never updated: the rebuild deletes and re-inserts every event so
    // the quality history (and every derived KPI) survives a boot sync.
    // (qc_inspections already emptied up front for FK-safe ordering)
    const QC_RESULTS = new Set(['pass', 'fail']);
    if (casesChanged || qcChanged)
    for (const qc of c.qcInspections || []) {
      // A QC row whose case is gone (deleted/wiped/restored away) would trip the
      // case FK and abort this whole transaction — the case is its parent, skip it.
      if (!liveCaseIds.has(qc.case_id)) continue;
      // The schema CHECKs result IN ('pass','fail'), inspection_no >= 1 and
      // kind IN ('inspection','correction'). A doubtful result is not stored
      // as either outcome (skip); counter and kind are coerced.
      if (!QC_RESULTS.has(qc.result)) continue;
      const inspectionNo =
        Number.isInteger(qc.inspection_no) && qc.inspection_no >= 1 ? qc.inspection_no : 1;
      const kind = qc.kind === 'correction' ? 'correction' : 'inspection';
      let qcId = qc.id || genId('qc');
      if (usedQcIds.has(qcId)) qcId = genId('qc');
      usedQcIds.add(qcId);
      const qcKey = uniqueKey(String(qc.dedupe_key || genId('qc-key')), usedQcKeys);
      tx.run(
        `INSERT INTO qc_inspections (id, case_id, case_number, inspection_no, kind, result, reason_code, reason_text,
                                     checklist, inspector, notes, supersedes_id, dedupe_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [qcId, qc.case_id, qc.case_number ?? null, inspectionNo, kind,
         qc.result, qc.reason_code ?? null, qc.reason_text ?? null, qc.checklist ?? null,
         qc.inspector ?? 'System', qc.notes ?? null, qc.supersedes_id ?? null, qcKey, qc.created_at ?? now]
      );
    }

    // ── case templates ──
    if (templatesChanged) {
      tx.run('DELETE FROM case_templates');
      for (const t of c.templates) {
      tx.run(
        `INSERT INTO case_templates (id, template_name, case_type_id, case_type_name, description, selected_teeth, shade, instructions, default_priority, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [t.id, t.template_name ?? 'Template', t.case_type_id ?? null, t.case_type_name ?? null,
         t.description ?? null, JSON.stringify(Array.isArray(t.selected_teeth) ? t.selected_teeth : []),
         t.shade ?? null, t.instructions ?? null, t.default_priority ?? 'normal', t.created_at ?? now]
      );
      }
    }

    // ── journal ──
    // MUST run before invoices: `invoices.journal_id` carries a real foreign
    // key to journal_entries (migration 016), so the parent row has to exist
    // before a child points at it. journal_entries declares no FKs of its own
    // (lab_id/case_id are free text), so nothing it needs is missing here.
    //
    // Clear the child table EXPLICITLY before the parent. Relying on
    // ON DELETE CASCADE silently failed whenever PRAGMA foreign_keys had
    // been turned off (the snapshot/export reset does exactly that): the
    // stale journal_lines rows survived the parent delete, and the inserts
    // below then died on `UNIQUE constraint failed: journal_lines.id`,
    // aborting the whole sync transaction and losing ALL persistence.
    if (journalsChanged) {
    tx.run('DELETE FROM journal_lines');
    tx.run('DELETE FROM journal_entries');
    }
    // Heal duplicate line ids (bulk-generated journals can collide on the
    // same-millisecond id): one duplicate would abort the entire transaction
    // and stop ALL persistence. First occurrence wins.
    const seenJournalLineIds = new Set<string>();
  const seenJournalEntryIds = new Set<string>();
    if (journalsChanged)
    for (const j of c.journalEntries) {
      if (seenJournalEntryIds.has(j.id)) continue;
      // Drop journals whose referenced money document is gone: keeping them
      // leaves orphan reference targets (integrity check) and stale ledger
      // rows. The source document is the owner of the posting.
      if (j.reference_id) {
        const rt = j.reference_type;
        const rid = j.reference_id;
        const orphan =
          (rt === 'invoice' && liveInvoiceIds.size > 0 && !liveInvoiceIds.has(rid)) ||
          (rt === 'payment' && livePaymentIds.size > 0 && !livePaymentIds.has(rid)) ||
          (rt === 'advance_payment' && liveAdvanceIds.size > 0 && !liveAdvanceIds.has(rid)) ||
          (rt === 'advance_allocation' && liveInvoiceIds.size > 0 && !liveInvoiceIds.has(rid)) ||
          (rt === 'adjustment' && liveAdjustmentIds.size > 0 && !liveAdjustmentIds.has(rid));
        if (orphan) continue;
      }
      seenJournalEntryIds.add(j.id);
      const healedJournalNumber = healDocumentNumber(
        String(j.journal_number || `JRN-${j.id}`), usedJournalNumbers, 'journal', SEQ_KEYS.journal, 'JE', j.id,
      );
      tx.run(
        `INSERT INTO journal_entries (id, journal_number, date, event_type, reference_type, reference_id, reference_number, lab_id, lab_name, case_id, case_number, description, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [j.id, healedJournalNumber, j.date, j.event_type, j.reference_type || null, j.reference_id || null,
         j.reference_number || null, j.lab_id || null, j.lab_name || null,
         j.case_id || null, j.case_number || null, j.description,
         j.created_at ?? now, j.created_by]
      );
      for (const line of j.lines || []) {
        const lineId = line.id || genId('jl');
        if (seenJournalLineIds.has(lineId)) continue;
        seenJournalLineIds.add(lineId);
        tx.run(
          `INSERT INTO journal_lines (id, journal_id, account_code, account_name, account_type, debit, credit, description, lab_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [lineId, j.id, line.account_code, line.account_name, line.account_type,
           line.debit || 0, line.credit || 0, line.description || null, line.lab_name || null]
        );
      }
    }

    // Issuance-journal healer. An invoice whose `journal_id` names a journal
    // that is not in this collection is a DANGLING pointer: the journal was
    // dropped (audit F2 — journals minted inside a setState updater) while the
    // invoice kept the id. With the new FK that state is unrepresentable, so
    // resolve it here: trust the id only when it exists, otherwise re-link to
    // the invoice's own issuance journal, otherwise leave it NULL for the
    // boot-time backfill to pick up.
    const knownJournalIds = new Set<string>((c.journalEntries || []).map((j: any) => j.id));
    const issuanceJournalByInvoice = new Map<string, string>();
    // Same healer for payments: a payment whose journal was dropped but whose id
    // survived re-links to its own payment_received journal rather than being
    // left dangling.
    const paymentJournalByPayment = new Map<string, string>();
    for (const j of c.journalEntries || []) {
      if (j.reference_id) {
        if (j.event_type === 'invoice_issued' && !issuanceJournalByInvoice.has(j.reference_id)) {
          issuanceJournalByInvoice.set(j.reference_id, j.id);
        }
        if (j.event_type === 'payment_received' && !paymentJournalByPayment.has(j.reference_id)) {
          paymentJournalByPayment.set(j.reference_id, j.id);
        }
      }
    }

    // ── invoices (+ payments + proof attachments) — after labs, cases & journal ──
    // (invoices/payments/attachments already emptied up front for FK-safe ordering)
    const writtenInvoiceIds = new Set<string>();
    if (invoicesChanged)
    for (const inv of c.invoices) {
      if (!liveLabIds.has(inv.lab_id)) continue; // invoices.lab_id FK -> labs
      const invoiceNumber = healDocumentNumber(
        String(inv.invoice_number || 'INV-LEGACY'), usedInvoiceNumbers, 'invoice', SEQ_KEYS.invoice, 'INV', inv.id,
      );
      const journalId =
        inv.journal_id && knownJournalIds.has(inv.journal_id)
          ? inv.journal_id
          : (issuanceJournalByInvoice.get(inv.id) ?? null);
      tx.run(
        `INSERT INTO invoices (id, invoice_number, case_id, case_number, lab_id, lab_name, case_type_id, case_type_name, doctor_name, patient_name,
                               amount, discount, final_amount, amount_paid, payment_status, status_v2, issue_date, due_date, journal_id, credit_notes_total, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [inv.id, invoiceNumber, inv.case_id || null, inv.case_number || null, inv.lab_id, inv.lab_name,
         inv.case_type_id ?? null, inv.case_type_name ?? null, inv.doctor_name || null, inv.patient_name ?? null,
         inv.amount ?? 0, inv.discount ?? 0, inv.final_amount ?? 0, inv.amount_paid ?? 0,
         inv.payment_status ?? 'unpaid', inv.status_v2 ?? 'open', inv.issue_date ?? null,
         inv.due_date || null, journalId, inv.credit_notes_total ?? 0,
         inv.created_at ?? now, now]
      );
      writtenInvoiceIds.add(inv.id);
      (inv.payments || []).forEach((p: any, pIdx: number) => {
        let pid = p.id || `${inv.id}-p${pIdx}`;
        if (usedPaymentIds.has(pid)) pid = genId('pmt');
        usedPaymentIds.add(pid);
        const payNum = p.payment_number
          ? healDocumentNumber(String(p.payment_number), usedPaymentNumbers, 'payment', SEQ_KEYS.payment, 'PAY', pid)
          : null;
        tx.run(
          // journal_id is stamped on every payment by useTransactionCommands.
          // Omitting it here unlinked each payment from its double-entry record
          // on the very next autosave, so the ledger lost the receipt side.
          `INSERT INTO payments (id, payment_number, receipt_number, invoice_id, invoice_number, case_id, case_number, lab_id, lab_name,
                                 amount, payment_method, payment_date, reference_number, notes, recorded_by, payment_type, status,
                                 unapplied_amount, advance_payment_id, journal_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [pid, payNum, p.receipt_number || null, inv.id, inv.invoice_number,
           p.case_id || inv.case_id || null, p.case_number || inv.case_number || null,
           p.lab_id || inv.lab_id, p.lab_name || inv.lab_name,
           p.amount, p.payment_method, p.payment_date, p.reference_number || null, p.notes || null,
           p.recorded_by || 'System', p.payment_type || 'invoice_payment', p.status ?? 'posted',
           // Without these the whole-table rebuild silently reset the
           // unapplied remainder and the journal link, so the ledger lost the
           // receipt side on the very next autosave.
           p.unapplied_amount ?? 0, p.advance_payment_id ?? null,
           p.journal_id && knownJournalIds.has(p.journal_id) ? p.journal_id : (paymentJournalByPayment.get(pid) ?? null),
           p.created_at || p.payment_date || now]
        );
        // DEDUP: writtenAttachmentIds is declared at the top level so it
        // persists across invoice slices of the same receipt.
        for (const a of p.attachments || []) {
          const attId = a.id || genId('pa');
          if (writtenAttachmentIds.has(attId)) continue;
          writtenAttachmentIds.add(attId);
          tx.run(
            `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
             VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, ?)`,
            [attId, pid, a.file_name ?? 'proof', a.file_type ?? 'application/octet-stream',
             a.file_size ?? null, a.file_url ?? '', a.uploaded_at ?? now, a.uploaded_by ?? null]
          );
        }
        // Payment allocations, same rule as advance allocations below: the
        // table was emptied above, so an allocation not rewritten here is gone.
        //
        // DEDUP: writtenAllocIds is declared at the top level so it persists
        // across invoice slices of the same receipt.
        for (const al of p.allocations || []) {
          if (!liveInvoiceIds.has(al.invoice_id)) continue; // orphan -> skip
          const allocId = al.id || genId('alloc');
          if (writtenAllocIds.has(allocId)) continue; // already written by a sibling slice
          writtenAllocIds.add(allocId);
          tx.run(
            `INSERT INTO payment_allocations (id, source_type, source_id, source_ref, invoice_id, invoice_number, amount, allocated_at, allocated_by, notes)
             VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, ?, ?)`,
            [allocId, pid, p.payment_number || null,
             al.invoice_id, al.invoice_number ?? null, al.amount,
             al.allocated_at || now, al.allocated_by || null, al.notes ?? null]
          );
        }
      });
    }
    // Write the itemized lines back for invoices that were actually rebuilt.
    // An invoice deleted from state must take its items with it: re-inserting
    // them would violate invoice_items.invoice_id -> invoices.id.
    for (const it of savedInvoiceItems) {
      if (!writtenInvoiceIds.has(it.invoice_id)) continue;
      tx.run(
        `INSERT OR REPLACE INTO invoice_items (id, invoice_id, description, teeth_numbers, quantity, unit_price, total_price)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [it.id, it.invoice_id, it.description, it.teeth_numbers, it.quantity, it.unit_price, it.total_price]
      );
    }

    // ── advances ──
    if (advancesChanged) {
    tx.run('DELETE FROM advance_payments');
    for (const adv of c.advancePayments) {
      if (!liveLabIds.has(adv.lab_id)) continue; // advance_payments.lab_id FK -> labs
      let advId = adv.id || genId('adv');
      if (usedAdvanceIds.has(advId)) advId = genId('adv');
      usedAdvanceIds.add(advId);
      const advNum = healDocumentNumber(
        String(adv.payment_number || genId('ADV')), usedAdvanceNumbers, 'advance', SEQ_KEYS.advance, 'ADV', advId,
      );
      tx.run(
        `INSERT INTO advance_payments (id, payment_number, receipt_number, lab_id, lab_name, amount, allocated_amount, remaining_amount,
                                       payment_method, payment_date, reference_number, notes, recorded_by, status,
                                       journal_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [advId, advNum, adv.receipt_number || null, adv.lab_id, adv.lab_name, adv.amount,
         adv.allocated_amount ?? 0, adv.remaining_amount ?? 0, adv.payment_method, adv.payment_date,
         adv.reference_number || null, adv.notes || null, adv.recorded_by, adv.status ?? 'available',
         adv.journal_id ?? null, adv.created_at ?? now]
      );
      // Advance allocations. The table was cleared up front but never
      // rewritten, so every advance→invoice allocation the repo layer (or
      // state) holds was destroyed within one debounce window — the advance
      // wallet read back with its money but none of its history (audit F3).
      for (const al of adv.allocations || []) {
        if (!liveInvoiceIds.has(al.invoice_id)) continue; // FK -> invoices
        tx.run(
          `INSERT INTO advance_allocations (id, advance_id, invoice_id, amount, allocated_at, allocated_by, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [al.id || genId('aa'), advId, al.invoice_id, al.amount,
           al.allocated_at || now, al.allocated_by || null, al.notes || null]
        );
      }
      for (const a of adv.attachments || []) {
        tx.run(
          `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
           VALUES (?, 'advance', ?, ?, ?, ?, ?, ?, ?)`,
          [a.id || genId('pa'), advId, a.file_name ?? 'proof', a.file_type ?? 'application/octet-stream',
           a.file_size ?? null, a.file_url ?? '', a.uploaded_at ?? now, a.uploaded_by ?? null]
        );
      }
    }
    }

    // ── adjustments ──
    if (adjustmentsChanged) {
    tx.run('DELETE FROM account_adjustments');
    for (const adj of c.accountAdjustments) {
      if (!liveLabIds.has(adj.lab_id)) continue; // account_adjustments.lab_id FK -> labs
      tx.run(
        `INSERT INTO account_adjustments (id, adjustment_number, credit_note_number, lab_id, lab_name, type, amount, reason, date,
                                          reference_number, invoice_id, invoice_number, notes, recorded_by, approved_by, status,
                                          journal_id, created_at, allocations)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [adj.id, adj.adjustment_number, adj.credit_note_number || null, adj.lab_id, adj.lab_name,
         adj.type, adj.amount, adj.reason, adj.date, adj.reference_number || null,
         adj.invoice_id || null, adj.invoice_number || null, adj.notes || null, adj.recorded_by,
         adj.approved_by ?? null, adj.status ?? 'posted',
         adj.journal_id ?? null, adj.created_at ?? now,
         // The whole table is rebuilt here, so an application not written back
         // would vanish on the next autosave and the note would look unapplied.
         // `[]` persists too: it is the difference between "reviewed, nothing
         // applied" and a legacy note whose application must be replayed.
         Array.isArray(adj.allocations) ? JSON.stringify(adj.allocations) : null]
      );
      for (const a of adj.attachments || []) {
        tx.run(
          `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?, ?)`,
          [a.id || genId('pa'), adj.id, a.file_name ?? 'proof', a.file_type ?? 'application/octet-stream',
           a.file_size ?? null, a.file_url ?? '', a.uploaded_at ?? now, a.uploaded_by ?? null]
        );
      }
    }
    }

    // ── reconciliation ──
    // Nothing references this table, so an unchanged collection skips the
    // rebuild entirely.
    if (changed('reconciliationItems')) {
      tx.run('DELETE FROM reconciliation_items');
      for (const r of c.reconciliationItems) {
        tx.run(
          `INSERT INTO reconciliation_items (id, payment_id, reference_number, method, amount, date, lab_id, lab_name, invoice_id, invoice_number, status, exception_reason, notes, proof_url, verified_at, verified_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [r.id, r.payment_id || null, r.reference_number || null, r.method, r.amount, r.date,
           r.lab_id || null, r.lab_name || null, r.invoice_id || null, r.invoice_number || null,
           r.status ?? 'unmatched', r.exception_reason || null, r.notes || null, r.proof_url || null,
           r.verified_at || null, r.verified_by || null, r.created_at ?? now]
        );
      }
    }

    // ── vouchers ──
    if (changed('savedVouchers')) {
      tx.run('DELETE FROM saved_vouchers');
      for (const v of c.savedVouchers) {
        tx.run(
          `INSERT INTO saved_vouchers (id, voucher_number, voucher_type, case_id, case_number, lab_name, doctor_name, patient_name, case_type_name, amount, saved_by, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [v.id, v.voucher_number, v.voucher_type, v.case_id, v.case_number || null, v.lab_name || null,
           v.doctor_name || null, v.patient_name || null, v.case_type_name ?? null, v.amount ?? null,
           v.saved_by, v.notes || null, v.created_at ?? now]
        );
      }
    }

    // ── notifications ──
    // Heal duplicate ids that leaked into React state from pre-fix alert
    // generation: one duplicate would abort this entire transaction and
    // silently stop ALL persistence for the profile (no saves at all).
    // First occurrence wins; later duplicates are dropped.
    if (notificationsChanged) {
      const seenNotificationIds = new Set<string>();
      // Enum healer. `notifications.type` is a CHECK list, and state can hold a
      // type the schema no longer accepts (a retired kind, or an import that
      // invented one). One bad value aborts this whole transaction — same blast
      // radius as the duplicate-id bug — so unknown kinds degrade to 'system'
      // instead of taking the entire database's persistence down with them.
      const NOTIFICATION_TYPES = new Set([
        'overdue_case', 'pending_payment', 'escalation', 'status_change', 'unpaid_invoice', 'system',
      ]);
      tx.run('DELETE FROM notifications');
      for (const n of c.notifications) {
        if (seenNotificationIds.has(n.id)) continue;
        seenNotificationIds.add(n.id);
        tx.run(
          `INSERT INTO notifications (id, type, title, message, case_id, case_number, invoice_id, lab_id, read, is_archived, priority, link_url, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [n.id, NOTIFICATION_TYPES.has(n.type) ? n.type : 'system', n.title, n.message, n.case_id || null, n.case_number || null,
           n.invoice_id || null, n.lab_id || null, (n.is_read || n.read) ? 1 : 0,
           n.is_archived ? 1 : 0, n.priority || null, n.link_url || null, n.created_at ?? now]
        );
      }
    }

    /* ── audit ──

       The old code did DELETE FROM audit_events and re-inserted only what React
       state mirrored. But audit_repo.log and every direct log call writes
       straight to the DB without passing React state — so the next sync wiped
       them silently, including module locks, auth events and month-close rows,
       and invoice-number retirement depends on intact INVOICE_VOIDED rows.

       Merge instead: keep DB-only rows, and insert mirrored ones that are
       missing. A mirrored row that already exists is left exactly as stored.

       The table is append-only (migration 043 enforces it with triggers), so
       the merge may never rewrite history: ON CONFLICT DO NOTHING means a
       diverged React row cannot change the actor, action or before/after
       state of an event that was already recorded. It also keeps the save
       cost flat - rewriting every matching row made a save grow with the
       whole audit history. Rows a legacy bug stored double-encoded are
       repaired by the audit-state codec on read, not by rewriting the row. */
    if (changed('auditEvents')) {
    const auditCutoff = tx.all<{ value: string }>(
      'SELECT value FROM app_meta WHERE key = ?', [AUDIT_RETENTION_CUTOFF_KEY],
    )[0]?.value;
    for (const a of c.auditEvents) {
      if (seenAuditEventIds.has(a.id)) continue; // dedup: one row per event
      seenAuditEventIds.add(a.id);
      // Rows the retention pass already dropped stay gone. React state can
      // still mirror them; re-inserting them would undo the prune every save.
      const stamp = normalizeTimestamp(a.timestamp);
      if (auditCutoff && stamp && stamp < auditCutoff) continue;
      tx.run(
        `INSERT INTO audit_events (id, timestamp, actor, action, entity_type, entity_id, entity_ref, reason, old_state, new_state, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
        [a.id, normalizeTimestamp(a.timestamp) || now, a.actor, a.action, a.entity_type, a.entity_id, a.entity_ref || null,
         a.reason || null, encodeAuditState(a.old_state),
         encodeAuditState(a.new_state), a.notes || null]
      );
    }
    }

    /* Surface every healed collision instead of renaming silently, and leave
       the counters aligned with the documents this rebuild just wrote so the
       next allocation can never reissue a live number (DATA-13).

       Both are gated on an actual collision because this runs at the end of
       EVERY sync: realignSequences is nine full table scans (cases, invoices,
       payments, advances, the four adjustment series, journal entries) plus
       its counter upserts, and on a large database that is pure overhead when
       nothing was healed. The gate is safe by construction: nextFreeNumber
       already raises the counter of the series it heals, and nextNumber
       re-derives its floor from the documents before allocating - so a sync
       that healed nothing has nothing to align. realignSequences stays in
       place for imports/restores that carry documents without their counters
       (legacyMigrator). */
    if (documentCollisions.length > 0) {
      tx.run(
        `INSERT OR REPLACE INTO app_meta (key, value) VALUES ('document_number_collisions', ?)`,
        [JSON.stringify(documentCollisions)],
      );
      realignSequences(tx);
    }
    inc.apply(now);
    /* O6 retention: unread alerts are never dropped, but read/archived ones
       beyond the newest NOTIFICATION_CAP are pruned so the table cannot grow
       forever. Runs AFTER apply on the real transaction: the statement carries
       a WHERE clause, so the recording proxy executes it immediately, and
       before apply it would prune the old rows only for the pending inserts
       to put them back. */
    if (notificationsChanged) {
      realTx.run(
        `DELETE FROM notifications WHERE read = 1 AND id NOT IN ` +
        `(SELECT id FROM notifications WHERE read = 1 ORDER BY created_at DESC, id DESC LIMIT ${NOTIFICATION_CAP})`,
      );
    }
    /* O6 retention: audit_events is append-only and grows with every action.
       Keep the newest AUDIT_EVENT_CAP rows. The delete guard (migration 049)
       opens only while the pass marker is set, and the marker is removed in
       the same transaction; a failure rolls both back. The oldest kept stamp
       is recorded so a later sync that still mirrors a pruned row skips it. */
    const auditCount = Number(realTx.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events')?.n ?? 0);
    if (auditCount > AUDIT_EVENT_CAP) {
      realTx.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)', [AUDIT_RETENTION_PASS_KEY, '1']);
      try {
        realTx.run(
          `DELETE FROM audit_events WHERE id NOT IN ` +
          `(SELECT id FROM audit_events ORDER BY timestamp DESC, rowid DESC LIMIT ${AUDIT_EVENT_CAP})`,
        );
        const oldestKept = realTx.get<{ t: string | null }>('SELECT MIN(timestamp) AS t FROM audit_events')?.t;
        if (oldestKept) {
          realTx.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)', [AUDIT_RETENTION_CUTOFF_KEY, oldestKept]);
        }
      } finally {
        realTx.run('DELETE FROM app_meta WHERE key = ?', [AUDIT_RETENTION_PASS_KEY]);
      }
    }
  });
}
