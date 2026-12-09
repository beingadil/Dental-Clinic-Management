/**
 * Cash Book PDF - built on the app's own PDF engine (`./pdf`), the same one
 * the General Ledger and statement reports use, not a WebView2 capture.
 *
 * Why: a captured page cannot number its pages ("1/2", "2/2") - the browser
 * exposes no page counter to content. Here the page count is known before a
 * single page is written, so every footer says exactly where it sits.
 *
 * Shape follows the accounting cash book: Date | Voucher | Party | Narration |
 * IN | OUT | Balance, a Previous Balance carry-in line, the row's own running
 * balance, and one Total line for IN and OUT.
 */
import {
  GEOS,
  assemblePdf,
  wrapText,
  type PdfBuildResult,
  type PdfOp,
} from './pdf';

export interface CashBookPdfRow {
  /** ISO day (YYYY-MM-DD). */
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
  /** Display labels, already formatted; '' = open end. */
  from: string;
  to: string;
  generatedOn: string;
  openingBalance: number;
}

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

/** Column geometry inside the A4 content box (36..559). */
const COL = {
  date: { x: 36, w: 48 },
  voucher: { x: 84, w: 68 },
  party: { x: 152, w: 84 },
  narration: { x: 236, w: 148 },
  in: { right: 444 },
  out: { right: 504 },
  balance: { right: 559 },
};

export function buildCashBookPdf(
  rows: CashBookPdfRow[],
  meta: CashBookPdfMeta,
): PdfBuildResult {
  const g = GEOS['a4-portrait'];
  const BOTTOM = g.CONTENT_BOTTOM + 10;
  const FIRST_TOP = 636;
  const OTHER_TOP = 758;
  const TOTALS_H = 26;

  const laid = rows.map((row) => ({
    row,
    lines: wrapText(row.narration || '', COL.narration.w, FONT).slice(0, 3),
  }));
  const heightOf = (item: (typeof laid)[number]) =>
    5 + Math.max(1, item.lines.length) * LINE_H;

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
  if (cursor - TOTALS_H < BOTTOM) {
    pages.push([]);
  }

  const totalIn = rows.reduce((s, r) => s + r.inAmt, 0);
  const totalOut = rows.reduce((s, r) => s + r.outAmt, 0);
  const totalPages = pages.length;

  /* ── draw ─────────────────────────────────────────────────────────── */
  const specs = pages.map((pageRows, idx) => {
    const ops: PdfOp[] = [];
    const pageNo = idx + 1;

    const right = (y: number, value: string, edge: number, size = FONT, bold = false) =>
      ops.push({
        kind: 'text',
        x: edge - widthOf(value, size),
        y,
        size,
        bold,
        text: value,
      });
    const left = (y: number, value: string, x: number, size = FONT, bold = false, grey?: number) =>
      ops.push({ kind: 'text', x, y, size, bold, grey, text: value });

    if (idx === 0) {
      left(g.H - 40, meta.labName, g.MARGIN, 8, false, 0.35);
      const title = 'CASH BOOK';
      left(g.H - 66, title, (g.W - widthOf(title, 16) * 1.08) / 2, 16, true);
      left(
        g.H - 84,
        `From: ${meta.from || 'beginning'}    To: ${meta.to || 'today'}`,
        g.MARGIN,
        8,
        false,
        0.3,
      );
      left(g.H - 96, `Generated ${meta.generatedOn}`, g.MARGIN, 7, false, 0.45);
      ops.push({
        kind: 'line',
        x1: g.MARGIN,
        y1: g.H - 104,
        x2: g.W - g.MARGIN,
        y2: g.H - 104,
        width: 1,
      });
    } else {
      left(g.H - 40, `CASH BOOK (continued) - page ${pageNo}`, g.MARGIN, 9, true, 0.2);
    }

    /* Column headings, repeated on every page. */
    let y = (idx === 0 ? FIRST_TOP : OTHER_TOP) + 12;
    left(y, 'Date', COL.date.x, HEAD_FONT, true, 0.3);
    left(y, 'Voucher ID', COL.voucher.x, HEAD_FONT, true, 0.3);
    left(y, 'Party', COL.party.x, HEAD_FONT, true, 0.3);
    left(y, 'Narration', COL.narration.x, HEAD_FONT, true, 0.3);
    right(y, 'IN', COL.in.right, HEAD_FONT, true);
    right(y, 'OUT', COL.out.right, HEAD_FONT, true);
    right(y, 'Balance', COL.balance.right, HEAD_FONT, true);
    y -= 4;
    ops.push({ kind: 'line', x1: g.MARGIN, y1: y, x2: g.W - g.MARGIN, y2: y, width: 0.8 });

    /* Previous Balance opens the book. */
    if (idx === 0) {
      y -= 12;
      left(y, 'Previous Balance', COL.party.x, FONT, false, 0.35);
      right(y, money(meta.openingBalance), COL.balance.right, FONT, true);
      ops.push({ kind: 'line', x1: g.MARGIN, y1: y - 4, x2: g.W - g.MARGIN, y2: y - 4, width: 0.3, grey: 0.8 });
    }

    for (const item of pageRows) {
      y -= heightOf(item);
      left(y + 2, ddmm(item.row.date), COL.date.x);
      left(y + 2, item.row.voucher, COL.voucher.x);
      left(y + 2, item.row.party, COL.party.x);
      item.lines.forEach((line, i) => left(y + 2 - i * LINE_H, line, COL.narration.x));
      if (item.row.inAmt) right(y + 2, money(item.row.inAmt), COL.in.right);
      if (item.row.outAmt) right(y + 2, money(item.row.outAmt), COL.out.right);
      right(y + 2, money(item.row.balance), COL.balance.right, FONT, true);
      ops.push({ kind: 'line', x1: g.MARGIN, y1: y - 3, x2: g.W - g.MARGIN, y2: y - 3, width: 0.3, grey: 0.85 });
    }

    /* Totals close the book, on the last page only. */
    if (idx === totalPages - 1) {
      y -= TOTALS_H;
      ops.push({ kind: 'line', x1: g.MARGIN, y1: y + 12, x2: g.W - g.MARGIN, y2: y + 12, width: 1 });
      left(y, 'Total', COL.voucher.x, FONT + 0.5, true);
      right(y, money(totalIn), COL.in.right, FONT + 0.5, true);
      right(y, money(totalOut), COL.out.right, FONT + 0.5, true);
    }

    /* Footer: identity left, page number right - the thing a capture cannot do. */
    ops.push({ kind: 'line', x1: g.MARGIN, y1: 58, x2: g.W - g.MARGIN, y2: 58, width: 0.5, grey: 0.7 });
    left(44, meta.labName, g.MARGIN, 7, false, 0.45);
    right(44, `Page ${pageNo} of ${totalPages}`, g.W - g.MARGIN, 7, true);

    return { ops, geo: g };
  });

  return assemblePdf(specs, {
    title: 'Cash Book',
    author: meta.labName,
    subject: `Cash Book ${meta.from || ''} - ${meta.to || ''}`.trim(),
  });
}
