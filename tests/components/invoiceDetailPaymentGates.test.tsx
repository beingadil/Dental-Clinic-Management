// @vitest-environment jsdom
/**
 * BILL-18: the voucher and payment controls rendered for every role. A
 * read-only Audit Checker saw enabled Edit / Delete / Collect Payment buttons;
 * confirming a delete did nothing (the command denied) and the dialog closed
 * with no message. The controls are now disabled with the denial tooltip.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    cases: [],
    accountAdjustments: [],
    journalEntries: [],
    advancePayments: [],
    applyAdvanceCreditV2: vi.fn(),
    user: {
      id: 'u-audit',
      name: 'Auditor',
      username: 'auditor',
      email: 'auditor@lab.local',
      role: 'Audit Checker',
    },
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

import { InvoiceDetailDrawer } from '../../src/components/billing/InvoiceDetailDrawer';
import type { Invoice, PaymentRecord } from '../../src/types';

afterEach(cleanup);

const payment: PaymentRecord = {
  id: 'pay-1',
  payment_number: 'PAY-0001',
  receipt_number: 'REC-0001',
  invoice_id: 'inv-1',
  invoice_number: 'INV-0001',
  amount: 4000,
  payment_method: 'cash',
  payment_date: '2026-12-01',
  recorded_by: 'Cashier',
};

const invoice = (): Invoice =>
  ({
    id: 'inv-1',
    invoice_number: 'INV-0001',
    case_id: 'case-1',
    case_number: 'DS-1001',
    lab_id: 'lab-1',
    lab_name: 'Cases Clinic',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr. Tariq',
    patient_name: 'Patient One',
    amount: 10000,
    discount: 0,
    final_amount: 10000,
    amount_paid: 4000,
    payment_status: 'partial',
    issue_date: '2026-12-01',
    due_date: '2026-12-20',
    created_at: '2026-12-01',
    payments: [payment],
  }) as Invoice;

const renderDrawer = (over: Partial<React.ComponentProps<typeof InvoiceDetailDrawer>> = {}) =>
  render(
    <InvoiceDetailDrawer
      isOpen
      onClose={() => {}}
      invoice={invoice()}
      onOpenPaymentModal={() => {}}
      onOpenJournalModal={() => {}}
      onPrintInvoice={() => {}}
      onViewReceipt={() => {}}
      onDeletePayment={() => {}}
      onEditPayment={() => {}}
      {...over}
    />,
  );

describe('payment controls are permission-gated (BILL-18)', () => {
  it('disables Collect Payment without payment:record', () => {
    const { getAllByRole } = renderDrawer({ canRecordPayment: false });
    const buttons = getAllByRole('button', { name: /Collect Payment/ });
    expect(buttons.length).toBeGreaterThan(0);
    buttons.forEach((b) => expect(b.hasAttribute('disabled')).toBe(true));
  });

  it('disables payment edit and delete without payment:edit', () => {
    const { getAllByLabelText } = renderDrawer({ canEditPayments: false });
    const edit = getAllByLabelText(/^Edit payment/);
    const del = getAllByLabelText(/^Delete payment/);
    expect(edit.length).toBeGreaterThan(0);
    expect(del.length).toBeGreaterThan(0);
    [...edit, ...del].forEach((b) => expect(b.hasAttribute('disabled')).toBe(true));
  });

  it('leaves the controls enabled when the user holds the permissions', () => {
    const { getAllByRole, getAllByLabelText } = renderDrawer({
      canRecordPayment: true,
      canEditPayments: true,
    });
    getAllByRole('button', { name: /Collect Payment/ }).forEach((b) =>
      expect(b.hasAttribute('disabled')).toBe(false),
    );
    getAllByLabelText(/^Delete payment/).forEach((b) =>
      expect(b.hasAttribute('disabled')).toBe(false),
    );
  });
});
