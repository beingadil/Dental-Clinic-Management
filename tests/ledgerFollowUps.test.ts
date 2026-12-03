import { describe, it, expect } from 'vitest';
import { ledgerCaseCapsule } from '../src/services/ledgerCaseDetail';
import { buildLedgerCsvRows, LEDGER_EXPORT_HEADERS } from '../src/services/ledgerCsv';
import { buildLedgerReportPdf } from '../src/lib/ledgerPdf';
import type { LedgerReportRow, LedgerReportSummary } from '../src/services/ledgerReport';

const row = (overrides: Partial<LedgerReportRow> = {}): LedgerReportRow => ({
  id: 'x', date: '2026-01-01', dateLabel: '01-Jan-2026', type: 'invoice', typeLabel: 'Invoice', voucherNumber: 'INV-0001',
  relatedInvoiceNumber: undefined, caseNumber: 'DS-0001', clinicId: 'c1', clinicName: 'Clinic',
  patientName: 'Farzana Yaseen', patientId: 'p1', procedure: 'Zirconia', teeth: '#11,#12',
  shade: 'A2', units: 1, receivedDate: '2026-01-01', deliveryDate: '2026-01-15',
  narration: 'INV-0001 | Case DS-0001 | Invoice for Zirconia | Patient: Farzana Yaseen | Teeth: #11,#12 | Shade: A2',
  bodyNarration: 'Invoice for Zirconia | Patient: Farzana Yaseen | Teeth: #11,#12 | Shade: A2',
  debit: 3000, credit: 0, balance: 3000, ...overrides,
});

const summary: LedgerReportSummary = {
  openingBalance: 0, totalDebits: 3000, totalCredits: 0, closingBalance: 3000, transactionCount: 1,
};

const pdfMeta = {
  labName: 'Dental Solutions Pro', clinicLabel: 'Test Clinic', periodLabel: 'All Time',
  accountName: 'Accounts Receivable', accountCode: '1100', generatedOn: '2026-11-26',
};

const csvMeta = {
  ...pdfMeta, clinicLabel: 'Test Clinic', accountLabel: '1100 · Accounts Receivable',
};

describe('receipts on a partially paid invoice', () => {
  it('gives each receipt its own capsule row and drops "Paid as"', () => {
    const capsule = ledgerCaseCapsule(
      { patientName: 'Ali Raza', procedure: 'Zirconia', teeth: '#11', units: 1 },
      'Cash · Ref: TX-1',
      ['Oct 1 · Cash · Ref: TX-1 · PKR 100', 'Oct 2 · Bank · Ref: TX-2 · PKR 200'],
    );
    const labels = capsule.map((c) => c.label);
    expect(labels).toContain('Receipt 1');
    expect(labels).toContain('Receipt 2');
    expect(labels).not.toContain('Paid as');
  });

  it('keeps "Paid as" for a single receipt', () => {
    const capsule = ledgerCaseCapsule({ patientName: 'Ali Raza', procedure: 'Zirconia', units: 1 }, 'Cash · Ref: TX-1', ['Oct 1 · Cash · Ref: TX-1 · PKR 100']);
    expect(capsule.map((c) => c.label)).toContain('Paid as');
  });
});

describe('attachments count', () => {
  it('prints the count as a line under a plain (non-capsule) narration', () => {
    const rows = [
      row({ id: 'p1', type: 'payment', typeLabel: 'Payment Received', voucherNumber: 'PAY-1', relatedInvoiceNumber: 'INV-0001', debit: 0, credit: 3000, balance: 0, attachmentsCount: 2 }),
    ];
    const { pdf } = buildLedgerReportPdf(rows, summary, pdfMeta);
    expect(pdf).toContain('2 attachments on file');
  });

  it('writes the count into the CSV Attachments column', () => {
    const rows = buildLedgerCsvRows([row({ attachmentsCount: 2 })], summary, csvMeta);
    const data = rows.find((r) => r[0] === '01-Jan-2026')!;
    expect(data[LEDGER_EXPORT_HEADERS.indexOf('Attachments')]).toBe(2);
  });
});

describe('receipts and paid as columns', () => {
  it('carries the receipt list and Paid as in the CSV', () => {
    const rows = buildLedgerCsvRows(
      [row({
        receipts: ['Oct 1 · Cash · Ref: TX-1 · PKR 100', 'Oct 2 · Bank · Ref: TX-2 · PKR 200'],
        paidAs: 'Bank · Ref: TX-2',
      })],
      summary,
      { ...csvMeta, settlementByRow: { x: 'Unpaid - PKR 3,000.00 outstanding' } },
    );
    const data = rows.find((r) => r[0] === '01-Jan-2026')!;
    expect(data[LEDGER_EXPORT_HEADERS.indexOf('Receipts')]).toBe('Oct 1 · Cash · Ref: TX-1 · PKR 100 | Oct 2 · Bank · Ref: TX-2 · PKR 200');
    expect(data[LEDGER_EXPORT_HEADERS.indexOf('Paid as')]).toBe('Bank · Ref: TX-2');
  });

  it('keeps the CLINIC column filled per row', () => {
    const rows = buildLedgerCsvRows(
      [row({ id: 'a', clinicName: 'Clinic A' }), row({ id: 'b', clinicName: 'Clinic B' })],
      summary,
      csvMeta,
    );
    const clinicCol = LEDGER_EXPORT_HEADERS.indexOf('Clinic');
    const data = rows.find((r) => r[clinicCol] === 'Clinic A')!;
    expect(data[clinicCol]).toBe('Clinic A');
    const data2 = rows.find((r) => r[clinicCol] === 'Clinic B')!;
    expect(data2[clinicCol]).toBe('Clinic B');
  });
});

describe('clinic column on the PDF', () => {
  it('prints the clinic cell only when the rows span more than one clinic', () => {
    const rows = [row({ id: 'a', clinicName: 'Clinic A' })];
    const single = buildLedgerReportPdf(rows, summary, pdfMeta);
    expect(single.pdf).not.toContain('Clinic B');

    const both = buildLedgerReportPdf([row({ id: 'a', clinicName: 'Clinic A' }), row({ id: 'b', clinicName: 'Clinic B' })], summary, pdfMeta);
    expect(both.pdf).toContain('Clinic B');
  });
});
