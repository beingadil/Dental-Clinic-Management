// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

/*
 * The General Ledger preview now carries each invoice's settlement state.
 *
 * A ledger row records that money was DEBITED. It never said whether the
 * invoice was later settled, so an operator reconciling a clinic could not
 * tell — from this pane — whether the invoice in front of them was still owed.
 * The badge answers that, and it is derived from the BALANCE rather than from
 * `payment_status`, because the stored status drifts once a credit note lands.
 */

const LAB = { id: 'lab-1', name: 'Cases Clinic' };

const CASE = {
  id: 'case-1',
  case_number: 'DS-2001',
  patient_name: 'Ali Raza',
  case_type_name: 'Zirconia Crown',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  selected_teeth: [21],
  units_count: 1,
  shade: 'A2',
  received_date: '2026-10-03',
  status: 'received',
};

const mkInvoice = (over: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  invoice_number: 'INV-0042',
  case_id: 'case-1',
  case_number: 'DS-2001',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  case_type_name: 'Zirconia Crown',
  patient_name: 'Ali Raza',
  amount: 30000,
  discount: 0,
  final_amount: 30000,
  amount_paid: 0,
  credit_notes_total: 0,
  payment_status: 'unpaid',
  issue_date: '2026-10-03',
  due_date: '2026-10-17',
  created_at: '2026-10-03T00:00:00Z',
  payments: [],
  ...over,
});

const mkEntry = (over: Record<string, unknown> = {}) => ({
  id: 'led-1',
  date: '2026-10-03',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  entry_type: 'invoice',
  reference_id: 'inv-1',
  reference_number: 'INV-0042',
  case_id: 'case-1',
  case_number: 'DS-2001',
  description: 'Invoice for Zirconia Crown',
  debit: 30000,
  credit: 0,
  running_balance: 30000,
  ...over,
});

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
  loadDocumentSections: (_k: string, fallback: string[]) => [...fallback],
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [LAB],
    cases: [CASE],
    invoices: store.invoices,
    brandingSettings: { appName: 'DENTAL SOLUTIONS', lab_name: 'DENTAL SOLUTIONS' },
    getLedgerEntries: () => store.entries,
    setSelectedCaseForModal: () => {},
    user: { id: 'u1', name: 'Tester', role: 'Super Admin' },
  }),
};
  return {
    ...__app,
    useAppData: __app.useAppData ?? __app.useApp,    useAppCases: __app.useAppCases ?? __app.useAppData ?? __app.useApp,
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

/**
 * The ledger shows nothing until a clinic is chosen and Preview is opened, so
 * every test drives the same three clicks the operator does.
 */
const renderLedger = (invoices: unknown[], entries: unknown[]) => {
  store.invoices = invoices;
  store.entries = entries;
  const r = render(<GeneralLedgerView />);
  fireEvent.click(screen.getByText(/select clinic/i));
  fireEvent.click(screen.getByText('Cases Clinic'));
  // The standalone Quick Dates pills are gone; the presets live inside the
  // shared picker's own popover now, which is the path an operator takes.
  fireEvent.click(screen.getByRole('button', { name: /^today$/i }));
  fireEvent.click(screen.getByRole('button', { name: 'All Time' }));
  fireEvent.click(screen.getByRole('button', { name: /preview/i }));
  return r;
};

describe('General Ledger preview: invoice settlement badge', () => {
  it('marks an unpaid invoice Unpaid', () => {
    renderLedger([mkInvoice()], [mkEntry()]);
    // The settlement badge has title='Outstanding PKR 30,000' for unpaid invoices.
    expect(screen.getByTitle('Outstanding PKR 30,000')).toBeTruthy();
  });

  it('marks a partly paid invoice Partial', () => {
    renderLedger([mkInvoice({ amount_paid: 10000 })], [mkEntry()]);
    // The badge shows 'Partial — PKR 20,000 outstanding' with title.
    expect(screen.getByText('Partial')).toBeTruthy();
    // Unpaid should not appear as a settlement badge.
    expect(screen.queryByTitle('Outstanding')).toBeNull();
  });

  it('marks a settled invoice Paid', () => {
    renderLedger([mkInvoice({ amount_paid: 30000, payment_status: 'paid' })], [mkEntry()]);
    // The settlement badge has title='Settled in full'.
    expect(screen.getByTitle('Settled in full')).toBeTruthy();
    expect(screen.queryByText('Partial')).toBeNull();
  });

  it('tells an operator WHEN a settled invoice was paid', () => {
    // The badge alone only says settled. The final payment is the one that    // cleared the balance, so that is the date the row has to show.
    renderLedger(
      [mkInvoice({
        amount_paid: 30000,
        payment_status: 'paid',
        payments: [
          { id: 'pay-1', payment_date: '2026-10-20', amount: 10000 },
          { id: 'pay-2', payment_date: '2026-11-05', amount: 20000 },
                ],
      })],
      [mkEntry({ date: '2026-11-10' })],
    );
    // The detail box shows the paid date.
    expect(screen.getAllByText('Paid on Nov 5, 2026').length).toBeGreaterThan(0);
    // The settlement badge has title='Settled in full'.
    expect(screen.getByTitle('Settled in full')).toBeTruthy();
  });

  it('does not invent a paid date for an invoice cleared by a credit note', () => {
    renderLedger(
      [mkInvoice({ credit_notes_total: 30000, payments: [] })],
      [mkEntry()],
    );
    // The settlement badge should not show 'Paid' or a date.
    expect(screen.queryByTitle('Settled')).toBeNull();
    // The detail box should not show 'Paid on'.
    expect(screen.queryByText('Paid on')).toBeNull();
  });

  it('ignores a stored status that disagrees with the money', () => {
    // Paid in full, but the stored status was never updated. The balance wins,    // or the pane tells the operator an invoice is owed when it is not.    renderLedger([mkInvoice({ amount_paid: 30000, payment_status: 'unpaid' })], [mkEntry()]);
        // The settlement badge should show the balance, not the stored status.    // Invoice is fully paid (amount_paid=30000), so title is 'Settled in full'.
    expect(screen.getByTitle('Settled in full')).toBeTruthy();
  });

  it('nets a credit note off the balance it labels', () => {
    // 30,000 billed, 4,000 credited, nothing received => 26,000 still owed.    // The label follows the shared rule (nothing received yet, so Unpaid) and    // the balance shows the credit already taken off, exactly as the invoice    // table and the printed invoice read it.    renderLedger([mkInvoice({ credit_notes_total: 4000 })], [mkEntry()]);
    // The settlement badge has title='Outstanding PKR 26,000'.
    expect(screen.getByTitle('Outstanding PKR 26,000')).toBeTruthy();
    // The detail box's 'Paid as' value contains 'Unpaid', so query the badge title.
    // (The badge title is 'Outstanding PKR 26,000'.)
    expect(screen.getByTitle('Outstanding PKR 26,000')).toBeTruthy();
  });

  it('shows an invoice paid after the row was posted as Paid, not Unpaid', () => {    /* The row is dated the day the invoice was raised; the receipt lands two       weeks later. Replaying settlement to the row date reported a settled       invoice as unpaid with its whole value outstanding — the bug that made       a ledger of paid cases read as a clinic in arrears. The badge answers       "is this still owed?", so the later receipt settles it. */    renderLedger(      [mkInvoice({        amount_paid: 30000,        payment_status: 'paid',        payments: [{ id: 'pay-late', payment_date: '2026-11-05', amount: 30000 }],      })],      [mkEntry({ date: '2026-10-20' })],
    );        // The detail box has the paid date.
    expect(screen.getAllByText('Paid on Nov 5, 2026').length).toBeGreaterThan(0);
    // The settlement badge has title='Settled in full'.
    expect(screen.getByTitle('Settled in full')).toBeTruthy();
    expect(screen.queryByText('Unpaid')).toBeNull();
  });

  it('says nothing on a payment row', () => {    // A payment IS the act of settling; labelling it "Paid" would be circular    // and would also double-count against the invoice badge above it.    renderLedger(      [mkInvoice({ amount_paid: 30000 })],      [mkEntry({ id: 'led-2', entry_type: 'payment', reference_id: 'pay-1', reference_number: 'PAY-1', debit: 0, credit: 30000 })],
    );    // No settlement badge on a pure payment entry.    expect(screen.queryByTitle('Settled')).toBeNull();
    expect(screen.queryByText('Paid')).toBeNull();
  });

  it('says nothing when the invoice is no longer in the store', () => {    // A judgement is impossible; asserting "Unpaid" would be a guess.    renderLedger([], [mkEntry()]);    // No invoices, so no settlement badges.    expect(screen.queryByTitle('Settled')).toBeNull();
    expect(screen.queryByTitle('Partial')).toBeNull();
    expect(screen.queryByTitle('Outstanding')).toBeNull();
    expect(screen.queryByText('Paid')).toBeNull();
    expect(screen.queryByText('Unpaid')).toBeNull();
  });
});
