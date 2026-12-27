// @vitest-environment jsdom
/**
 * BILL-21: the reconciliation wizard reported the amount the operator TYPED,
 * not the amount the command applied. With 5,000 credit on a 2,000 invoice it
 * toasted "PKR 5,000 allocated" after applying 2,000, so the operator stopped
 * reconciling with 3,000 still unapplied.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';

const state = vi.hoisted(() => ({
  applyAdvance: vi.fn((_input: { invoiceId?: string; amount?: number }) => true),
  showToast: vi.fn(),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    invoices: [],
    advancePayments: [],
    accountAdjustments: [],
    user: {
      id: 'u-admin',
      name: 'Admin',
      username: 'admin',
      email: 'admin@lab.local',
      role: 'Super Admin',
    },
    showToast: state.showToast,
    applyAdvanceCreditV2: state.applyAdvance,
    applyCreditNoteToInvoiceV2: vi.fn(() => true),
    updateAdvancePaymentV2: vi.fn(() => true),
    updateAccountAdjustment: vi.fn(() => true),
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

vi.mock('../../src/services/creditReconciliation', () => ({
  collectUnlinkedCredits: () => [
    {
      id: 'adv-1',
      kind: 'advance',
      reference: 'ADV-0001',
      date: '2026-12-01',
      amount: 5000,
      unapplied: 5000,
    },
  ],
  openInvoicesFor: () => [
    { id: 'inv-1', invoiceNumber: 'INV-0001', date: '2026-12-01', balance: 2000 },
  ],
  creditReconciliationSummary: () => ({
    unapplied: 5000,
    openInvoices: 2000,
    difference: 3000,
    credits: 1,
    openCount: 1,
  }),
}));

import { CreditReconciliationWizard } from '../../src/components/billing/CreditReconciliationWizard';

afterEach(() => {
  cleanup();
  state.applyAdvance.mockClear();
  state.showToast.mockClear();
});

describe('credit reconciliation reports the applied amount (BILL-21)', () => {
  it('caps the request at the invoice balance and toasts what was applied', () => {
    render(<CreditReconciliationWizard labId="lab-1" clinicName="Cases Clinic" onClose={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: /Allocate/ }));
    const amount = screen.getByRole('spinbutton');
    fireEvent.change(amount, { target: { value: '5000' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply credit/ }));

    // The command caps at min(requested, invoice balance): it applied 2,000.
    expect(state.applyAdvance).toHaveBeenCalledTimes(1);
    expect(state.applyAdvance.mock.calls[0][0]).toMatchObject({ invoiceId: 'inv-1', amount: 2000 });
    // ...and that is what the operator is told, not the 5,000 they typed.
    expect(String(state.showToast.mock.calls[0][0])).toContain('PKR 2,000');
    expect(String(state.showToast.mock.calls[0][0])).not.toContain('PKR 5,000');
  });
});
