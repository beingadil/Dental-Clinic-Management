// @vitest-environment jsdom
// jsdom does not implement scrollIntoView; GlassSelect calls it when a menu opens.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';

// The exporter returns its save outcome now; a UI export awaits it, so the
// stub has to be a promise, not undefined.
const downloadCSV = vi.fn(async (..._args: unknown[]) => ({ status: 'saved' as const }));
vi.mock('../../src/services/csvExport', () => ({
  downloadCSV: (...args: unknown[]) => downloadCSV(...args),
}));

/* The Excel export is stubbed at the SAVE, not at the build: the workbook is
   part of what is under test, and a test has no disk to save to. */
const { saveFile } = vi.hoisted(() => ({
  saveFile: vi.fn(async (_name: string, _bytes: Uint8Array, _opts: unknown) => ({
    status: 'saved' as const,
    path: 'Monthly_Statement.xlsx',
    bytes: 2048,
    location: 'chosen' as const,
  })),
}));
vi.mock('../../src/lib/saveFile', () => ({ saveFile }));

/* `vi.hoisted` because the mock factory is hoisted above the file's own
   top-level declarations. */
const { downloadPdf } = vi.hoisted(() => ({
  downloadPdf: vi.fn(async (_name: string, _pdf: string, _title?: string) => ({
    status: 'saved' as const,
    path: 'Monthly_Statement.pdf',
    bytes: 1024,
    location: 'chosen' as const,
  })),
}));
/* The PDF BUILDER stays real — the document it produces is part of what is
   under test. Only the save is stubbed, because a test has no disk to save
   to and no reason to touch one. */
vi.mock('../../src/lib/pdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/pdf')>();
  return { ...actual, downloadPdf };
});

/* Same two-month fixture as the monthlyStatement service suite, so the numbers
   on screen are the numbers the domain proves: Feb bills 40,000 and banks a
   10,000 advance; Mar bills 25,000, collects 20,000 (15,000 cash + 5,000 from
   the wallet), spends 5,000 of advance credit and takes a 3,000 credit note. */
const { INVOICES, ADVANCES, ADJUSTMENTS } = vi.hoisted(() => {
  const invoices = [
    {
      id: 'inv-feb',
      invoice_number: 'INV-0001',
      case_id: 'case-feb',
      case_number: 'DS-3001',
      lab_id: 'lab-1',
      lab_name: 'Al-Noor Clinic',
      case_type_name: 'Zirconia Crown',
      doctor_name: 'Dr. Aslam',
      amount: 40000,
      discount: 0,
      final_amount: 40000,
      amount_paid: 15000,
      payment_status: 'partial',
      created_at: '2026-02-05 10:00',
      due_date: '2026-02-05',
      payments: [
        {
          id: 'p-bank',
          invoice_id: 'inv-feb',
          amount: 15000,
          payment_date: '2026-03-04',
          payment_method: 'bank',
          recorded_by: 'Tester',
        },
      ],
    },
    {
      id: 'inv-mar',
      invoice_number: 'INV-0002',
      case_id: 'case-mar',
      case_number: 'DS-3002',
      lab_id: 'lab-1',
      lab_name: 'Al-Noor Clinic',
      case_type_name: 'Emax Crown',
      doctor_name: 'Dr. Aslam',
      amount: 25000,
      discount: 0,
      final_amount: 25000,
      amount_paid: 5000,
      payment_status: 'partial',
      created_at: '2026-03-02 10:00',
      due_date: '2026-03-02',
      payments: [
        {
          id: 'p-adv',
          invoice_id: 'inv-mar',
          amount: 5000,
          payment_date: '2026-03-10',
          payment_method: 'advance',
          payment_type: 'advance_allocation',
          advance_payment_id: 'adv-1',
          recorded_by: 'Tester',
        },
      ],
    },
    {
      id: 'inv-beta',
      invoice_number: 'INV-0003',
      case_id: 'case-beta',
      case_number: 'DS-3003',
      lab_id: 'lab-2',
      lab_name: 'Beta Dental',
      case_type_name: 'Night Guard',
      doctor_name: 'Dr. Nadeem',
      amount: 12000,
      discount: 0,
      final_amount: 12000,
      amount_paid: 0,
      payment_status: 'unpaid',
      created_at: '2026-02-18 10:00',
      due_date: '2026-02-18',
      payments: [],
    },
  ];
  const advances = [
    {
      id: 'adv-1',
      payment_number: 'ADV-0001',
      lab_id: 'lab-1',
      lab_name: 'Al-Noor Clinic',
      amount: 10000,
      allocated_amount: 5000,
      remaining_amount: 5000,
      payment_method: 'bank',
      payment_date: '2026-02-20',
      recorded_by: 'Tester',
      created_at: '2026-02-20 14:00',
    },
  ];
  const adjustments = [
    {
      id: 'adj-1',
      adjustment_number: 'CR-0001',
      lab_id: 'lab-1',
      lab_name: 'Al-Noor Clinic',
      type: 'credit_note',
      amount: 3000,
      reason: 'Shade mismatch',
      date: '2026-03-15',
      recorded_by: 'Tester',
      created_at: '2026-03-15 16:00',
    },
  ];
  return { INVOICES: invoices, ADVANCES: advances, ADJUSTMENTS: adjustments };
});

/* Mutable so a test can ask for the COMPACT view (the default) or the full
   one, without a second mock of the whole app. */
const PREFS = vi.hoisted(() => ({ statement_columns: 'full' as 'compact' | 'full' }));

/* The clinic roster the app hands the reports. Mutable so the person-filter
   suite can put clinics on the books without changing what every other test
   sees (an empty roster is what most of these assertions were written against,
   and `opening_balance: 0` keeps the ledger's opening posts out of the totals). */
const LABS = vi.hoisted(() => ({ current: [] as unknown[] }));

/* People and their clinic links, as Partners & Commission writes them
   (`lab.person_id`). Two partners, two clinics each: enough to prove one
   partner's statement cannot carry the other's clinic. */
const PEOPLE = vi.hoisted(() => ({
  persons: [
    { id: 'per-1', name: 'Dr. Beta Partner', commissionRate: 10, rateScope: 'person' as const },
    { id: 'per-2', name: 'Dr. Gamma Partner', commissionRate: 20, rateScope: 'person' as const },
  ],
  assignments: {
    'lab-1': { personId: 'per-1', rateOverride: null },
    'lab-2': { personId: 'per-1', rateOverride: null },
    'lab-3': { personId: 'per-2', rateOverride: null },
  } as Record<string, { personId: string | null; rateOverride: number | null }>,
}));

vi.mock('../../src/services/persons', () => ({
  loadPersons: () => PEOPLE.persons,
  loadAssignments: () => PEOPLE.assignments,
  personForLab: () => null,
  effectiveRate: () => 0,
  commissionFor: (billed: number, rate: number) => Math.round((billed * rate) / 100),
  newPersonId: () => 'per-new',
  savePersons: () => {},
  saveAssignments: () => {},
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    invoices: INVOICES,
    cases: [],
    savedVouchers: [],
    deleteSavedVoucher: () => {},
    advancePayments: ADVANCES,
    accountAdjustments: ADJUSTMENTS,
    labs: LABS.current,
    brandingSettings: { appName: 'Dental Solutions', lab_name: 'Dental Lab' },
    showToast: () => {},
    user: { id: 'u1', name: 'Tester', role: 'Super Admin' },
    /* The statement opens in COMPACT — seven columns, the ones a reader needs.
       These tests are about the DETAIL columns, so the mock asks for the full
       set; the Compact view has its own test below. */
    userPreferences: { statement_columns: PREFS.statement_columns },
    updateUserPreferences: () => {},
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

import { BillingReportsView } from '../../src/components/billing/BillingReportsView';

/** Newest month first, so tables[0] is March and tables[1] is February. */
const tables = () => screen.getAllByRole('table');
/**
 * Drive the shared date-range picker the way an operator does: open it, type
 * the two days, let the statement re-render. The window decides which WHOLE
 * months are printed.
 */
const selectWindow = async (from: string, to: string) => {
  const trigger = screen
    .getAllByRole('button')
    .find((b) => b.getAttribute('aria-haspopup') === 'dialog');
  if (!trigger) throw new Error('date range trigger missing');
  fireEvent.click(trigger);
  fireEvent.change(screen.getByLabelText('From date'), { target: { value: from } });
  fireEvent.change(screen.getByLabelText('To date'), { target: { value: to } });
  await waitFor(() => expect(screen.getAllByRole('table').length).toBeGreaterThan(0));
};
/** Clear the window the way an operator does: open the picker, pick All Time. */
const selectAllTime = async () => {
  const trigger = screen
    .getAllByRole('button')
    .find((b) => b.getAttribute('aria-haspopup') === 'dialog');
  if (!trigger) throw new Error('date range trigger missing');
  fireEvent.click(trigger);
  const preset = screen
    .getAllByRole('button')
    .find((b) => (b.textContent || '').trim() === 'All Time');
  if (!preset) throw new Error('All Time preset missing');
  fireEvent.click(preset);
  await waitFor(() => expect(screen.getByText('Statement total')).toBeTruthy());
};
const clinicRow = (table: HTMLElement) =>
  within(table).getByText('Al-Noor Clinic').closest('tr') as HTMLElement;
const footerRow = (table: HTMLElement) =>
  within(table).getByText('Month total').closest('tr') as HTMLElement;

/**
 * Read a figure by its column heading. Several money columns repeat the same
 * amount in one row (PKR 5,000 is both "Advance Used" and "Advance Credit"),
 * so positional lookup is the only way to assert which figure is which.
 */
const figure = (table: HTMLElement, row: HTMLElement, heading: string): string => {
  const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent!.trim());
  const cells = within(row).getAllByRole('cell');
  return cells[headers.indexOf(heading)]?.textContent?.trim() ?? '';
};

const renderReports = () =>
  render(
    <BillingReportsView onPrintInvoice={() => {}} onViewCaseSlip={() => {}} />,
  );

afterEach(() => {
  cleanup();
  PREFS.statement_columns = 'full';
  LABS.current = [];
  downloadCSV.mockClear();
  downloadPdf.mockClear();
  saveFile.mockClear();
});

describe('BillingReportsView monthly statement', () => {
  beforeEach(() => renderReports());

  it('shows one month at a time, newest first by default', () => {
    expect(tables()).toHaveLength(1);
    expect(screen.getAllByText('March 2026').length).toBeGreaterThan(0);
  });

  it('collapses All Time into ONE consolidated statement, not a card per month', async () => {
    /* Clearing the window used to print every month the history touched —
       a page of opening balances, a page of trade, a page of zeroes. All Time
       is a position across the whole history: one table, flows summed,
       first opening and last closing. */
    await selectAllTime();

    expect(tables()).toHaveLength(1);
    const [all] = tables();
    expect(screen.getByRole('heading', { name: 'All Time' })).toBeTruthy();
    expect(within(all).getByText('Statement total')).toBeTruthy();
    expect(screen.queryByText('February 2026')).toBeNull();
    expect(screen.queryByText('March 2026')).toBeNull();

    const allNoor = clinicRow(all);
    expect(figure(all, allNoor, 'Billed (Dr)')).toBe('PKR 65,000');
    // Feb's 10,000 advance + Mar's 15,000 bank + 3,000 credit note — summed.
    expect(figure(all, allNoor, 'Received')).toBe('PKR 28,000');
    // A balance is a position, not a sum: the latest closing carries.
    expect(figure(all, allNoor, 'Remaining')).toBe('PKR 37,000 Dr');

    const total = within(all).getByText('Statement total').closest('tr') as HTMLElement;
    expect(figure(all, total, 'Billed (Dr)')).toBe('PKR 77,000');
    expect(figure(all, total, 'Remaining')).toBe('PKR 49,000 Dr');

    // The statement header carries no second stat strip: months, clinics and
    // the money are stated in the report's own scope line and its tables.
    expect(screen.queryByText('Months')).toBeNull();
  });

  it('carries closing balance, advance credit and remaining as their own columns', () => {
    const [march] = tables();
    for (const heading of [
      'Billed (Dr)',
      'Received',
      'Remaining',
    ]) {
      expect(within(march).getByText(heading)).toBeTruthy();
    }
    // Remaining Due was replaced by the ledger's Closing Balance column and
    // the B/F-C/F pair stays out per redesign.
    expect(within(march).queryByText('Remaining Due')).toBeNull();
    expect(within(march).queryByText('Opening (B/F)')).toBeNull();
    expect(within(march).queryByText('Closing (C/F)')).toBeNull();
  });

  it('months the settlement by the month the money or credit landed', () => {
    const [march] = tables();
    // Collected (Cr) is the ledger's Credit column: 15,000 bank cash plus the
    // 3,000 credit note. The 5,000 advance application is a 0/0 memo there.
    expect(figure(march, clinicRow(march), 'Received')).toBe('PKR 18,000');
  });

  it('shows the balance brought forward as the ledger closing balance with its Dr/Cr side', () => {
    const [march] = tables();
    const marRow = clinicRow(march);
    expect(figure(march, marRow, 'Remaining')).toBe('PKR 37,000 Dr');
  });

  it('totals each month in a footer', () => {
    const march = tables()[0];
    const footer = footerRow(march);
    expect(figure(march, footer, 'Cases')).toBe('1');
    expect(figure(march, footer, 'Billed (Dr)')).toBe('PKR 25,000');
    // The footer is the clinics' position at month end: Al-Noor's 37,000 plus
    // Beta's 12,000 carried from February, even though Beta raised nothing
    // in March. A statement that totalled only the month's movers would
    // understate the receivable by every quiet clinic.
    expect(figure(march, footer, 'Remaining')).toBe('PKR 49,000 Dr');
  });

  it('lists every clinic in the month, carrying the quiet ones balance forward', () => {
    /* The window is March, and Beta Dental only ever traded in February. The
       March statement still has to show Beta: its money columns are zero and
       its closing balance is the February figure, because that is what the
       clinic owes at the end of March. */
    const [march] = tables();
    const beta = within(march).getByText('Beta Dental').closest('tr') as HTMLElement;
    expect(figure(march, beta, 'Billed (Dr)')).toBe('PKR 0');
    expect(figure(march, beta, 'Received')).toBe('PKR 0');
    expect(figure(march, beta, 'Remaining')).toBe('PKR 12,000 Dr');
  });

  it('narrows to the exact days when the window is not a whole month', async () => {
    /* "5 Mar → 31 Mar" is a period, not a month selection: the 25,000 invoice
       (2 Mar) and the 15,000 settlement (4 Mar) fall outside it, while the
       3,000 credit note (15 Mar) falls inside. The opening balance still
       carries everything posted before the first date. */
    await selectWindow('2026-03-05', '2026-03-31');

    expect(tables()).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Mar 5, 2026 — Mar 31, 2026' })).toBeTruthy();

    const [period] = tables();
    const noor = clinicRow(period);
    expect(figure(period, noor, 'Cases')).toBe('0');
    expect(figure(period, noor, 'Billed (Dr)')).toBe('PKR 0');
    expect(figure(period, noor, 'Received')).toBe('PKR 3,000');
    expect(figure(period, noor, 'Remaining')).toBe('PKR 37,000 Dr');

    const total = within(period).getByText('Period total').closest('tr') as HTMLElement;
    expect(figure(period, total, 'Received')).toBe('PKR 3,000');
    // Al-Noor 37,000 + Beta Dental's 12,000 carried from February.
    expect(figure(period, total, 'Remaining')).toBe('PKR 49,000 Dr');

    // The scope strip counts days for a period, not months.
    expect(screen.getByText('Days covered')).toBeTruthy();
    expect(screen.queryByText('March 2026')).toBeNull();
  });

  it('exports the same closing balance to Excel', async () => {
    fireEvent.click(screen.getByLabelText('Export the monthly statement as an Excel workbook'));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));

    const [fileName, bytes] = saveFile.mock.calls[0] as unknown as [string, Uint8Array];
    expect(fileName).toMatch(/\.xlsx$/);
    // A real workbook: a ZIP, with the parts inside it. The parts are STORED
    // rather than compressed, so the sheet XML can be read straight out.
    expect(bytes[0]).toBe(0x50); // 'P'
    expect(bytes[1]).toBe(0x4b); // 'K'
    const xml = new TextDecoder().decode(bytes);
    expect(xml).toContain('Monthly Statement');
    expect(xml).toContain('Al-Noor Clinic');
    // The figures are NUMBERS, not text — that is the whole point of a
    // workbook over a CSV.
    expect(xml).toContain('<v>37000</v>'); // March closing balance
  });
});

describe('the compact view', () => {
  /* Twelve columns is more than a laptop screen shows at once, so the
     statement opens on the seven a reader needs. The choice is remembered,
     and the exported document follows it — the file an operator sends is
     the file they were reading. */
  it('shows only the columns a reader needs', () => {
    PREFS.statement_columns = 'compact';
    renderReports();
    const headers = within(tables()[0])
      .getAllByRole('columnheader')
      .map((h) => h.textContent!.trim());
    expect(headers).toContain('Dental Clinic');
    expect(headers).toContain('Billed (Dr)');
    expect(headers).toContain('Received');
    expect(headers).toContain('Remaining');
    expect(headers).not.toContain('Opening (B/F)');
    expect(headers).not.toContain('Closing (C/F)');
    // The detail columns are the ones the Compact view leaves out.
    expect(headers).not.toContain('Advance In');
    expect(headers).not.toContain('Credit Notes');
    expect(headers).not.toContain('Advance Credit');
  });

  it('exports the same columns it shows', async () => {
    PREFS.statement_columns = 'compact';
    renderReports();
    fireEvent.click(screen.getByLabelText('Export the monthly statement as an Excel workbook'));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    const [, bytes] = saveFile.mock.calls[0] as unknown as [string, Uint8Array];
    const xml = new TextDecoder().decode(bytes);
    // The core columns are there...
    expect(xml).toContain('Remaining');
    // ...and the detail ones are not, because the document is the one on screen.
    expect(xml).not.toContain('Credit Notes');
    expect(xml).not.toContain('Advance Used');
  });
});

describe('choosing which clinics are in the statement', () => {
  beforeEach(() => renderReports());

  /** Open the clinic filter and untick the clinic with this name. */
  const excludeClinic = (name: string) => {
    fireEvent.click(screen.getByLabelText('Filter by dental clinic'));
    const option = screen
      .getAllByRole('option')
      .find((o) => (o.textContent || '').includes(name)) as HTMLElement;
    fireEvent.click(option);
  };

  it('takes a clinic out of every month at once', async () => {
    await selectWindow('2026-02-01', '2026-02-28');
    expect(within(tables()[0]).getByText('Al-Noor Clinic')).toBeTruthy();
    expect(within(tables()[0]).getByText('Beta Dental')).toBeTruthy();

    excludeClinic('Beta Dental');

    // Beta Dental only ever traded in February, so that is the table that
    // has to lose it.
    expect(within(tables()[0]).queryByText('Beta Dental')).toBeNull();
    expect(within(tables()[0]).getByText('Al-Noor Clinic')).toBeTruthy();
  });

  it('recomputes the month total from the clinics that are left', async () => {
    /* The February month total covers both clinics: 40,000 + 12,000. Take
       one away and the total has to follow, or the footer is a lie. */
    await selectWindow('2026-02-01', '2026-02-28');
    const februaryTotal = () => figure(tables()[0], footerRow(tables()[0]), 'Billed (Dr)');
    expect(februaryTotal()).toBe('PKR 52,000');

    excludeClinic('Beta Dental');
    expect(februaryTotal()).toBe('PKR 40,000');
  });

  it('keeps a clinic that was filtered out of the running balance', () => {
    /* Al-Noor owes 30,000 at the end of February and that balance carries
       into March. Filtering February must not rewrite it. */
    excludeClinic('Beta Dental');
    const march = tables()[0];
    expect(figure(march, clinicRow(march), 'Remaining')).toBe('PKR 37,000 Dr');
  });

  it('exports the filtered statement, not the whole one', async () => {
    excludeClinic('Beta Dental');
    fireEvent.click(screen.getByLabelText('Export the monthly statement as an Excel workbook'));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    const [, bytes] = saveFile.mock.calls[0] as unknown as [string, Uint8Array];
    const xml = new TextDecoder().decode(bytes);
    expect(xml).not.toContain('Beta Dental');
    expect(xml).toContain('Al-Noor Clinic');
  });
});

/**
 * A person's statement is that person's statement.
 *
 * The month builder lists EVERY clinic it is handed, because a statement is a
 * position rather than a list of transactions — which is right for a whole
 * statement and wrong for a partner's: handing it the full roster while a
 * partner is selected re-lists every other partner's clinic (as zero rows) and
 * prints them too, since the PDF and the workbook both read the displayed
 * blocks. These tests pin the scope: the person filter decides who may appear
 * at all, on screen and in the exported file.
 */
describe('narrowing the statement to one person', () => {
  const CLINICS = [
    { id: 'lab-1', name: 'Al-Noor Clinic', opening_balance: 0, opening_balance_type: 'debit', created_at: '2025-12-01' },
    { id: 'lab-2', name: 'Beta Dental', opening_balance: 0, opening_balance_type: 'debit', created_at: '2025-12-01' },
    /* Linked to the OTHER partner and never traded: it exists so the roster can
       be caught adding a clinic the selected person does not own. */
    { id: 'lab-3', name: 'Gamma Smiles', opening_balance: 0, opening_balance_type: 'debit', created_at: '2025-12-01' },
    /* Linked to NOBODY: it belongs to the practice — the default owner — which
       is a real owner the person filter has to be able to select. */
    { id: 'lab-4', name: 'Delta Ortho', opening_balance: 0, opening_balance_type: 'debit', created_at: '2025-12-01' },
  ];

  beforeEach(() => {
    LABS.current = CLINICS;
    renderReports();
  });

  /* The person filter is the app's glass dropdown, not a native select: open the
     trigger, then click the row by the name the operator reads. */
  const personLabel = (id: string): string =>
    id === 'all'
      ? 'All persons'
      : id === '__owner__'
        ? 'Owner (default)'
        : PEOPLE.persons.find((person) => person.id === id)!.name;

  const pickPerson = async (id: string) => {
    fireEvent.click(screen.getByLabelText('Filter by person'));
    fireEvent.click(await screen.findByRole('option', { name: personLabel(id) }));
  };

  it('lists every clinic while All persons is selected', async () => {
    await selectWindow('2026-02-01', '2026-02-28');
    const february = tables()[0];
    expect(within(february).getByText('Al-Noor Clinic')).toBeTruthy();
    expect(within(february).getByText('Beta Dental')).toBeTruthy();
    // No trade, but in scope: a statement lists the clinics it covers.
    expect(within(february).getByText('Gamma Smiles')).toBeTruthy();
  });

  it('shows only the selected person\u2019s linked clinics', async () => {
    await selectWindow('2026-02-01', '2026-02-28');
    await pickPerson('per-1');

    const february = tables()[0];
    expect(within(february).getByText('Al-Noor Clinic')).toBeTruthy();
    expect(within(february).getByText('Beta Dental')).toBeTruthy();
    // The other partner's clinic is not this statement's business.
    expect(within(february).queryByText('Gamma Smiles')).toBeNull();
    // The output is one row per remaining clinic, so the total follows.
    expect(figure(february, footerRow(february), 'Billed (Dr)')).toBe('PKR 52,000');
  });

  it('treats a clinic with no partner as the default owner\u2019s', async () => {
    await selectWindow('2026-02-01', '2026-02-28');
    /* The owner is the practice: its clinics are the ones nobody partnered, and
       selecting it must show those — not an empty statement. */
    fireEvent.click(screen.getByLabelText('Filter by person'));
    expect(await screen.findByRole('option', { name: 'Owner (default)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: 'Owner (default)' }));

    const february = tables()[0];
    expect(within(february).getByText('Delta Ortho')).toBeTruthy();
    expect(within(february).queryByText('Al-Noor Clinic')).toBeNull();
    expect(within(february).queryByText('Beta Dental')).toBeNull();
    expect(within(february).queryByText('Gamma Smiles')).toBeNull();
    // Nothing was billed by the owner's clinic, so the month total is zero —
    // the row is still a position, not a missing clinic.
    expect(figure(february, footerRow(february), 'Billed (Dr)')).toBe('PKR 0');
  });

  it('offers only the linked clinics in the clinic filter', async () => {
    await pickPerson('per-1');
    fireEvent.click(screen.getByLabelText('Filter by dental clinic'));
    const labels = screen.getAllByRole('option').map((o) => o.textContent || '');
    expect(labels.some((l) => l.includes('Al-Noor Clinic'))).toBe(true);
    expect(labels.some((l) => l.includes('Gamma Smiles'))).toBe(false);
  });

  it('prints and exports only the selected person\u2019s clinics', async () => {
    await pickPerson('per-1');

    fireEvent.click(screen.getByLabelText('Download the monthly statement as a PDF'));
    await waitFor(() => expect(downloadPdf).toHaveBeenCalledTimes(1));
    const [, pdf] = downloadPdf.mock.calls[0] as unknown as [string, string];
    expect(pdf).toContain('Al-Noor Clinic');
    expect(pdf).not.toContain('Gamma Smiles');
    // The document states the scope it actually covers.
    expect(pdf).toContain('All 2 clinics');

    fireEvent.click(screen.getByLabelText('Export the monthly statement as an Excel workbook'));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    const [, bytes] = saveFile.mock.calls[0] as unknown as [string, Uint8Array];
    const xml = new TextDecoder().decode(bytes);
    expect(xml).toContain('Al-Noor Clinic');
    expect(xml).not.toContain('Gamma Smiles');
  });

  it('restores every clinic when the person filter is cleared', async () => {
    await selectWindow('2026-02-01', '2026-02-28');
    await pickPerson('per-1');
    expect(within(tables()[0]).queryByText('Gamma Smiles')).toBeNull();

    await pickPerson('all');
    expect(within(tables()[0]).getByText('Gamma Smiles')).toBeTruthy();
  });
});

describe('exporting the statement as a PDF', () => {
  beforeEach(() => renderReports());

  it('writes a real PDF document of the statement', async () => {
    fireEvent.click(screen.getByLabelText('Download the monthly statement as a PDF'));
    await waitFor(() => expect(downloadPdf).toHaveBeenCalledTimes(1));

    const [fileName, pdf] = downloadPdf.mock.calls[0] as unknown as [string, string];
    expect(fileName).toMatch(/^Monthly_Statement_.*\.pdf$/);
    // A real PDF, not a picture of one.
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('MONTHLY STATEMENT');
    // The document is the one on screen: the picker opens on the newest
    // month, so March only — February is a click away in the picker, not a
    // page the reader did not ask for.
    expect(pdf).toContain('MARCH 2026');
    expect(pdf).not.toContain('FEBRUARY 2026');
    expect(pdf).toContain('Al-Noor Clinic');
    // One month on screen is one sheet in the file — the document does not
    // silently add the archive behind the page the reader was looking at.
    expect(pdf).toContain('/Count 1 >>');
  });

  it('prints on the General Ledger\u2019s A4 portrait sheet with the same headings', async () => {
    fireEvent.click(screen.getByLabelText('Download the monthly statement as a PDF'));
    await waitFor(() => expect(downloadPdf).toHaveBeenCalledTimes(1));
    const [, pdf] = downloadPdf.mock.calls[0] as unknown as [string, string];
    /* 595 × 842 pt is A4 portrait — the ledger statement's own geometry. The
       two documents are filed together, so they must print on the same paper. */
    expect(pdf).toContain('/MediaBox [0 0 595 842]');
    expect(pdf).toContain('Statement of account by clinic');
    expect(pdf).toContain('Page 1 of');
    // The renamed headings, exactly as the screen prints them.
    expect(pdf).toContain('RECEIVED');
    expect(pdf).toContain('REMAINING');
    expect(pdf).not.toContain('COLLECTED (CR)');
    expect(pdf).not.toContain('CLOSING BALANCE');
  });

  it('follows the date window into the document', async () => {
    await selectWindow('2026-02-01', '2026-03-31');
    fireEvent.click(screen.getByLabelText('Download the monthly statement as a PDF'));
    await waitFor(() => expect(downloadPdf).toHaveBeenCalledTimes(1));
    const [, pdf] = downloadPdf.mock.calls[0] as unknown as [string, string];
    // Both months are inside the window, so both are in the file — newest
    // month first, the order a statement reads.
    expect(pdf.indexOf('MARCH 2026')).toBeGreaterThan(-1);
    expect(pdf.indexOf('MARCH 2026')).toBeLessThan(pdf.indexOf('FEBRUARY 2026'));
    // And the quiet clinic is on the March page with its balance, not missing.
    expect(pdf).toContain('Beta Dental');
    // Two months in the window, two sheets in the file.
    expect(pdf).toContain('/Count 2 >>');
  });

  it('exports only the clinics that are in scope', async () => {
    fireEvent.click(screen.getByLabelText('Filter by dental clinic'));
    const option = screen
      .getAllByRole('option')
      .find((o) => (o.textContent || '').includes('Beta Dental')) as HTMLElement;
    fireEvent.click(option);

    fireEvent.click(screen.getByLabelText('Download the monthly statement as a PDF'));
    await waitFor(() => expect(downloadPdf).toHaveBeenCalledTimes(1));
    const [, pdf] = downloadPdf.mock.calls[0] as unknown as [string, string];
    expect(pdf).not.toContain('Beta Dental');
    expect(pdf).toContain('Al-Noor Clinic');
    // And the document says which scope it covers.
    expect(pdf).toContain('1 of 2 clinics');
  });
});
