/**
 * Expense-side reports as real PDF documents - built on the app's own PDF
 * engine (`./pdf`), the same one the General Ledger and statements use, not a
 * WebView2 capture.
 *
 * Why: a captured page cannot number its pages ("1/2", "2/2") - the browser
 * exposes no page counter to content. Here the page count is known before a
 * single page is written, so every footer says exactly where it sits.
 *
 * One generic renderer, three documents: the Cash Book (both money flows in
 * one running balance), the Expense Ledger (one head per row, running total)
 * and the Profit Report (monthly collected - expenses).
 */
import {
  GEOS,
  assemblePdf,
  wrapText,
  type PdfBuildResult,
  type PdfOp,
} from './pdf';

/** `08/12/2026` from an ISO day. */
const ddmm = (iso: string): string => {
  const [y, m, d] = (iso || '').split('-');
  return y && m && d ? `${d}/${m}/${y}` : iso || '';
};

const money = (n: number): string =>
  (n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });

/** Rough advance width of the PDF base fonts, for right alignment only. */
const widthOf = (s: string, size: number): number =>
  Array.from(s).reduce((w, ch) => {
    const em = /\d/.test(ch) ? 0.556 : ch === ',' || ch === '.' ? 0.278 : 0.5;
    return w + em * size;
  }, 0);

const FONT = 7.5;
const HEAD_FONT = 7;
const LINE_H = 8.5;

export interface ReportColumn {
  label: string;
  align: 'left' | 'right';
  /** Left edge (left columns). */
  x?: number;
  /** Wrap width; set on the one free-text column. */
  w?: number;
  /** Right edge (right columns). */
  right?: number;
}

export interface ReportRow {
  cells: string[];
  bold?: boolean;
  muted?: boolean;
}

export interface ReportTotals {
  label: string;
  /** Column index -> value. Missing columns print empty. */
  values: Record<number, string>;
}

export interface ReportMeta {
  /** Big document title, e.g. 'CASH BOOK'. */
  title: string;
  labName: string;
  /** Display labels, already formatted; '' = open end. */
  from: string;
  to: string;
  generatedOn: string;
}

interface ReportOptions extends ReportMeta {
  columns: ReportColumn[];
  rows: ReportRow[];
  /** Carry-in line printed under the column headings. */
  opening?: { label: string; values: Record<number, string> };
  totals?: ReportTotals;
  /** PDF document property. */
  docTitle: string;
}

export function buildReportPdf(opts: ReportOptions): PdfBuildResult {
  const g = GEOS['a4-portrait'];
  const BOTTOM = g.CONTENT_BOTTOM + 10;
  const FIRST_TOP = 636;
  const OTHER_TOP = 758;
  const TOTALS_H = 26;

  const laid = opts.rows.map((row) => {
    const wrapped = row.cells.map((cell, i) => {
      const w = opts.columns[i]?.w;
      return w ? wrapText(cell || '', w, FONT).slice(0, 3) : [cell || ''];
    });
    const lines = Math.max(1, ...wrapped.map((l) => l.length));
    return { row, wrapped, lines };
  });
  const heightOf = (item: (typeof laid)[number]) => 5 + item.lines * LINE_H;

  /* ── paginate ──────────────────────────────────────────────────────── */
  const pages: (typeof laid)[] = [];
  let page: typeof laid = [];
  let cursor = FIRST_TOP;
  laid.forEach((item, i) => {
    const reserve = i === laid.length - 1 ? TOTALS_H : 0;
    if (page.length > 0 && cursor - heightOf(item) < BOTTOM + reserve) {
      pages.push(page);
      page = [];
      cursor = OTHER_TOP;
    }
    page.push(item);
    cursor -= heightOf(item);
  });
  pages.push(page);
  /* The totals need their own page when the last one is exactly full. */
  if (cursor - TOTALS_H < BOTTOM) pages.push([]);

  const totalPages = pages.length;

  /* ── draw ─────────────────────────────────────────────────────────── */
  const specs = pages.map((pageRows, idx) => {
    const ops: PdfOp[] = [];
    const pageNo = idx + 1;

    const left = (y: number, value: string, x: number, size = FONT, bold = false, grey?: number) =>
      ops.push({ kind: 'text', x, y, size, bold, grey, text: value });
    const right = (y: number, value: string, edge: number, size = FONT, bold = false) =>
      ops.push({ kind: 'text', x: edge - widthOf(value, size), y, size, bold, text: value });

    if (idx === 0) {
      left(g.H - 40, opts.labName, g.MARGIN, 8, false, 0.35);
      left(g.H - 66, opts.title, (g.W - widthOf(opts.title, 16) * 1.08) / 2, 16, true);
      left(g.H - 84, `From: ${opts.from || 'beginning'}    To: ${opts.to || 'today'}`, g.MARGIN, 8, false, 0.3);
      left(g.H - 96, `Generated ${opts.generatedOn}`, g.MARGIN, 7, false, 0.45);
      ops.push({ kind: 'line', x1: g.MARGIN, y1: g.H - 104, x2: g.W - g.MARGIN, y2: g.H - 104, width: 1 });
    } else {
      left(g.H - 40, `${opts.title} (continued) - page ${pageNo}`, g.MARGIN, 9, true, 0.2);
    }

    /* Column headings, repeated on every page. */
    let y = (idx === 0 ? FIRST_TOP : OTHER_TOP) + 12;
    opts.columns.forEach((col) => {
      if (col.align === 'right') right(y, col.label, col.right ?? 0, HEAD_FONT, true);
      else left(y, col.label, col.x ?? 0, HEAD_FONT, true, 0.3);
    });
    y -= 4;
    ops.push({ kind: 'line', x1: g.MARGIN, y1: y, x2: g.W - g.MARGIN, y2: y, width: 0.8 });

    const drawCells = (
      cells: Record<number, string>,
      baseY: number,
      bold = false,
      grey?: number,
    ) => {
      Object.entries(cells).forEach(([key, value]) => {
        const i = Number(key);
        if (!value) return;
        const col = opts.columns[i];
        if (!col) return;
        if (col.align === 'right') right(baseY, value, col.right ?? 0, FONT, bold);
        else left(baseY, value, col.x ?? 0, FONT, bold, grey);
      });
    };

    if (idx === 0 && opts.opening) {
      y -= 12;
      drawCells(opts.opening.values, y, true, 0.35);
      ops.push({ kind: 'line', x1: g.MARGIN, y1: y - 4, x2: g.W - g.MARGIN, y2: y - 4, width: 0.3, grey: 0.8 });
    }

    for (const item of pageRows) {
      y -= heightOf(item);
      item.wrapped.forEach((lines, i) => {
        const col = opts.columns[i];
        if (!col || lines.every((l) => !l)) return;
        lines.forEach((line, li) => {
          const at = y + 2 - li * LINE_H;
          if (col.align === 'right') right(at, line, col.right ?? 0, FONT, item.row.bold);
          else left(at, line, col.x ?? 0, FONT, item.row.bold, item.row.muted ? 0.45 : undefined);
        });
      });
      ops.push({ kind: 'line', x1: g.MARGIN, y1: y - 3, x2: g.W - g.MARGIN, y2: y - 3, width: 0.3, grey: 0.85 });
    }

    /* Totals close the book, on the last page only. */
    if (idx === totalPages - 1 && opts.totals) {
      y -= TOTALS_H;
      ops.push({ kind: 'line', x1: g.MARGIN, y1: y + 12, x2: g.W - g.MARGIN, y2: y + 12, width: 1 });
      left(y, opts.totals.label, opts.columns[0]?.x ?? g.MARGIN, FONT + 0.5, true);
      Object.entries(opts.totals.values).forEach(([key, value]) => {
        const col = opts.columns[Number(key)];
        if (!value || !col) return;
        if (col.align === 'right') right(y, value, col.right ?? 0, FONT + 0.5, true);
        else left(y, value, col.x ?? 0, FONT + 0.5, true);
      });
    }

    /* Footer: identity left, page number right - the thing a capture cannot do. */
    ops.push({ kind: 'line', x1: g.MARGIN, y1: 58, x2: g.W - g.MARGIN, y2: 58, width: 0.5, grey: 0.7 });
    left(44, opts.labName, g.MARGIN, 7, false, 0.45);
    right(44, `Page ${pageNo} of ${totalPages}`, g.W - g.MARGIN, 7, true);

    return { ops, geo: g };
  });

  return assemblePdf(specs, {
    title: opts.docTitle,
    author: opts.labName,
    subject: `${opts.docTitle} ${opts.from || ''} - ${opts.to || ''}`.trim(),
  });
}

/* ── the three documents ─────────────────────────────────────────────── */

export interface CashBookPdfRow {
  date: string;
  voucher: string;
  party: string;
  narration: string;
  inAmt: number;
  outAmt: number;
  balance: number;
}

export interface CashBookPdfMeta {
  labName: string;
  from: string;
  to: string;
  generatedOn: string;
  openingBalance: number;
}

const CASH_COLUMNS: ReportColumn[] = [
  { label: 'Date', x: 36, align: 'left' },
  { label: 'Voucher ID', x: 84, align: 'left' },
  { label: 'Party', x: 152, align: 'left' },
  { label: 'Narration', x: 236, w: 148, align: 'left' },
  { label: 'IN', right: 444, align: 'right' },
  { label: 'OUT', right: 504, align: 'right' },
  { label: 'Balance', right: 559, align: 'right' },
];

export function buildCashBookPdf(rows: CashBookPdfRow[], meta: CashBookPdfMeta): PdfBuildResult {
  const totalIn = rows.reduce((s, r) => s + r.inAmt, 0);
  const totalOut = rows.reduce((s, r) => s + r.outAmt, 0);
  return buildReportPdf({
    title: 'CASH BOOK',
    docTitle: 'Cash Book',
    labName: meta.labName,
    from: meta.from,
    to: meta.to,
    generatedOn: meta.generatedOn,
    columns: CASH_COLUMNS,
    rows: rows.map((r) => ({
      cells: [
        ddmm(r.date),
        r.voucher,
        r.party,
        r.narration,
        r.inAmt ? money(r.inAmt) : '',
        r.outAmt ? money(r.outAmt) : '',
        money(r.balance),
      ],
    })),
    opening: {
      label: 'Previous Balance',
      values: { 2: 'Previous Balance', 6: money(meta.openingBalance) },
    },
    totals: { label: 'Total', values: { 4: money(totalIn), 5: money(totalOut) } },
  });
}

export interface ExpenseLedgerPdfRow {
  date: string;
  voucher: string;
  head: string;
  description: string;
  method: string;
  amount: number;
  running: number;
}

export function buildExpenseLedgerPdf(
  rows: ExpenseLedgerPdfRow[],
  meta: Omit<CashBookPdfMeta, 'openingBalance'>,
): PdfBuildResult {
  return buildReportPdf({
    title: 'EXPENSE REPORT',
    docTitle: 'Expense Report',
    labName: meta.labName,
    from: meta.from,
    to: meta.to,
    generatedOn: meta.generatedOn,
    columns: [
      { label: 'Date', x: 36, align: 'left' },
      { label: 'Head', x: 84, align: 'left' },
      { label: 'Expense', x: 152, w: 180, align: 'left' },
      { label: 'Method', x: 348, align: 'left' },
      { label: 'Amount', right: 504, align: 'right' },
      { label: 'Running', right: 559, align: 'right' },
    ],
    rows: rows.map((r) => ({
      cells: [ddmm(r.date), r.head, r.description, r.method, money(r.amount), money(r.running)],
    })),
    totals: {
      label: 'Total',
      values: { 4: money(rows.reduce((s, r) => s + r.amount, 0)) },
    },
  });
}

export interface ProfitPdfRow {
  month: string;
  collected: number;
  expenses: number;
  profit: number;
}

export function buildProfitReportPdf(
  rows: ProfitPdfRow[],
  meta: Omit<CashBookPdfMeta, 'openingBalance'>,
): PdfBuildResult {
  return buildReportPdf({
    title: 'PROFIT REPORT',
    docTitle: 'Profit Report',
    labName: meta.labName,
    from: meta.from,
    to: meta.to,
    generatedOn: meta.generatedOn,
    columns: [
      { label: 'Month', x: 36, align: 'left' },
      { label: 'Collected', right: 380, align: 'right' },
      { label: 'Expenses', right: 470, align: 'right' },
      { label: 'Profit', right: 559, align: 'right' },
    ],
    rows: rows.map((r) => ({
      cells: [r.month, money(r.collected), money(r.expenses), money(r.profit)],
    })),
    totals: {
      label: 'Total',
      values: {
        1: money(rows.reduce((s, r) => s + r.collected, 0)),
        2: money(rows.reduce((s, r) => s + r.expenses, 0)),
        3: money(rows.reduce((s, r) => s + r.profit, 0)),
      },
    },
  });
}
