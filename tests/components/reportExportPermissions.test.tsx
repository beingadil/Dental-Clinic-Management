// @vitest-environment jsdom
/**
 * R-07 (S2): `reports:export` is a permission of its own, but the report views
 * only checked their view right. A custom role with "view reports" but not
 * "export reports" could still take the clinic's money out as PDF/CSV/XLSX.
 *
 * Both surfaces are pinned here: the buttons are disabled and say why, and a
 * click reaches no export builder or save.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// jsdom does not implement scrollIntoView; GlassSelect calls it when a menu opens.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const h = vi.hoisted(() => ({
  user: {
    current: {
      id: 'u-r',
      name: 'Reporter',
      role: 'Custom Reporter',
      isSuperAdmin: false,
      permissions: ['ledger:view', 'reports:view'],
    } as Record<string, unknown>,
  },
  downloadPdf: vi.fn(async () => ({ status: 'cancelled' as const })),
  buildDailyLabReportPdf: vi.fn(() => ({ pdf: 'PDF', pageCount: 1 })),
  buildLedgerReportPdfAsync: vi.fn(async () => ({ pdf: 'PDF', pageCount: 1 })),
  saveCSV: vi.fn(async () => ({ status: 'saved' as const })),
  buildLedgerXlsx: vi.fn(() => new Uint8Array([1, 2, 3])),
  saveLedgerXlsx: vi.fn(async () => ({ status: 'saved' as const })),
}));

vi.mock('../../src/lib/pdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/pdf')>();
  return {
    ...actual,
    downloadPdf: h.downloadPdf,
    buildDailyLabReportPdf: h.buildDailyLabReportPdf,
  };
});
vi.mock('../../src/lib/ledgerPdfAsync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/ledgerPdfAsync')>();
  return { ...actual, buildLedgerReportPdfAsync: h.buildLedgerReportPdfAsync };
});
vi.mock('../../src/services/csvExport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/csvExport')>();
  return { ...actual, saveCSV: h.saveCSV };
});
vi.mock('../../src/services/ledgerXlsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/ledgerXlsx')>();
  return { ...actual, buildLedgerXlsx: h.buildLedgerXlsx, saveLedgerXlsx: h.saveLedgerXlsx };
});

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    user: h.user.current,
    labs: [],
    cases: [],
    invoices: [],
    advancePayments: [],
    accountAdjustments: [],
    brandingSettings: { appName: 'Dental Solutions', lab_name: 'Dental Solutions' },
    showToast: () => {},
    getLedgerEntries: () => [],
    setSelectedCaseForModal: () => {},
    updatePaymentV2: () => {},
    deletePaymentV2: () => {},
    deleteInvoice: () => {},
    updateAccountAdjustment: () => {},
    deleteAccountAdjustment: () => {},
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
import { DailyReportView } from '../../src/components/billing/DailyReportView';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('report exports require reports:export', () => {
  it('leaves every ledger export inert for a view-only role', () => {
    render(<GeneralLedgerView />);
    const buttons = [
      screen.getByRole('button', { name: /download ledger statement as pdf/i }),
      screen.getByRole('button', { name: /download ledger as csv/i }),
      screen.getByRole('button', { name: /download ledger as an excel workbook/i }),
    ] as HTMLButtonElement[];
    for (const button of buttons) {
      expect(button.disabled).toBe(false);
      expect(button.title).toBe('Insufficient permission');
      fireEvent.click(button);
    }
    expect(screen.getByText('Insufficient permission')).toBeTruthy();
    expect(h.buildLedgerReportPdfAsync).not.toHaveBeenCalled();
    expect(h.downloadPdf).not.toHaveBeenCalled();
    expect(h.saveCSV).not.toHaveBeenCalled();
    expect(h.buildLedgerXlsx).not.toHaveBeenCalled();
    expect(h.saveLedgerXlsx).not.toHaveBeenCalled();
  });

  it('leaves the daily report export inert for a view-only role', () => {
    render(<DailyReportView />);
    const button = screen.getByRole('button', {
      name: /download the daily lab report as a pdf/i,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('Insufficient permission');
    fireEvent.click(button);
    expect(h.buildDailyLabReportPdf).not.toHaveBeenCalled();
    expect(h.downloadPdf).not.toHaveBeenCalled();
  });
});
