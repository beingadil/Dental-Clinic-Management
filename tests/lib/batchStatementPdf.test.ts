import { describe, it, expect } from 'vitest';
import {
  buildBatchStatementPages,
  buildBatchStatementPdf,
  type BatchStatementPdfInput,
} from '../../src/lib/batchStatementPdf';
import type { Invoice } from '../../src/types';
import type { PdfOp } from '../../src/lib/pdf';

/**
 * The statement's PDF is built from data the way Reports builds its PDFs:
 * white pages, selectable text, no screenshot of the application window.
 * These tests pin the part of that contract a user can see — one page per
 * preview sheet, the right paper, the statement's figures, and NO dark
 * full-sheet rectangle (the "black corners" the WebView2 capture produced).
 */
const invoice = (id: string, number: string, amount = 10_000): Invoice =>
  ({
    id,
    invoice_number: number,
    case_number: `DS-${id}`,
    case_id: `case-${id}`,
    patient_name: 'Ali Raza',
    doctor_name: 'Dr A',
    case_type_name: 'Zirconia crown',
    final_amount: amount,
    amount: amount,
    amount_paid: 0,
    created_at: '2026-03-05 09:00',
    issue_date: '2026-03-05',
    due_date: '2026-03-05',
  }) as Invoice;

const branding = {
  lab_name: 'Mateen Dental Lab',
  bankName: 'Bank Example',
  bankAccountTitle: 'Mateen Dental Lab',
  bankAccountNumber: '123456',
  bankIban: 'PK36TEST0000000000000001',
} as BatchStatementPdfInput['branding'];

const input = (overrides: Partial<BatchStatementPdfInput> = {}): BatchStatementPdfInput => {
  const inv = invoice('1', 'INV-0001');
  const inv2 = invoice('2', 'INV-0002', 5_000);
  return {
    pages: [
      { rows: [inv], pageNumber: 1 },
      { rows: [inv2], pageNumber: 2 },
    ],
    invoices: [inv, inv2],
    cases: [],
    branding,
    clinicName: 'Bright Smiles Clinic',
    period: { from: '2026-03-01', to: '2026-03-31' },
    sections: [
      'brand', 'docTitle', 'statementFor', 'period', 'invoiceTable',
      'openingBalance', 'invoiceAmount', 'cashPaid', 'netMovement',
      'closingBalance', 'bank', 'footer',
    ],
    printSettings: { paper: 'a4', margin: 'normal' },
    accountPosition: {
      openingBalance: 2_000,
      advanceDeposit: 0,
      advanceApplied: 0,
      invoiceAmount: 15_000,
      cashPaid: 3_000,
      advanceReceived: 0,
      creditNotes: 0,
      debitNotes: 0,
      closingBalance: 14_000,
      unallocatedAdvance: 0,
      selectionLimited: false,
    },
    ...overrides,
  };
};

const texts = (ops: PdfOp[]) =>
  ops.filter((op): op is Extract<PdfOp, { kind: 'text' }> => op.kind === 'text').map((op) => op.text);

describe('buildBatchStatementPdf', () => {
  it('emits one clean page per preview sheet on A4', () => {
    const pages = buildBatchStatementPages(input());
    expect(pages).toHaveLength(2);
    expect(pages[0].geo.W).toBe(595);
    expect(pages[0].geo.H).toBe(842);

    /* No dark ink may cover a sheet-sized area — that is the "big black
       corners" from painting a dark app behind the paper. Accent bars and
       table-head bands are narrow and light. */
    for (const page of pages) {
      for (const op of page.ops) {
        if (op.kind !== 'rect') continue;
        if (op.w > page.geo.CONTENT_W * 0.9 && op.h > 30) {
          expect(op.grey ?? 1).toBeGreaterThan(0.85);
        }
      }
    }
    expect(buildBatchStatementPdf(input()).pdf.startsWith('%PDF-1.4')).toBe(true);
  });

  it('follows the chosen paper and margin', () => {
    const pages = buildBatchStatementPages(input({
      printSettings: { paper: 'letter', margin: 'wide' },
    }));
    expect(pages[0].geo.W).toBe(612);
    expect(pages[0].geo.H).toBe(792);
    expect(pages[0].geo.MARGIN).toBeCloseTo((18 * 72) / 25.4, 1);
  });

  it('prints the statement rows and the closing figures on the last page only', () => {
    const pages = buildBatchStatementPages(input());
    expect(texts(pages[0].ops).join(' ')).toContain('INV-0001');
    expect(texts(pages[1].ops).join(' ')).toContain('INV-0002');
    expect(texts(pages[0].ops).join(' ')).not.toContain('CLOSING BALANCE');
    expect(texts(pages[1].ops).join(' ')).toContain('CLOSING BALANCE');
    expect(texts(pages[1].ops).join(' ')).toContain('PKR 14,000 Dr');
    expect(texts(pages[0].ops).join(' ')).toContain('Page 1 of 2');
  });

  it('honours the section switches for the balance and bank blocks', () => {
    const pages = buildBatchStatementPages(input({
      sections: ['brand', 'docTitle', 'statementFor', 'period', 'invoiceTable', 'footer'],
    }));
    const all = pages.flatMap((p) => texts(p.ops)).join(' ');
    expect(all).not.toContain('ACCOUNT BALANCE');
    expect(all).not.toContain('BANK TRANSFER DETAILS');
    expect(all).toContain('INV-0001');
  });

  it('still produces a clean single page when there is no statement', () => {
    const pages = buildBatchStatementPages(input({ pages: [], invoices: [] }));
    expect(pages).toHaveLength(1);
    expect(texts(pages[0].ops).join(' ')).toContain('No invoices');
  });
});
