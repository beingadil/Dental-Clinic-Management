// @vitest-environment jsdom
/**
 * Auto-pricing in the case wizard: the override's percentage is a discount on
 * the CASE TOTAL, and the unit multiplier follows the product's billing basis.
 *
 * Two audited defects are pinned here (BILL-12 = CASE-07, ADV-09):
 *
 *  - The product-selection effect computed the discount from ONE unit
 *    (`unitPrice × pct`), and the charting effect re-priced the case without
 *    ever touching the discount. A 1,000 override at 10% on 16 charted units
 *    therefore billed 15,900 instead of 14,400, and the gap grew with units.
 *  - The multiplier was always the tooth count, ignoring `unit_basis`. A
 *    3-unit bridge (42,000 per span) charted on 16 teeth priced at 672,000
 *    instead of 6 spans = 252,000, and a complete denture (25,000 per arch)
 *    priced at 16 arches instead of 1.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

const addCase = vi.fn(() => ({ id: 'case-new' }));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [{ id: 'lab-1', name: 'Smile Dental Clinic' }],
    caseTypes: [
      { id: 'ct-tooth', name: 'Zirconia Crown', base_price: 500 },
      {
        id: 'ct-arch',
        name: 'Acrylic Denture (Complete)',
        base_price: 25000,
        unit_basis: 'per arch (complete set = 2× base price)',
      },
      {
        id: 'ct-span',
        name: 'Zirconia Bridge (3-Unit)',
        base_price: 42000,
        unit_basis: 'per 3-unit span',
      },
    ],
    pricingOverrides: [
      {
        id: 'po-1',
        lab_id: 'lab-1',
        case_type_id: 'ct-tooth',
        case_type_name: 'Zirconia Crown',
        standard_price: 500,
        custom_price: 1000,
        discount_percentage: 10,
        effective_date: null,
      },
    ],
    addCase,
    updateCase: vi.fn(),
    deleteCase: vi.fn(),
    saveAsTemplate: vi.fn(),
    getDoctorPreferredLab: vi.fn(() => null),
    setDoctorPreferredLab: vi.fn(),
    caseAttachments: {},
    addCaseAttachment: vi.fn(),
    deleteCaseAttachment: vi.fn(),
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

afterEach(() => {
  cleanup();
  addCase.mockClear();
});

const priceInput = () => document.getElementById('case-price') as HTMLInputElement;
const discountInput = () => document.getElementById('case-discount') as HTMLInputElement;

/** Render a new case, choose `typeName`, and land on the charting step. */
function openChartStep(typeName: RegExp) {
  render(<CaseDetailModal initialShade="A2" onClose={vi.fn()} />);
  fireEvent.change(document.getElementById('case-doctor-name')!, {
    target: { value: 'Fareed Ali' },
  });
  fireEvent.click(screen.getByRole('button', { name: /case procedure/i }));
  const option = screen.getAllByRole('option').find((o) => typeName.test(o.textContent || ''));
  expect(option).toBeTruthy();
  fireEvent.click(option!);
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
}

/** Chart a whole arch (or all units) with the odontogram's group buttons. */
function chart(name: RegExp) {
  fireEvent.click(screen.getByRole('button', { name }));
}

const toSchedule = () => fireEvent.click(screen.getByRole('button', { name: /continue/i }));
const goBack = () => fireEvent.click(screen.getByRole('button', { name: /back/i }));

describe('CaseDetailModal — pricing override discount (BILL-12 = CASE-07)', () => {
  it('discounts the whole multi-unit total, and follows the units when they change', () => {
    openChartStep(/zirconia crown/i);

    chart(/upper arch/i); // 16 units × 1,000 override
    toSchedule();
    expect(priceInput().value).toBe('16000');
    // 10% of the case total, not 10% of one unit.
    expect(discountInput().value).toBe('1600');

    // Chart more units: the discount must be recomputed from the new total.
    goBack();
    chart(/all 32 units/i); // 32 units × 1,000
    toSchedule();
    expect(priceInput().value).toBe('32000');
    expect(discountInput().value).toBe('3200');
  });
});

describe('CaseDetailModal — price multiplier follows unit_basis (ADV-09)', () => {
  it('bills a bridge per span, not per tooth', () => {
    openChartStep(/zirconia bridge/i);

    chart(/upper arch/i); // 16 teeth = ceil(16 / 3) = 6 spans
    toSchedule();
    expect(priceInput().value).toBe(String(6 * 42000));
  });

  it('bills a denture per arch, not per tooth', () => {
    openChartStep(/acrylic denture/i);

    chart(/upper arch/i); // one arch
    toSchedule();
    expect(priceInput().value).toBe('25000');

    goBack();
    chart(/all 32 units/i); // both arches = complete set = 2× base
    toSchedule();
    expect(priceInput().value).toBe('50000');
  });
});
