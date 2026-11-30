/**
 * The Clinic Payments register's printed document.
 *
 * It is the same contract the other report PDFs hold: a real vector A4 PORTRAIT
 * file with the lab's letterhead, the filter the sheet was made under, the rows
 * in the operator's window and a footing. These tests pin the things a reader
 * would notice on paper — page size, headings, amounts, the TOTAL band — and the
 * pagination that keeps a long register readable.
 */
import { describe, it, expect } from 'vitest';
import {
  buildClinicPaymentsPdf,
  type ClinicPaymentPdfRow,
  type ClinicPaymentsPdfMeta,
} from '../../src/lib/pdf';

const bytes = (pdf: string): Uint8Array => {
  const out = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) out[i] = pdf.charCodeAt(i) & 0xff;
  return out;
};

/**
 * Read the PDF stream text back: one byte per char, decode octal escapes and
 * the `\(` / `\)` / `\\` escapes the writer uses inside a PDF string.
 */
const streamText = (pdf: string): string => {
  const s = bytes(pdf).reduce((acc, b) => acc + String.fromCharCode(b), '');
  return s
    .replace(/\\(\d{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
    .replace(/\\([\\()])/g, '$1');
};

const row = (over: Partial<ClinicPaymentPdfRow> = {}): ClinicPaymentPdfRow => ({
  date: '2026-11-20',
  type: 'Payment',
  voucher: 'RV-0007',
  clinic: 'Rahat Dental',
  job: 'DS-1042',
  method: 'Cash',
  reference: 'CSH-11',
  recordedBy: 'Mateen',
  amount: 'PKR 40,000',
  amountValue: 40000,
  ...over,
});

const meta = (over: Partial<ClinicPaymentsPdfMeta> = {}): ClinicPaymentsPdfMeta => ({
  labName: 'Dental Lab',
  scopeLabel: 'All clinics (2)',
  periodLabel: '2026-11-01 → 2026-11-30',
  typeLabel: 'All types',
  receivedLabel: 'PKR 40,000',
  refundsLabel: 'PKR 0',
  netLabel: 'PKR 40,000',
  operator: 'Mateen',
  generatedOn: '2026-11-30',
  ...over,
});

describe('the Clinic Payments PDF', () => {
  it('produces a byte-valid single-page portrait A4 file', () => {
    const { pdf, pageCount } = buildClinicPaymentsPdf([row(), row({ voucher: 'RV-0008' })], meta());
    expect(pageCount).toBe(1);
    // 595 × 842 pt is A4 portrait — the same geometry as the statement.
    expect(pdf).toContain('/MediaBox [0 0 595 842]');
    expect(pdf).not.toContain('/MediaBox [0 0 842 595]');
    expect(pdf).toContain('xref');
  });

  it('prints the register under its letterhead, with the filter it was made under', () => {
    const { pdf } = buildClinicPaymentsPdf([row()], meta());
    const text = streamText(pdf);
    expect(text).toContain('Clinic Payments');
    expect(text).toContain('PAYMENT REGISTER');
    expect(text).toContain('Dental Lab');
    expect(text).toContain('All clinics (2)');
    expect(text).toContain('2026-11-01');
    expect(text).toContain('Mateen');
    expect(text).toContain('2026-11-30');
  });

  it('prints every entry with its voucher, clinic and amount', () => {
    const { pdf } = buildClinicPaymentsPdf(
      [row(), row({ voucher: 'ADJ-0003', type: 'Credit note', amount: '−PKR 2,500', amountValue: -2500 })],
      meta(),
    );
    const text = streamText(pdf);
    expect(text).toContain('RV-0007');
    expect(text).toContain('Rahat Dental');
    expect(text).toContain('ADJ-0003');
    expect(text).toContain('Credit note');
    expect(text).toContain('2,500');
  });

  it('foots the register with a TOTAL band carrying the net figure', () => {
    const { pdf } = buildClinicPaymentsPdf([row()], meta({ netLabel: 'PKR 40,000' }));
    const text = streamText(pdf);
    expect(text).toContain('TOTAL');
    expect(text).toContain('40,000');
    expect(text).toContain('1 entry');
  });

  it('says so on paper when the window is empty, instead of printing a bare header', () => {
    const { pdf } = buildClinicPaymentsPdf([], meta());
    const text = streamText(pdf);
    expect(text).toContain('No payment matches this window.');
    expect(text).toContain('0 entries');
  });

  it('paginates a long register and keeps every page A4 portrait', () => {
    const rows = Array.from({ length: 80 }, (_, i) =>
      row({ voucher: `RV-${1000 + i}`, clinic: `Clinic ${i % 7}` }),
    );
    const { pdf, pageCount } = buildClinicPaymentsPdf(rows, meta());
    expect(pageCount).toBeGreaterThan(1);
    const boxes = pdf.match(/\/MediaBox \[0 0 595 842\]/g) ?? [];
    expect(boxes).toHaveLength(pageCount);
    // Section headings are set in caps by the document's own heading rule.
    expect(streamText(pdf)).toContain('REGISTER (CONTINUED)');
  });

  it('draws the table inside the page margins, not to the paper edge', () => {
    const { pdf } = buildClinicPaymentsPdf([row()], meta());
    const text = streamText(pdf);
    const band = text.match(/0\.93 g (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)/);
    expect(band).toBeTruthy();
    const x = Number(band![1]);
    const w = Number(band![3]);
    expect(x).toBe(36);
    expect(x + w).toBe(559);
    expect(x + w).toBeLessThan(595);
  });
});
