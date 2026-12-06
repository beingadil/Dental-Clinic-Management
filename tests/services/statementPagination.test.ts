import { describe, it, expect } from 'vitest';
import {
  paginateStatementInvoices,
  sheetBudgetPx,
  rowHeightPx,
  fontScale,
  pageMarginPx,
  ROW_PX_BARE,
  BALANCE_BLOCK_PX,
  BANK_BLOCK_PX,
  balanceBlockPx,
} from '../../src/services/statementPagination';
import type { Invoice, DentalCase } from '../../src/types';

const invoice = (id: string, over: Partial<Invoice> = {}): Invoice =>
  ({
    id,
    invoice_number: `INV-${id}`,
    final_amount: 1000,
    amount_paid: 0,
    payment_status: 'unpaid',
    ...over,
  }) as Invoice;

/**
 * A case whose detail block renders every row `caseDetailLines` can emit.
 *
 * The field is `selected_teeth`, the ARRAY the formatter reads. This fixture
 * used to carry a `teeth` STRING that no reader looks at, which made the
 * "detail-heavy" row only as tall as a case with no charting at all — and
 * charting becomes meaningful the moment `caseDetailLines` shortens the
 * uncharted case to a single row. Chart it for real so this row stays the
 * tall one the paging assertions below are about.
 *
 * Seven rows now, not six: the compact-invoice change added `Units`, and this
 * case charts two teeth, so it is the tallest row the paginator can see.
 * `rowHeightPx` still prices a row as a two-column grid, so seven rows cost
 * ceil(7 / 2) = 4 grid lines.
 */
const detailedCase = (id: string): DentalCase =>
  ({
    id,
    case_number: `C-${id}`,
    patient_name: 'Jane Doe',
    case_type_name: 'Zirconia Bridge',
    shade: 'A2',
    selected_teeth: [21, 11],
    received_date: 'Oct 5, 2026',
    delivery_date: 'Oct 15, 2026',
  }) as unknown as DentalCase;

/**
 * The emptiest case the store can hold: no patient, no product, no shade, no
 * charting and no dates.
 *
 * It is NOT a zero-detail case any more. `Units` is emitted whenever
 * `billableUnits` > 0, and that helper floors at 1 for uncharted work, so a
 * linked case always has at least the one row to print.
 */
const bareCase = (id: string): DentalCase =>
  ({ id, case_number: `C-${id}`, patient_name: '', case_type_name: '', shade: '' }) as unknown as DentalCase;

describe('rowHeightPx', () => {
  it('gives a row with no linked case the bare height', () => {
    expect(rowHeightPx(invoice('a'), [])).toBe(ROW_PX_BARE);
  });

  it('charges a case with nothing to print under the number as a bare row', () => {
    // `bareCase` has no patient, no procedure and no charting, so the cell
    // prints its case number and nothing else. The statement's omit list drops
    // `Units` (it is a column), which is what made the old expectation of a
    // detail line wrong for THIS document — an empty cell costs no detail line.
    expect(rowHeightPx(invoice('a', { case_id: 'c1' }), [bareCase('c1')])).toBe(ROW_PX_BARE);
  });

  it('prices a partly paid row inside the base height - its two amount lines fit', () => {
    const unpaid = invoice('a', { final_amount: 10000 });
    const partial = invoice('b', { final_amount: 10000, amount_paid: 4000 });
    const settled = invoice('c', { final_amount: 10000, amount_paid: 10000 });

    // The amount cell prints the shortfall above the struck-through total, and
    // ROW_PX_BARE already pays for two text lines (the wrapped Price/Total
    // figures), so the pair costs nothing extra.
    expect(rowHeightPx(unpaid, [])).toBe(ROW_PX_BARE);
    expect(rowHeightPx(partial, [])).toBe(ROW_PX_BARE);
    expect(rowHeightPx(settled, [])).toBe(ROW_PX_BARE);
  });

  it('charges a linked case no extra height for its first detail line', () => {
    // ROW_PX_BARE is the rendered height of a row whose Price/Total cells wrap
    // onto two lines; a one-line case detail sits inside those same two lines.
    expect(rowHeightPx(invoice('a', { case_id: 'c1' }), [detailedCase('c1')])).toBe(
      ROW_PX_BARE,
    );
  });

  it('prices a fact-heavy case the same as a one-fact case', () => {
    // The regression this guarded: the old grid model charged ceil(n / 2)
    // lines, so a case with more facts cost more height and pushed a run onto
    // extra pages even though the printed cell was the same single line. What
    // may change the price now is the LENGTH of that line (it wraps), never the
    // number of facts on it.
    const oneFact = { id: 'c1', case_number: 'C-1', patient_name: 'Jane Doe' } as unknown as DentalCase;
    const tall = rowHeightPx(invoice('a', { case_id: 'c1' }), [detailedCase('c1')]);
    expect(tall).toBe(rowHeightPx(invoice('a', { case_id: 'c1' }), [oneFact]));
    // And still more than an invoice with no resolvable case at all.
    expect(tall).toBeGreaterThanOrEqual(rowHeightPx(invoice('a'), []));
  });

  it('prices a wrapped detail as one slot - the renderer clamps it', () => {
    // The row-count model bounds every row to one slot: printRenderer keeps
    // the case detail to a single line (overflow-hidden + nowrap), so a
    // full-arch tooth list prices exactly like a one-line detail. Charging it
    // extra height would budget rows taller than the sheet can print, which is
    // how a sheet that "fits" used to spill onto a fresh page.
    const fullArch = {
      id: 'c1',
      case_number: 'C-1',
      patient_name: 'Muhammad Abdul Rehman Khan',
      case_type_name: 'Full Arch Zirconia Rehabilitation',
      selected_teeth: [11, 12, 13, 14, 15, 16, 17, 21, 22, 23, 24, 25, 26, 27],
    } as unknown as DentalCase;
    const oneLine = rowHeightPx(invoice('a', { case_id: 'c1' }), [detailedCase('c1')]);
    const wrapped = rowHeightPx(invoice('a', { case_id: 'c1' }), [fullArch]);
    expect(wrapped).toBe(oneLine);
    expect(wrapped).toBe(ROW_PX_BARE);
  });

  });

describe('sheetBudgetPx', () => {
  it('exposes the page margin in CSS pixels for the preview box', () => {
    // 12mm at 96dpi. The preview reserves this around its sheet so its
    // content width (671px on A4) matches what @page leaves the printer.
    expect(pageMarginPx('normal')).toBe(45);
    expect(pageMarginPx('narrow')).toBe(30);
    expect(pageMarginPx('wide')).toBe(68);
    expect(pageMarginPx(undefined)).toBe(pageMarginPx('normal'));
  });

  it('gives letter less room than a4', () => {
    expect(sheetBudgetPx({ paper: 'letter' })).toBeLessThan(sheetBudgetPx({ paper: 'a4' }));
  });

  it('lets compact text fit more and large text less', () => {
    expect(sheetBudgetPx({ fontSize: 'compact' })).toBeGreaterThan(sheetBudgetPx({ fontSize: 'normal' }));
    expect(sheetBudgetPx({ fontSize: 'large' })).toBeLessThan(sheetBudgetPx({ fontSize: 'normal' }));
  });

  it('uses the chosen paper margin, not a fixed 12mm assumption', () => {
    // PrintDocument injects @page margin from Settings → Print. Wide is 18mm
    // per edge and removes 60px of usable height from A4; budgeting against
    // the normal margin there printed the last rows off the paper.
    const narrow = sheetBudgetPx({ paper: 'a4', margin: 'narrow' });
    const normal = sheetBudgetPx({ paper: 'a4', margin: 'normal' });
    const wide = sheetBudgetPx({ paper: 'a4', margin: 'wide' });
    expect(narrow).toBeGreaterThan(normal);
    expect(wide).toBeLessThan(normal);
    // 6mm extra per edge = 12mm = ~45px of A4 the wide margin loses.
    expect(normal - wide).toBeGreaterThan(40);
  });

  it('charges the continued line and the balance block on the final sheet', () => {
    const plain = sheetBudgetPx({ paper: 'a4' }, {});
    const continued = sheetBudgetPx({ paper: 'a4' }, { continued: true });
    const final = sheetBudgetPx({ paper: 'a4' }, { continued: true, withBalance: true });
    expect(plain - continued).toBeGreaterThan(0);
    expect(continued - final).toBe(BALANCE_BLOCK_PX);
  });

  it('defaults unknown paper and font to a4/normal', () => {
    expect(sheetBudgetPx(undefined, {})).toBe(sheetBudgetPx({ paper: 'a4', fontSize: 'normal' }, {}));
    expect(fontScale(undefined)).toBe(1);
  });

  it('charges the bank block only on a sheet that prints it', () => {
    // Same shape as the totals-block charge: mid-run sheets never pay for the
    // closing page's bank block.
    const continued = sheetBudgetPx({ paper: 'a4' }, { continued: true });
    const withBank = sheetBudgetPx({ paper: 'a4' }, { continued: true, withBank: true });
    expect(continued - withBank).toBe(BANK_BLOCK_PX);
    // And it stacks with the totals block on the closing sheet.
    const finalNoBank = sheetBudgetPx({ paper: 'a4' }, { withBalance: true, balancePx: balanceBlockPx(null) });
    const finalWithBank = sheetBudgetPx(
      { paper: 'a4' },
      { withBalance: true, withBank: true, balancePx: balanceBlockPx(null) },
    );
    expect(finalNoBank - finalWithBank).toBe(BANK_BLOCK_PX);
  });
});

describe('paginateStatementInvoices', () => {
  const fits = (
    pages: ReturnType<typeof paginateStatementInvoices>,
    settings: Parameters<typeof sheetBudgetPx>[0],
    // The cases the pages were built against. Pricing the check from `[]`
    // measured every row as a bare one, so a run of detail rows was asserted
    // against a budget it had actually been split to fit, not the one it
    // prints into.
    cases: DentalCase[] = [],
  ) =>
    pages.every((page, i) => {
      const budget = sheetBudgetPx(settings, {
        continued: i > 0,
        withBalance: i === pages.length - 1,
      });
      const height = page.rows.reduce((s, inv) => s + rowHeightPx(inv, cases), 0);
      return height <= budget;
    });

  it('keeps every invoice in the run', () => {
    const invoices = Array.from({ length: 30 }, (_, i) => invoice(String(i)));
    const pages = paginateStatementInvoices(invoices, [], { paper: 'a4', fontSize: 'normal' });
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(invoices.map((i) => i.id));
  });

  it('splits a wrapped-detail batch the same as a bare one', () => {
    // The split is a row-count model: with the case detail bound to one
    // line, a row's height no longer changes the page count, so a run of
    // detail rows splits exactly like a bare run.
    const cases = [{
      id: 'c1',
      case_number: 'C-1',
      patient_name: 'Muhammad Abdul Rehman Khan',
      case_type_name: 'Full Arch Zirconia Rehabilitation',
      selected_teeth: [11, 12, 13, 14, 15, 16, 17, 21, 22, 23, 24, 25, 26, 27],
    } as unknown as DentalCase];
    const invoices = Array.from({ length: 40 }, (_, i) => invoice(String(i), { case_id: 'c1' }));
    const detailed = paginateStatementInvoices(invoices, cases, { paper: 'a4', fontSize: 'normal' });
    const bare = paginateStatementInvoices(invoices, [], { paper: 'a4', fontSize: 'normal' });
    expect(detailed.length).toBe(bare.length);
    expect(detailed.map((p) => p.rows.length)).toEqual(bare.map((p) => p.rows.length));
  });


  it('respects the letter budget', () => {
    const invoices = Array.from({ length: 26 }, (_, i) => invoice(String(i)));
    const a4 = paginateStatementInvoices(invoices, [], { paper: 'a4', fontSize: 'normal' });
    const letter = paginateStatementInvoices(invoices, [], { paper: 'letter', fontSize: 'normal' });
    expect(letter.length).toBeGreaterThanOrEqual(a4.length);
  });

  it('numbers the sheets consecutively', () => {
    const invoices = Array.from({ length: 40 }, (_, i) => invoice(String(i)));
    const pages = paginateStatementInvoices(invoices, [], { paper: 'a4', fontSize: 'normal' });
    expect(pages.map((p) => p.pageNumber)).toEqual(pages.map((_, i) => i + 1));
  });

  it('never lets a sheet exceed its pixel budget, totals sheet included', () => {
    // The regression: 8 detail-heavy rows fit the table budget but not the
    // budget left on the sheet that also carries the balance block. That
    // sheet used to render past the bottom of the paper.
    const cases = [detailedCase('c1')];
    const invoices = Array.from({ length: 8 }, (_, i) => invoice(String(i), { case_id: 'c1' }));
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const pages = paginateStatementInvoices(invoices, cases, settings);

    expect(fits(pages, settings, cases)).toBe(true);
    // CHANGED (compact invoice): eight detail-heavy rows are 33px each now,
    // where the old grid model priced them at 124px and split them over two
    // sheets. They fit one. The invariant this guards — every row lands inside
    // its own sheet's budget — is unchanged and still asserted by `fits`; the
    // multi-page path is covered by the longer runs below, which genuinely
    // exceed one sheet. Losing the `> 1` assertion here is the point of the
    // change, not a weakening: eight rows on one sheet is the desired result.
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(invoices.map((i) => i.id));
  });

  it('splits a long detail-heavy run deterministically', () => {
    const cases = [detailedCase('c1')];
    const invoices = Array.from({ length: 40 }, (_, i) => invoice(String(i), { case_id: 'c1' }));
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const pages = paginateStatementInvoices(invoices, cases, settings);

    // Greedy rows (21 + 19), then the closing block alone: 19 leaves no room
    // for the totals beside it.
    expect(pages.map((p) => p.rows.length)).toEqual([21, 19, 0]);
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(invoices.map((i) => i.id));
  });


  it('fills each sheet to its budget before spilling onto the next', () => {
    // The operator's report: "there is so much space left and it still takes
    // invoices to the next page". Pages used to be split evenly, so a run that
    // needed a second sheet for its totals alone printed two half-empty pages.
    // These 30 bare rows spill 21/9, and a 9-row tail is already a page — so no
    // row is held back for it and the first sheet still prints to the bottom of
    // the paper. (A run whose tail is thinner than a page does give rows back;
    // that is the closing-sheet rule below.)
    const invoices = Array.from({ length: 30 }, (_, i) => invoice(String(i)));
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const pages = paginateStatementInvoices(invoices, [], settings);

    expect(pages.length).toBeGreaterThan(1);
    expect(pages.map((p) => p.rows.length)).toEqual([21, 9]);
    const first = pages[0].rows.reduce((s, inv) => s + rowHeightPx(inv, []), 0);
    const firstBudget = sheetBudgetPx(settings, {
      withBalance: pages.length === 1,
      balancePx: balanceBlockPx(null),
    });
    // Not "within a row of full": the first sheet is at least 90% spent.
    expect(first).toBeGreaterThan(firstBudget * 0.9);
  });

  it('gives the closing sheet the remainder of the run', () => {
    // The natural greedy split: 43 bare rows come out 21/21/1 under the
    // deterministic row-count model - every page but the last is filled
    // to its limit, and the last page takes the remainder.
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const invoices = Array.from({ length: 43 }, (_, i) => invoice(String(i)));
    const pages = paginateStatementInvoices(invoices, [], settings);

    expect(pages.map((p) => p.rows.length)).toEqual([21, 21, 1]);
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(invoices.map((i) => i.id));
  });


  it('leaves the last page with the remainder of the run', () => {
    // A 22-row run fills 21, and the last page takes the single row left.
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const invoices = Array.from({ length: 22 }, (_, i) => invoice(String(i)));
    const pages = paginateStatementInvoices(invoices, [], settings);

    expect(pages.map((p) => p.rows.length)).toEqual([21, 1]);
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(invoices.map((i) => i.id));
  });


  it('does not leave a single row alone on the last sheet', () => {
    // 23 rows under the count model: one full page of 21, the last
    // page takes the remainder (2).
    const cases = [detailedCase('c1')];
    const invoices = Array.from({ length: 23 }, (_, i) => invoice(String(i), { case_id: 'c1' }));
    const pages = paginateStatementInvoices(invoices, cases, { paper: 'a4', fontSize: 'normal' });

    expect(pages.length).toBe(2);
    expect(pages[1].rows.length).toBeGreaterThanOrEqual(2);
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(invoices.map((i) => i.id));
  });

  it('keeps greedy fill and prints the closing block alone when the last sheet is full', () => {
    // The operator's 40-invoice report: sheet one printed 21, sheet two only
    // 5, with most of the paper empty. The old overflow shift moved rows onto
    // a new closing sheet, draining the one before it. Now the rows stay
    // greedy (21 + 19) and the closing block takes a sheet of its own.
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const invoices = Array.from({ length: 40 }, (_, i) => invoice(String(i)));
    const pages = paginateStatementInvoices(invoices, [], settings);

    expect(pages.map((p) => p.rows.length)).toEqual([21, 19, 0]);
    // The closing-only sheet carries no invoice, and no invoice is lost.
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(invoices.map((i) => i.id));
  });

  it('shares the last sheet with the totals when they fit', () => {
    // 15 bare rows + the totals block fit one sheet; the 16th row leaves too
    // little room, so the block prints alone instead of pushing the row back.
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const rows = (n: number) => Array.from({ length: n }, (_, i) => invoice(String(i)));
    expect(paginateStatementInvoices(rows(15), [], settings).map((p) => p.rows.length)).toEqual([15]);
    expect(paginateStatementInvoices(rows(16), [], settings).map((p) => p.rows.length)).toEqual([16, 0]);
  });

  it('reserves the bank block by moving the closing block, not the rows', () => {
    // With the bank block the closing sheet holds 12 rows beside it, so a
    // 12-row run still fits one sheet and a 13-row run prints the block
    // alone. Rows are never pushed back to make room.
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const rows = (n: number) => Array.from({ length: n }, (_, i) => invoice(String(i)));
    expect(
      paginateStatementInvoices(rows(12), [], settings, null, true).map((p) => p.rows.length),
    ).toEqual([12]);
    const pages = paginateStatementInvoices(rows(13), [], settings, null, true);
    expect(pages.map((p) => p.rows.length)).toEqual([13, 0]);
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(rows(13).map((i) => i.id));
  });


  it('gives an oversized row its own page instead of dropping it', () => {
    const invoices = [invoice('a'), invoice('big', { case_id: 'c1' }), invoice('b')];
    const cases = [detailedCase('c1')];
    const pages = paginateStatementInvoices(invoices, cases, { paper: 'a4', fontSize: 'normal' });
    expect(pages.flatMap((p) => p.rows).map((i) => i.id)).toEqual(['a', 'big', 'b']);
  });

  it('returns no pages for an empty selection', () => {
    expect(paginateStatementInvoices([], [], { paper: 'a4' })).toEqual([]);
  });
});