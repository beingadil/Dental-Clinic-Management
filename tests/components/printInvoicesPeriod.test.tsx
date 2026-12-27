// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent, within } from '@testing-library/react';

/* An invoice belongs to the period it was ENTERED in, not the period its
   delivery date happens to fall in.

   `updateCase` used to copy the case's delivery date over `issue_date` on
   every re-price. A batch entered on 31 October therefore carried a November
   "issue date", and Print Invoices — which filtered on `issue_date` — listed
   it under November while the statement's balance block (which posts at
   `created_at`) counted it in October. The operator set "This Month", saw
   October's work in the preview, and could not tell which figure to trust.

   These tests pin the rule the ledger already follows: the booking day
   (`created_at`) is the invoice's accounting date. `issue_date` is a printed
   property and may have been rewritten to a delivery date. */

const { LAB, TODAY, ENTERED } = vi.hoisted(() => {
  const now = new Date();
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return {
    TODAY: iso(now),
    // Last day of the previous month: always a different period, whatever
    // day the suite runs on.
    ENTERED: iso(new Date(now.getFullYear(), now.getMonth(), 0)),
    LAB: { id: 'lab-1', name: 'Mir Dental', doctor_name: 'Dr. Bilal Mir' },
  };
});

vi.mock('../../src/services/printSettings', () => ({
  loadPrintSettings: () => ({
    paper: 'a4',
    margin: 'normal',
    fontSize: 'normal',
    showLogo: true,
    logoPosition: 'left',
    jobSlipStyle: 'full',
  }),
  loadDocumentSections: (_kind: string, fallback: string[]) => [...fallback],
  loadStatementSectionsAdoptingBank: (fallback: string[]) => [...fallback],
  savePrintSettings: () => {},
  saveDocumentSections: () => {},
  isStatementBankExcluded: () => false,
  setStatementBankExcluded: () => {},
}));

const store = vi.hoisted(() => ({
  invoices: [] as unknown[],
  cases: [] as unknown[],
  advances: [] as unknown[],
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [LAB],
    invoices: store.invoices,
    cases: store.cases,
    advancePayments: store.advances,
    accountAdjustments: [],
    brandingSettings: {
      appName: 'DENTAL SOLUTIONS',
      tagline: '',
      phone: '',
      email: '',
      address: '',
    },
    saveVoucherToSystem: () => {},
    setCurrentView: () => {},
    updateBrandingSettings: () => {},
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

import { PrintInvoicesView } from '../../src/components/billing/PrintInvoicesView';

// jsdom has no ResizeObserver; the preview's fit hook only needs the shape.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mkCase = () => ({
  id: 'case-1',
  case_number: 'DS-0393',
  patient_name: 'Nabeel Ashraf',
  lab_id: 'lab-1',
  lab_name: 'Mir Dental',
  case_type_name: 'PFM',
  doctor_name: 'Dr. Bilal Mir',
  selected_teeth: [26],
  shade: 'A2',
  material: 'PFM',
  received_date: ENTERED,
  delivery_date: TODAY,
  status: 'received',
  history: [],
});

const mkInvoice = (over: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  invoice_number: 'INV-0801',
  case_id: 'case-1',
  case_number: 'DS-0393',
  lab_id: 'lab-1',
  lab_name: 'Mir Dental',
  case_type_name: 'PFM',
  doctor_name: 'Dr. Bilal Mir',
  patient_name: 'Nabeel Ashraf',
  amount: 2000,
  discount: 0,
  final_amount: 2000,
  amount_paid: 0,
  payment_status: 'unpaid',
  // The delivery date, copied onto issue_date by the old re-price bug.
  issue_date: TODAY,
  due_date: TODAY,
  created_at: ENTERED,
  payments: [],
  ...over,
});

/** The on-screen choose-list is the first table on the page. */
const pickerTable = (container: HTMLElement) => container.querySelector('table') as HTMLTableElement;

const renderView = () => {
  store.invoices = [mkInvoice()];
  store.cases = [mkCase()];
  store.advances = [];
  return render(<PrintInvoicesView />);
};

const openPreset = (label: string) => {
  const trigger = Array.from(document.querySelectorAll('button[aria-haspopup="dialog"]')).find(
    (b) => (b.textContent || '').trim() === label,
  );
  fireEvent.click(trigger as HTMLElement);
  const preset = Array.from(document.querySelectorAll('[role="dialog"] button')).find(
    (b) => (b.textContent || '').trim() === 'All Time',
  );
  fireEvent.click(preset as HTMLElement);
};

describe('Print Invoices period follows the booking day', () => {
  it('does not file an invoice under a delivery date that leaked into issue_date', () => {
    const { container } = renderView();

    // The invoice was entered last month. Its issue_date says today, but that
    // is the delivery date, not a reason to pull it into today's batch.
    expect(container.textContent).not.toContain('INV-0801');
    expect(container.textContent).toContain('No invoices in this period');
  });

  it('lists it under All Time with the day it was entered, not the delivery date', () => {
    const { container } = renderView();
    openPreset('Today');

    const table = pickerTable(container);
    const row = within(table).getByText('INV-0801').closest('tr') as HTMLElement;
    expect(within(row).getByText(ENTERED)).toBeTruthy();
    expect(within(row).queryByText(TODAY)).toBeNull();
  });

  it('prints exactly the invoices the status tabs show — one state, or two at once', () => {
    store.invoices = [
      mkInvoice({ id: 'inv-unpaid', invoice_number: 'INV-0801' }),
      mkInvoice({
        id: 'inv-paid',
        invoice_number: 'INV-0802',
        amount_paid: 2000,
        payment_status: 'paid',
      }),
      mkInvoice({
        id: 'inv-partial',
        invoice_number: 'INV-0803',
        amount_paid: 500,
        payment_status: 'partial',
      }),
    ];
    store.cases = [mkCase()];
    store.advances = [];
    const { container } = render(<PrintInvoicesView />);
    openPreset('Today');

    const tab = (label: string) => {
      const found = Array.from(container.querySelectorAll('button')).find(
        (b) => (b.textContent || '').trim() === label,
      );
      fireEvent.click(found as HTMLElement);
    };
    const paper = () =>
      (container.querySelector('#batch-print-preview') as HTMLElement).textContent || '';

    // Paid: only the invoice settled in full reaches the statement.
    tab('Paid');
    expect(paper()).toContain('INV-0802');
    expect(paper()).not.toContain('INV-0801');
    expect(paper()).not.toContain('INV-0803');

    // Partial: only the part-paid invoice.
    tab('All');
    tab('Partial');
    expect(paper()).toContain('INV-0803');
    expect(paper()).not.toContain('INV-0801');
    expect(paper()).not.toContain('INV-0802');

    // Unpaid: only the untouched invoice.
    tab('All');
    tab('Unpaid');
    expect(paper()).toContain('INV-0801');
    expect(paper()).not.toContain('INV-0802');
    expect(paper()).not.toContain('INV-0803');

    // Partial AND unpaid in one click: the two open states both print, so a
    // clinic chasing money does not need two statements for the same period.
    tab('Unpaid/Partial');
    expect(paper()).toContain('INV-0801');
    expect(paper()).toContain('INV-0803');
    expect(paper()).not.toContain('INV-0802');
    expect(container.textContent).toContain('2 of 3 invoices (Unpaid + Partial)');

    // The pair is a toggle too: pressing it again closes both.
    tab('Unpaid/Partial');
    expect(paper()).toContain('INV-0801');
    expect(paper()).toContain('INV-0802');
    expect(paper()).toContain('INV-0803');

    // All: everything in the period comes back.
    tab('All');
    expect(paper()).toContain('INV-0801');
    expect(paper()).toContain('INV-0802');
    expect(paper()).toContain('INV-0803');
    expect(container.textContent).toContain('3 of 3 invoices');
  });

  it('moves the closing balance with the ticks', () => {
    store.invoices = [
      mkInvoice({ id: 'inv-unpaid', invoice_number: 'INV-0801' }),
      mkInvoice({ id: 'inv-paid', invoice_number: 'INV-0802', amount_paid: 2000, payment_status: 'paid' }),
    ];
    store.cases = [mkCase()];
    store.advances = [];
    const { container } = render(<PrintInvoicesView />);
    openPreset('Today');

    // Unticking an invoice takes it off the whole block, not just the rows: the
    // statement is a document about the invoices it prints, so its invoice
    // line, its receipts and its closing balance cover those invoices. Before
    // this, the block printed a narrowed invoice line beside the clinic's
    // full-period closing balance and the printed rows stopped adding up.
    const row = within(pickerTable(container)).getByText('INV-0801').closest('tr') as HTMLElement;
    fireEvent.click(row);

    expect(container.textContent).not.toContain('Only 1 ticked invoice');
    const paper = (container.querySelector('#batch-print-preview') as HTMLElement).textContent || '';
    // Only the ticked INV-0802 prints, so the block reports that invoice alone …
    expect(paper).toContain('Invoices this period+PKR 2,000');
    expect(paper).toContain('This block covers only the invoices ticked to print');
    // … and the closing follows it: 2,000, not the clinic's 4,000 ledger
    // balance for the period.
    expect(paper).toContain('Closing BalancePKR 2,000 Dr');
    expect(paper).not.toContain('Closing BalancePKR 4,000 Dr');
  });

  it('warns on screen when an unallocated advance is held', () => {
    const { container } = renderView();
    store.advances = [
      {
        id: 'adv-1',
        lab_id: 'lab-1',
        amount: 5000,
        allocated_amount: 0,
        remaining_amount: 5000,
        payment_date: ENTERED,
        created_at: ENTERED,
      },
    ];
    openPreset('Today');

    expect(container.textContent).toContain(
      'is held on account and is not applied to these invoices',
    );
  });
});
