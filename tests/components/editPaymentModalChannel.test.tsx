// @vitest-environment jsdom
/**
 * ML-01 / BILL-01: the "Clinic Credit Wallet" is not a cash channel.
 *
 * Settling an invoice with held advance credit goes through
 * `applyAdvanceCreditV2`, which deducts the wallet FIFO and posts the 0/0 memo.
 * Offered as a receipt channel it marked the invoice paid without spending any
 * credit (and journaled cash that was never received), so the same credit could
 * be spent twice. `RecordTransactionModal` and the service refuse it; the edit
 * form must not offer it either, and an existing advance allocation is shown
 * read-only rather than as a choice.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import EditPaymentModal from '../../src/components/billing/EditPaymentModal';
import type { Invoice, PaymentRecord } from '../../src/types';

afterEach(cleanup);

const payment = (over: Partial<PaymentRecord> = {}): PaymentRecord => ({
  id: 'pay-1',
  payment_number: 'PAY-0001',
  receipt_number: 'REC-0001',
  invoice_id: 'inv-1',
  invoice_number: 'INV-0001',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  amount: 10000,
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
      amount: 10000,
      allocated_at: '2026-12-01',
      allocated_by: 'Cashier',
    },
  ],
  ...over,
});

const invoice = {
  id: 'inv-1',
  invoice_number: 'INV-0001',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  final_amount: 30000,
  amount_paid: 10000,
  credit_notes_total: 0,
  payments: [payment()],
} as unknown as Invoice;

const renderModal = (p: PaymentRecord = payment()) =>
  render(
    <EditPaymentModal
      isOpen
      payment={p}
      invoices={[invoice]}
      labId="lab-1"
      onSave={vi.fn(() => true)}
      onDelete={() => {}}
      onClose={() => {}}
    />,
  );

describe('Clinic Credit Wallet is not a receipt channel (ML-01 / BILL-01)', () => {
  it('does not offer the wallet channel when editing an ordinary receipt', () => {
    renderModal();
    fireEvent.click(screen.getByLabelText('Payment channel'));

    expect(screen.queryByRole('option', { name: /Clinic Credit Wallet/ })).toBeNull();
    // The real cash channels are still there.
    expect(screen.getByRole('option', { name: /Cash in Hand/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /Bank Transfer/ })).toBeTruthy();
  });

  it('shows an existing advance allocation read-only instead of as a choice', () => {
    renderModal(payment({ payment_method: 'advance', payment_type: 'advance_allocation' }));

    expect(screen.getByText(/Clinic Credit Wallet/)).toBeTruthy();
    // No selectable channel: the receipt is an advance allocation, not cash.
    expect(screen.queryByLabelText('Payment channel')).toBeNull();
  });
});
