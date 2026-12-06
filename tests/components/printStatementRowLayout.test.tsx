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

  it('prints a partly paid invoice’s shortfall with its struck-through total', () => {
    const partial = makeInvoice({
      id: 'inv-partial',
      final_amount: 10000,
      amount_paid: 4000,
      payment_status: 'partial',
    });
    const unpaid = makeInvoice({ id: 'inv-unpaid', invoice_number: 'INV-0002' });
    const paid = makeInvoice({
      id: 'inv-paid',
      invoice_number: 'INV-0003',
      amount_paid: 8000,
      payment_status: 'paid',
    });

    const { container } = renderStatement([partial, unpaid, paid]);
    const [partialRow, unpaidRow, paidRow] = bodyRows(container);
    // Columns: Sr, Date, Invoice #, Case, Price, Units, Total, Paid.
    const cells = (row: HTMLTableRowElement) => within(row).getAllByRole('cell');

    // The amount cell carries BOTH figures: what is still coming, and the
    // invoice's own total struck through — so the true total stays on the paper
    // and the rows still add up to "Invoices this period".
    const partialTotal = cells(partialRow)[6];
    expect(within(partialTotal).getByText('PKR 6,000').className).toContain('text-amber-700');
    const struck = within(partialTotal).getByText('PKR 10,000');
    expect(struck.className).toContain('line-through');

    // Untouched and settled invoices state their own amount, with nothing struck.
    expect(cells(unpaidRow)[6].textContent).toBe('PKR 8,000');
    expect(cells(paidRow)[6].textContent).toBe('PKR 8,000');

    // The status word is still the plain settlement label.
    expect(cells(partialRow)[7].textContent).toBe('Partial');
    expect(cells(unpaidRow)[7].textContent).toBe('Unpaid');
    expect(cells(paidRow)[7].textContent).toBe('Paid');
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
    // The side now rides on the amount, not the label.
    expect(closingText).toContain('Closing Balance');
    expect(closingText).toContain('PKR 9,000 Dr');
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
describe('continued statement sheets', () => {
  const sheet = (page: number) =>
    render(
      <PrintDocument
        kind="statement"
        sections={['statementFor', 'period', 'invoiceTable']}
        branding={branding}
        invoices={[makeInvoice()]}
        cases={[]}
        labName="Cases Clinic"
        period={{ from: '2026-10-01', to: '2026-10-31' }}
        page={{ page, pageCount: 3 }}
      />,
    );

  it('restates the period once: the continued line replaces the plain one', () => {
    // The bug this pins: a continued sheet printed "Period: ..." AND "Period
    // (continued): ...", a second 29px line the paginator never charged, so the
    // sheet's last row spilled onto a page of its own.
    const first = sheet(1);
    expect(first.container.textContent).toContain('Period: ');
    expect(first.container.textContent).not.toContain('Period (continued)');

    const continued = sheet(2);
    expect(continued.container.textContent).toContain('Period (continued): ');
    expect(continued.container.textContent).not.toContain('Period: ');
  });

  it('keeps the invoice number on one line', () => {
    // At the wide 18mm margin the 11% column is 59px of content once the cell
    // carries px-1; "INV-0040" needs 56px. The 8px of horizontal padding per
    // cell was what an older 11% column could not clear.
    const { container } = renderStatement([makeInvoice({ invoice_number: 'INV-0040' })]);
    const cells = within(bodyRows(container)[0]).getAllByRole('cell');
    expect(cells[2].className).toContain('whitespace-nowrap');
    const cols = Array.from(container.querySelectorAll('col')).map((c) => c.getAttribute('style'));
    expect(cols[2]).toContain('11%');
  });

  it('reserves one line for a money figure in Price and Total', () => {
    // A wrapped "PKR 5,000" made every row two text lines tall (38px), which
    // is why Mir Dental's statement needed three sheets. Price and Total are
    // now wide enough for the figure on one line, and the numeric cells carry
    // px-1 instead of px-2 — the 8px of padding per cell was half the deficit.
    const { container } = renderStatement([makeInvoice({ invoice_number: 'INV-0040' })]);
    const cells = within(bodyRows(container)[0]).getAllByRole('cell');
    expect(cells[4].className).toContain('px-1');
    expect(cells[4].className).not.toContain('whitespace-nowrap');
    expect(cells[6].className).toContain('px-1');

    const cols = Array.from(container.querySelectorAll('col')).map((c) =>
      Number(((c.getAttribute('style') || '').match(/(\d+)%/) || [])[1]),
    );
    expect(cols[4]).toBe(11); // Price
    expect(cols[6]).toBe(12); // Total
    expect(cols.reduce((s, n) => s + n, 0)).toBe(100);
  });
});
