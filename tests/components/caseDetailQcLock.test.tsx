// @vitest-environment jsdom
/**
 * QC-01 remainder · the QC lock must follow the LIVE case.
 *
 * The editor seeds `status` from its `initialCase` snapshot. The stepper is
 * clickable, so clicking "Received" on a delivered case used to flip the lock
 * off even though the stored case was still delivered (the status write itself
 * is now refused). A lock a stepper click can open is not a lock: it must read
 * the live case, not the local snapshot the operator just edited.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import type { DentalCase } from '../../src/types';

const updateCase = vi.fn();

const baseCase = (over: Partial<DentalCase> = {}): DentalCase =>
  ({
    id: 'case-1',
    case_number: 'DS-0001',
    patient_name: 'Asif Ismail',
    lab_id: 'lab-1',
    lab_name: 'Cases Clinic',
    case_type_id: 'ct-1',
    case_type_name: 'Zirconia',
    doctor_name: 'Dr Test',
    selected_teeth: [11],
    tooth_details: {},
    shade: 'A2',
    material: 'Zirconia',
    priority: 'normal',
    status: 'delivered',
    delivery_date: '2026-12-20',
    received_date: '2026-12-01',
    price: 500,
    discount: 0,
    final_price: 500,
    instructions: '',
    photo_url: '',
    history: [],
    created_at: '2026-12-01 09:00',
    updated_at: '2026-12-01 09:00',
    ...over,
  } as DentalCase);

let appState: Record<string, any>;

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => appState,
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

const makeApp = (cases: DentalCase[]) => ({
  labs: [{ id: 'lab-1', name: 'Cases Clinic' }],
  caseTypes: [{ id: 'ct-1', name: 'Zirconia', base_price: 500 }],
  pricingOverrides: [],
  cases,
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
    case_id: 'case-1',
    inspection_no: 1,
    attempts: 1,
    passed: true,
    first_pass: true,
    failed_attempts: 0,
    gate_open: true,
  }),
  recordQcCase: vi.fn(),
  userPreferences: {},
  user: { id: 'u1', name: 'Tester', role: 'Clinic Entry Manager', permissions: ['case:edit'] },
});

afterEach(cleanup);

describe('CaseDetailModal QC lock follows the live case (QC-01)', () => {
  it('stays locked after the stepper is clicked on a delivered case', async () => {
    const delivered = baseCase({ status: 'delivered' });
    appState = makeApp([delivered]);
    const { container } = render(<CaseDetailModal initialCase={delivered} onClose={vi.fn()} />);

    // Step 3 (Schedule & Price) hosts the stepper and the QC panel.
    fireEvent.click(screen.getByRole('button', { name: /schedule & price/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /save changes/i })).toBeTruthy());
    await new Promise((r) => setTimeout(r, 400));

    // The operator clicks a stage: local snapshot says "received", the case is
    // still delivered in the database.
    const received = container.querySelector('[title^="Received"]');
    expect(received).toBeTruthy();
    fireEvent.click(received!);

    // Open the QC panel: a closed case must refuse new inspections.
    fireEvent.click(screen.getByText('Quality control'));
    await waitFor(() =>
      expect(screen.getByText(/This case is closed, so no further inspection can be recorded/i)).toBeTruthy(),
    );
  });
});
