// @vitest-environment jsdom
/**
 * The Clinic Payments register is read-only money data. Two properties pin
 * it: the permission gate keeps a non-reports role out, and the type filter
 * narrows the rows exactly as its chip promises.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const mockUser = vi.hoisted(() => ({
  current: { id: 'u-1', name: 'Mateen', role: 'Super Admin', isSuperAdmin: true } as Record<string, unknown>,
}));

/* The exports are captured at their boundary: the builders receive the rows
   and the save receives the bytes. A test has no disk (and no reason to touch
   one), but it can read exactly what the screen would have written. */
const exportMocks = vi.hoisted(() => ({
  downloadPdf: vi.fn(async (_name: string, _pdf: string, _title?: string) => ({ status: 'cancelled' as const })),
  buildClinicPaymentsPdf: vi.fn((_rows: unknown, _meta: unknown) => ({ pdf: 'PDF', pageCount: 1 })),
  buildXlsx: vi.fn((_sheets: unknown) => new Uint8Array([1, 2, 3])),
  saveFile: vi.fn(
    async (
      _name: string,
      _bytes: Uint8Array,
      _opts?: unknown,
    ): Promise<
      | { status: 'saved' }
      | { status: 'cancelled' }
      | { status: 'unsupported' }
      | { status: 'error'; message: string }
    > => ({ status: 'saved' }),
  ),
  showToast: vi.fn(),
}));

vi.mock('../../src/lib/pdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/pdf')>();
  return {
    ...actual,
    buildClinicPaymentsPdf: exportMocks.buildClinicPaymentsPdf,
    downloadPdf: exportMocks.downloadPdf,
  };
});
vi.mock('../../src/lib/xlsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/xlsx')>();
  return { ...actual, buildXlsx: exportMocks.buildXlsx };
});
vi.mock('../../src/lib/saveFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/saveFile')>();
  return { ...actual, saveFile: exportMocks.saveFile };
});

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [{ id: 'lab-1', name: 'Bajwa Dental' }],
    invoices: [
      {
        id: 'inv-1',
        invoice_number: 'INV-0001',
        case_id: 'case-1',
        case_number: 'DS-1001',
        lab_id: 'lab-1',
        lab_name: 'Bajwa Dental',
        final_amount: 30000,
        amount_paid: 5000,
        payment_status: 'partial',
        patient_name: 'Ali Raza',
        created_at: '2026-10-02 09:00',
        payments: [
          {
            id: 'pay-1',
            invoice_id: 'inv-1',
            amount: 5000,
            payment_method: 'cash',
            payment_date: '2026-10-05',
            payment_number: 'PAY-0001',
            recorded_by: 'Manager',
          },
          {
            /* Applying held advance credit: a 0/0 memo, not new cash. */
            id: 'pay-adv',
            invoice_id: 'inv-1',
            amount: 10000,
            payment_method: 'advance',
            payment_type: 'advance_allocation',
            payment_date: '2026-10-08',
            payment_number: 'PAY-ADV-0001',
            recorded_by: 'Manager',
          },
        ],
      },
    ],
    advancePayments: [
      {
        id: 'adv-1',
        lab_id: 'lab-1',
        lab_name: 'Bajwa Dental',
        amount: 10000,
        allocated_amount: 0,
        remaining_amount: 10000,
        payment_date: '2026-10-06',
        created_at: '2026-10-06 09:00',
        payment_number: 'ADV-0001',
        payment_method: 'bank',
        recorded_by: 'Manager',
      },
    ],
    accountAdjustments: [
      {
        id: 'adj-cr',
        adjustment_number: 'CR-0001',
        lab_id: 'lab-1',
        lab_name: 'Bajwa Dental',
        type: 'credit_note',
        amount: 2000,
        reason: 'Goodwill discount',
        date: '2026-10-04',
        invoice_id: 'inv-1',
        invoice_number: 'INV-0001',
        recorded_by: 'Manager',
        created_at: '2026-10-04 09:00',
      },
      {
        id: 'adj-dr',
        adjustment_number: 'DR-0001',
        lab_id: 'lab-1',
        lab_name: 'Bajwa Dental',
        type: 'debit_adjustment',
        amount: 1500,
        reason: 'Rework charge',
        date: '2026-10-07',
        recorded_by: 'Manager',
        created_at: '2026-10-07 09:00',
      },
    ],
    cases: [],
    user: mockUser.current,
    showToast: exportMocks.showToast,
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

import { ClinicPaymentsView } from '../../src/components/reports/ClinicPaymentsView';

afterEach(() => {
  cleanup();
  mockUser.current = { id: 'u-1', name: 'Mateen', role: 'Super Admin', isSuperAdmin: true };
});

beforeEach(() => vi.clearAllMocks());

/** The register's Amount column, as the reader sees it. */
const amountCellTexts = (): string[] => {
  const table = screen.getByRole('table');
  return Array.from(table.querySelectorAll('tbody tr')).map(
    (tr) => tr.querySelectorAll('td')[7]?.textContent?.trim() ?? ''
  );
};

/** '−PKR 2,000' → -2000; 'memo PKR 10,000' → 0 (a memo is not in the column). */
const parseMoney = (text: string): number => {
  if (/^memo\b/i.test(text.trim())) return 0;
  const negative = text.includes('−') || text.trim().startsWith('-');
  const value = Number(text.replace(/[^0-9.]/g, '') || 0);
  return negative ? -value : value;
};

const footerAmountText = (): string => {
  const table = screen.getByRole('table');
  return table.querySelectorAll('tfoot tr td')[2]?.textContent?.trim() ?? '';
};

describe('ClinicPaymentsView', () => {
  it('lists direct payments and advance deposits for the lab', () => {
    render(<ClinicPaymentsView />);
    expect(screen.getByText('PAY-0001')).toBeTruthy();
    expect(screen.getByText('ADV-0001')).toBeTruthy();
  });

  it('blocks a role without reports:view', () => {
    mockUser.current = { id: 'u-2', name: 'Checker', role: 'Clinic Entry Manager', isSuperAdmin: false } as never;
    render(<ClinicPaymentsView />);
    expect(screen.getByText('Insufficient permission')).toBeTruthy();
    expect(screen.queryByText('PAY-0001')).toBeNull();
    mockUser.current = { id: 'u-1', name: 'Mateen', role: 'Super Admin', isSuperAdmin: true } as never;
  });

  it('lists credit notes and debit adjustments as adjustment rows', () => {
    render(<ClinicPaymentsView />);
    expect(screen.getByText('CR-0001')).toBeTruthy();
    expect(screen.getByText('DR-0001')).toBeTruthy();
  });

  it('narrows to adjustment rows when the Adjustments chip is pressed', () => {
    render(<ClinicPaymentsView />);
    fireEvent.click(screen.getByRole('button', { name: 'Adjustments' }));
    expect(screen.getByText('CR-0001')).toBeTruthy();
    expect(screen.getByText('DR-0001')).toBeTruthy();
    expect(screen.queryByText('PAY-0001')).toBeNull();
    expect(screen.queryByText('ADV-0001')).toBeNull();
  });

  it('narrows to advance deposits when the chip is pressed', () => {
    render(<ClinicPaymentsView />);
    fireEvent.click(screen.getByRole('button', { name: 'Advance deposits' }));
    expect(screen.getByText('ADV-0001')).toBeTruthy();
    expect(screen.queryByText('PAY-0001')).toBeNull();
  });

  it('offers the same two exports as the other report tabs', () => {
    render(<ClinicPaymentsView />);
    // The register is printable: the workbook for a spreadsheet, the A4 PDF to
    // send a clinic. Both sit in the shell's actions slot, like the statement.
    expect(screen.getByRole('button', { name: /export clinic payments as an excel workbook/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /download clinic payments as a pdf/i })).toBeTruthy();
  });

  it('shows the type chips as aria-pressed toggles', () => {
    render(<ClinicPaymentsView />);
    const all = screen.getByRole('button', { name: 'All' });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Payments' }));
    expect(screen.getByRole('button', { name: 'Payments' }).getAttribute('aria-pressed')).toBe('true');
    expect(all.getAttribute('aria-pressed')).toBe('false');
  });

  it('prints a footer amount that is the signed sum of the amount column', () => {
    render(<ClinicPaymentsView />);
    const columnSum = amountCellTexts().reduce((sum, text) => sum + parseMoney(text), 0);
    // 5,000 cash + 10,000 deposit + 1,500 debit note − 2,000 credit note.
    // The 10,000 advance application is a memo and adds nothing.
    expect(columnSum).toBe(14500);
    expect(parseMoney(footerAmountText())).toBe(columnSum);
  });

  it('renders an advance application as a memo in the screen, PDF and XLSX', async () => {
    render(<ClinicPaymentsView />);
    const memoRow = screen.getByText('PAY-ADV-0001').closest('tr')!;
    const screenAmount = memoRow.querySelectorAll('td')[7].textContent!.trim();
    // No sign: the reader must not mistake held credit for cash.
    expect(screenAmount).toMatch(/^memo\b/i);
    expect(screenAmount).toContain('PKR 10,000');
    expect(screenAmount).not.toContain('−');

    fireEvent.click(screen.getByRole('button', { name: /download clinic payments as a pdf/i }));
    await waitFor(() => expect(exportMocks.buildClinicPaymentsPdf).toHaveBeenCalled());
    const [pdfRows, pdfMeta] = exportMocks.buildClinicPaymentsPdf.mock.calls[0] as [Array<{ voucher: string; amount: string }>, { netLabel: string }];
    expect(pdfRows.find((r) => r.voucher === 'PAY-ADV-0001')?.amount).toBe(screenAmount);
    // The PDF's amount footing is the same number the footer prints.
    expect(pdfMeta.netLabel).toBe(footerAmountText());

    fireEvent.click(screen.getByRole('button', { name: /export clinic payments as an excel workbook/i }));
    await waitFor(() => expect(exportMocks.saveFile).toHaveBeenCalled());
    const sheets = exportMocks.buildXlsx.mock.calls[0][0] as Array<{ rows: Array<Array<{ value: string | number }>> }>;
    const rows = sheets[0].rows;
    const memoXlsx = rows.find((r) => r[2]?.value === 'PAY-ADV-0001');
    expect(String(memoXlsx?.[8]?.value)).toBe(screenAmount);
    const totalRow = rows[rows.length - 1];
    expect(Number(totalRow[8].value)).toBe(parseMoney(footerAmountText()));
  });

  it('disables the exports and exports nothing without reports:export', () => {
    mockUser.current = {
      id: 'u-3',
      name: 'Reporter',
      role: 'Custom Reporter',
      isSuperAdmin: false,
      permissions: ['reports:view'],
    };
    render(<ClinicPaymentsView />);
    const pdfButton = screen.getByRole('button', { name: /download clinic payments as a pdf/i }) as HTMLButtonElement;
    const xlsxButton = screen.getByRole('button', { name: /export clinic payments as an excel workbook/i }) as HTMLButtonElement;
    expect(pdfButton.disabled).toBe(true);
    expect(xlsxButton.disabled).toBe(true);
    expect(pdfButton.title).toBe('Insufficient permission');
    expect(xlsxButton.title).toBe('Insufficient permission');
    fireEvent.click(pdfButton);
    fireEvent.click(xlsxButton);
    expect(exportMocks.buildClinicPaymentsPdf).not.toHaveBeenCalled();
    expect(exportMocks.downloadPdf).not.toHaveBeenCalled();
    expect(exportMocks.buildXlsx).not.toHaveBeenCalled();
    expect(exportMocks.saveFile).not.toHaveBeenCalled();
  });

  /* R-08: the permission guard used to sit ABOVE the tfoot useMemo, so a user
     whose permission changed while the view was mounted made React see a
     different hook count and throw. */
  it('keeps the hook order stable when permission changes while mounted', () => {
    const { rerender } = render(<ClinicPaymentsView />);
    mockUser.current = { id: 'u-2', name: 'Checker', role: 'Clinic Entry Manager', isSuperAdmin: false } as never;
    expect(() => rerender(<ClinicPaymentsView />)).not.toThrow();
    expect(screen.getByText('Insufficient permission')).toBeTruthy();
  });

  /* R-09: saveFile reports a failed write as a result, not a throw. Ignoring
     the result made a locked file look like a successful export. */
  it('surfaces a failed Excel save instead of dropping it', async () => {
    exportMocks.saveFile.mockResolvedValueOnce({ status: 'error', message: 'The file is locked.' });
    render(<ClinicPaymentsView />);
    fireEvent.click(screen.getByRole('button', { name: /export clinic payments as an excel workbook/i }));
    await waitFor(() => expect(exportMocks.saveFile).toHaveBeenCalled());
    await waitFor(() =>
      expect(exportMocks.showToast).toHaveBeenCalledWith(expect.stringMatching(/locked/i), 'error'),
    );
  });
});
