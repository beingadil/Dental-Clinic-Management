/**
 * Direct PDF for the batch account statement — the Reports-module approach.
 *
 * Reports export PDFs by BUILDING them (`src/lib/pdf.ts` + `downloadPdf`): real
 * pages, selectable text, white paper, no screenshot of the application window.
 * The statement used to go through WebView2's `PrintToPdfStream` instead, which
 * paints whatever is on screen — so the dark application mat around the preview
 * sheet ended up in the file as "big black corners".
 *
 * This builder makes the statement the same kind of document as a report: the
 * sheets are emitted from the statement's own data, one PDF page per preview
 * sheet, with nothing from the UI chrome anywhere in the file. The paper box,
 * the sheet count and every figure come from the state the preview renders, so
 * the PDF and the paper preview still describe one statement.
 */
import {
  assemblePdf,
  fitShrink,
  GEOS,
  mm,
  textW,
  wrapText,
  type Geo,
  type PdfBuildResult,
  type PdfOp,
} from './pdf';
import {
  invoiceBalanceDue,
  partlyPaidAmount,
  roundMoney,
  settlementStateFrom,
  SETTLEMENT_LABEL,
} from '../services/financeDomain';
import type { StatementPage } from '../services/statementPagination';
import type { InvoiceAccountPosition } from '../services/invoiceAccount';
import type { BrandingSettings, DentalCase, Invoice } from '../types';
import {
  caseDetailInlineText,
  findCaseForInvoice,
  formatReceivedDate,
  STATEMENT_DETAIL_OMIT,
} from '../services/ledgerCaseDetail';
import { invoiceEntryDate } from '../services/invoiceOrder';
import { getTodayStr } from '../utils/dateUtils';

export interface BatchStatementPdfInput {
  /** One PDF page per entry, already paginated exactly as the preview is. */
  pages: StatementPage<Invoice>[];
  /** The whole selection, for continuous serial numbers and the closing block. */
  invoices: Invoice[];
  cases: DentalCase[];
  branding: BrandingSettings;
  clinicName?: string;
  period?: { from: string; to: string } | null;
  sections: string[];
  printSettings?: { paper?: 'a4' | 'letter'; margin?: 'narrow' | 'normal' | 'wide' };
  accountPosition?: InvoiceAccountPosition | null;
  advanceBalance?: number;
}

const money = (n: number) => `PKR ${(n || 0).toLocaleString('en-US')}`;
const signedMoney = (n: number) => {
  const value = n || 0;
  if (value < 0) return `${money(Math.abs(value))} Cr`;
  if (value > 0) return `${money(value)} Dr`;
  return money(0);
};

/** Column shares mirror the fixed-width table in printRenderer.tsx. */
const COLS: [string, string, number, 'left' | 'right' | 'center'][] = [
  ['sr', 'Sr', 4, 'center'],
  ['date', 'Date', 11, 'left'],
  ['invoice', 'Invoice #', 11, 'left'],
  ['case', 'Case', 35, 'left'],
  ['price', 'Price', 11, 'right'],
  ['units', 'Units', 6, 'right'],
  ['total', 'Total', 12, 'right'],
  ['paid', 'Paid', 10, 'center'],
];

const NAVY: [number, number, number] = [0.106, 0.188, 0.275];
const HAIR = { grey: 0.58 } as const;

/**
 * Lay the statement out as PDF page operations. Exported so the page contract
 * (one page per preview sheet, white paper, no full-page ink) can be tested
 * without parsing the finished file.
 */
export function buildBatchStatementPages(
  input: BatchStatementPdfInput,
): { ops: PdfOp[]; geo: Geo }[] {
  const paper = input.printSettings?.paper || 'a4';
  const marginMm =
    input.printSettings?.margin === 'narrow' ? 8
    : input.printSettings?.margin === 'wide' ? 18
    : 12;
  const base = GEOS[`${paper}-portrait`] || GEOS['a4-portrait'];
  const margin = mm(marginMm);
  const geo: Geo = {
    ...base,
    MARGIN: margin,
    CONTENT_W: base.W - margin * 2,
  };
  const W = base.W;
  const H = base.H;
  const right = W - margin;
  const contentW = geo.CONTENT_W;
  const sections = input.sections;
  const on = (id: string) => sections.includes(id);
  const account = input.accountPosition ?? null;
  const anyAccountRow = [
    'openingBalance', 'invoiceAmount', 'cashPaid', 'advanceReceived',
    'adjustments', 'netMovement', 'closingBalance',
  ].some(on);
  const showBank = on('bank') && Boolean(input.branding?.bankName);
  const serialByInvoiceId = new Map(input.invoices.map((inv, i) => [inv.id, i + 1]));
  const pageCount = Math.max(1, input.pages.length);
  const labName = input.branding?.lab_name || input.branding?.appName || 'Dental Lab';

  const periodLabel = input.period?.from && input.period?.to
    ? `${input.period.from} → ${input.period.to}`
    : input.period?.from ? `From ${input.period.from}`
    : input.period?.to ? `Up to ${input.period.to}`
    : 'All Time';

  const specs: { ops: PdfOp[]; geo: Geo }[] = input.pages.length
    ? input.pages.map((sheet, index) => {
        const ops: PdfOp[] = [];
        const continued = index > 0;
        const closing = index === input.pages.length - 1;

        /* ── letterhead: paper white, grey ink, one navy accent ── */
        ops.push({ kind: 'rect', x: margin, y: H - mm(8), w: contentW, h: 1.8, grey: 0.12, ...NAVY });
        ops.push({
          kind: 'text', x: margin, y: H - mm(14), size: 9, bold: true, grey: 0.18,
          text: fitShrink(labName, contentW * 0.62, 9).text,
        });
        const contact = [
          input.branding?.address,
          input.branding?.phone ? `Tel: ${input.branding.phone}` : '',
          input.branding?.email,
        ].filter(Boolean).join('  ·  ');
        if (contact) {
          ops.push({
            kind: 'text', x: margin, y: H - mm(18.5), size: 6, grey: 0.45,
            text: fitShrink(contact, contentW * 0.62, 6).text,
          });
        }

        /* Center the title in the space LEFT of the facts box, not in the
           page: the facts box occupies the top-right corner, and a page-centred
           title ran straight through its left rule. */
        const title = 'ACCOUNT STATEMENT';
        const boxW = mm(78);
        const titleW = textW(title, 13) + 24;
        const leftAreaW = (right - boxW) - margin;
        const titleX = margin + Math.max(0, (leftAreaW - titleW) / 2);
        ops.push({
          kind: 'rectStroke', x: titleX, y: H - mm(29), w: titleW, h: 14,
          grey: 0.12, width: 1,
        });
        ops.push({
          kind: 'text', x: titleX + 12, y: H - mm(24.4), size: 11, bold: true,
          grey: 0.08, text: title,
        });

        /* The facts a reader checks first, in a ruled box on the right. */
        const boxX = right - boxW;
        const facts: [string, string][] = [
          ['STATEMENT FOR', input.clinicName || '—'],
          ['PERIOD', periodLabel],
          ['GENERATED', getTodayStr()],
          ['CURRENCY', 'PKR'],
        ];
        const factRowH = 10.5;
        const boxTop = H - mm(8);
        const boxBottom = boxTop - facts.length * factRowH;
        ops.push({
          kind: 'rectStroke', x: boxX, y: boxBottom, w: boxW,
          h: boxTop - boxBottom, width: 0.5, ...HAIR,
        });
        ops.push({
          kind: 'line', x1: boxX + mm(26), y1: boxBottom, x2: boxX + mm(26), y2: boxTop,
          ...HAIR, width: 0.3,
        });
        facts.forEach(([label, value], i) => {
          const y = boxTop - (i + 1) * factRowH + 3;
          ops.push({ kind: 'text', x: boxX + mm(2), y, size: 5.5, bold: true, grey: 0.45, text: label });
          const fitted = fitShrink(value, boxW - mm(28), 6.2);
          ops.push({
            kind: 'text', x: boxX + mm(27), y, size: fitted.size,
            bold: true, grey: 0.12, text: fitted.text,
          });
          if (i < facts.length - 1) {
            ops.push({
              kind: 'line', x1: boxX, y1: y - 2.5, x2: right, y2: y - 2.5,
              ...HAIR, width: 0.3,
            });
          }
        });

        const ruleY = H - mm(46);
        ops.push({ kind: 'line', x1: margin, y1: ruleY, x2: right, y2: ruleY, ...NAVY, width: 0.8 });

        /* The statement-for and period lines the preview shows. */
        let cursor = ruleY - 10;
        if (on('statementFor')) {
          ops.push({
            kind: 'text', x: margin, y: cursor, size: 7, grey: 0.15,
            text: `STATEMENT FOR  ${input.clinicName || '—'}`,
          });
          cursor -= 9;
        }
        if (on('period')) {
          ops.push({
            kind: 'text', x: margin, y: cursor, size: 7, grey: 0.15,
            text: `${continued ? 'PERIOD (CONTINUED)' : 'PERIOD'}  ${periodLabel}`,
          });
          cursor -= 9;
        }
        if (pageCount > 1) {
          const marker = `Page ${index + 1} of ${pageCount}${continued ? ' (continued)' : ''}`;
          ops.push({
            kind: 'text', x: right - textW(marker, 6.5), y: cursor,
            size: 6.5, bold: true, grey: 0.4, text: marker,
          });
          cursor -= 9;
        }

        /* ── invoice table ── */
        const colW = COLS.map(([, , w]) => (w / 100) * contentW);
        const xs: number[] = [];
        let acc = margin;
        for (const w of colW) { xs.push(acc); acc += w; }
        const closingOnly = sheet.rows.length === 0 && input.invoices.length > 0;

        if (on('invoiceTable') && !closingOnly) {
          const headBottom = cursor - 12;
          ops.push({ kind: 'rect', x: margin, y: headBottom, w: contentW, h: 12, grey: 0.93 });
          COLS.forEach(([, label], i) => {
            const fit = fitShrink(label.toUpperCase(), colW[i] - 2, 6);
            const align = COLS[i][3];
            const x = align === 'right'
              ? xs[i] + colW[i] - textW(fit.text, fit.size) - 1.5
              : align === 'center'
              ? xs[i] + (colW[i] - textW(fit.text, fit.size)) / 2
              : xs[i] + 1.5;
            ops.push({
              kind: 'text', x, y: headBottom + 3.5,
              size: fit.size, bold: true, grey: 0.25, text: fit.text,
            });
          });
          ops.push({
            kind: 'line', x1: margin, y1: headBottom, x2: right, y2: headBottom,
            ...NAVY, width: 0.7,
          });
          cursor = headBottom - 2;
          const frameTop = headBottom;

          const cell = (i: number, text: string, top: number, size = 6.2, bold = false, greyValue = 0.15) => {
            const fit = fitShrink(text, colW[i] - 2, size);
            const align = COLS[i][3];
            const x = align === 'right'
              ? xs[i] + colW[i] - textW(fit.text, fit.size) - 1.5
              : align === 'center'
              ? xs[i] + (colW[i] - textW(fit.text, fit.size)) / 2
              : xs[i] + 1.5;
            ops.push({ kind: 'text', x, y: top - 7, size: fit.size, bold, grey: greyValue, text: fit.text });
          };

          sheet.rows.forEach((inv) => {
            const linkedCase = findCaseForInvoice(inv, input.cases);
            const detail = linkedCase
              ? caseDetailInlineText(linkedCase, { omit: STATEMENT_DETAIL_OMIT })
              : '';
            const received = linkedCase ? formatReceivedDate(linkedCase) : '';
            const units = linkedCase
              ? linkedCase.units_count || linkedCase.selected_teeth?.length || 1
              : 1;
            const pricePerUnit = linkedCase && units > 0 ? linkedCase.price / units : inv.final_amount;
            const serial = serialByInvoiceId.get(inv.id) ?? 1;
            const waiting = partlyPaidAmount(inv);
            const state = settlementStateFrom(invoiceBalanceDue(inv), inv.amount_paid || 0);
            const detailLines = detail ? wrapText(detail, colW[3] - 3, 5.5).slice(0, 2) : [];
            const rowH = 11 + Math.max(0, detailLines.length - 1) * 6 + (waiting > 0 ? 5 : 0);
            const top = cursor;
            cursor -= rowH;
            ops.push({ kind: 'line', x1: margin, y1: cursor, x2: right, y2: cursor, ...HAIR, width: 0.35 });

            cell(0, String(serial), top, 6.2, true);
            cell(1, received || invoiceEntryDate(inv) || '—', top);
            cell(2, inv.invoice_number || '—', top, 6.2, true);
            cell(3, inv.case_number || '—', top, 6.2, true);
            detailLines.forEach((line, li) => {
              const fit = fitShrink(line, colW[3] - 3, 5.5);
              ops.push({
                kind: 'text', x: xs[3] + 1.5, y: top - 13 - li * 6,
                size: fit.size, grey: 0.35, text: fit.text,
              });
            });
            cell(4, money(pricePerUnit), top);
            cell(5, String(units), top);
            if (waiting > 0) {
              cell(6, money(waiting), top, 6.2, true);
              const full = fitShrink(money(inv.final_amount), colW[6] - 2, 5);
              ops.push({
                kind: 'text', x: xs[6] + colW[6] - textW(full.text, full.size) - 1.5,
                y: top - 13, size: full.size, grey: 0.5, text: full.text,
              });
            } else {
              cell(6, money(inv.final_amount), top, 6.2, true);
            }
            cell(7, SETTLEMENT_LABEL[state], top, 5.8, true, 0.25);
          });

          if (sheet.rows.length === 0) {
            ops.push({
              kind: 'text', x: margin + 3, y: cursor + 12, size: 7,
              grey: 0.4, text: 'No invoices in this period.',
            });
          }
          /* Frame stops at the last row — never a full-height empty grid. */
          if (cursor < frameTop) {
            ops.push({ kind: 'line', x1: margin, y1: cursor, x2: margin, y2: frameTop, ...HAIR, width: 0.4 });
            ops.push({ kind: 'line', x1: right, y1: cursor, x2: right, y2: frameTop, ...HAIR, width: 0.4 });
          }
        }

        /* ── closing block: once, on the final sheet ── */
        if (closing && anyAccountRow && account) {
          cursor -= 8;
          const blockW = mm(86);
          const blockX = right - blockW;
          const rowH = 10;
          const netMovement = roundMoney(
            account.invoiceAmount - account.cashPaid - (account.advanceReceived || 0)
              - account.creditNotes + (account.debitNotes || 0),
          );
          const adjustmentsNet = roundMoney(account.creditNotes - (account.debitNotes || 0));
          const rows: [string, string, boolean][] = [];
          if (on('openingBalance')) rows.push(['Opening balance', signedMoney(account.openingBalance), false]);
          if (on('openingBalance') && account.advanceDeposit > 0) {
            rows.push(['  Advance held b/f (included above)', money(account.advanceDeposit), false]);
          }
          if (on('invoiceAmount')) rows.push(['Invoices this period', `+${money(account.invoiceAmount)}`, false]);
          if (on('cashPaid')) rows.push(['Receipts this period', `-${money(account.cashPaid)}`, false]);
          if (on('advanceReceived') && (account.advanceReceived || 0) > 0) {
            rows.push(['Advance received this period', `-${money(account.advanceReceived)}`, false]);
          }
          if (on('adjustments') && adjustmentsNet !== 0) {
            rows.push([
              'Adjustments (notes)',
              `${adjustmentsNet > 0 ? '-' : '+'}${money(Math.abs(adjustmentsNet))}`,
              false,
            ]);
          }
          if (on('netMovement')) rows.push(['Net movement this period', signedMoney(netMovement), true]);
          if (on('closingBalance')) {
            rows.push([
              'CLOSING BALANCE',
              `${money(Math.abs(account.closingBalance))}${account.closingBalance < 0 ? ' Cr' : account.closingBalance > 0 ? ' Dr' : ''}`,
              true,
            ]);
          }
          /* Room for the heading, one baseline per row and the bottom rule. */
          const blockBottom = cursor - rows.length * rowH - 14;
          ops.push({
            kind: 'rect', x: blockX, y: blockBottom, w: blockW, h: cursor - blockBottom, grey: 0.97,
          });
          ops.push({
            kind: 'rectStroke', x: blockX, y: blockBottom, w: blockW,
            h: cursor - blockBottom, ...HAIR, width: 0.5,
          });
          ops.push({
            kind: 'text', x: blockX + 4, y: cursor - 6, size: 6.5, bold: true, grey: 0.35,
            text: 'ACCOUNT BALANCE',
          });
          rows.forEach(([label, value, strong], i) => {
            const y = cursor - 16 - i * rowH;
            ops.push({
              kind: 'text', x: blockX + 4, y, size: strong ? 6.4 : 6,
              bold: strong, grey: strong ? 0.1 : 0.3,
              text: fitShrink(label, blockW * 0.55, 6).text,
            });
            const valueFit = fitShrink(value, blockW * 0.42, strong ? 6.6 : 6);
            ops.push({
              kind: 'text', x: right - 4 - textW(valueFit.text, valueFit.size), y,
              size: valueFit.size, bold: strong, grey: 0.1, text: valueFit.text,
            });
          });
          cursor = blockBottom - 6;
          if (on('closingBalance') && (account.unallocatedAdvance || 0) > 0) {
            ops.push({
              kind: 'text', x: blockX, y: cursor, size: 5.8, grey: 0.4,
              text: fitShrink(
                `Advance held c/f (not applied): ${money(account.unallocatedAdvance)}`, blockW, 5.8,
              ).text,
            });
            cursor -= 8;
          }
          if (account.selectionLimited) {
            ops.push({
              kind: 'text', x: blockX, y: cursor, size: 5.5, grey: 0.45,
              text: 'Covers only the invoices selected for printing.',
            });
          }
        }

        if (closing && showBank) {
          const lines = [
            input.branding.bankName,
            input.branding.bankAccountTitle,
            input.branding.bankAccountNumber ? `A/C: ${input.branding.bankAccountNumber}` : '',
            input.branding.bankIban ? `IBAN: ${input.branding.bankIban}` : '',
          ].filter(Boolean) as string[];
          const bankH = 10 + lines.length * 9;
          ops.push({ kind: 'rect', x: margin, y: cursor - bankH, w: contentW, h: bankH, grey: 0.975 });
          ops.push({
            kind: 'rectStroke', x: margin, y: cursor - bankH, w: contentW, h: bankH,
            ...HAIR, width: 0.4,
          });
          ops.push({
            kind: 'text', x: margin + 4, y: cursor - 8, size: 6, bold: true, grey: 0.35,
            text: 'BANK TRANSFER DETAILS',
          });
          lines.forEach((line, i) => {
            ops.push({
              kind: 'text', x: margin + 4, y: cursor - 17 - i * 9, size: 6.2, grey: 0.2,
              text: fitShrink(line, contentW - 8, 6.2).text,
            });
          });
        }

        /* Footer on every sheet. */
        if (on('footer')) {
          const footerY = mm(12);
          ops.push({
            kind: 'line', x1: margin, y1: footerY + 8, x2: right, y2: footerY + 8,
            ...HAIR, width: 0.4,
          });
          ops.push({
            kind: 'text', x: margin, y: footerY, size: 6, grey: 0.45,
            text: fitShrink(`${labName} — Account Statement — ${periodLabel}`, contentW - 90, 6).text,
          });
          const pg = `Page ${index + 1} of ${pageCount}`;
          ops.push({
            kind: 'text', x: right - textW(pg, 6), y: footerY, size: 6, bold: true, grey: 0.45, text: pg,
          });
        }
        return { ops, geo };
      })
    : [emptyPage(geo, H, W, input, labName, periodLabel)];

  return specs;
}

/** Build the statement PDF. One sheet in the preview = one page here. */
export function buildBatchStatementPdf(input: BatchStatementPdfInput): PdfBuildResult {
  const pages = buildBatchStatementPages(input);
  const period = input.period?.from && input.period?.to
    ? `${input.period.from} → ${input.period.to}`
    : input.period?.from || input.period?.to || 'All Time';
  const labName = input.branding?.lab_name || input.branding?.appName || 'Dental Lab';
  return assemblePdf(pages, {
    title: `Account Statement - ${input.clinicName || 'Clinic'} - ${period}`,
    author: labName,
    subject: 'Account statement of invoices and receipts for the selected period',
    creator: 'Dental Solutions',
    producer: 'Dental Solutions PDF Engine',
    created: getTodayStr(),
  });
}

/** An empty statement is still a document: one clean page saying so. */
function emptyPage(
  geo: Geo,
  H: number,
  W: number,
  input: BatchStatementPdfInput,
  labName: string,
  periodLabel: string,
): { ops: PdfOp[]; geo: Geo } {
  const ops: PdfOp[] = [
    { kind: 'rect', x: geo.MARGIN, y: H - mm(8), w: geo.CONTENT_W, h: 1.8, grey: 0.12, ...NAVY },
    { kind: 'text', x: geo.MARGIN, y: H - mm(14), size: 9, bold: true, grey: 0.18, text: labName },
    { kind: 'text', x: geo.MARGIN, y: H - mm(26), size: 13, bold: true, grey: 0.08, text: 'ACCOUNT STATEMENT' },
    { kind: 'line', x1: geo.MARGIN, y1: H - mm(32), x2: W - geo.MARGIN, y2: H - mm(32), ...NAVY, width: 0.8 },
    { kind: 'text', x: geo.MARGIN, y: H - mm(40), size: 7, grey: 0.3, text: `Period: ${periodLabel}` },
    {
      kind: 'text', x: geo.MARGIN, y: H - mm(50), size: 8, grey: 0.4,
      text: input.clinicName
        ? `No invoices for ${input.clinicName} in this period.`
        : 'No invoices in this period.',
    },
  ];
  return { ops, geo };
}
