// @vitest-environment jsdom
/**
 * BILL-20 (remainder) · the case-delete gate in the editor.
 *
 * Deleting a case from the edit modal voids its invoice. The button used a
 * native `confirm()` whose text named only the case, and it was offered to a
 * role that could delete cases but not void invoices. It now opens the shared
 * ConfirmDialog with the invoice consequences and a typed token, and is
 * disabled when the linked invoice cannot be voided.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import type { DentalCase } from '../../src/types';

const deleteCase = vi.fn();

const linkedInvoice = {
  id: 'inv-1',
  invoice_number: 'INV-0007',
  case_id: 'case-1',
  case_number: 'DS-0001',
  final_amount: 30000,
  amount_paid: 0,
  credit_notes_total: 0,
  payments: [],
};

let currentUser: Record<string, unknown> = {};
let appState: Record<string, any> = {};

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => appState,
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

const existingCase = {
  id: 'case-1',
  case_number: 'DS-0001',
  patient_name: 'Asif Ismail',
  lab_id: 'lab-1',
  lab_name: 'Speedy Smiles',
  case_type_id: 'ct-1',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr Test',
  selected_teeth: [11],
  tooth_details: {},
  shade: 'A2',
  material: 'Zirconia',
  priority: 'normal',
  status: 'received',
  delivery_date: '2026-12-20',
  received_date: '2026-12-01',
  price: 30000,
  discount: 0,
  final_price: 30000,
  instructions: '',
  photo_url: '',
  history: [],
  created_at: '2026-12-01 09:00',
  updated_at: '2026-12-01 09:00',
} as unknown as DentalCase;

const makeApp = () => ({
  labs: [{ id: 'lab-1', name: 'Speedy Smiles' }],
  caseTypes: [{ id: 'ct-1', name: 'Zirconia Crown', base_price: 500 }],
  pricingOverrides: [],
  cases: [existingCase],
  invoices: [linkedInvoice],
  addCase: vi.fn(),
  updateCase: vi.fn(),
  deleteCase,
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
    case_id: 'case-1', inspection_no: 0, attempts: 0, passed: false,
    first_pass: false, failed_attempts: 0, gate_open: false,
  }),
  recordQcCase: vi.fn(),
  userPreferences: {},
  user: currentUser,
});

afterEach(() => {
  cleanup();
  deleteCase.mockClear();
  vi.restoreAllMocks();
});

describe('Delete Case in the editor (BILL-20 remainder)', () => {
  it('uses the shared dialog with invoice consequences and a typed token', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    currentUser = { id: 'u-super', name: 'Admin', role: 'Super Admin', isSuperAdmin: true, permissions: [] };
    appState = makeApp();

    render(<CaseDetailModal initialCase={existingCase} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /delete case/i }));

    // No native confirm, and the invoice the delete will void is named.
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByText(/INV-0007/)).toBeTruthy();

    const confirm = screen.getByRole('button', { name: /delete forever/i }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/type delete to confirm/i), { target: { value: 'DELETE' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    expect(deleteCase).toHaveBeenCalledWith('case-1');
  });

  it('disables the button when a linked invoice cannot be voided', () => {
    currentUser = { id: 'u-custom', name: 'Case Clerk', role: 'Custom Role', isSuperAdmin: false, permissions: ['case:delete'] };
    appState = makeApp();

    render(<CaseDetailModal initialCase={existingCase} onClose={vi.fn()} />);
    const button = screen.getByRole('button', { name: /delete case/i }) as HTMLButtonElement;

    expect(button.disabled).toBe(true);
    expect(button.title).toMatch(/void invoice/i);
  });
});
