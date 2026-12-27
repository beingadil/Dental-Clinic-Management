// @vitest-environment jsdom
/**
 * 08-001 (S1): catalog writes bypass `catalog:edit`.
 *
 * `catalog:view` opens the Catalog module in the sidebar, but it is not
 * permission to mutate it. The Audit Checker role holds exactly the view right
 * (permissions.ts ROLE_BASELINE), so every write control here must be inert and
 * every handler must refuse before touching a repo.
 *
 * The cascade is the sharp edge: the old path deleted the products in SQLite
 * first and only then ran the permission-checked `deleteCaseType`, so a denied
 * caller left the database and React state half-agreed. These tests pin that a
 * denied caller can never reach `categoryRepo.deleteWithCascade`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// jsdom does not implement scrollIntoView; GlassSelect calls it when a menu opens.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

type TestUser = { id: string; name: string; role: string; isSuperAdmin?: boolean };

/* vi.mock factories are hoisted above imports, so everything they close over
   must itself be hoisted (vi.hoisted) rather than declared below. */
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
  addCaseType: vi.fn(),
  updateCaseType: vi.fn(),
  deleteCaseType: vi.fn(),
  user: { current: null as TestUser | null },
}));
const { categoryRepo, clinicalSpecsRepo, settingsRepo, updateCaseType, deleteCaseType } = h;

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
    addCaseType: h.addCaseType,
    updateCaseType: h.updateCaseType,
    deleteCaseType: h.deleteCaseType,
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

const AUDIT_CHECKER: TestUser = { id: 'u-audit', name: 'Checker', role: 'Audit Checker' };
const SUPER_ADMIN: TestUser = { id: 'u-admin', name: 'Admin', role: 'Super Admin', isSuperAdmin: true };

const CATEGORIES = [
  { id: 'crown_bridge', name: 'Crown & Bridge', sort_order: 10 },
  { id: 'implant', name: 'Implant Prosthetics', sort_order: 20 },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.user.current = AUDIT_CHECKER;
  categoryRepo.all.mockReturnValue(CATEGORIES);
  categoryRepo.delete.mockReturnValue({
    ok: false,
    reason: 'in_use',
    blockingProducts: [{ id: 'ct-1', name: 'Zirconia Crown' }],
  });
  clinicalSpecsRepo.shadeGuides.all.mockReturnValue([
    { id: 'vita-test', name: 'VITA Classical', system: 'vita_classical', shades: ['A1', 'A2'] },
  ]);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Catalog writes require catalog:edit', () => {
  it('disables every write control for a read-only role and calls no repo', () => {
    render(<CatalogView />);

    // ── Materials ────────────────────────────────────────────────────────
    const addMaterial = screen.getByRole('button', { name: /add new material/i }) as HTMLButtonElement;
    expect(addMaterial.disabled).toBe(true);
    expect(addMaterial.getAttribute('title')).toBe('Insufficient permission');
    fireEvent.click(addMaterial);

    const editMaterial = screen.getByRole('button', { name: 'Edit Zirconia Crown' }) as HTMLButtonElement;
    const removeMaterial = screen.getByRole('button', { name: 'Remove Zirconia Crown' }) as HTMLButtonElement;
    expect(editMaterial.disabled).toBe(true);
    expect(removeMaterial.disabled).toBe(true);
    fireEvent.click(editMaterial);
    fireEvent.click(removeMaterial);
    expect(updateCaseType).not.toHaveBeenCalled();
    expect(deleteCaseType).not.toHaveBeenCalled();

    // ── Categories ───────────────────────────────────────────────────────
    fireEvent.click(screen.getByRole('button', { name: 'Categories' }));

    const addCategory = screen.getByRole('button', { name: /add category/i }) as HTMLButtonElement;
    expect(addCategory.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('New category name'), { target: { value: 'Sleep Apnea' } });
    fireEvent.click(addCategory);
    expect(categoryRepo.create).not.toHaveBeenCalled();

    const rename = screen.getByRole('button', { name: 'Rename Crown & Bridge' }) as HTMLButtonElement;
    expect(rename.disabled).toBe(true);
    fireEvent.click(rename);
    // The rename editor must not even open.
    expect(screen.queryByRole('textbox', { name: 'Rename Crown & Bridge' })).toBeNull();
    expect(categoryRepo.update).not.toHaveBeenCalled();

    const removeCategory = screen.getByRole('button', { name: 'Delete Crown & Bridge' }) as HTMLButtonElement;
    expect(removeCategory.disabled).toBe(true);
    fireEvent.click(removeCategory);
    expect(categoryRepo.delete).not.toHaveBeenCalled();
    // With the safe delete unreachable the cascade panel cannot exist either.
    expect(screen.queryByRole('button', { name: /delete everything/i })).toBeNull();
    expect(categoryRepo.deleteWithCascade).not.toHaveBeenCalled();

    // ── SLA ──────────────────────────────────────────────────────────────
    fireEvent.click(screen.getByRole('button', { name: 'SLA & Priority' }));
    const saveButtons = screen.getAllByRole('button', { name: 'Save SLA' }) as HTMLButtonElement[];
    expect(saveButtons.length).toBeGreaterThan(0);
    for (const save of saveButtons) expect(save.disabled).toBe(true);
    fireEvent.click(saveButtons[0]);
    expect(settingsRepo.set).not.toHaveBeenCalled();

    // ── Shades ───────────────────────────────────────────────────────────
    fireEvent.click(screen.getByRole('button', { name: 'Shades' }));

    const addGuide = screen.getByRole('button', { name: /add new guide/i }) as HTMLButtonElement;
    expect(addGuide.disabled).toBe(true);
    fireEvent.click(addGuide);
    expect(screen.queryByLabelText('Guide name')).toBeNull();

    const deleteGuide = screen.getByRole('button', { name: 'Delete VITA Classical' }) as HTMLButtonElement;
    expect(deleteGuide.disabled).toBe(true);
    fireEvent.click(deleteGuide);
    fireEvent.click(deleteGuide); // second click would confirm the armed delete
    expect(clinicalSpecsRepo.shadeGuides.delete).not.toHaveBeenCalled();

    const removeShade = screen.getByRole('button', { name: 'Remove A1 from VITA Classical' }) as HTMLButtonElement;
    expect(removeShade.disabled).toBe(true);
    fireEvent.click(removeShade);
    fireEvent.click(removeShade); // second click would confirm the armed removal
    expect(clinicalSpecsRepo.shadeGuides.insert).not.toHaveBeenCalled();
  });

  it('never runs the destructive cascade for a caller denied mid-flow', () => {
    h.user.current = SUPER_ADMIN;
    const view = render(<CatalogView />);

    fireEvent.click(screen.getByRole('button', { name: 'Categories' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Crown & Bridge' }));

    // The safe delete refused and named the products holding the category,
    // which opens the two-remedy panel (reassign or cascade).
    expect(categoryRepo.delete).toHaveBeenCalledWith('crown_bridge');
    fireEvent.change(screen.getByLabelText('Type the category name to confirm deletion'), {
      target: { value: 'Crown & Bridge' },
    });

    // The role is downgraded while the destructive confirmation is open.
    h.user.current = AUDIT_CHECKER;
    view.rerender(<CatalogView />);

    const cascade = screen.getByRole('button', { name: /delete everything/i }) as HTMLButtonElement;
    expect(cascade.disabled).toBe(true);
    fireEvent.click(cascade);

    expect(categoryRepo.deleteWithCascade).not.toHaveBeenCalled();
    expect(deleteCaseType).not.toHaveBeenCalled();
  });
});
