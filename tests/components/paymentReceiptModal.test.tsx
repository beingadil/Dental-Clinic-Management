// @vitest-environment jsdom
/**
 * BILL-19: the printed receipt said "Plus PKR PKR 2,000 held on the clinic
 * credit wallet" because formatPKR already carries the PKR prefix.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    brandingSettings: { appName: 'Dental Solutions', lab_name: 'Dental Solutions' },
    invoices: [],
    advancePayments: [],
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

import { PaymentReceiptModal } from '../../src/components/billing/PaymentReceiptModal';
import type { PaymentRecord } from '../../src/types';

afterEach(cleanup);

const payment = (over: Partial<PaymentRecord> = {}): PaymentRecord => ({
  id: 'pay-1',
  payment_number: 'PAY-0001',
  receipt_number: 'REC-0001',
  invoice_id: 'inv-1',
  invoice_number: 'INV-0001',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  amount: 8000,
  payment_method: 'cash',
  payment_date: '2026-12-01',
  recorded_by: 'Cashier',
  allocations: [
    {
      id: 'a1',
      source_type: 'payment',
      source_id: 'pay-1',
      source_ref: 'PAY-0001',
      invoice_id: 'inv-1',
      invoice_number: 'INV-0001',
      amount: 8000,
      allocated_at: '2026-12-01',
      allocated_by: 'Cashier',
    },
  ],
  unapplied_amount: 2000,
  ...over,
});

describe('payment receipt (BILL-19)', () => {
  it('prints the held credit once, not "PKR PKR"', () => {
    const { container } = render(<PaymentReceiptModal payment={payment()} onClose={() => {}} />);

    expect(container.textContent).toContain('Plus PKR 2,000 held on the clinic credit wallet.');
    expect(container.textContent).not.toContain('PKR PKR');
  });
});
