// @vitest-environment jsdom
/**
 * CASE-09 · the case editor's status snapshot goes stale.
 *
 * The modal seeds `status` once from its `initialCase` prop and never re-reads
 * it. Recording a QC result writes the live case immediately (a pass moves it
 * to `ready`), so the next Save submitted the pre-QC status and silently undid
 * the inspection decision. The modal must only send a status the operator
 * actually chose, and it must read the live case for display/gating.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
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
    status: 'in_progress',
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

beforeEach(() => {
  updateCase.mockClear();
});

afterEach(cleanup);

/** Jump straight to the schedule step (unlocked in edit) and let the settle timer pass. */
async function openEditSchedule() {
  fireEvent.click(screen.getByRole('button', { name: /schedule & price/i }));
  await waitFor(() => expect(screen.getByRole('button', { name: /save changes/i })).toBeTruthy());
  await new Promise((r) => setTimeout(r, 400));
}

async function save() {
  fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
  await waitFor(() => expect(updateCase).toHaveBeenCalled());
}

describe('CaseDetailModal — stale status must not overwrite QC (CASE-09)', () => {
  it('does not send the status when the operator never touched the stepper', async () => {
    const before = baseCase({ status: 'in_progress' });
    appState = makeApp([before]);
    const { rerender } = render(<CaseDetailModal initialCase={before} onClose={vi.fn()} />);

    // A QC pass is recorded behind the editor: the live case is now `ready`.
    appState = makeApp([{ ...before, status: 'ready' }]);
    rerender(<CaseDetailModal initialCase={before} onClose={vi.fn()} />);

    await openEditSchedule();
    await save();

    const payload = updateCase.mock.calls[0]![1] as Record<string, unknown>;
    expect('status' in payload).toBe(false);
  });

  it('still saves a stage the operator actually changed', async () => {
    const before = baseCase({ status: 'in_progress' });
    appState = makeApp([before]);
    const { container } = render(<CaseDetailModal initialCase={before} onClose={vi.fn()} />);

    await openEditSchedule();
    const delivered = container.querySelector('[title^="Delivered"]');
    expect(delivered).toBeTruthy();
    fireEvent.click(delivered!);

    await save();

    const payload = updateCase.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.status).toBe('delivered');
  });
});
