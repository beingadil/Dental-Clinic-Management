// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

/**
 * The operator's receipt: an invoice of Rs 1, a payment of Rs 125,000, of
 * which Rs 1 settles the invoice and Rs 124,999 is kept as advance credit.
 * Stored as two postings (PAY-… credit 1, ADV-… credit 124,999) with the same
 * REC-… number. The ledger used to print both rows; it must print ONE receipt
 * row that unfolds into the two postings, while the period totals stay the
 * sum of the postings.
 */
const LAB = { id: 'lab-1', name: 'Cases Clinic' };
const ADVANCE = {
  id: 'adv-1',
  payment_number: 'ADV-1',
  receipt_number: 'REC-1',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  amount: 124999,
  allocated_amount: 0,
  remaining_amount: 124999,
  payment_method: 'cash',
  payment_date: '2026-10-03',
  recorded_by: 'Tester',
  created_at: '2026-10-03 10:00',
};

const store = vi.hoisted(() => ({ invoices: [] as unknown[], entries: [] as unknown[] }));

vi.mock('../../src/services/pdf', () => ({
  buildLedgerPdf: () => ({ pdf: new Uint8Array([1, 2, 3]) }),
  downloadPdf: () => Promise.resolve({ status: 'saved', path: 'x.pdf', bytes: 3 }),
}));

vi.mock('../../src/services/printSettings', () => ({
  loadPrintSettings: () => ({
    paper: 'a4', margin: 'normal', fontSize: 'normal',
    showLogo: true, logoPosition: 'left', jobSlipStyle: 'full',
  }),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [LAB],
    cases: [],
    invoices: store.invoices,
    advancePayments: [ADVANCE],
    brandingSettings: { appName: 'DENTAL SOLUTIONS', lab_name: 'DENTAL SOLUTIONS' },
    getLedgerEntries: () => store.entries,
    setSelectedCaseForModal: () => {},
    user: { id: 'u1', name: 'Tester', role: 'Super Admin' },
  }),
};
  return {
    ...__app,
    useAppData: __app.useAppData ?? __app.useApp,
    useAppCases: __app.useAppCases ?? __app.useAppData ?? __app.useApp,

    useAppBilling: __app.useAppBilling ?? __app.useAppData ?? __app.useApp,

    useAppLabs: __app.useAppLabs ?? __app.useAppData ?? __app.useApp,

    useAppNotifications: __app.useAppNotifications ?? __app.useAppData ?? __app.useApp,

    useAppAudit: __app.useAppAudit ?? __app.useAppData ?? __app.useApp,

    useAppCascade: __app.useAppCascade ?? __app.useAppData ?? __app.useApp,

    useAppSettings: __app.useAppSettings ?? __app.useAppData ?? __app.useApp,

    useAppAuth: __app.useAppAuth ?? __app.useApp,
    useAppActions: __app.useAppActions ?? __app.useApp,
    useAppUi: __app.useAppUi ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { GeneralLedgerView } from '../../src/components/billing/GeneralLedgerView';

afterEach(cleanup);

describe('General Ledger: one receipt row that unfolds into its postings', () => {
  it('shows one voucher row, then the invoice and advance lines on expand', () => {
    const payment = {
      id: 'pay-1',
      payment_number: 'PAY-1-1',
      receipt_number: 'REC-1',
      invoice_id: 'inv-1',
      invoice_number: 'INV-1',
      lab_id: 'lab-1',
      lab_name: 'Cases Clinic',
      amount: 1,
      payment_method: 'cash',
      payment_date: '2026-10-03',
      recorded_by: 'Tester',
    };
    store.invoices = [{
      id: 'inv-1', invoice_number: 'INV-1', case_id: 'case-1', case_number: 'DS-2001',
      lab_id: 'lab-1', lab_name: 'Cases Clinic', case_type_name: 'Zirconia Crown',
      patient_name: 'Ali Raza', amount: 1, discount: 0, final_amount: 1, amount_paid: 1,
      credit_notes_total: 0, payment_status: 'paid', issue_date: '2026-10-03',
      due_date: '2026-10-17', created_at: '2026-10-03T00:00:00Z', payments: [payment],
    }];
    store.entries = [
      {
        id: 'led-inv', date: '2026-10-03', lab_id: 'lab-1', lab_name: 'Cases Clinic',
        entry_type: 'invoice', reference_id: 'inv-1', reference_number: 'INV-1',
        case_id: 'case-1', case_number: 'DS-2001', description: 'Invoice for Zirconia Crown',
        debit: 1, credit: 0, running_balance: 1, posted_at: '2026-10-03T09:00:00.000Z',
      },
      {
        id: 'led-pay', date: '2026-10-03', lab_id: 'lab-1', lab_name: 'Cases Clinic',
        entry_type: 'payment', reference_id: 'pay-1', reference_number: 'PAY-1-1',
        case_id: 'case-1', case_number: 'DS-2001', description: 'Payment received for INV-1 via CASH',
        debit: 0, credit: 1, running_balance: 0, posted_at: '2026-10-03T10:00:01.000Z',
        payment_method: 'cash',
      },
      {
        id: 'led-adv', date: '2026-10-03', lab_id: 'lab-1', lab_name: 'Cases Clinic',
        entry_type: 'advance_payment', reference_id: 'adv-1', reference_number: 'ADV-1',
        description: 'Advance payment deposit received via CASH (Unallocated)',
        debit: 0, credit: 124999, running_balance: -124999, posted_at: '2026-10-03T10:00:02.000Z',
        payment_method: 'cash',
      },
    ];

    render(<GeneralLedgerView />);
    fireEvent.click(screen.getByText(/select clinic/i));
    fireEvent.click(screen.getByText('Cases Clinic'));
    fireEvent.click(screen.getByRole('button', { name: /^today$/i }));
    fireEvent.click(screen.getByRole('button', { name: 'All Time' }));
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));

    // ONE row for the receipt: the advance posting no longer gets its own.
    expect(screen.getAllByText('PAY-1-1')).toHaveLength(1);
    expect(screen.queryByText('ADV-1')).toBeNull();
    expect(screen.getByText(/Net received/).textContent).toContain('125,000');

    // Unfolded: each posting with its own amount.
    fireEvent.click(screen.getAllByText(/2 postings/)[0]);
    expect(screen.getByText('Advance credit')).toBeTruthy();
    expect(screen.getByText('+124,999')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();

    // The footer still totals the postings, not the folded row.
    expect(screen.getByText(/Debits PKR 1/)).toBeTruthy();
    expect(screen.getByText(/Credits PKR 125,000/)).toBeTruthy();
  });
});
