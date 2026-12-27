// @vitest-environment jsdom
/**
 * BILL-17: Billing → Clinic Statement exposed the full running-balance ledger
 * (and its CSV) with only `billing:view`. The ledger has its own permission,
 * `ledger:view`, and the modal must not read or print it without it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { UserProfile } from '../../src/types';

const state = vi.hoisted(() => ({
  user: null as UserProfile | null,
  getLedgerEntries: vi.fn(() => [] as unknown[]),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    labs: [{ id: 'lab-1', name: 'Cases Clinic' }],
    getLedgerEntries: state.getLedgerEntries,
    getLabFinancialSummary: () => null,
    brandingSettings: { appName: 'Dental Solutions' },
    cases: [],
    invoices: [],
    advancePayments: [],
    user: state.user,
  }),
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

import { ClinicStatementModal } from '../../src/components/billing/ClinicStatementModal';

afterEach(() => {
  cleanup();
  state.getLedgerEntries.mockClear();
});

const entryManager: UserProfile = {
  id: 'u-entry',
  name: 'Entry Manager',
  username: 'entry',
  email: 'entry@lab.local',
  role: 'Clinic Entry Manager',
};

describe('Clinic Statement permission (BILL-17)', () => {
  it('does not read or print the ledger without ledger:view', () => {
    state.user = entryManager;
    const { container } = render(
      <ClinicStatementModal isOpen onClose={() => {}} clinicId="lab-1" />,
    );

    expect(state.getLedgerEntries).not.toHaveBeenCalled();
    expect(container.textContent).toBe('');
  });
});
