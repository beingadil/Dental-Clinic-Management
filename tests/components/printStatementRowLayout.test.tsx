// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, within } from '@testing-library/react';
import type { BrandingSettings, DentalCase, Invoice } from '../../src/types';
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
    cases?: DentalCase[];
  } = {},
) =>
  render(
    <PrintDocument
      kind="statement"
      sections={props.sections ?? ['invoiceTable']}
      branding={branding}
      invoices={invoices}
      cases={props.cases ?? []}
      labName="Cases Clinic"
      balanceInvoices={props.balanceInvoices}
      accountPosition={props.accountPosition ?? null}
    />,
  );

/** The case an invoice bills, with its own (gross) price and unit count. */
const makeCase = (over: Partial<DentalCase> = {}): DentalCase => ({
  id: 'case-1',
  case_number: 'DS-1001',
  patient_name: 'Patient One',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  case_type_id: 'ct-1',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr. Tariq',
  selected_teeth: [11, 12],
  units_count: 2,
  delivery_date: '2026-10-20',
  priority: 'normal',
  price: 10000,
  discount: 0,
  final_price: 10000,
  status: 'ready',
  created_at: '2026-10-01',
  updated_at: '2026-10-01',
  history: [],
  ...over,
});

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

  it('prices the row off the invoice so Price × Units equals Total (BILL-16)', () => {
    // The case is gross-priced at 10,000 for 2 units; the invoice is net 9,000
    // after a 1,000 discount. Printing the case's per-unit price (5,000) made
    // the statement's own columns disagree with its Total: 5,000 × 2 ≠ 9,000.
    const linkedCase = makeCase({ units_count: 2, price: 10000, discount: 1000, final_price: 9000 });
    const invoice = makeInvoice({ final_amount: 9000, amount: 10000, discount: 1000 });

    const { container } = renderStatement([invoice], { cases: [linkedCase] });
    const cells = within(bodyRows(container)[0]).getAllByRole('cell');
    const money = (cell: HTMLElement) => Number((cell.textContent || '').replace(/[^\d.]/g, ''));

    const price = money(cells[4]);
    const units = Number(cells[5].textContent);
    const total = money(cells[6]);

    expect(units).toBe(2);
    expect(price * units).toBe(total);
    expect(total).toBe(9000);
  });

  it('names the settlement column Status, not Paid (08-019)', () => {
    // The column prints the settlement word (Paid / Partial / Unpaid), not
    // money. Calling it "Paid" made a reader expect a received figure.
    const { container } = renderStatement([makeInvoice()]);
    const headers = Array.from(container.querySelectorAll('thead th')).map((th) => th.textContent);
    expect(headers[headers.length - 1]).toBe('Status');
    expect(headers).not.toContain('Paid');
  });

  it('prints the notes as one adjustments row only when its section is ticked', () => {
    const notes = position({ creditNotes: 1500, debitNotes: 500, closingBalance: 9000 });

    // A single combined row on the statement and the invoice - the old
    // separate credit/debit ids are gone from the catalog.
    const statementIds = PRINT_SECTIONS.statement.map((s) => s.id);
    const invoiceIds = PRINT_SECTIONS.invoice.map((s) => s.id);
    expect(statementIds).toContain('adjustments');
    expect(invoiceIds).toContain('adjustments');
    expect(statementIds).not.toContain('creditNotes');
    expect(statementIds).not.toContain('debitNotes');

    // Closing balance on its own: the closing figure, and nothing the operator
    // did not tick.
    const { container: closingOnly } = renderStatement([makeInvoice()], {
      sections: ['closingBalance'],
      accountPosition: notes,
    });
    const closingText = closingOnly.textContent || '';
    // The side now rides on the amount, not the label.
    expect(closingText).toContain('Closing Balance');
    expect(closingText).toContain('PKR 9,000 Dr');
    expect(closingText).not.toContain('Adjustments');

    // Ticking adjustments shows the NET of the notes: 1,500 credit - 500
    // debit = 1,000 credit, printed as a deduction.
    const { container: withMovement } = renderStatement([makeInvoice()], {
      sections: ['adjustments', 'closingBalance'],
      accountPosition: notes,
    });
    const movementText = withMovement.textContent || '';
    expect(movementText).toContain('Adjustments (notes)');
    expect(movementText).toContain('-PKR 1,000');
    expect(movementText).toContain('PKR 9,000 Dr');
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
