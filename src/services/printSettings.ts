/**
 * Global print settings — how every printed document behaves app-wide
 * (paper size, margins, font scale, logo placement). Stored in SQLite via
 * the settingsRepo (`print` namespace). Per-document *section* toggles belong
 * to each print dialog; this only governs the shared page layout.
 *
 * Persistence contract (B1/F1 regression — do not regress): settingsRepo.get()
 * returns the ALREADY-PARSED value (repos.ts JSON.parses the column), so a
 * load must NOT parse again, and a save must hand set() the OBJECT (set()
 * stringifies). Rows written by the old double-encoding bug (a JSON string
 * handed to set() → stringified twice) are tolerated on read and healed by
 * the next save.
 */
import { settingsRepo } from '../db/repos';
import { ACCOUNT_BALANCE_ROWS, isAccountBalanceRow } from './printSections';

export interface PrintSettings {
  paper: 'a4' | 'letter';
  margin: 'narrow' | 'normal' | 'wide';
  fontSize: 'compact' | 'normal' | 'large';
  showLogo: boolean;
  logoPosition: 'left' | 'center' | 'right';
  /** Job slip physical style: compact 100×95mm bag tag or the full-page lab card. */
  jobSlipStyle: 'compact' | 'full';
}

export const DEFAULT_PRINT_SETTINGS: PrintSettings = {
  paper: 'a4',
  margin: 'normal',
  fontSize: 'normal',
  showLogo: true,
  logoPosition: 'left',
  jobSlipStyle: 'compact',
};

const KNOWN_KEYS = new Set(Object.keys(DEFAULT_PRINT_SETTINGS) as (keyof PrintSettings)[]);

/** The values each field may hold. A stored value outside its set is dropped
 *  to the default: PrintTab indexes maps with these strings, so "A3" or
 *  "huge" rendered undefined/NaN in the preview and hint (08-009). */
const PRINT_ENUMS: Partial<Record<keyof PrintSettings, readonly string[]>> = {
  paper: ['a4', 'letter'],
  margin: ['narrow', 'normal', 'wide'],
  fontSize: ['compact', 'normal', 'large'],
  logoPosition: ['left', 'center', 'right'],
  jobSlipStyle: ['compact', 'full'],
};

/** One value is kept only when it is the type and member its field allows. */
function isAllowed<K extends keyof PrintSettings>(key: K, value: unknown): value is PrintSettings[K] {
  const allowed = PRINT_ENUMS[key];
  if (allowed) return typeof value === 'string' && allowed.includes(value);
  return typeof value === typeof DEFAULT_PRINT_SETTINGS[key];
}

/** Coerce one already-parsed (or legacy double-encoded) value into settings. */
function coerce(parsed: unknown): PrintSettings {
  // Legacy double-encoded rows arrive as a string that still needs one parse.
  if (typeof parsed === 'string') {
    try { return coerce(JSON.parse(parsed)); } catch { return { ...DEFAULT_PRINT_SETTINGS }; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...DEFAULT_PRINT_SETTINGS };
  }
  // Keep only known keys with legal values — dead/stale keys must not survive.
  const out: PrintSettings = { ...DEFAULT_PRINT_SETTINGS };
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const key = k as keyof PrintSettings;
    if (KNOWN_KEYS.has(key) && isAllowed(key, v)) {
      (out as unknown as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

export function loadPrintSettings(): PrintSettings {
  try {
    const stored = settingsRepo.get('print', 'settings');
    if (stored !== undefined) {
      return coerce(stored);
    }
  } catch { /* fall through to defaults */ }
  return { ...DEFAULT_PRINT_SETTINGS };
}

export function savePrintSettings(settings: PrintSettings): void {
  // Sanitize at the write boundary too: a caller that hands over an unknown
  // enum (voice, a stale form) must not persist a value every reader drops.
  settingsRepo.set('print', 'settings', coerce(settings));
}

/**
 * Which sections a document kind prints. This is the real "invoice printing
 * setting": the invoice dialog, batch printing and Settings → Print all read
 * the same stored list, so what you preview is exactly what comes out of the
 * printer — one source of truth instead of per-dialog local state.
 */
export { ACCOUNT_BALANCE_ROWS, isAccountBalanceRow } from './printSections';
export function loadDocumentSections(kind: string, fallback: string[]): string[] {
  try {
    let stored: unknown = settingsRepo.get('print', `sections_${kind}`);
    // Legacy double-encoded row: one extra parse.
    if (typeof stored === 'string') {
      try { stored = JSON.parse(stored); } catch { stored = null; }
    }
    if (Array.isArray(stored)) {
      // Lists written before the account summary was split into rows carry the
      // retired `balanceSummary` id; expand it onto the rows in catalog order
      // (the filter below dedupes and orders to the document's order). The
      // separate credit/debit note rows are now one `adjustments` row - a list
      // that printed either printed both figures, so it keeps printing them.
      const expanded = stored.flatMap((id) =>
        id === 'balanceSummary'
          ? [...ACCOUNT_BALANCE_ROWS]
          : id === 'creditNotes' || id === 'debitNotes'
            ? ['adjustments']
            : [id],
      );
      // Keep the stored order of known sections; unknown ids are dropped.
      return fallback.filter((id) => expanded.includes(id));
    }
  } catch { /* fall through to the shipped default */ }
  return [...fallback];
}

export function saveDocumentSections(kind: string, sections: string[]): void {
  settingsRepo.set('print', `sections_${kind}`, sections);
}

/**
 * One account-summary row that joined the catalog after lists were being
 * saved. Same problem as the statement bank block below: a stored list
 * without the id cannot say whether it predates the row or excluded it on
 * purpose. The marker records the deliberate exclusion, and adoption only
 * happens while the operator has not made one.
 */
const rowMarkerKey = (kind: string, row: string) => `sections_${kind}_${row}`;

/** Record that the operator did (or no longer did) untick one summary row. */
export function setAccountRowExcluded(kind: string, row: string, excluded: boolean): void {
  settingsRepo.set('print', rowMarkerKey(kind, row), excluded ? 'off' : 'on');
}

function isAccountRowExcluded(kind: string, row: string): boolean {
  try {
    return String(settingsRepo.get('print', rowMarkerKey(kind, row)) ?? '') === 'off';
  } catch { return false; }
}

/**
 * Carry `row` onto a stored list that printed its parent (`inheritFrom`),
 * in catalog order, and persist it. No-op when the list already has the row,
 * when it was deliberately excluded, or when the parent was never printed.
 */
function adoptAccountRow(
  kind: string,
  stored: string[],
  fallback: string[],
  row: string,
  inheritFrom: string,
): string[] {
  if (stored.includes(row) || isAccountRowExcluded(kind, row) || !stored.includes(inheritFrom)) {
    return stored;
  }
  const adopted = fallback.filter((id) => id === row || stored.includes(id));
  saveDocumentSections(kind, adopted);
  return adopted;
}

/**
 * The statement's `bank` section was added after `sections_statement` rows
 * were being written, so a stored list without the id cannot distinguish
 * "saved before the option existed" from "saved with the block deliberately
 * excluded". A reload must not resurrect a block the operator unticked, so a
 * deliberate exclusion is recorded as its own marker row:
 *
 * - marker `off`      → the operator excluded it; never re-adopted.
 * - marker `on`/none  → adopt `bank` the moment the data that feeds the block
 *   (a saved bank name) exists, and persist the adoption so Settings and the
 *   print surfaces all read the same list.
 */
const BANK_MARKER_KEY = 'sections_statement_bank';

export function setStatementBankExcluded(excluded: boolean): void {
  settingsRepo.set('print', BANK_MARKER_KEY, excluded ? 'off' : 'on');
}

export function isStatementBankExcluded(): boolean {
  try {
    return String(settingsRepo.get('print', BANK_MARKER_KEY) ?? '') === 'off';
  } catch { return false; }
}

/**
 * Stored statement sections with the bank option adopted onto lists that
 * predate it (`hasBankData` = a bank name is saved on the branding record).
 * No-op when already present, deliberately excluded, or nothing to show.
 */
export function loadStatementSectionsAdoptingBank(fallback: string[], hasBankData: boolean): string[] {
  const stored = adoptAccountRow(
    'statement',
    loadDocumentSections('statement', fallback),
    fallback,
    'advanceReceived',
    'cashPaid',
  );
  if (stored.includes('bank') || isStatementBankExcluded() || !hasBankData) return stored;
  const adopted = [...stored, 'bank'];
  saveDocumentSections('statement', adopted);
  return adopted;
}

/**
 * Record the deliberate-exclusion markers for one section-list edit.
 *
 * A stored list without a late-added section cannot say whether it predates
 * the section or excluded it on purpose; the marker is the tiebreaker. Every
 * surface that edits the list must write the same marker on the same
 * transition - Settings -> Print wrote none for `bank`, so an untick there was
 * silently re-adopted by the next statement load.
 */
export function recordSectionMarkers(kind: string, prev: string[], next: string[]): void {
  if (kind === 'invoice') {
    const had = prev.some(isAccountBalanceRow);
    const has = next.some(isAccountBalanceRow);
    if (had && !has) setInvoiceSummaryExcluded(true);
    else if (has) setInvoiceSummaryExcluded(false);
  }
  if (kind !== 'statement') return;
  const transitions: [string, (excluded: boolean) => void][] = [
    ['bank', setStatementBankExcluded],
    ['advanceReceived', (excluded) => setAccountRowExcluded('statement', 'advanceReceived', excluded)],
  ];
  for (const [id, record] of transitions) {
    const had = prev.includes(id);
    const has = next.includes(id);
    if (had && !has) record(true);
    else if (has) record(false);
  }
}

/**
 * The invoice's account summary (opening balance / this invoice / closing)
 * joined the invoice section catalog later than operators had started saving
 * lists, exactly like the statement bank block above.
 *
 * Old lists lack the four row ids even though the block used to print as part
 * of `totals` — so a plain reload would silently remove a figure from every
 * invoice. Adoption is limited to lists that DID print the block (they carry
 * `totals`), which preserves the previous paper exactly. Once the operator
 * unticks every summary row, the marker stops them being resurrected.
 */
const INVOICE_SUMMARY_MARKER_KEY = 'sections_invoice_balanceSummary';

export function setInvoiceSummaryExcluded(excluded: boolean): void {
  settingsRepo.set('print', INVOICE_SUMMARY_MARKER_KEY, excluded ? 'off' : 'on');
}

export function isInvoiceSummaryExcluded(): boolean {
  try {
    return String(settingsRepo.get('print', INVOICE_SUMMARY_MARKER_KEY) ?? '') === 'off';
  } catch { return false; }
}

/**
 * Stored invoice sections with the account summary rows adopted onto lists
 * that predate them. No-op when already present, deliberately excluded, or
 * when the list never printed the block (no `totals`).
 */
export function loadInvoiceSectionsAdoptingSummary(fallback: string[]): string[] {
  const loaded = loadDocumentSections('invoice', fallback);
  const stored = loaded.some(isAccountBalanceRow)
    ? adoptAccountRow('invoice', loaded, fallback, 'advanceReceived', 'cashPaid')
    : loaded;
  if (stored.some(isAccountBalanceRow) || isInvoiceSummaryExcluded() || !stored.includes('totals')) {
    return stored;
  }
  // Insert in catalog order, not at the end: the print dialog and Settings
  // must list the rows where every other invoice knows them.
  const adopted = fallback.filter((id) => isAccountBalanceRow(id) || stored.includes(id));
  saveDocumentSections('invoice', adopted);
  return adopted;
}
