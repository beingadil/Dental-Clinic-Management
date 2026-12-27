// @vitest-environment jsdom
/**
 * CHART-01 · charting must not invent clinical data, and must not drop what is
 * already stored for a tooth.
 *
 * `Odontogram.emitChange` synthesises implant facts for EVERY charted tooth -
 * a Nobel kit/manufacturer/model and a fixed implant size - even for a crown.
 * `CaseDetailModal.handleOdontogramChange` then rebuilt each tooth detail from
 * that payload alone, reading `implant_brand` from a field the odontogram never
 * sets. So one shade click stored an implant size on a crown and erased the
 * brand/size of a real implant.
 *
 * The chart is not the clinical record: only what the operator entered may be
 * persisted, merged over the detail that was already stored.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

const updateCase = vi.fn();

/** Mutable so each test can seed the stored detail it needs. */
let storedToothDetails: Record<number, Record<string, unknown>> = {};

const baseCase = {
  id: 'case-chart',
  case_number: 'DS-9001',
  patient_name: 'Chart Patient',
  lab_id: 'lab-1',
  lab_name: 'Smile Dental Clinic',
  case_type_id: 'ct-1',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr Test',
  selected_teeth: [11],
  shade: 'A2',
  material: 'Zirconia',
  priority: 'normal',
  status: 'received',
  delivery_date: '2026-12-31',
  received_date: '2026-12-01',
  price: 30000,
  discount: 0,
  final_price: 30000,
  instructions: '',
  photo_url: '',
  history: [],
  created_at: '2026-12-01 09:00',
  updated_at: '2026-12-01 09:00',
};

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [{ id: 'lab-1', name: 'Smile Dental Clinic', doctor_name: 'Dr Clinic' }],
    caseTypes: [{ id: 'ct-1', name: 'Zirconia Crown', base_price: 30000, needs_teeth: true }],
    pricingOverrides: [],
    cases: [{ ...baseCase, tooth_details: storedToothDetails }],
    invoices: [],
    addCase: vi.fn(),
    updateCase,
    deleteCase: vi.fn(),
    saveAsTemplate: vi.fn(),
    getDoctorPreferredLab: vi.fn(() => null),
    setDoctorPreferredLab: vi.fn(),
    caseAttachments: {},
    addCaseAttachment: vi.fn(),
    deleteCaseAttachment: vi.fn(),
    caseNotes: {},
    addCaseNote: vi.fn(),
    editCaseNote: vi.fn(),
    deleteCaseNote: vi.fn(),
    qcInspections: [],
    getQcState: () => ({
      case_id: 'case-chart',
      inspection_no: 0,
      attempts: 0,
      passed: false,
      first_pass: false,
      failed_attempts: 0,
      gate_open: false,
    }),
    getQcMetrics: () => ({}),
    recordQcCase: vi.fn(),
    user: { id: 'u1', name: 'Tester', role: 'Super Admin', isSuperAdmin: true, permissions: [] },
    userPreferences: {},
  }),
  useOptionalApp: () => null,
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

import { CaseDetailModal } from '../../src/components/cases/CaseDetailModal';

beforeEach(() => {
  storedToothDetails = {};
});

afterEach(() => {
  cleanup();
  updateCase.mockClear();
});

/** Open the case, change the chart, walk to the last step and save. */
async function saveAfterShadeClick() {
  render(<CaseDetailModal initialCase={{ ...baseCase, tooth_details: storedToothDetails } as never} onClose={vi.fn()} />);

  fireEvent.click(screen.getByRole('button', { name: /continue/i })); // basics -> chart
  fireEvent.click(screen.getByRole('button', { name: '2M2' })); // chart change
  fireEvent.click(screen.getByRole('button', { name: /continue/i })); // chart -> schedule

  // The wizard refuses a submit that lands within its settle window.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

  expect(updateCase).toHaveBeenCalledTimes(1);
  return updateCase.mock.calls[0][1] as {
    tooth_details: Record<number, Record<string, unknown>>;
  };
}

describe('CHART-01 - charting preserves stored tooth details', () => {
  it('keeps the implant brand, size and notes of a charted tooth', async () => {
    storedToothDetails = {
      11: {
        tooth_number: 11,
        prep_type: 'implant',
        shade: 'A2',
        material: 'Zirconia',
        implant_brand: 'Straumann',
        implant_size: '4.1 x 10',
        notes: 'operator note',
      },
    };
    const payload = await saveAfterShadeClick();
    const detail = payload.tooth_details[11];
    expect(detail.implant_brand).toBe('Straumann');
    expect(detail.implant_size).toBe('4.1 x 10');
    expect(detail.notes).toBe('operator note');
  });

  it('does not fabricate implant data for a crown', async () => {
    storedToothDetails = {
      11: { tooth_number: 11, prep_type: 'crown', shade: 'A2', material: 'Zirconia' },
    };
    const payload = await saveAfterShadeClick();
    const detail = payload.tooth_details[11];
    expect(detail.implant_size).toBeUndefined();
    expect(detail.implant_manufacturer).toBeUndefined();
    expect(detail.surgical_kit).toBeUndefined();
    expect(detail.prep_type).toBe('crown');
  });
});
