/**
 * The catalog's per-tooth flag, resolved in exactly one place.
 *
 * `needs_teeth` is deliberately OPTIONAL on the domain type. Migration 021 adds
 * the column with `NOT NULL DEFAULT 1`, so every row that existed before it
 * carries 1, but a hand-built CaseType, a partial payload, or a row that came
 * from state without the property has nothing at all. Both of those must read
 * as "required" — that is the behaviour every product had before the flag
 * existed — so the absent case is never treated as an opt-out.
 *
 * There are two separate resolutions, and conflating them is how this drifts:
 *
 *   1. WHAT THE PRODUCT IS — `catalogNeedsTeeth(row)`, from the catalog.
 *      Drives whether the case wizard may skip charting.
 *   2. WHAT THE CASE ACTUALLY IS — `caseHasChartedTeeth(case)`, from the
 *      committed teeth array. Drives every printed/ledger surface.
 *
 * Outputs deliberately use (2), not (1): a product flagged "no teeth" commits
 * an EMPTY teeth array, so the outputs stay correct without knowing about the
 * catalog flag at all. That contract only holds if the wizard commits
 * emptiness, so the two resolutions are named here together and nowhere else.
 */

/** The catalog shape this helper reads. Structural, so partials still typecheck. */
export interface ToothRequirementFlag {
  needs_teeth?: boolean | null;
}

/** A case's committed charting. Only the teeth array matters here. */
export interface ChartedCase {
  selected_teeth?: number[] | null;
}

/**
 * Whether a catalog product is per-tooth work.
 *
 * Absent, null, or otherwise-not-false means REQUIRED. Only an explicit
 * `false` is an opt-out — that is the single value the operator can set in
 * CatalogView and the only one migration 021 writes as 0.
 */
export function catalogNeedsTeeth(catalog: ToothRequirementFlag | null | undefined): boolean {
  return catalog?.needs_teeth !== false;
}

/**
 * Encode the flag for SQLite.
 *
 * Anything that is not exactly `false` stores 1. This is the inverse of
 * `catalogNeedsTeeth` and must stay its exact mirror: if the two ever disagree,
 * a round-trip through the database flips the product's meaning.
 */
export function toStoredNeedsTeeth(value: boolean | null | undefined): 0 | 1 {
  return value === false ? 0 : 1;
}

/**
 * Decode the flag read back from SQLite.
 *
 * Lives beside `toStoredNeedsTeeth` rather than being spelled out at each read
 * site, because the raw column is an INTEGER that may be 1, 0, or — on a row
 * written before migration 021 or by a legacy importer — NULL. `=== 0` is the
 * ONLY opt-out; NULL and any unexpected value read as required, which is the
 * pre-021 behaviour. Reading it as `!!value` would make a NULL row skip teeth
 * charting.
 */
export function fromStoredNeedsTeeth(value: number | null | undefined): boolean {
  return value !== 0;
}

/**
 * Whether a committed case carries tooth charting.
 *
 * This is the rule every output surface uses to decide whether to print teeth,
 * a shade, an odontogram, or a per-unit line. It reads the CASE, never the
 * catalog, so a slip, invoice, lab card and ledger entry cannot disagree with
 * each other or with what the operator actually charted.
 */
export function caseHasChartedTeeth(kase: ChartedCase | null | undefined): boolean {
  return Array.isArray(kase?.selected_teeth) && kase.selected_teeth.length > 0;
}

/**
 * Billable units for a product.
 *
 * Work that is not per-tooth (a retainer) has no charting to count, but it is
 * still one billable unit of lab work — not zero. Printing "0" would read as a
 * charting failure on a case that is complete.
 */
export function billableUnits(kase: ChartedCase | null | undefined): number {
  return caseHasChartedTeeth(kase) ? kase!.selected_teeth!.length : 1;
}

/* ------------------------------------------------------------------ */
/*  Billing basis                                                      */
/* ------------------------------------------------------------------ */

/**
 * How a catalogue base price is counted, as a closed set.
 *
 * `unit_basis` on the catalogue is free text typed by the operator
 * ('per unit', 'per 3-unit span', 'per arch (complete set = 2× base price)'),
 * so no pricing code may switch on the raw string. This is the single
 * normalisation; anything absent or unrecognised falls back to `per_tooth`,
 * which is exactly how every product was priced before the field existed.
 */
export type BillingBasis =
  | 'per_tooth'
  | 'per_arch'
  | 'per_span'
  | 'per_implant'
  | 'per_stage'
  | 'per_case';

/** The catalogue shape the basis resolver reads. Structural, so partials typecheck. */
export interface BillingBasisFlag {
  unit_basis?: string | null;
}

/** A case being priced: its charting plus the product's billing basis. */
export interface BilledCase extends ChartedCase, BillingBasisFlag {}

/** A bridge that names no span size is conventionally a 3-unit span. */
const DEFAULT_SPAN_SIZE = 3;

/**
 * Normalise the catalogue's free-text `unit_basis` into `BillingBasis`.
 *
 * The phrases are matched by their distinguishing word, not their exact
 * wording, so an operator who edits 'per arch (complete set = 2× base price)'
 * down to 'per arch' keeps the behaviour. Order matters: 'per 3-unit span'
 * contains 'unit', so span is tested before the per-tooth fallback.
 */
export function resolveBillingBasis(catalog: BillingBasisFlag | null | undefined): BillingBasis {
  const text = (catalog?.unit_basis ?? '').trim().toLowerCase();
  if (!text) return 'per_tooth';
  if (text.includes('arch')) return 'per_arch';
  if (text.includes('span')) return 'per_span';
  if (text.includes('stage') || text.includes('tray')) return 'per_stage';
  if (text.includes('implant')) return 'per_implant';
  if (text.includes('case') || text.includes('flat')) return 'per_case';
  return 'per_tooth';
}

/** The span size named in the basis ('per 2-unit span' → 2), defaulting to 3. */
function spanSizeOf(catalog: BillingBasisFlag | null | undefined): number {
  const match = /(\d+)\s*[- ]?\s*unit/.exec(catalog?.unit_basis ?? '');
  const size = match ? Number(match[1]) : DEFAULT_SPAN_SIZE;
  return Number.isFinite(size) && size >= 1 ? size : DEFAULT_SPAN_SIZE;
}

/** Which arch an FDI tooth belongs to; anything outside 11–48 is ignored. */
function archOf(tooth: number): 'upper' | 'lower' | null {
  const quadrant = Math.floor(tooth / 10);
  if (quadrant === 1 || quadrant === 2) return 'upper';
  if (quadrant === 3 || quadrant === 4) return 'lower';
  return null;
}

/**
 * How many base-price units a case is, honouring the product's billing basis.
 *
 * This is the PRICING count, distinct from `billableUnits` above, which is the
 * printed/output unit count shared by every slip, invoice and ledger surface
 * and must keep meaning "teeth on the case". Here:
 *
 *   - per tooth / per implant → one unit per charted tooth (the historic rule);
 *   - per arch → the number of distinct arches charted, 1–2 (a complete denture
 *     set is two arches = 2× base);
 *   - per span → charted teeth grouped into spans of the size the basis names;
 *   - per case → one unit;
 *   - per stage → one unit: the aligner panel owns the stage count and
 *     multiplies it itself.
 *
 * An empty chart floors at one unit, matching `billableUnits` and the price
 * effect's old `Math.max(1, …)`: a product with no charting is still one piece
 * of lab work, never a zero-value case.
 */
export function billingUnitsForCase(kase: BilledCase | null | undefined): number {
  const teeth = caseHasChartedTeeth(kase) ? kase!.selected_teeth! : [];

  switch (resolveBillingBasis(kase)) {
    case 'per_arch': {
      const arches = new Set(
        teeth.map(archOf).filter((arch): arch is 'upper' | 'lower' => arch !== null),
      );
      return Math.min(2, Math.max(1, arches.size));
    }
    case 'per_span':
      return Math.max(1, Math.ceil(teeth.length / spanSizeOf(kase)));
    case 'per_case':
    case 'per_stage':
      return 1;
    case 'per_implant':
    case 'per_tooth':
    default:
      return Math.max(1, teeth.length);
  }
}
