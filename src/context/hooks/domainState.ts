import { isDatabaseReady } from '../../db/core';
import { attachmentRowToCaseAttachment } from '../../db/attachmentStore';
import { startSpan, endSpan } from '../../dev/perf';
import {
  casesRepo, labsRepo, caseTypesRepo, invoicesRepo, advancePaymentsRepo, adjustmentsRepo,
  journalRepo, notificationsRepo, usersRepo, caseTemplatesRepo, vouchersRepo,
  labContactsRepo, labAddressesRepo, labPricingOverridesRepo, labReviewsRepo,
  doctorPreferredLabsRepo, caseNotesRepo, reconciliationRepo,
} from '../../db/repos';

/**
 * Memory mirror: maps collection keys to the last arrays loaded from SQLite.
 * Keeps hydration O(1) for collection reads before effects run.
 */
export const dbMirror: Record<string, any[]> = {};

export function mirrorSet(key: string, rows: any[]): void {
  dbMirror[key] = rows;
}

/** Group flat child rows (case_id-keyed) into the per-case maps state uses. */
export function groupByCase<T extends { case_id: string }>(rows: T[]): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const r of rows) (out[r.case_id] ||= []).push(r);
  return out;
}

/** AttachmentRow (entity-keyed, DB column names) → per-case CaseAttachment map.
 *  Sync version for inline rows; external blobs load through
 *  `attachmentRowsToMirror` in db/attachmentStore. */
export function attachmentsByCase(rows: any[]): Record<string, any[]> {
  const out: Record<string, any[]> = {};
  for (const r of rows) {
    (out[r.entity_id] ||= []).push(attachmentRowToCaseAttachment(r, r.data_url || ''));
  }
  return out;
}

/**
 * Loads every collection from SQLite into the boot mirror, marking the sync
 * effect dirty so DB and mirror stay coherent. Safe pre-boot.
 */
export function hydrateAllFromDb(): boolean {
  const span = startSpan('hydrateAllFromDb');
  try {
    return hydrateAllFromDbInner();
  } finally {
    endSpan(span, 'hydrateAllFromDb');
  }
}

function hydrateAllFromDbInner(): boolean {
  if (!isDatabaseReady()) return false;
  try {
    mirrorSet('cases', casesRepo.all());
    mirrorSet('labs', labsRepo.all());
    mirrorSet('caseTypes', caseTypesRepo.all());
    mirrorSet('invoices', invoicesRepo.all());
    mirrorSet('advancePayments', advancePaymentsRepo.all());
    mirrorSet('accountAdjustments', adjustmentsRepo.all());
    mirrorSet('journalEntries', journalRepo.all());
    mirrorSet('notifications', notificationsRepo.all());
    // Hidden accounts (shipped service admin) never enter app state.
    mirrorSet('users', usersRepo.all().filter((u) => !(u as any).is_hidden));
    mirrorSet('templates', caseTemplatesRepo.all());
    mirrorSet('savedVouchers', vouchersRepo.all());
    // `auditEvents` and `caseAttachments` are NOT hydrated here: they carry
    // the heavy JSON/base64 rows and load right after first paint (AppContext
    // deferred hydration). Reading them before paint slowed every launch.
    mirrorSet('labContacts', labContactsRepo.all());
    mirrorSet('labAddresses', labAddressesRepo.all());
    mirrorSet('pricingOverrides', labPricingOverridesRepo.all());
    mirrorSet('labReviews', labReviewsRepo.all());
    mirrorSet('doctorPreferences', doctorPreferredLabsRepo.all());
    mirrorSet('caseNotes', groupByCase(caseNotesRepo.all()) as any);
    mirrorSet('reconciliationItems', reconciliationRepo.all());
    return true;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn('[cutover] hydration unavailable:', e);
    return false;
  }
}

/** Hydrate from the boot mirror, else read the repo directly (fallback safe when engine not booted, e.g. tests). */
export function dbRows<T>(key: string, read: () => T): T {
  if (dbMirror[key]) return dbMirror[key] as T;
  try {
    return read();
  } catch {
    return undefined as unknown as T;
  }
}
