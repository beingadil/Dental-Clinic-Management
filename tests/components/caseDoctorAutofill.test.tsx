// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

/**
 * The clinic carries its referring doctor - the operator must not retype it
 * per case, and a new case (which starts on the first clinic) must show it
 * from the first paint, not only after the clinic is changed.
 */
/* The clinic form stores the referring doctor in `contact_person` -
   `doctor_name` on a lab is only a legacy alias - so the fixtures mirror the
   real records, one of each. */
const clinics = [
  { id: 'lab-1', name: 'Alpha Clinic', contact_person: 'Ayesha Khan' },
  { id: 'lab-2', name: 'Beta Dental', contact_person: 'Bilal Ahmed', doctor_name: 'Bilal Ahmed' },
];

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: clinics,
    caseTypes: [{ id: 'ct-1', name: 'Zirconia', base_price: 500 }],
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
    user: { id: 'u1', name: 'Tester', role: 'Super Admin' },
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

afterEach(cleanup);

const doctorField = () =>
  screen.getByLabelText(/doctor name/i) as HTMLInputElement;

describe('doctor name follows the clinic', () => {
  it('shows the first clinic doctor on open', () => {
    render(<CaseDetailModal onClose={vi.fn()} />);
    expect(doctorField().value).toBe('Ayesha Khan');
  });

  it('replaces it when another clinic is picked', () => {
    render(<CaseDetailModal onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /laboratory/i }));
    const option = screen
      .getAllByRole('option')
      .find((o) => /Beta Dental/i.test(o.textContent || ''));
    expect(option).toBeTruthy();
    fireEvent.click(option!);

    expect(doctorField().value).toBe('Bilal Ahmed');
  });
});
