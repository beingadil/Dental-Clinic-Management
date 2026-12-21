// @vitest-environment jsdom
/**
 * BILL-09: raising a voucher's amount in the editor was silently discarded.
 * The modal sent `amount: 12,000` with the seeded 10,000 allocation trail; the
 * command re-applied only the allocations, so the voucher stayed 10,000 and
 * the screen closed as if it had saved. The form must not accept a receipt
 * whose amount and allocation total disagree.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import EditPaymentModal from '../../src/components/billing/EditPaymentModal';
import type { Invoice, PaymentRecord } from '../../src/types';

afterEach(cleanup);

const payment: PaymentRecord = {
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
};

const invoice = {
  id: 'inv-1',
  invoice_number: 'INV-0001',
  lab_id: 'lab-1',
  lab_name: 'Cases Clinic',
  final_amount: 30000,
  amount_paid: 10000,
  credit_notes_total: 0,
  payments: [payment],
} as unknown as Invoice;

const renderModal = (onSave = vi.fn(() => true)) =>
  render(
    <EditPaymentModal
      isOpen
      payment={payment}
      invoices={[invoice]}
      labId="lab-1"
      onSave={onSave}
      onDelete={() => {}}
      onClose={() => {}}
    />,
  );

describe('voucher edit amount (BILL-09)', () => {
  it('refuses an amount larger than the allocation trail instead of discarding it', () => {
    const onSave = vi.fn(() => true);
    renderModal(onSave);

    fireEvent.change(screen.getByLabelText(/Amount \(PKR\)/), { target: { value: '12000' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));

    // The extra 2,000 has nowhere to post: the command would keep the voucher
    // at 10,000. Say so instead of reporting success.
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/allocation/i);
  });

  it('still saves when the amount matches the allocations', () => {
    const onSave = vi.fn(() => true);
    renderModal(onSave);

    fireEvent.change(screen.getByLabelText(/Amount \(PKR\)/), { target: { value: '10000' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));

    expect(onSave).toHaveBeenCalledWith(
      'pay-1',
      expect.objectContaining({ amount: 10000, allocations: [{ invoiceId: 'inv-1', amount: 10000 }] }),
    );
  });
});
