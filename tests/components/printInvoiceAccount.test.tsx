// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { BrandingSettings, Invoice } from '../../src/types';
import { PrintDocument, DEFAULT_ENABLED } from '../../src/components/print/printRenderer';
import type { InvoiceAccountPosition } from '../../src/services/invoiceAccount';
import {
  ACCOUNT_DETAIL_ROWS,
  isAccountBalanceRow,
} from '../../src/services/printSections';

afterEach(cleanup);

const branding = {
  appName: 'DENTAL SOLUTIONS',
  tagline: '',
  phone: '',
  email: '',
  address: '',
} as BrandingSettings;

const invoice = {
  id: 'inv-1',
  invoice_number: 'INV-0001',
  case_id: 'case-1',
  case_number: 'DS-1001',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr. Tariq',
  patient_name: 'Patient One',
  amount: 10000,
  discount: 0,
  final_amount: 10000,
  amount_paid: 0,
  payment_status: 'unpaid',
  issue_date: '2026-10-22',
  due_date: '2026-11-05',
  created_at: '2026-10-22',
  payments: [],
} as Invoice;

const position = (over: Partial<InvoiceAccountPosition> = {}): InvoiceAccountPosition => ({
  openingBalance: -5000,
  advanceDeposit: 5000,
  advanceApplied: 0,
  invoiceAmount: 10000,
  cashPaid: 0,
  advanceReceived: 0,
  creditNotes: 0,
  debitNotes: 0,
  closingBalance: 5000,
  unallocatedAdvance: 0,
  ...over,
});

const renderInvoice = (accountPosition?: InvoiceAccountPosition, sections = ['totals', 'openingBalance', 'invoiceAmount', 'cashPaid', 'advanceReceived', 'closingBalance']) =>
  render(
    <PrintDocument
      kind="invoice"
      sections={sections}
      branding={branding}
      invoice={invoice}
      accountPosition={accountPosition}
    />,
  );

const textOf = (container: HTMLElement) => container.textContent || '';

describe('printed invoice account balance', () => {
  it('prints the advance deposit in the opening balance and nets it out of the closing', () => {
    const { container } = renderInvoice(position());
    const text = textOf(container);

    expect(text).toContain('Account Balance');
    expect(text).toContain('Opening Balance');
    // Named as a memo that is ALREADY inside the opening, so the reader does
    // not subtract it a second time.
    expect(text).toContain('Advance held b/f — included above');
    expect(text).toContain('PKR 5,000 Cr');
    expect(text).toContain('This Invoice');
    expect(text).toContain('Closing Balance');
    // The side rides on the amount, so a reader sees it on the number itself.
    expect(text).toContain('PKR 5,000 Dr');
  });

  it('prints a period receipt on its own line, never inside the opening', () => {
    const { container } = renderInvoice(
      position({
        openingBalance: 0,
        advanceDeposit: 0,
        advanceReceived: 5000,
      }),
    );
    const text = textOf(container);

    // The deposit is a credit of this period: opening stays at nil and the
    // money appears once, as an advance received.
    expect(text).toContain('Opening Balance');
    expect(text).toContain('Advance received this period');
    expect(text).toContain('PKR 5,000');
    expect(text).not.toContain('Advance held b/f');
  });

  it('warns when an unallocated advance is held but not applied', () => {
    const { container } = renderInvoice(
      position({
        openingBalance: 0,
        advanceDeposit: 0,
        advanceReceived: 5000,
        unallocatedAdvance: 5000,
      }),
    );
    const text = textOf(container);

    expect(text).toContain('Advance held c/f — not applied');
    expect(text).toContain('money on account and is not applied to this invoice');
  });

  it('closes on the credit side when the advance exceeds the invoice', () => {
    const { container } = renderInvoice(
      position({
        invoiceAmount: 3000,
        closingBalance: -2000,
        advanceDeposit: 5000,
      }),
    );
    const text = textOf(container);

    expect(text).toContain('Closing Balance');
    expect(text).toContain('PKR 2,000 Cr');
  });

  it('notes an advance applied to the invoice without subtracting it twice', () => {
    const { container } = renderInvoice(
      position({
        advanceDeposit: 0,
        advanceApplied: 5000,
        closingBalance: 5000,
      }),
    );
    const text = textOf(container);

    expect(text).toContain('settled from the advance deposit');
    expect(text).toContain('PKR 5,000');
    expect(text).not.toContain('Advance held b/f');
  });

  it('omits the block when no account position is supplied', () => {
    const { container } = renderInvoice();
    const text = textOf(container);

    expect(text).not.toContain('Account Balance');
    expect(text).not.toContain('Closing Balance');
  });

  it('omits the account summary when its section is switched off', () => {
    const { container } = renderInvoice(position(), ['lineItems', 'totals']);
    const text = textOf(container);

    // The invoice itself still prints; only the account-position block
    // (opening / this invoice / closing) is gone.
    expect(text).toContain('Description');
    expect(text).not.toContain('Account Balance');
    expect(text).not.toContain('Opening Balance');
    expect(text).not.toContain('Closing Balance');
  });

  it('prints only the ticked account-summary rows', () => {
    const { container } = renderInvoice(position(), ['totals', 'openingBalance', 'closingBalance']);
    const text = textOf(container);

    expect(text).toContain('Opening Balance');
    expect(text).toContain('Closing Balance');
    expect(text).toContain('PKR 5,000 Dr');
    expect(text).not.toContain('This Invoice');
    // The paid row is off: its figure never appears, and neither does its
    // footnote.
    expect(text).not.toContain('Paid (cash / bank)');
    expect(text).not.toContain('settled from the advance deposit');
  });

  it('drops the whole block when every account-summary row is untracked', () => {
    const { container } = renderInvoice(position(), ['totals', 'lineItems']);
    const text = textOf(container);

    expect(text).not.toContain('Account Balance');
    expect(text).not.toContain('Opening Balance');
    expect(text).not.toContain('Closing Balance');
  });

  /* Detailed level: every movement row plus the net-movement bridge. */
  const DETAIL_SECTIONS = [
    'totals', 'openingBalance', 'invoiceAmount', 'cashPaid',
    'advanceReceived', 'adjustments', 'netMovement', 'closingBalance',
  ];

  it('signs every movement so a Dr opening is visibly reduced by a receipt', () => {
    const { container } = renderInvoice(
      position({ openingBalance: 10000, advanceDeposit: 0, invoiceAmount: 5000, cashPaid: 3000, closingBalance: 12000 }),
      DETAIL_SECTIONS,
    );
    const text = textOf(container);

    expect(text).toContain('PKR 10,000 Dr');
    expect(text).toContain('+PKR 5,000');
    expect(text).toContain('-PKR 3,000');
    // Opening 10,000 Dr + 5,000 Dr - 3,000 Cr = 12,000 Dr.
    expect(text).toContain('Net movement this periodPKR 2,000 Dr');
    expect(text).toContain('PKR 12,000 Dr');
  });

  it('nets an invoice against a credit opening instead of adding to it', () => {
    const { container } = renderInvoice(
      position({ openingBalance: -5000, advanceDeposit: 5000, invoiceAmount: 3000, cashPaid: 0, closingBalance: -2000 }),
      DETAIL_SECTIONS,
    );
    const text = textOf(container);

    expect(text).toContain('PKR 5,000 Cr');
    // The debit is subtracted from the credit: 5,000 Cr + 3,000 Dr = 2,000 Cr.
    expect(text).toContain('Net movement this periodPKR 3,000 Dr');
    expect(text).toContain('PKR 2,000 Cr');
  });

  it('gives the advance-received row its own toggle, independent of receipts', () => {
    const advance = position({ advanceReceived: 5000 });

    const withAdvance = textOf(renderInvoice(advance, ['advanceReceived']).container);
    expect(withAdvance).toContain('Advance received this period');
    expect(withAdvance).toContain('-PKR 5,000');

    const receiptsOnly = textOf(renderInvoice(advance, ['cashPaid']).container);
    expect(receiptsOnly).toContain('Receipts');
    expect(receiptsOnly).not.toContain('Advance received this period');
  });

  it('defaults a new invoice to the standard level - a bill, not a ledger', () => {
    expect(DEFAULT_ENABLED.invoice.filter(isAccountBalanceRow)).toEqual([
      ...ACCOUNT_DETAIL_ROWS.standard,
    ]);
  });

  it('prints the held advance as a memo row that does not move the closing', () => {
    const { container } = renderInvoice(
      position({ unallocatedAdvance: 5000, closingBalance: 5000 }),
      DETAIL_SECTIONS,
    );
    const text = textOf(container);

    expect(text).toContain('Advance held c/f — not applied');
    // Its credit already posted when the deposit was banked: the closing and
    // the net movement must not count it a second time.
    expect(text).toContain('Net movement this periodPKR 10,000 Dr');
    expect(text).toContain('PKR 5,000 Dr');
  });
});
