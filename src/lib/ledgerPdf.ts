/**
 * Dedicated professional General Ledger PDF.
 *
 * A separate document, NOT a printed screenshot of the React table. Input is
 * the SAME normalized `LedgerReportRow[]` + summary used by the preview, so
 * the two can never disagree on transactions, vouchers, balances or narration.
 *
 * Layout contract:
 *   - A4 PORTRAIT, fixed width; 10mm margins; 190mm usable table width.
 *   - Fixed explicit column widths (mm→pt): Date 20, Voucher/Case 30,
 *     Description 71, Debit 22, Credit 22, Balance 25.
 *   - Repeated table header on EVERY page; compact header on continuation
 *     pages; footer and correct page numbering on every page.
 *   - Every cell wraps within its own column. A long voucher, case number,
 *     narration or tooth list is never clipped and never widens the table.
 *   - An invoice's description prints the ledger screen's case capsule inside
 *     its bordered box and, under it, the same tinted settlement pill the
 *     preview shows (PAID / PARTIAL / UNPAID, plus the paid date when settled).
 *     No outstanding figure: the pill names the state, the money columns carry
 *     the amounts.
 *   - Rows never split across pages. Every page is filled greedily from top to
 *     bottom: the next row starts on a new page only when it (plus the
 *     totals/summary reserve on the final row) cannot fit, so a single leftover
 *     row moves to the next page with the grand total and account summary. This
 *     deliberately avoids an even-split rebalance, which left large blank gaps
 *     on page 1 of capsule-heavy statements. The table frame ends at the last
 *     row, rather than drawing an empty full-height grid.
 *   - NO page subtotals. Grand total exactly once, immediately after the last
 *     transaction; account summary kept with it and moved as one block.
 */
import { assemblePdf, GEOS, wrapText } from './pdf';
import type { PdfOp, PdfBuildResult } from './pdf';
import type { LedgerReportRow, LedgerReportSummary } from '../services/ledgerReport';
import { ledgerCaseCapsule } from '../services/ledgerCaseDetail';

const MM = 72 / 25.4;
const mm = (v: number) => v * MM;

const NAVY = { rgb: [0.106, 0.188, 0.275] as [number, number, number] };
const HAIRLINE = { grey: 0.55 };

/* Fixed column layout, mm; every set sums to 190. */
interface LedgerCol {
  key: string;
  label: string;
  w: number;
  right?: boolean;
}

const DATE_COL: LedgerCol = { key: 'date', label: 'DATE', w: 20 };
const REF_COL: LedgerCol = { key: 'ref', label: 'VOUCHER / CASE', w: 30 };
const DEBIT_COL: LedgerCol = { key: 'debit', label: 'DEBIT', w: 22, right: true };
const CREDIT_COL: LedgerCol = { key: 'credit', label: 'CREDIT', w: 22, right: true };
const BALANCE_COL: LedgerCol = { key: 'balance', label: 'BALANCE', w: 25, right: true };

/**
 * The one-clinic plan: the clinic is named on the letterhead already, so a
 * column repeating it on every row would be width spent saying nothing.
 */
const COLS_SINGLE: LedgerCol[] = [
  DATE_COL,
  REF_COL,
  { key: 'narr', label: 'DESCRIPTION', w: 71 },
  DEBIT_COL,
  CREDIT_COL,
  BALANCE_COL,
];

/**
 * The multi-clinic plan: a CLINIC column, paid for out of the description.
 *
 * A lab-wide statement whose rows cannot say which clinic they belong to is a
 * statement no clinic can reconcile. The column is 30mm and the description
 * gives up exactly that much, so the money columns, the page width and every
 * right-aligned figure stay exactly where they are.
 */
const COLS_MULTI: LedgerCol[] = [
  DATE_COL,
  { key: 'clinic', label: 'CLINIC', w: 30 },
  REF_COL,
  { key: 'narr', label: 'DESCRIPTION', w: 41 },
  DEBIT_COL,
  CREDIT_COL,
  BALANCE_COL,
];

const pk = (n: number) => (n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pkr = (n: number) => `PKR ${pk(n)}`;

export interface LedgerPdfMeta {
  labName: string;
  clinicLabel: string;
  periodLabel: string;
  accountName?: string;
  accountCode?: string;
  caseFilterLabel?: string;
  generatedOn: string;
}

const textW = (s: string, size: number): number => {
  let w = 0;
  for (const ch of s) {
    if (ch === ' ') w += 0.278;
    else if (ch === '.' || ch === ',' || ch === ':' || ch === ';') w += 0.278;
    else if (ch === '-' || ch === '–' || ch === '—') w += 0.333;
    else w += 0.556;
  }
  return w * size;
};

/** Reduce a single-line value until it fits; never truncate it. */
const fitSize = (text: string, maxW: number, preferred: number, minimum = 4.8): number => {
  if (textW(text, preferred) <= maxW) return preferred;
  for (let size = preferred; size >= minimum; size -= 0.2) {
    if (textW(text, size) <= maxW) return size;
  }
  return minimum;
};

const PAGE = GEOS['a4-portrait'];
const MARGIN = mm(10);
const CONTENT_W = mm(190);
const W = PAGE.W;
const H = PAGE.H;
const RIGHT = W - MARGIN;

const ROW_LINE_H = 9;

/* The capsule box: the screen's detail box, as a fixed two-column grid. Every
   label starts on the grid's label edge and every value on its value edge, so
   the block is square with itself whatever facts a case happens to carry. */
const CAPSULE_SIZE = 6.2;
const CAPSULE_LABEL_SIZE = 5.4;
const CAPSULE_LINE_H = 8.6;
const CAPSULE_PAD = 4;
/* Wide enough for the longest label at CAPSULE_LABEL_SIZE, "Procedure:"
   (26.4pt), with a little air — everything left over is the value column. */
const CAPSULE_LABEL_W = 28;
const CAPSULE_CELL_GAP = 8;
const CAPSULE_HEAD_GAP = 3;

/* The settlement pill under it (the screen's Paid / Partial / Unpaid chip),
   centred on the box with its paid date beside it. */
const CAPSULE_PILL_GAP = 5;
const PILL_H = 11;
const PILL_SIZE = 5.6;
const PILL_PAD_X = 5.5;
const PILL_TEXT_SIZE = 6;
const PILL_TEXT_GAP = 5;
const ROW_PAD_Y = 3.5;
const ROW_MIN_H = 13.5;
const HEADER_H = 16;
const FOOTER_Y = mm(12);
const CONTENT_BOTTOM = FOOTER_Y + 14;
const FIRST_TABLE_TOP = H - mm(48);
const CONT_TABLE_TOP = H - mm(26);

const SIZE = 7.2;
const DATE_SIZE = 6.8;
const REF_SIZE = 6.6;
const HEAD_SIZE = 7;
const NAVY_TITLE = 14;

interface LedgerLayout {
  cols: LedgerCol[];
  xs: Record<string, { x: number; w: number; right?: boolean }>;
}

/** The table plan for these rows: which columns, and where each one starts. */
const layoutFor = (showClinic: boolean): LedgerLayout => {
  const cols = showClinic ? COLS_MULTI : COLS_SINGLE;
  const xs: LedgerLayout['xs'] = {};
  let acc = MARGIN;
  for (const c of cols) {
    xs[c.key] = { x: acc, w: mm(c.w), right: c.right === true };
    acc += mm(c.w);
  }
  return { cols, xs };
};

const rightAligned = (layout: LedgerLayout, key: string, text: string, size: number) =>
  layout.xs[key].x + layout.xs[key].w - textW(text, size) - mm(1.5);

/**
 * Where a money cell's text starts.
 *
 * Amounts are right-aligned so the columns read as figures; the dash that
 * stands in for an empty cell is not a figure, so it sits in the middle of its
 * box instead of hugging the right edge away from the column it belongs to.
 */
const cellX = (layout: LedgerLayout, key: string, text: string, size: number) =>
  text === '\u2014'
    ? layout.xs[key].x + (layout.xs[key].w - textW(text, size)) / 2
    : rightAligned(layout, key, text, size);

const drawLetterhead = (ops: PdfOp[], meta: LedgerPdfMeta, generatedOn: string) => {
  ops.push({ kind: 'rect', x: MARGIN, y: H - mm(10), w: CONTENT_W, h: 1.6, grey: 0.12, ...NAVY });
  ops.push({ kind: 'text', x: MARGIN, y: H - mm(18), size: 9, bold: true, grey: 0.2, ...NAVY, text: meta.labName.slice(0, 60) });
  ops.push({ kind: 'text', x: MARGIN, y: H - mm(28), size: NAVY_TITLE, bold: true, grey: 0.06, ...NAVY, text: 'GENERAL LEDGER' });
  ops.push({
    kind: 'text',
    x: MARGIN,
    y: H - mm(33.5),
    size: 6.5,
    grey: 0.45,
    text: meta.accountName
      ? `Account statement and transaction details · ${meta.accountCode ? `${meta.accountCode} · ` : ''}${meta.accountName}`
      : 'Account statement and transaction details',
  });

  const boxW = mm(95);
  const boxX = RIGHT - boxW;
  const lines: [string, string][] = [
    ['STATEMENT FOR', meta.clinicLabel],
    ['ACCOUNT', meta.accountName || 'Accounts Receivable'],
    ['REPORT PERIOD', meta.periodLabel + (meta.caseFilterLabel ? ` · filtered: ${meta.caseFilterLabel}` : '')],
    ['CURRENCY', 'PKR'],
    ['GENERATED', generatedOn],
  ];
  const rowH = 11;
  const boxTop = H - mm(10);
  ops.push({ kind: 'rectStroke', x: boxX, y: boxTop - lines.length * rowH - 3, w: boxW, h: lines.length * rowH + 3, width: 0.6, ...HAIRLINE });
  lines.forEach(([k, v], i) => {
    const y = boxTop - (i + 1) * rowH + 2;
    ops.push({ kind: 'text', x: boxX + mm(2), y, size: 6, bold: true, grey: 0.4, text: k });
    const valueW = boxW - mm(23);
    const valueSize = fitSize(v, valueW, 6.2, 4.6);
    ops.push({ kind: 'text', x: boxX + mm(22), y, size: valueSize, grey: 0.15, text: v });
    if (i < lines.length - 1) ops.push({ kind: 'line', x1: boxX, y1: y - 2.5, x2: boxX + boxW, y2: y - 2.5, ...HAIRLINE, width: 0.4 });
  });

  ops.push({ kind: 'line', x1: MARGIN, y1: H - mm(40), x2: RIGHT, y2: H - mm(40), ...NAVY, width: 0.9 });
};

const drawCompactHeader = (ops: PdfOp[], meta: LedgerPdfMeta) => {
  ops.push({ kind: 'rect', x: MARGIN, y: H - mm(8), w: CONTENT_W, h: 1.4, grey: 0.12, ...NAVY });
  ops.push({ kind: 'text', x: MARGIN, y: H - mm(15), size: 8, bold: true, grey: 0.08, ...NAVY, text: 'GENERAL LEDGER' });
  const mid = `${meta.clinicLabel} · ${meta.accountName || 'Accounts Receivable'} · ${meta.periodLabel}`;
  const midW = CONTENT_W - mm(48);
  const midSize = fitSize(mid, midW, 6, 4.6);
  ops.push({ kind: 'text', x: MARGIN + mm(38), y: H - mm(15), size: midSize, grey: 0.4, text: mid });
  ops.push({ kind: 'line', x1: MARGIN, y1: H - mm(22), x2: RIGHT, y2: H - mm(22), ...HAIRLINE, width: 0.5 });
};

const drawTableHeader = (ops: PdfOp[], yTop: number, layout: LedgerLayout) => {
  ops.push({ kind: 'rect', x: MARGIN, y: yTop - HEADER_H, w: CONTENT_W, h: HEADER_H, grey: 0.93 });
  for (const c of layout.cols) {
    const col = layout.xs[c.key];
    const maxW = col.w - mm(3);
    const size = fitSize(c.label, maxW, HEAD_SIZE, 4.8);
    const tx = col.x + (col.w - textW(c.label, size)) / 2;
    ops.push({ kind: 'text', x: tx, y: yTop - HEADER_H + 5, size, bold: true, grey: 0.2, text: c.label });
  }
  ops.push({ kind: 'line', x1: MARGIN, y1: yTop, x2: RIGHT, y2: yTop, ...HAIRLINE, width: 0.45 });
  ops.push({ kind: 'line', x1: MARGIN, y1: yTop - HEADER_H, x2: RIGHT, y2: yTop - HEADER_H, ...NAVY, width: 0.7 });
  for (const c of layout.cols.slice(1)) {
    ops.push({ kind: 'line', x1: layout.xs[c.key].x, y1: yTop, x2: layout.xs[c.key].x, y2: yTop - HEADER_H, ...HAIRLINE, width: 0.4 });
  }
};

/** Frame the table only down to the last row, never an empty full-page grid. */
const drawTableFrame = (ops: PdfOp[], top: number, bottom: number, layout: LedgerLayout) => {
  if (bottom >= top) return;
  ops.push({ kind: 'line', x1: MARGIN, y1: top, x2: MARGIN, y2: bottom, ...HAIRLINE, width: 0.4 });
  ops.push({ kind: 'line', x1: RIGHT, y1: top, x2: RIGHT, y2: bottom, ...HAIRLINE, width: 0.4 });
  for (const c of layout.cols.slice(1)) {
    ops.push({ kind: 'line', x1: layout.xs[c.key].x, y1: top, x2: layout.xs[c.key].x, y2: bottom, ...HAIRLINE, width: 0.35 });
  }
};

const drawFooter = (ops: PdfOp[], meta: LedgerPdfMeta, page: number, totalPages: number) => {
  ops.push({ kind: 'line', x1: MARGIN, y1: FOOTER_Y + 8, x2: RIGHT, y2: FOOTER_Y + 8, ...HAIRLINE, width: 0.5 });
  ops.push({ kind: 'text', x: MARGIN, y: FOOTER_Y, size: 6, grey: 0.5, text: `${meta.labName} · General Ledger · ${meta.clinicLabel}` });
  const pageText = `Page ${page} of ${totalPages}`;
  ops.push({ kind: 'text', x: RIGHT - textW(pageText, 6.5), y: FOOTER_Y, size: 6.5, bold: true, grey: 0.4, text: pageText });
};

/**
 * Baseline that centres a line of `size` text in a band `h` tall that starts
 * `top` below the cell's top edge. Every cell, heading and capsule row is
 * placed with this one rule, so text sits in the middle of its band instead of
 * hanging off the top of it.
 */
const bandBaseline = (top: number, h: number, size: number) => top + h / 2 + size * 0.33;

/** One fact in the capsule grid: its label, and its value already wrapped. */
interface CapsuleCell {
  label: string;
  lines: string[];
}

type Rgb = [number, number, number];

/** The screen's emerald / amber / rose chip, as print tints. */
const PILL_TONE: Record<'paid' | 'partial' | 'unpaid', { fill: Rgb; stroke: Rgb; text: Rgb }> = {
  paid: { fill: [0.937, 0.976, 0.953], stroke: [0.655, 0.878, 0.78], text: [0.024, 0.404, 0.243] },
  partial: { fill: [0.996, 0.965, 0.878], stroke: [0.949, 0.831, 0.435], text: [0.549, 0.361, 0.055] },
  unpaid: { fill: [0.996, 0.937, 0.937], stroke: [0.976, 0.804, 0.804], text: [0.616, 0.129, 0.153] },
};

/** A colour for a placed rectangle: a grey level or an RGB triple. */
interface CellFill {
  grey?: number;
  rgb?: Rgb;
}

/** One placed line of a description cell, measured down from its top edge. */
interface CellLine {
  x: number;
  /** Baseline, measured DOWN from the cell's top edge. */
  y: number;
  /** The band the line was centred in. */
  h: number;
  text: string;
  size: number;
  bold?: boolean;
  grey: number;
  rgb?: Rgb;
}

/** One placed rectangle of a description cell; `y` is its top edge. */
interface CellBox {
  x: number;
  y: number;
  w: number;
  h: number;
  fill?: CellFill;
  stroke?: CellFill & { width: number };
}

/**
 * A measured description cell.
 *
 * Laid out once, as placed lines and boxes with their own y and height; the
 * draw step only walks them. Measuring and drawing therefore cannot disagree —
 * the row is always exactly as tall as the block it holds.
 */
interface NarrationBlock {
  h: number;
  lines: CellLine[];
  boxes: CellBox[];
}

/** Draw a laid-out description cell at the cell's top-left corner. */
const drawNarration = (ops: PdfOp[], block: NarrationBlock, x: number, yTop: number) => {
  for (const b of block.boxes) {
    const geo = { x: x + b.x, y: yTop - b.y - b.h, w: b.w, h: b.h };
    if (b.fill) ops.push({ kind: 'rect', ...geo, grey: b.fill.grey, rgb: b.fill.rgb });
    if (b.stroke) ops.push({ kind: 'rectStroke', ...geo, width: b.stroke.width, grey: b.stroke.grey, rgb: b.stroke.rgb });
  }
  for (const l of block.lines) {
    ops.push({
      kind: 'text',
      x: x + l.x,
      y: yTop - l.y,
      size: l.size,
      bold: l.bold,
      grey: l.grey,
      rgb: l.rgb,
      text: l.text,
    });
  }
};

interface LaidRow {
  date: string[];
  ref: string[];
  narration: NarrationBlock;
  debit: string;
  credit: string;
  balance: string;
  h: number;
  clinicName?: string;
}

/**
 * Wrap one capsule value without ever cutting "Ref: XXXX" in half.
 *
 * A payment's method and reference read as `Bank · Ref: TX-9911`, and plain
 * word-wrapping happily puts "Ref:" at the end of one line and the reference
 * at the start of the next, which makes a short value look like two facts.
 * The label and its reference are one unit here: it moves to the next line
 * whole, and only a reference too wide for the column alone is broken.
 */
const wrapCapsuleValue = (value: string, maxW: number, size: number): string[] => {
  const words = String(value ?? '').split(/\s+/).filter(Boolean);
  const atoms: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === 'Ref:' && i + 1 < words.length) {
      atoms.push(`Ref: ${words[i + 1]}`);
      i += 1;
    } else {
      atoms.push(words[i]);
    }
  }
  const fits = (text: string) => wrapText(text, maxW, size).length === 1;
  const lines: string[] = [];
  let cur = '';
  for (const atom of atoms) {
    const next = cur ? `${cur} ${atom}` : atom;
    if (fits(next)) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    if (fits(atom)) {
      cur = atom;
    } else {
      const parts = wrapText(atom, maxW, size);
      lines.push(...parts.slice(0, -1));
      cur = parts[parts.length - 1];
    }
  }
  if (cur || !lines.length) lines.push(cur);
  return lines;
};

/**
 * The description cell.
 *
 * An invoice prints the ledger screen's CASE CAPSULE — the same labelled facts,
 * in the same order, from the same builder, inside the same bordered box — and
 * directly under it the settlement pill the screen shows, because paper has no
 * badge column. Every other entry type keeps its one-line narration.
 */
const layoutNarration = (r: LedgerReportRow, maxW: number): NarrationBlock => {
  const topPad = ROW_PAD_Y / 2;
  const capsule = r.type === 'invoice' ? ledgerCaseCapsule(r, r.paidAs, r.receipts) : [];

  if (!capsule.length) {
    const lines = wrapText(r.bodyNarration || r.narration || '', maxW, SIZE);
    const placed: CellLine[] = lines.map((text, i) => ({
      x: 0,
      y: bandBaseline(topPad + i * ROW_LINE_H, ROW_LINE_H, SIZE),
      h: ROW_LINE_H,
      text,
      size: SIZE,
      grey: 0.15,
    }));
    /* The receipt's evidence, printed on the sheet that records the money. An
       operator reconciling on paper can see the slip exists — instead of the
       count living only in the payment module and never being checkable. */
    if (r.attachmentsCount) {
      placed.push({
        x: 0,
        y: bandBaseline(topPad + lines.length * ROW_LINE_H, ROW_LINE_H, CAPSULE_LABEL_SIZE),
        h: ROW_LINE_H,
        text: `${r.attachmentsCount} attachment${r.attachmentsCount === 1 ? '' : 's'} on file`,
        size: CAPSULE_LABEL_SIZE,
        grey: 0.4,
      });
    }
    return { h: placed.length * ROW_LINE_H, boxes: [], lines: placed };
  }

  /* The entry's own title stays above the capsule, so the money line still
     says WHAT was billed without the reader decoding the block — unless the
     capsule already carries the procedure, in which case the heading printed
     "Invoice for Zirconia" directly above "Procedure: Zirconia". */
  const rawHeading = (r.bodyNarration || r.narration || '').split('|')[0].trim();
  const heading = capsule.some((c) => c.label === 'Procedure') ? '' : rawHeading;
  const headingLines = heading ? wrapText(heading, maxW, SIZE) : [];
  const headH = headingLines.length * ROW_LINE_H + (headingLines.length ? CAPSULE_HEAD_GAP : 0);

  /* The box runs a hair wider than the text column so it reads as a container.
     Inside it, two fact columns of equal width: a label sits on its cell's
     label edge and its value on the cell's value edge, and those edges are the
     same in every capsule on every page. */
  const boxX = -1.2;
  const boxW = maxW + 2.4;
  const cellW = (boxW - CAPSULE_PAD * 2 - CAPSULE_CELL_GAP) / 2;
  const valueW = cellW - CAPSULE_LABEL_W;

  const cells: CapsuleCell[] = capsule.map((c) => ({
    label: `${c.label}:`,
    lines: wrapCapsuleValue(c.value, valueW, CAPSULE_SIZE),
  }));
  /* Row-major into the two columns. A grid row is as tall as its tallest cell,
     so the facts line up across the box however their values wrap. */
  const grid: { cells: CapsuleCell[]; h: number }[] = [];
  for (let i = 0; i < cells.length; i += 2) {
    const pair = cells.slice(i, i + 2);
    grid.push({ cells: pair, h: Math.max(...pair.map((c) => c.lines.length)) * CAPSULE_LINE_H });
  }

  const boxTop = topPad + headH;
  const boxH = CAPSULE_PAD * 2 + grid.reduce((sum, row) => sum + row.h, 0);

  const lines: CellLine[] = headingLines.map((text, i) => ({
    x: 0,
    y: bandBaseline(topPad + i * ROW_LINE_H, ROW_LINE_H, SIZE),
    h: ROW_LINE_H,
    text,
    size: SIZE,
    bold: true,
    grey: 0.1,
  }));

  let rowTop = boxTop + CAPSULE_PAD;
  for (const row of grid) {
    row.cells.forEach((cell, ci) => {
      const cellX = boxX + CAPSULE_PAD + ci * (cellW + CAPSULE_CELL_GAP);
      cell.lines.forEach((text, li) => {
        const baseline = bandBaseline(rowTop + li * CAPSULE_LINE_H, CAPSULE_LINE_H, CAPSULE_SIZE);
        if (li === 0) {
          lines.push({
            x: cellX,
            y: baseline,
            h: CAPSULE_LINE_H,
            text: cell.label,
            size: CAPSULE_LABEL_SIZE,
            bold: true,
            grey: 0.45,
          });
        }
        /* Wrapped continuation lines start on the value edge too, so a long
           value is a block of text under its own label, never a ragged run. */
        lines.push({
          x: cellX + CAPSULE_LABEL_W,
          y: baseline,
          h: CAPSULE_LINE_H,
          text,
          size: CAPSULE_SIZE,
          grey: 0.15,
        });
      });
    });
    rowTop += row.h;
  }

  const boxes: CellBox[] = [
    { x: boxX, y: boxTop, w: boxW, h: boxH, fill: { grey: 0.965 }, stroke: { grey: 0.78, width: 0.4 } },
  ];
  let bottom = boxTop + boxH;

  /* The pill and its paid date are one group centred on the BOX's centre line —
     not on the cell's left edge, which is what made the block look shoved over
     against the left of its own border. */
  const pill = r.settlement;
  if (pill) {
    const tone = PILL_TONE[pill.status] || PILL_TONE.unpaid;
    const label = pill.label.toUpperCase();
    const pillW = textW(label, PILL_SIZE) + PILL_PAD_X * 2;
    const paidOn = pill.paidOnLabel ? `Paid on ${pill.paidOnLabel}` : '';
    const groupW = pillW + (paidOn ? PILL_TEXT_GAP + textW(paidOn, PILL_TEXT_SIZE) : 0);
    const left = boxX + (boxW - groupW) / 2;
    const pillTop = bottom + CAPSULE_PILL_GAP;

    boxes.push({
      x: left,
      y: pillTop,
      w: pillW,
      h: PILL_H,
      fill: { rgb: tone.fill },
      stroke: { rgb: tone.stroke, width: 0.5 },
    });
    lines.push({
      x: left + PILL_PAD_X,
      y: bandBaseline(pillTop, PILL_H, PILL_SIZE),
      h: PILL_H,
      text: label,
      size: PILL_SIZE,
      bold: true,
      grey: 0,
      rgb: tone.text,
    });
    if (paidOn) {
      /* The same words the screen prints beside the chip. */
      lines.push({
        x: left + pillW + PILL_TEXT_GAP,
        y: bandBaseline(pillTop, PILL_H, PILL_TEXT_SIZE),
        h: PILL_H,
        text: paidOn,
        size: PILL_TEXT_SIZE,
        bold: true,
        grey: 0,
        rgb: PILL_TONE.paid.text,
      });
    }
    bottom = pillTop + PILL_H;
  }

  return { h: bottom, lines, boxes };
};

const layoutRow = (r: LedgerReportRow, layout: LedgerLayout): LaidRow => {
  const date = wrapText(r.dateLabel || r.date || '', layout.xs.date.w - mm(3), DATE_SIZE);
  /* One reference cell: voucher first, then its case on the next line. The two
     identifiers stay separate and intact, never concatenated into one number. */
  const ref = [
    ...wrapText(r.voucherNumber || '—', layout.xs.ref.w - mm(3), REF_SIZE),
    ...(r.caseNumber ? wrapText(`Case ${r.caseNumber}`, layout.xs.ref.w - mm(3), REF_SIZE) : []),
  ];
  const narration = layoutNarration(r, layout.xs.narr.w - mm(3));
  return {
    date,
    ref,
    narration,
    clinicName: r.clinicName,
    debit: r.debit ? pk(r.debit) : '—',
    credit: r.credit ? pk(r.credit) : '—',
    balance: pk(r.balance),
    /* The capsule is taller than a text line, so its own measured height is the
       third contender for the row — not a line count. */
    h: Math.max(
      ROW_MIN_H,
      date.length * ROW_LINE_H + ROW_PAD_Y,
      ref.length * ROW_LINE_H + ROW_PAD_Y,
      narration.h + ROW_PAD_Y,
    ),
  };
};

type Page = {
  ops: PdfOp[];
  top: number;
  frameTop: number;
  frameBottom: number;
  hasTable: boolean;
};

export interface LedgerPagePlan {
  /** Rows that fit on each page with greedy top-to-bottom filling. */
  pageRows: number[];
  /** Always false: pages are never rebalanced after greedy filling. */
  rebalance: false;
  /** Always Infinity: only measured row height breaks a page, never a row cap. */
  rowsPerPage: number;
}

export interface LedgerPaginationOptions {
  firstTop?: number;
  contTop?: number;
  bottom?: number;
  summaryNeed?: number;
}

/**
 * Greedy page breaks from the measured row heights. Each page fills until the
 * next row (plus the totals/summary reserve on the final row) does not fit;
 * whatever is left moves to the next page, even a single row. No even-split
 * rebalancing — spreading rows by count left ~95 mm blank at the bottom of
 * page 1 on statements with tall case capsules.
 */
export function planLedgerPagination(
  rowHeights: number[],
  options: LedgerPaginationOptions = {},
): LedgerPagePlan {
  const firstTop = options.firstTop ?? FIRST_TABLE_TOP - HEADER_H;
  const contTop = options.contTop ?? CONT_TABLE_TOP - HEADER_H;
  const bottom = options.bottom ?? CONTENT_BOTTOM;
  const summaryNeed = options.summaryNeed ?? 0;

  if (!rowHeights.length) return { pageRows: [0], rebalance: false, rowsPerPage: Number.POSITIVE_INFINITY };

  const pageRows: number[] = [];
  let rows = 0;
  let y = firstTop;
  for (let i = 0; i < rowHeights.length; i++) {
    const reserve = i === rowHeights.length - 1 ? summaryNeed : 0;
    if (y - rowHeights[i] < bottom + reserve) {
      pageRows.push(rows);
      rows = 0;
      y = contTop;
    }
    y -= rowHeights[i];
    rows++;
  }
  pageRows.push(rows);
  if (y - summaryNeed < bottom) pageRows.push(0);

  return { pageRows, rebalance: false, rowsPerPage: Number.POSITIVE_INFINITY };
}

/** Build the professional A4-portrait General Ledger PDF. */
export function buildLedgerReportPdf(
  rows: LedgerReportRow[],
  summary: LedgerReportSummary,
  meta: LedgerPdfMeta,
): PdfBuildResult {
  /* A statement spanning more than one clinic names the clinic on every row;
     one clinic's statement names it once, on the letterhead, and keeps the
     width for the description. */
  const showClinic = new Set(rows.map((r) => (r.clinicName || '').trim()).filter(Boolean)).size > 1;
  const layout = layoutFor(showClinic);
  const laid = rows.map((r) => layoutRow(r, layout));
  const verifyLine = `Verification: opening ${pkr(summary.openingBalance)} + debits ${pkr(summary.totalDebits)} - credits ${pkr(summary.totalCredits)} = closing ${pkr(summary.closingBalance)}.`;

  const summaryH = 16 + 4 * 11 + 8 + 10;
  const totalsH = 24;
  const summaryBlockH = totalsH + summaryH + 10;

  const pages: Page[] = [];
  let page: Page;

  const openPage = (isFirst: boolean, withTable: boolean) => {
    const ops: PdfOp[] = [];
    if (isFirst) drawLetterhead(ops, meta, meta.generatedOn);
    else drawCompactHeader(ops, meta);
    const top = isFirst ? FIRST_TABLE_TOP : CONT_TABLE_TOP;
    let cursor = top;
    if (withTable) {
      drawTableHeader(ops, top, layout);
      cursor = top - HEADER_H;
    }
    const p: Page = { ops, top: cursor, frameTop: cursor, frameBottom: cursor, hasTable: withTable };
    pages.push(p);
    return p;
  };

  page = openPage(true, true);
  let cursorY = page.top;

  if (!laid.length) {
    page.ops.push({ kind: 'text', x: MARGIN + mm(1.5), y: cursorY - 14, size: 8, grey: 0.4, text: 'No transactions in this period.' });
    cursorY -= 26;
  }

  for (let i = 0; i < laid.length; i++) {
    const r = laid[i];
    /* Greedy fill: break only when the row (and, on the last row, the totals
       and summary block kept with it) cannot fit on this page. */
    const reserve = i === laid.length - 1 ? summaryBlockH : 0;
    if (cursorY - r.h < CONTENT_BOTTOM + reserve) {
      page = openPage(false, true);
      cursorY = page.top;
    }
    const yTop = cursorY;
    const yBottom = yTop - r.h;
    page.ops.push({ kind: 'line', x1: MARGIN, y1: yBottom, x2: RIGHT, y2: yBottom, ...HAIRLINE, width: 0.35 });

    const drawLines = (key: string, lines: string[], size = SIZE, bold = false, grey = 0.15) => {
      lines.forEach((line, li) => {
        page.ops.push({
          kind: 'text',
          x: layout.xs[key].x + mm(1.5),
          y: yTop - bandBaseline(ROW_PAD_Y / 2 + li * ROW_LINE_H, ROW_LINE_H, size),
          size,
          bold,
          grey,
          text: line,
        });
      });
    };

    drawLines('date', r.date, DATE_SIZE, false, 0.2);
    drawLines('ref', r.ref, REF_SIZE, true, 0.12);

    /* The description cell draws itself: a plain narration, or the capsule box
       with its settlement pill. Measuring and drawing share one layout, so the
       row is always exactly as tall as the block it holds. */
    drawNarration(page.ops, r.narration, layout.xs.narr.x + mm(1.5), yTop);

    /* The clinic cell, when this statement spans clinics: the same left edge
       and band as every other text column, wrapped inside its own width so a
       long clinic name never reaches the voucher beside it. */
    if (showClinic) {
      drawLines(
        'clinic',
        wrapText(r.clinicName || '—', layout.xs.clinic.w - mm(3), REF_SIZE),
        REF_SIZE,
        false,
        0.2,
      );
    }

    const moneyBaseline = yTop - bandBaseline(ROW_PAD_Y / 2, ROW_LINE_H, SIZE);
    const debitSize = fitSize(r.debit, layout.xs.debit.w - mm(3), SIZE, 5.2);
    const creditSize = fitSize(r.credit, layout.xs.credit.w - mm(3), SIZE, 5.2);
    const balanceSize = fitSize(r.balance, layout.xs.balance.w - mm(3), SIZE + 0.2, 5.2);
    page.ops.push({ kind: 'text', x: cellX(layout, 'debit', r.debit, debitSize), y: moneyBaseline, size: debitSize, grey: 0.15, text: r.debit });
    page.ops.push({ kind: 'text', x: cellX(layout, 'credit', r.credit, creditSize), y: moneyBaseline, size: creditSize, grey: 0.15, text: r.credit });
    page.ops.push({ kind: 'text', x: cellX(layout, 'balance', r.balance, balanceSize), y: moneyBaseline, size: balanceSize, bold: true, grey: 0.1, text: r.balance });

    cursorY = yBottom;
    page.frameBottom = yBottom;
  }

  /* ---- grand total + account summary, exactly once, kept together ---- */
  if (cursorY - summaryBlockH < CONTENT_BOTTOM) {
    page = openPage(false, false);
    cursorY = page.top;
  }

  let ty = cursorY - 6;
  page.ops.push({ kind: 'line', x1: MARGIN, y1: ty + 2, x2: RIGHT, y2: ty + 2, ...NAVY, width: 1.1 });
  const count = summary.transactionCount;
  page.ops.push({
    kind: 'text',
    x: MARGIN + mm(1.5),
    y: ty - 9,
    size: SIZE,
    bold: true,
    grey: 0.1,
    text: `TOTAL (${count} TRANSACTION${count === 1 ? '' : 'S'})`,
  });
  page.ops.push({ kind: 'text', x: rightAligned(layout, 'debit', pk(summary.totalDebits), SIZE), y: ty - 9, size: SIZE, bold: true, grey: 0.1, text: pk(summary.totalDebits) });
  page.ops.push({ kind: 'text', x: rightAligned(layout, 'credit', pk(summary.totalCredits), SIZE), y: ty - 9, size: SIZE, bold: true, grey: 0.1, text: pk(summary.totalCredits) });
  page.ops.push({ kind: 'text', x: rightAligned(layout, 'balance', pk(summary.closingBalance), SIZE + 0.4), y: ty - 9, size: SIZE + 0.4, bold: true, grey: 0.05, text: pk(summary.closingBalance) });
  page.ops.push({ kind: 'line', x1: MARGIN, y1: ty - 13, x2: RIGHT, y2: ty - 13, ...NAVY, width: 0.8 });

  const boxW = mm(95);
  const boxX = RIGHT - boxW;
  const boxTop = ty - 24;
  const figs: [string, string][] = [
    ['OPENING BALANCE', pkr(summary.openingBalance)],
    ['TOTAL DEBITS', pkr(summary.totalDebits)],
    ['TOTAL CREDITS', pkr(summary.totalCredits)],
    ['CLOSING BALANCE', pkr(summary.closingBalance)],
  ];
  const fh = 11;
  const boxH = figs.length * fh + 18;
  page.ops.push({ kind: 'rectStroke', x: boxX, y: boxTop - boxH, w: boxW, h: boxH, width: 0.6, ...HAIRLINE });
  page.ops.push({ kind: 'text', x: boxX + mm(2), y: boxTop - 10, size: 6.5, bold: true, grey: 0.3, ...NAVY, text: `ACCOUNT SUMMARY · ${meta.accountName || 'Accounts Receivable'}` });
  figs.forEach(([k, v], i) => {
    const y = boxTop - 18 - i * fh;
    const vSize = fitSize(v, boxW - mm(45), 7, 5.2);
    page.ops.push({ kind: 'text', x: boxX + mm(2), y, size: 6.5, grey: 0.35, text: k });
    page.ops.push({ kind: 'text', x: boxX + boxW - mm(2) - textW(v, vSize), y, size: vSize, bold: i === 3, grey: 0.1, text: v });
  });

  const ry = boxTop - boxH - 8;
  page.ops.push({ kind: 'text', x: MARGIN + mm(1.5), y: ry, size: 6, grey: 0.42, text: verifyLine });

  /* Frames end at the last transaction row on each page. */
  for (const p of pages) {
    if (p.hasTable) drawTableFrame(p.ops, p.frameTop, p.frameBottom, layout);
  }

  const totalPages = pages.length;
  const pageSpecs = pages.map((p, i) => {
    const ops = p.ops.slice();
    drawFooter(ops, meta, i + 1, totalPages);
    return { ops, geo: { ...PAGE, W, H } };
  });

  return assemblePdf(pageSpecs, {
    title: `General Ledger - ${meta.clinicLabel} - ${meta.periodLabel}`,
    author: meta.labName,
    subject: `Accounts receivable statement for ${meta.clinicLabel}`,
    keywords: `general ledger, accounts receivable, ${meta.accountCode || ''}, ${meta.clinicLabel}`,
    creator: 'Dental Solutions',
    producer: 'Dental Solutions PDF Engine',
    created: meta.generatedOn,
  });
}
