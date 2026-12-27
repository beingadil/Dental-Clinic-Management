// @vitest-environment jsdom
/**
 * Save PDF on a slip surface must run the SAME slip-print pipeline as Print.
 *
 * The batch preview scales each A4 sheet to the modal width with inline
 * transform/height/overflow styles, and jobSlipPrint.css only strips them
 * while `job-slip-printing-on` / `job-slip-printing` are on <body> / the modal
 * root. Print applies those classes; Save PDF used to call saveAsPdf with no
 * classes and no page options, so the saved file carried the scaled, clipped
 * preview and WebView2's default ~0.4in margin. These tests pin the classes
 * (identical constants to the Print path), their removal afterwards, and the
 * A4 / zero-margin page box.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const { saveCalls, duringCapture } = vi.hoisted(() => ({
  saveCalls: [] as Array<{ name: string; options: Record<string, unknown> }>,
  duringCapture: [] as Array<{ body: string; root: string | null; hasPrintArea: boolean }>,
}));

// The only native call under test is the boundary; capture the document state
// from inside it, which is exactly the state WebView2 would paint.
vi.mock('../../src/lib/saveAsPdf', () => ({
  canSaveAsPdf: async () => true,
  saveAsPdf: async (name: string, options: Record<string, unknown> = {}) => {
    const root = document.querySelector('.batch-panel, [role="dialog"]') as HTMLElement | null;
    saveCalls.push({ name, options });
    duringCapture.push({
      body: document.body.className,
      root: root?.className ?? null,
      hasPrintArea: !!root?.classList.contains('print-area'),
    });
    return { status: 'saved', path: 'C:/tmp/saved.pdf' };
  },
  revealSavedFile: async () => {},
}));

const { CASE } = vi.hoisted(() => {
  const kase = (n: number) => ({
    id: `case-${n}`,
    case_number: `DS-200${n}`,
    patient_name: `Patient ${n}`,
    lab_id: 'lab-1',
    lab_name: 'Cases Clinic',
    case_type_id: 'ct-1',
    case_type_name: 'Zirconia Crown',
    units_count: 3,
    doctor_name: 'Dr. Tariq Mahmood',
    selected_teeth: [21, 11],
    shade: 'A2',
    material: 'Zirconia',
    delivery_date: '2026-12-20',
    received_date: '2026-10-03',
    priority: 'normal',
    price: 30000,
    discount: 0,
    final_price: 30000,
    status: 'received',
    created_at: '2026-10-01 09:00',
    updated_at: '2026-10-01 09:00',
    history: [],
  });
  return { CASE: kase(1) };
});

// Compact slips are the surface the slip pipeline owns.
vi.mock('../../src/services/printSettings', () => ({
  loadPrintSettings: () => ({
    paper: 'a4',
    margin: 'normal',
    fontSize: 'normal',
    showLogo: true,
    logoPosition: 'left',
    jobSlipStyle: 'compact',
  }),
  loadDocumentSections: (_kind: string, fallback: string[]) => [...fallback],
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    invoices: [],
    saveVoucherToSystem: () => {},
    brandingSettings: { appName: 'DENTAL SOLUTIONS' },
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

import { BulkPrintModal } from '../../src/components/cases/BulkPrintModal';
import { CaseJobSlipModal } from '../../src/components/cases/CaseJobSlipModal';
import { SLIP_PRINT_BODY_CLASS, SLIP_PRINT_ROOT_CLASS } from '../../src/components/print/printPipeline';
import type { DentalCase } from '../../src/types';

// jsdom has no ResizeObserver; the batch sheet-fit hook constructs one.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  // Print waits two animation frames; jsdom does not implement them by default.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    setTimeout(() => cb(0), 0) as unknown as number);
  vi.spyOn(window, 'print').mockImplementation(() => {});
  saveCalls.length = 0;
  duringCapture.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  cleanup();
});

describe('Save PDF on the batch slip surface (BulkPrintModal)', () => {
  it('holds the slip print mode while capturing, then restores it', async () => {
    render(<BulkPrintModal selectedCases={[CASE] as unknown as DentalCase[]} onClose={() => {}} />);
    fireEvent.click(await screen.findByText('Save PDF'));
    await waitFor(() => expect(saveCalls).toHaveLength(1));

    // (a) the same classes the Print path applies were active during capture,
    // and the generic .print-area rule was out of the way for the capture.
    expect(duringCapture[0].body).toContain(SLIP_PRINT_BODY_CLASS);
    expect(duringCapture[0].root).toContain(SLIP_PRINT_ROOT_CLASS);
    expect(duringCapture[0].hasPrintArea).toBe(false);

    // (c) A4 with no margin: the 210mm sheet is the page.
    expect(saveCalls[0].options).toEqual({ marginMm: 0, paper: 'a4' });

    // (b) everything is restored once the save settles.
    const root = document.querySelector('.batch-panel') as HTMLElement;
    await waitFor(() => expect(document.body.classList.contains(SLIP_PRINT_BODY_CLASS)).toBe(false));
    expect(root.classList.contains(SLIP_PRINT_ROOT_CLASS)).toBe(false);
    expect(root.classList.contains('print-area')).toBe(true);
  });

  it('Print runs under the same slip print mode classes', async () => {
    render(<BulkPrintModal selectedCases={[CASE] as unknown as DentalCase[]} onClose={() => {}} />);
    const root = document.querySelector('.batch-panel') as HTMLElement;
    fireEvent.click(screen.getByText('Print All Batch Documents'));

    expect(document.body.classList.contains(SLIP_PRINT_BODY_CLASS)).toBe(true);
    expect(root.classList.contains(SLIP_PRINT_ROOT_CLASS)).toBe(true);

    await waitFor(
      () => expect(document.body.classList.contains(SLIP_PRINT_BODY_CLASS)).toBe(false),
      { timeout: 2000 },
    );
  });
});

describe('Save PDF on the single slip surface (CaseJobSlipModal)', () => {
  it('holds the slip print mode while capturing and passes the A4 page box', async () => {
    render(<CaseJobSlipModal caseData={CASE as unknown as DentalCase} onClose={() => {}} />);
    fireEvent.click(await screen.findByText('Save PDF'));
    await waitFor(() => expect(saveCalls).toHaveLength(1));

    expect(duringCapture[0].body).toContain(SLIP_PRINT_BODY_CLASS);
    expect(duringCapture[0].root).toContain(SLIP_PRINT_ROOT_CLASS);
    expect(duringCapture[0].hasPrintArea).toBe(false);
    expect(saveCalls[0].options).toEqual({ marginMm: 0, paper: 'a4' });

    const root = document.querySelector('[role="dialog"]') as HTMLElement;
    await waitFor(() => expect(document.body.classList.contains(SLIP_PRINT_BODY_CLASS)).toBe(false));
    expect(root.classList.contains(SLIP_PRINT_ROOT_CLASS)).toBe(false);
    expect(root.classList.contains('print-area')).toBe(true);
  });
});
