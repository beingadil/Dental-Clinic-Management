// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

/**
 * Deleting a case removes the case, its invoice and the invoice's journal.
 * That is a `case:delete` action and must not be offered to a read-only role
 * (Audit Checker) just because the modal is open.
 */

const appBase = {
  labs: [],
  caseTypes: [],
  pricingOverrides: [],
  addCase: vi.fn(),
  updateCase: vi.fn(),
  deleteCase: vi.fn(),
  saveAsTemplate: vi.fn(),
  getDoctorPreferredLab: vi.fn(() => null),
  setDoctorPreferredLab: vi.fn(),
  caseAttachments: {},
  addCaseAttachment: vi.fn(),
  deleteCaseAttachment: vi.fn(),
  userPreferences: {},
};

let currentUser: { id: string; name: string; role: string } | null = null;

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({ ...appBase, user: currentUser }),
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
} as never;

afterEach(cleanup);

describe('Delete Case is gated by case:delete', () => {
  it('is not offered to a read-only role', () => {
    currentUser = { id: 'u1', name: 'Checker', role: 'Audit Checker' };
    render(<CaseDetailModal initialCase={existingCase} onClose={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /delete case/i })).toBeNull();
  });

  it('is offered to a Super Admin', () => {
    currentUser = { id: 'u2', name: 'Admin', role: 'Super Admin' };
    render(<CaseDetailModal initialCase={existingCase} onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: /delete case/i })).toBeTruthy();
  });
});
