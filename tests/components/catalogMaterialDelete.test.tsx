// @vitest-environment jsdom
/**
 * 08-013 (S2): deleting a catalog material silently destroyed clinic-specific
 * price overrides.
 *
 * Overrides hang off `case_type_id` (real FK, ON DELETE CASCADE) and `syncCore`
 * skips any override whose case type is no longer in state. Removing the
 * material therefore erased negotiated clinic prices with no warning, no audit
 * row, and the old price still on screen until reload.
 *
 * The contract pinned here: the confirmation NAMES the overrides (clinic +
 * price), a caller who may not delete them is refused, and when they are
 * deleted it is deliberate - one audited delete per override, after the
 * material delete has actually succeeded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// jsdom does not implement scrollIntoView; GlassSelect calls it when a menu opens.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const h = vi.hoisted(() => ({
  categoryRepo: {
    all: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteWithReassign: vi.fn(),
    deleteWithCascade: vi.fn(),
  },
  clinicalSpecsRepo: {
    shadeGuides: { all: vi.fn(), insert: vi.fn(), delete: vi.fn() },
  },
  settingsRepo: { get: vi.fn(), set: vi.fn() },
  deleteCaseType: vi.fn(),
  deletePricingOverride: vi.fn(),
  pricingOverrides: [] as any[],
  user: { current: null as any },
}));

vi.mock('../../src/db/repos', () => ({
  categoryRepo: h.categoryRepo,
  clinicalSpecsRepo: h.clinicalSpecsRepo,
  settingsRepo: h.settingsRepo,
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    user: h.user.current,
    caseTypes: [
      {
        id: 'ct-1',
        name: 'Zirconia Crown',
        category: 'crown_bridge',
        base_price: 5000,
        lead_time_days: 3,
        warranty_months: 60,
      },
    ],
    addCaseType: vi.fn(),
    updateCaseType: vi.fn(),
    deleteCaseType: h.deleteCaseType,
    deletePricingOverride: h.deletePricingOverride,
    pricingOverrides: h.pricingOverrides,
    labs: [
      { id: 'lab-a', name: 'Smile Clinic' },
      { id: 'lab-b', name: 'Bright Dental' },
    ],
    brandingSettings: { appName: 'Dental Solutions' },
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

import { CatalogView } from '../../src/components/catalog/CatalogView';

const SUPER_ADMIN = { id: 'u-admin', name: 'Admin', role: 'Super Admin', isSuperAdmin: true };
const CATALOG_ONLY = {
  id: 'u-cat',
  name: 'Catalog Editor',
  role: 'Custom',
  permissions: ['catalog:view', 'catalog:edit'],
};

const OVERRIDES = [
  {
    id: 'po-1', lab_id: 'lab-a', case_type_id: 'ct-1', case_type_name: 'Zirconia Crown',
    standard_price: 5000, custom_price: 4500, effective_date: '2026-01-01',
  },
  {
    id: 'po-2', lab_id: 'lab-b', case_type_id: 'ct-1', case_type_name: 'Zirconia Crown',
    standard_price: 5000, custom_price: 4000, effective_date: '2026-02-01',
  },
  {
    id: 'po-other', lab_id: 'lab-a', case_type_id: 'ct-other', case_type_name: 'Other',
    standard_price: 1000, custom_price: 900,
  },
];

const removeButton = () => screen.getByRole('button', { name: 'Remove Zirconia Crown' });

beforeEach(() => {
  vi.resetAllMocks();
  h.user.current = SUPER_ADMIN;
  h.pricingOverrides = OVERRIDES;
  h.categoryRepo.all.mockReturnValue([
    { id: 'crown_bridge', name: 'Crown & Bridge', sort_order: 10 },
  ]);
  // Default: the cascade succeeds. Tests that care about the result override it.
  h.categoryRepo.deleteWithCascade.mockReturnValue({
    ok: true,
    blockingProducts: [],
    removedCategories: 1,
    removedProducts: 1,
  });
  h.clinicalSpecsRepo.shadeGuides.all.mockReturnValue([]);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Deleting a material with clinic price overrides', () => {
  it('names every override in the confirmation and deletes them deliberately', () => {
    render(<CatalogView />);
    fireEvent.click(removeButton());

    const message = (window.confirm as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(message).toContain('Zirconia Crown');
    expect(message).toContain('2');
    expect(message).toContain('Smile Clinic');
    expect(message).toContain('Bright Dental');
    expect(message).toContain('PKR 4,500');
    expect(message).toContain('PKR 4,000');
    // The override of another material is not part of this delete.
    expect(message).not.toContain('PKR 900');

    expect(h.deletePricingOverride.mock.calls.map((c) => c[0]).sort()).toEqual(['po-1', 'po-2']);
    expect(h.deleteCaseType).toHaveBeenCalledWith('ct-1');
  });

  it('does nothing when the operator declines', () => {
    (window.confirm as ReturnType<typeof vi.fn>).mockReturnValue(false);
    render(<CatalogView />);
    fireEvent.click(removeButton());
    expect(h.deletePricingOverride).not.toHaveBeenCalled();
    expect(h.deleteCaseType).not.toHaveBeenCalled();
  });

  it('refuses when the caller may edit the catalog but not the pricing', () => {
    h.user.current = CATALOG_ONLY;
    render(<CatalogView />);
    fireEvent.click(removeButton());

    expect(window.confirm).not.toHaveBeenCalled();
    const warning = (window.alert as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(warning).toContain('Smile Clinic');
    expect(warning).toContain('Bright Dental');
    expect(h.deletePricingOverride).not.toHaveBeenCalled();
    expect(h.deleteCaseType).not.toHaveBeenCalled();
  });

  it('keeps the overrides when the material delete is refused', () => {
    h.deleteCaseType.mockImplementation(() => {
      throw new Error('Cannot delete this product: 1 case(s) still use it.');
    });
    render(<CatalogView />);
    fireEvent.click(removeButton());

    expect(h.deletePricingOverride).not.toHaveBeenCalled();
    expect((window.alert as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain('1 case(s)');
  });

  it('keeps the plain confirmation when there are no overrides', () => {
    h.pricingOverrides = [];
    render(<CatalogView />);
    fireEvent.click(removeButton());

    expect(window.confirm).toHaveBeenCalledWith('Remove Zirconia Crown from price catalog?');
    expect(h.deletePricingOverride).not.toHaveBeenCalled();
    expect(h.deleteCaseType).toHaveBeenCalledWith('ct-1');
  });
});

describe('Deleting a whole category with price-overridden materials', () => {
  const openCascadePanel = () => {
    h.categoryRepo.delete.mockReturnValue({
      ok: false,
      reason: 'in_use',
      blockingProducts: [{ id: 'ct-1', name: 'Zirconia Crown' }],
    });
    render(<CatalogView />);
    fireEvent.click(screen.getByRole('button', { name: 'Categories' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Crown & Bridge' }));
    fireEvent.change(screen.getByLabelText('Type the category name to confirm deletion'), {
      target: { value: 'Crown & Bridge' },
    });
  };

  it('names the overrides and deletes them deliberately with the cascade', () => {
    openCascadePanel();
    expect(screen.getByText(/Also deletes 2 clinic price overrides/).textContent).toContain('Smile Clinic');

    fireEvent.click(screen.getByRole('button', { name: /delete everything/i }));

    expect(h.deletePricingOverride.mock.calls.map((c) => c[0]).sort()).toEqual(['po-1', 'po-2']);
    expect(h.deleteCaseType).toHaveBeenCalledWith('ct-1');
    expect(h.categoryRepo.deleteWithCascade).toHaveBeenCalledWith('crown_bridge');
  });

  it('asks the repository before removing any product from React state', () => {
    openCascadePanel();
    const order: string[] = [];
    h.categoryRepo.deleteWithCascade.mockImplementation(() => {
      order.push('repo');
      return { ok: true, blockingProducts: [], removedCategories: 1, removedProducts: 1 };
    });
    h.deleteCaseType.mockImplementation(() => {
      order.push('state');
    });

    fireEvent.click(screen.getByRole('button', { name: /delete everything/i }));

    // The repository is the authority on what was destroyed. Removing the
    // products from state first meant a refused cascade still emptied the UI.
    expect(order).toEqual(['repo', 'state']);
  });

  it('keeps the products and overrides when the repository refuses the cascade', () => {
    openCascadePanel();
    h.categoryRepo.deleteWithCascade.mockReturnValue({
      ok: false,
      reason: 'last_category',
      blockingProducts: [{ id: 'ct-1', name: 'Zirconia Crown' }],
      removedProducts: 0,
    });

    fireEvent.click(screen.getByRole('button', { name: /delete everything/i }));

    // Nothing was destroyed by the repo, so nothing may disappear from state
    // and no override may be deleted.
    expect(h.deleteCaseType).not.toHaveBeenCalled();
    expect(h.deletePricingOverride).not.toHaveBeenCalled();
    // The refusal is surfaced, not discarded.
    expect(screen.getByText(/last remaining category/i)).toBeTruthy();
  });

  it('blocks the cascade when the caller cannot delete the overrides', () => {
    h.user.current = CATALOG_ONLY;
    openCascadePanel();

    const cascade = screen.getByRole('button', { name: /delete everything/i }) as HTMLButtonElement;
    expect(cascade.disabled).toBe(true);
    expect(cascade.getAttribute('title')).toMatch(/pricing/i);
    fireEvent.click(cascade);

    expect(h.deleteCaseType).not.toHaveBeenCalled();
    expect(h.deletePricingOverride).not.toHaveBeenCalled();
    expect(h.categoryRepo.deleteWithCascade).not.toHaveBeenCalled();
  });
});
