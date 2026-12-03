// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, within } from '@testing-library/react';
import type { BrandingSettings, Invoice } from '../../src/types';
import { PrintDocument, PRINT_SECTIONS } from '../../src/components/print/printRenderer';
import type { InvoiceAccountPosition } from '../../src/services/invoiceAccount';

afterEach(cleanup);

const branding = {
  appName: 'DENTAL SOLUTIONS',
  tagline: '',
  phone: '',
  email: '',
  address: '',
} as BrandingSettings;

const makeInvoice = (over: Partial<Invoice> = {}): Invoice => ({
  id: 'inv-1',
  invoice_number: 'INV-0001',
  case_id: 'case-1',
  case_number: 'DS-1001',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr. Tariq',
  patient_name: 'Patient One',
  amount: 8000,
  discount: 0,
  final_amount: 8000,
  amount_paid: 0,
  payment_status: 'unpaid',
  issue_date: '2026-10-22',
  due_date: '2026-11-05',
  created_at: '2026-10-22',
  payments: [],
  ...over,
});

const position = (over: Partial<InvoiceAccountPosition> = {}): InvoiceAccountPosition => ({
  openingBalance: 0,
  advanceDeposit: 0,
  advanceApplied: 0,
  invoiceAmount: 10000,
  cashPaid: 0,
  advanceReceived: 0,
  creditNotes: 0,
  debitNotes: 0,
  closingBalance: 10000,
  unallocatedAdvance: 0,
  ...over,
});

const renderStatement = (
  invoices: Invoice[],
  props: {
    sections?: string[];
    balanceInvoices?: Invoice[];
    accountPosition?: InvoiceAccountPosition | null;
  } = {},
) =>
  render(
    <PrintDocument
      kind="statement"
      sections={props.sections ?? ['invoiceTable']}
      branding={branding}
      invoices={invoices}
      cases={[]}
      labName="Cases Clinic"
      balanceInvoices={props.balanceInvoices}
      accountPosition={props.accountPosition ?? null}
    />,
  );

const bodyRows = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('tbody tr')) as HTMLTableRowElement[];

describe('printed statement rows', () => {
  it('numbers Sr across the whole run, not per sheet', () => {
    const first = makeInvoice({ id: 'inv-a', invoice_number: 'INV-0001' });
    const second = makeInvoice({ id: 'inv-b', invoice_number: 'INV-0002' });

    // Page 2 holds only the second invoice, but `balanceInvoices` is the whole
    // run — the serial has to continue at 2, never restart at 1.
    const { container } = renderStatement([second], { balanceInvoices: [first, second] });

    expect(container.textContent).toContain('Sr');
    const row = bodyRows(container)[0];
    expect(within(row).getAllByRole('cell')[0].textContent).toBe('2');
  });

  it('colours the settlement status: paid green, partial amber, unpaid rose', () => {
    const paid = makeInvoice({
      id: 'inv-paid',
      invoice_number: 'INV-0001',
      amount_paid: 8000,
      payment_status: 'paid',
    });
    const partial = makeInvoice({
      id: 'inv-partial',
      invoice_number: 'INV-0002',
      amount_paid: 2000,
      payment_status: 'partial',
    });
    const unpaid = makeInvoice({ id: 'inv-unpaid', invoice_number: 'INV-0003' });

    const { container } = renderStatement([paid, partial, unpaid]);
    const [paidRow, partialRow, unpaidRow] = bodyRows(container);

    expect(within(paidRow).getByText('Paid').className).toContain('text-emerald-700');
    expect(within(partialRow).getByText('Partial').className).toContain('text-amber-700');
    expect(within(unpaidRow).getByText('Unpaid').className).toContain('text-rose-700');
  });

  it('prints credit / debit notes only when their own section is ticked', () => {
    const notes = position({ creditNotes: 1500, debitNotes: 500, closingBalance: 9000 });

    // Both notes are their own tick boxes on the statement and the invoice.
    const statementIds = PRINT_SECTIONS.statement.map((s) => s.id);
    const invoiceIds = PRINT_SECTIONS.invoice.map((s) => s.id);
    expect(statementIds).toContain('creditNotes');
    expect(statementIds).toContain('debitNotes');
    expect(invoiceIds).toContain('creditNotes');
    expect(invoiceIds).toContain('debitNotes');

    // Closing balance on its own: the closing figure, and nothing the operator
    // did not tick. This is the bug where a closing-only sheet still carried a
    // Credit Notes line, a Debit Notes line, or both.
    const { container: closingOnly } = renderStatement([makeInvoice()], {
      sections: ['closingBalance'],
      accountPosition: notes,
    });
    const closingText = closingOnly.textContent || '';
    expect(closingText).toContain('Closing Balance (Dr)');
    expect(closingText).not.toContain('Credit Notes');
    expect(closingText).not.toContain('Debit Notes');

    // Ticking the notes shows the notes that make up the closing figure.
    const { container: withMovement } = renderStatement([makeInvoice()], {
      sections: ['creditNotes', 'debitNotes', 'closingBalance'],
      accountPosition: notes,
    });
    const movementText = withMovement.textContent || '';
    expect(movementText).toContain('Credit Notes');
    expect(movementText).toContain('Debit Notes');
    expect(movementText).toContain('PKR 9,000');
  });
});
