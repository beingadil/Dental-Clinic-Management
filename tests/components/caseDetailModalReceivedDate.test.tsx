// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const addCase = vi.fn((_payload: Record<string, unknown>) => ({ id: 'case-new' }));
const updateCase = vi.fn();

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [{ id: 'lab-1', name: 'Cases Clinic' }],
    caseTypes: [{ id: 'ct-1', name: 'Zirconia', base_price: 500 }],
    pricingOverrides: [],
    addCase,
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
      case_id: 'case-legacy',
      inspection_no: 0,
      attempts: 0,
      passed: false,
      first_pass: false,
      failed_attempts: 0,
      gate_open: false,
    }),
    recordQcCase: vi.fn(),
    user: { id: 'u1', name: 'Tester', role: 'Clinic Entry Manager' },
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
import { todayISO } from '../../src/components/common/DatePickerRange';
import type { DentalCase } from '../../src/types';

afterEach(() => {
  cleanup();
  addCase.mockClear();
  updateCase.mockClear();
});

/** Fill the wizard's required basics and land on the schedule step. */
async function openScheduleStep() {
  render(<CaseDetailModal initialShade="A2" onClose={vi.fn()} />);
  fireEvent.change(screen.getByPlaceholderText(/Tariq Mahmood/i), { target: { value: 'Tariq Test' } });
  await waitFor(() => expect(screen.queryByRole('button', { name: /continue/i })).toBeTruthy(), { timeout: 5000 });
  // The case type is required before the wizard leaves the basics step.
  const typeSelect = screen.getByRole('button', { name: /case procedure/i });
  fireEvent.click(typeSelect);
  await waitFor(() => expect(screen.getAllByRole('option').some((o) => /zirconia/i.test(o.textContent || ''))).toBe(true), { timeout: 5000 });
  fireEvent.click(screen.getAllByRole('option').find((o) => /zirconia/i.test(o.textContent || ''))!);
  fireEvent.click(screen.getByRole('button', { name: /continue/i })); // → teeth step
  await waitFor(() => expect(screen.getAllByText(/FDI Charting/i).length).toBeGreaterThan(0), { timeout: 5000 });
  // The chart step requires at least one tooth before it will advance.
  fireEvent.click(screen.getByRole('button', { name: /upper arch/i }));
  fireEvent.click(screen.getByRole('button', { name: /continue/i })); // → schedule step
  await waitFor(() => expect(screen.getByRole('button', { name: 'Received Date' })).toBeTruthy(), { timeout: 5000 });
  // The modal refuses a commit within STEP_SETTLE_MS of arriving on a step.
  await new Promise((r) => setTimeout(r, 400));
}

/** Press the last-step commit button and wait for the write to land. */
async function createCase() {
  fireEvent.click(screen.getByRole('button', { name: /create dental case/i }));
  await waitFor(() => expect(addCase).toHaveBeenCalled(), { timeout: 10000 });
}

describe('CaseDetailModal — Received Date on the job entry form', () => {
  it('pre-fills today and saves it, without making it a required field', async () => {
    await openScheduleStep();

    const picker = screen.getByRole('button', { name: 'Received Date' });
    expect(picker.textContent).toContain(todayISO());

    // The delivery date is untouched by the received date.
    await createCase();
    const payload = addCase.mock.calls[0]![0];
    expect(payload.received_date).toBe(todayISO());
    // The promised future date still drives SLA/overdue and is still required.
    expect(payload.delivery_date).toBeTruthy();
  });

  it('saves a back-dated received date when the operator picks an earlier day', async () => {
    await openScheduleStep();

    fireEvent.click(screen.getByRole('button', { name: 'Received Date' }));
    fireEvent.change(screen.getByLabelText(/received date value/i), { target: { value: '2026-01-15' } });

    await createCase();
    expect(addCase.mock.calls[0]![0].received_date).toBe('2026-01-15');
  });

  it('still saves with no received date at all (the field is optional)', async () => {
    await openScheduleStep();

    fireEvent.click(screen.getByRole('button', { name: 'Received Date' }));
    fireEvent.click(screen.getByRole('button', { name: /clear received date/i }));

    await createCase();
    expect(addCase.mock.calls[0]![0].received_date).toBeNull();
  });
});

/**
 * CASE-05: a case registered before migration 019 has received_date NULL, and
 * its day is the day it was keyed (created_at). The edit form used to seed
 * TODAY and send it on every save, re-dating the invoice of any old case on a
 * phone-number edit. It now seeds the case's own day and only sends the field
 * when the operator actually changed it.
 */
const legacyCase = (): DentalCase => ({
  id: 'case-legacy',
  case_number: 'DS-LEGACY-1',
  patient_name: 'Old Patient',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  case_type_id: 'ct-1',
  case_type_name: 'Zirconia',
  doctor_name: 'Dr Legacy',
  selected_teeth: [11],
  shade: 'A2',
  material: 'Zirconia',
  delivery_date: '2026-12-20',
  received_date: null,
  priority: 'normal',
  price: 500,
  discount: 0,
  final_price: 500,
  instructions: '',
  photo_url: '',
  status: 'received',
  created_at: '2026-10-02 09:15',
  updated_at: '2026-10-02 09:15',
  history: [],
});

/** Open an existing case and jump to the schedule step (unlocked in edit). */
async function openEditScheduleStep() {
  render(<CaseDetailModal initialCase={legacyCase()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /schedule & price/i }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Received Date' })).toBeTruthy(), { timeout: 5000 });
  // The modal refuses a commit within STEP_SETTLE_MS of arriving on a step.
  await new Promise((r) => setTimeout(r, 400));
}

/** Press the last-step commit button and wait for the write to land. */
async function saveEdit() {
  await waitFor(() => expect(screen.getByRole('button', { name: /save changes/i })).toBeTruthy(), { timeout: 5000 });
  fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
  await waitFor(() => expect(updateCase).toHaveBeenCalled(), { timeout: 10000 });
}

describe('CaseDetailModal — Received Date on an edit (CASE-05)', () => {
  it('shows the day the case was keyed when the old row has no received date', async () => {
    await openEditScheduleStep();

    const picker = screen.getByRole('button', { name: 'Received Date' });
    expect(picker.textContent).toContain('2026-10-02');
    expect(picker.textContent).not.toContain(todayISO());
  });

  it('does not send received_date when the operator did not touch it', async () => {
    await openEditScheduleStep();

    await saveEdit();

    const payload = updateCase.mock.calls[0]![1] as Record<string, unknown>;
    expect('received_date' in payload).toBe(false);
  });

  it('sends the new day when the operator corrects it', async () => {
    await openEditScheduleStep();

    fireEvent.click(screen.getByRole('button', { name: 'Received Date' }));
    fireEvent.change(screen.getByLabelText(/received date value/i), { target: { value: '2026-11-05' } });

    await saveEdit();

    const payload = updateCase.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.received_date).toBe('2026-11-05');
  });
});