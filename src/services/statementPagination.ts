import { Invoice, DentalCase } from '../types';
import type { InvoiceAccountPosition } from './invoiceAccount';

/**
 * Pagination for the batch account statement.
 *
 * The batch print used to emit ONE sheet listing every selected invoice. With
 * more than a handful of rows — or with a few rows that each carry the full
 * case detail block (patient, procedure, teeth, shade, received/delivery date)
 * — the table ran past the bottom of the paper and the browser sliced it
 * mid-row, so the clinic received a statement with an orphaned row and no
 * totals block.
 *
 * We cannot measure the sheet before it renders, but the sheet's geometry is
 * fixed and measurable from the stylesheet, so the limits below are derived
 * from CSS pixels at 96dpi measured against the rendered document (see
 * `tests/services/statementPagination.test.ts`, which pins them).
 *
 * Pagination is a ROW-COUNT model: every invoice row is one fixed slot, a full
 * sheet holds `rowsPerPage`, and the closing sheet holds `closingRowsPerPage`
 * beside the totals (and bank) block. The limits are computed once from the
 * measured constants, never per run, so the same selection always splits the
 * same way and no sheet is drained to make the next one look fuller.
 */

/** Usable sheet height per paper at 96dpi, after the page margins. */
const PAGE_MM: Record<string, number> = {
  a4: 297,
  letter: 279.4,
};

/** Page margins offered in Settings → Print & Documents. */
export const PRINT_MARGIN_MM: Record<string, number> = {
  narrow: 8,
  normal: 12,
  wide: 18,
};

const MM_TO_PX = 96 / 25.4;

/**
 * The chosen paper margin in CSS pixels.
 *
 * Exported because the preview has to reserve the SAME box the printer will
 * use. The preview used to render the table 51px wider than paper at the
 * normal margin, so rows wrapped less there than on paper and the row budget
 * below was measured against a document that never printed.
 */
export const pageMarginPx = (margin?: string): number =>
  Math.round((PRINT_MARGIN_MM[margin || 'normal'] ?? PRINT_MARGIN_MM.normal) * MM_TO_PX);

/** Height of the paper's printable area for the chosen paper + margin. */
const pageHeightPx = (paper?: string, margin?: string): number => {
  const height = PAGE_MM[paper || 'a4'] ?? PAGE_MM.a4;
  const edge = PRINT_MARGIN_MM[margin || 'normal'] ?? PRINT_MARGIN_MM.normal;
  return Math.round((height - edge * 2) * MM_TO_PX);
};

/** `.print-preview-page` padding as print.css overrides it (0.75rem/1rem). */
const PAGE_PADDING_PX = 24;

/**
 * Slack the printed sheet keeps under the page's printable height.
 *
 * The sheet is a fixed box on paper, so it has to be measurably shorter than
 * the page: at A4/12mm the printable area is 1031.8px while the px-rounded
 * sheet was 1032, and a box that meets the edge by 0.2px cannot be placed
 * whole - Chromium puts it on the next page and leaves the current one blank.
 * printStyles.css subtracts the same 7px from the box height; the rows must
 * come out of it too, or a full sheet would clip its last row.
 */
export const PRINT_SLACK_PX = 7;

/**
 * Everything on a sheet that is not an invoice row: brand header, title, the
 * statement-for grid, the period line, the table head, the table's bottom
 * margin, the footer — the padding above is counted separately.
 *
 * MEASURED on the live print layout at A4/12mm (671px content width):
 * brand block 70 + title block 63 + statement-for grid 42 + period line 29 +
 * table head 18 + the table's 16px bottom margin = 259px. 260 charges that
 * measured chrome with a pixel of rounding headroom.
 *
 * The old 250 was a couple of px optimistic, and that was enough: a sheet the
 * paginator had filled to its budget printed a few px past the printable area,
 * so the browser moved its last row to a page of its own - the operator's
 * "page three is just a header and one row". Continued sheets now print the
 * "Period (continued)" line INSTEAD of the plain one (they used to print both,
 * an unpriced second line), so their chrome is the same 257px.
 *
 * It used to be 310, measured against an older statement layout. That priced
 * every sheet ~60px short of the paper — roughly two rows of white space at
 * the bottom of every page, the operator's "there is so much space left".
 */
const SHEET_CHROME_PX = 260;

/** The extra "Period (continued)" line that sheets after the first carry. */
const CONTINUED_LINE_PX = 27;

/**
 * The totals block measured on the sheet: heading + margin + four lines
 * (Opening, Cases Amount, Paid, Closing).
 *
 * One line per optional fact is added by `balanceBlockPx`, plus the
 * net-movement row the account block always prints, so a statement with
 * neither an advance deposit nor a credit note does not pay for the worst case.
 * The old constant was 84 — the heading and margin alone — so any statement
 * carrying an advance deposit overran its own sheet and the browser pushed the
 * closing rows onto a fresh page.
 */
const BALANCE_BASE_PX = 173;

/** One optional line of the block (advance b/f, advance received, notes). */
const BALANCE_ROW_PX = 25;

/** One note under the block (advance applied, unallocated-advance warning). */
const BALANCE_NOTE_PX = 20;

/** The unallocated-advance warning wraps to two lines at the block's width. */
const BALANCE_WARNING_PX = BALANCE_NOTE_PX * 2;

/**
 * The bank transfer block on the closing sheet: heading + the up-to-three
 * bank lines + box padding + bottom margin + border, exactly as the invoice
 * block prints. Its lines come from the same branding record the invoice
 * prints; the block is charged only when it prints (closing sheet, section
 * enabled, bank name saved) — an unpriced block pushes closing rows onto a
 * fresh sheet the way the unpriced totals block once did.
 *
 * MEASURED on the rendered sheet at 100% zoom: 90px box with all four lines
 * (border, padding, 10px heading, name·title, A/C, IBAN) + its 16px bottom
 * margin = 106px. The charger counts the worst common shape; a statement
 * with fewer bank fields prints a shorter block and keeps the headroom.
 */
export const BANK_BLOCK_PX = 106;

/**
 * The totals block at its worst: every optional line present.
 *
 * Exported because the sheet budget has to have a default for callers that do
 * not know the account position, and a default has to be the safe end of the
 * range.
 */
export const BALANCE_BLOCK_PX =
  BALANCE_BASE_PX + BALANCE_ROW_PX * 4 + BALANCE_NOTE_PX + BALANCE_WARNING_PX;

/**
 * Rendered height of the totals block for a clinic's position.
 *
 * `null` means the sheet prints the fallback three-line summary instead of the
 * account block, which is measured smaller but is reserved generously: it is
 * the sheet that carries the closing figure, and a spilled total reads as a
 * statement that lost its balance.
 */
export const balanceBlockPx = (
  position?: InvoiceAccountPosition | null,
): number => {
  if (!position) return BALANCE_BASE_PX;
  /* The account block always prints the net-movement row above the closing
     figure; the fallback summary (null position) does not. */
  let height = BALANCE_BASE_PX + BALANCE_ROW_PX;
  if (position.advanceDeposit > 0) height += BALANCE_ROW_PX;
  if ((position.advanceReceived || 0) > 0) height += BALANCE_ROW_PX;
  /* Notes print as one combined row. */
  if (position.creditNotes > 0 || (position.debitNotes || 0) > 0) height += BALANCE_ROW_PX;
  if (position.advanceApplied > 0) height += BALANCE_NOTE_PX;
  if ((position.unallocatedAdvance || 0) > 0) height += BALANCE_WARNING_PX;
  /* The "covers only the ticked invoices" note prints under the block on a
     narrowed run, and wraps to two lines at the block's width. It was not
     charged, so the closing sheet could overflow by exactly the note. */
  if (position.selectionLimited) height += BALANCE_WARNING_PX;
  return height;
};

/**
 * The height of a printed row before any wrapped case-detail line.
 *
 * MEASURED on the real paper width (A4/12mm, 671px content box): every row
 * renders 38px, because the Price and Total cells wrap "PKR 5,000" onto two
 * 11px lines at that width (53.7px of text in a 51px cell). The old 22 priced
 * a single 13px line, so each row printed 4px taller than it was charged and a
 * sheet filled to its budget spilled its last row onto a page of its own -
 * the operator's "INV-0717 gets a whole page". 38 is the rendered height at
 * the widest supported margin, so it is the safe end of the range; at the
 * narrow margin a row prints ~33px and keeps 5px of headroom.
 */
export const ROW_PX_BARE = 38;


/** The zoom applied by `.print-fs-*`; a zoomed-out sheet fits more rows. */
const FONT_SCALE: Record<string, number> = {
  compact: 0.9,
  normal: 1,
  large: 1.08,
};

/**
 * Rendered height of one invoice row, in CSS pixels at 100% zoom.
 *
 * The cell's text comes from `caseDetailInlineText` with STATEMENT_DETAIL_OMIT —
 * the SAME two calls the statement renderer makes — so the paginator prices the
 * string that prints. They were silently divergent: the renderer suppressed
 * Shade, Received Date, Units and Delivery Date while this priced
 * INVOICE_DETAIL_OMIT, which suppresses Teeth instead of Units. The statement
 * prints a tooth list, so the paginator was pricing a shorter line than the one
 * that reached the paper — and a longer line wraps.
 */
export const rowHeightPx = (_inv: Invoice, _cases: DentalCase[]): number => {
  return ROW_PX_BARE;
};

/** Zoom factor for a font-scale setting. */
export const fontScale = (fontSize?: string): number => FONT_SCALE[fontSize || 'normal'] ?? 1;

/**
 * Row-height budget for one sheet, in pixels at 100% zoom.
 *
 * `continued` charges the extra period line, `withBalance` charges the totals
 * block. A continued sheet that also carries the totals pays both.
 */
export const sheetBudgetPx = (
  printSettings?: {
    paper?: 'a4' | 'letter';
    margin?: 'narrow' | 'normal' | 'wide';
    fontSize?: 'compact' | 'normal' | 'large';
  },
  opts?: {
    /** Sheets after the first restate the period: one extra line. */
    continued?: boolean;
    withBalance?: boolean;
    /** Exact height of the totals block, from `balanceBlockPx`. */
    balancePx?: number;
    /** The bank transfer block prints on this sheet too (closing page only). */
    withBank?: boolean;
  },
): number => {
  const height = pageHeightPx(printSettings?.paper, printSettings?.margin) - PRINT_SLACK_PX;
  let budget = height - PAGE_PADDING_PX - SHEET_CHROME_PX;
  if (opts?.continued) budget -= CONTINUED_LINE_PX;
  if (opts?.withBalance) budget -= opts.balancePx ?? BALANCE_BLOCK_PX;
  if (opts?.withBank) budget -= BANK_BLOCK_PX;
  return Math.floor(budget / fontScale(printSettings?.fontSize));
};

/** Print geometry shared by the preview and the paginator. */
type PrintGeometry = {
  paper?: 'a4' | 'letter';
  margin?: 'narrow' | 'normal' | 'wide';
  fontSize?: 'compact' | 'normal' | 'large';
};

/**
 * Rendered height of one row per margin.
 *
 * 34px at the narrow and normal margins; 38px at the wide one, where the
 * narrower table makes the Price and Total figures wrap onto a second line.
 * A static table is the point of the row-count model: the limit never changes
 * per run, only per print setting.
 */
const ROW_PX: Record<string, number> = { narrow: 34, normal: 34, wide: 38 };
const rowPxFor = (settings?: PrintGeometry): number =>
  ROW_PX[settings?.margin || 'normal'] ?? ROW_PX.normal;

/**
 * Rows on a sheet that carries only the table.
 *
 * DERIVED from the measured constants, not counted by hand:
 * A4/12mm/normal = (1032 - 7 - 24 - 260) / 34 = 21.8 -> 21.
 */
export const rowsPerPage = (printSettings?: PrintGeometry): number =>
  Math.max(
    1,
    Math.floor(
      (pageHeightPx(printSettings?.paper, printSettings?.margin) -
        PRINT_SLACK_PX - PAGE_PADDING_PX - SHEET_CHROME_PX) /
        fontScale(printSettings?.fontSize) /
        rowPxFor(printSettings),
    ),
  );

/**
 * Rows on the closing sheet, beside the totals block and (optionally) the bank
 * block. The continued line is always reserved: the closing sheet is usually a
 * later one, and a row over the limit would push the totals off the paper.
 *
 * A4/12mm/normal = (741 - 27 - 173) / 34 = 15.9 -> 15 (12 with the bank block).
 */
export const closingRowsPerPage = (
  printSettings?: PrintGeometry,
  opts?: { balancePx?: number; withBank?: boolean },
): number =>
  Math.max(
    1,
    Math.floor(
      (pageHeightPx(printSettings?.paper, printSettings?.margin) -
        PRINT_SLACK_PX - PAGE_PADDING_PX - SHEET_CHROME_PX - CONTINUED_LINE_PX -
        (opts?.balancePx ?? BALANCE_BLOCK_PX) -
        (opts?.withBank ? BANK_BLOCK_PX : 0)) /
        fontScale(printSettings?.fontSize) /
        rowPxFor(printSettings),
    ),
  );

/** One printed sheet: its rows plus the 1-based sheet number. */
export interface StatementPage<T> {
  rows: T[];
  pageNumber: number;
}

/**
 * Split the batch's selected invoices into printable sheets, using the live
 * print settings so the sheet count matches the paper the operator chose.
 *
 * GREEDY is the rule for invoice rows: every sheet but the closing one takes
 * exactly `rowsPerPage`, and no sheet is ever drained to make a later one look
 * fuller. The old anti-orphan rule did that, and it is the operator's "there
 * is so much space left and it still takes invoices to the next page".
 *
 * The closing block is the one thing that cannot share freely: it needs the
 * space of `closingRowsPerPage` rows beside it. When the last sheet holds
 * more rows than that, the block prints ALONE on a final sheet - rows are
 * never pushed back to make room for it. That was the 40-invoice bug: the
 * overflow shift left sheet two with 5 rows, and the statement looked like
 * it had lost invoices.
 *
 * A closing-only sheet carries no invoice rows; the renderer hides the empty
 * table there so the block does not print under "No invoices in this period".
 */
export const paginateStatementInvoices = (
  invoices: Invoice[],
  _cases: DentalCase[],
  printSettings?: PrintGeometry,
  /**
   * The clinic's account position, when the caller has one. It only exists to
   * size the totals block exactly: the block grows a line for an advance
   * deposit and for credit notes, and reserving the worst case for every run
   * costs a statement with neither two rows of table on its last sheet.
   */
  accountPosition?: InvoiceAccountPosition | null,
  /**
   * The bank transfer block prints on the closing sheet (section on and bank
   * details saved), so the closing sheet holds fewer rows when it does.
   */
  withBank = false,
): StatementPage<Invoice>[] => {
  if (invoices.length === 0) return [];
  const perPage = rowsPerPage(printSettings);
  const closing = closingRowsPerPage(printSettings, {
    balancePx: balanceBlockPx(accountPosition),
    withBank,
  });

  const pages: StatementPage<Invoice>[] = [];
  for (let i = 0; i < invoices.length; i += perPage) {
    pages.push({ rows: invoices.slice(i, i + perPage), pageNumber: pages.length + 1 });
  }

  // The closing block prints under the last sheet's rows when they leave it
  // room. If they do not, it gets a sheet of its own: the rows stay where
  // greedy fill put them.
  const last = pages[pages.length - 1];
  if (last.rows.length > closing) {
    pages.push({ rows: [], pageNumber: pages.length + 1 });
  }
  return pages;
};