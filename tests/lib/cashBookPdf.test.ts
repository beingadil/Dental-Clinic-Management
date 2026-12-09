import { describe, it, expect } from 'vitest';
import { buildCashBookPdf, type CashBookPdfRow } from '../../src/lib/cashBookPdf';

/**
 * The Cash Book PDF is written by the app's own engine (not a WebView2
 * capture) precisely so it can number its pages. These tests pin that.
 */

const row = (i: number, over: Partial<CashBookPdfRow> = {}): CashBookPdfRow => ({
  date: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
  voucher: `CRV-26-12-${String(i + 1).padStart(3, '0')}`,
  party: `Party ${i}`,
  narration: `Narration for entry ${i}`,
  inAmt: i % 2 ? 0 : 1000 + i,
  outAmt: i % 2 ? 500 + i : 0,
  balance: 500,
  ...over,
});

const meta = {
  labName: 'Golden Dental Lab',
  from: '01/12/2026',
  to: '09/12/2026',
  generatedOn: '09/12/2026 10:00',
  openingBalance: 23_260_308,
};

describe('cash book PDF', () => {
  it('is a PDF that opens with the carried balance and numbers its page', () => {
    const { pdf, pageCount } = buildCashBookPdf([row(1)], meta);
    expect(pdf.startsWith('%PDF')).toBe(true);
    expect(pageCount).toBe(1);
    expect(pdf).toContain('CASH BOOK');
    expect(pdf).toContain('Previous Balance');
    expect(pdf).toContain('Page 1 of 1');
  });

  it('paginates and numbers EVERY page, with the total only at the end', () => {
    const rows = Array.from({ length: 130 }, (_, i) => row(i));
    const { pdf, pageCount } = buildCashBookPdf(rows, meta);
    expect(pageCount).toBeGreaterThan(1);
    for (let p = 1; p <= pageCount; p++) expect(pdf).toContain(`Page ${p} of ${pageCount}`);
    // Parentheses are escaped inside the PDF string literal.
    expect(pdf).toContain('continued');
    expect(pdf).toContain('Total');
  });

  it('keeps the columns the reference book has', () => {
    const { pdf } = buildCashBookPdf([row(1)], meta);
    for (const head of ['Date', 'Voucher ID', 'Party', 'Narration', 'IN', 'OUT', 'Balance']) {
      expect(pdf).toContain(head);
    }
  });
});
