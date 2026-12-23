import { describe, it, expect } from 'vitest';
import { prepareTransaction, prepareAdvanceDeposit } from '../../src/services/transactionDomain';
import type { Invoice } from '../../src/types';

/**
 * ML-14 / ML-15. The money commands are the last boundary before a receipt,
 * an advance or a journal is written, and their inputs come from callers the
 * service does not control (the cashier modal, a Jarvis tool call, a restored
 * backup). Two rules are pinned here:
 *
 *  - an allocation target must be a real, unique, live invoice OF THE SAME
 *    CLINIC, with a positive amount - never trusted because the UI capped it;
 *  - a money value must be a finite positive number, never coerced to zero.
 *
 * Coercion is the dangerous half: `Math.max(0, NaN - allocated)` is NaN, a
 * NaN receipt posts a journal that cannot balance, and a NaN month snapshot is
 * frozen as 0 in the statement of record.
 */

const invoice = (over: Partial<Invoice> = {}): Invoice =>
  ({
    id: 'inv-1',
    invoice_number: 'INV-0001',
    case_id: 'case-1',
    case_number: 'DS-0001',
    lab_id: 'lab-1',
    lab_name: 'Clinic One',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr A',
    patient_name: 'Patient',
    amount: 10000,
    discount: 0,
    final_amount: 10000,
    amount_paid: 0,
    payment_status: 'unpaid',
    due_date: '2099-12-31',
    created_at: '2026-10-05 09:00',
    payments: [],
    ...over,
  }) as Invoice;

const inputs = (invoices: Invoice[] = [invoice()]) => ({
  invoices,
  existingPaymentNumbers: [] as string[],
  existingAdvanceNumbers: [] as string[],
  existingReceiptNumbers: [] as string[],
  labName: 'Clinic One',
  actor: 'Cashier',
  paymentId: 'pay-1',
});

const command = (over: Record<string, unknown> = {}) => ({
  clinicId: 'lab-1',
  amount: 1000,
  method: 'cash' as const,
  date: '2026-12-18',
  allocations: [{ invoiceId: 'inv-1', amount: 1000 }],
  ...over,
});

describe('a money amount is rejected, never coerced', () => {
  it.each([NaN, -100, Infinity, -Infinity])('refuses a payment amount of %s', (amount) => {
    expect(() => prepareTransaction({ ...inputs(), command: command({ amount }) })).toThrow(
      /amount/i,
    );
  });

  it.each([NaN, -50, Infinity])('refuses an allocation amount of %s', (amount) => {
    expect(() =>
      prepareTransaction({
        ...inputs(),
        command: command({ allocations: [{ invoiceId: 'inv-1', amount }] }),
      }),
    ).toThrow(/allocation/i);
  });

  it.each([NaN, -1, Infinity])('refuses an advance deposit of %s', (amount) => {
    expect(() =>
      prepareAdvanceDeposit({
        command: { clinicId: 'lab-1', amount, method: 'cash' },
        existingAdvanceNumbers: [],
        existingReceiptNumbers: [],
        labName: 'Clinic One',
        actor: 'Cashier',
        advanceId: 'adv-1',
      }),
    ).toThrow(/amount/i);
  });
});

describe('allocation targets are validated, not trusted', () => {
  it('refuses an invoice that does not exist', () => {
    expect(() =>
      prepareTransaction({
        ...inputs(),
        command: command({ allocations: [{ invoiceId: 'inv-missing', amount: 1000 }] }),
      }),
    ).toThrow(/does not exist/i);
  });

  it('refuses an invoice owned by another clinic', () => {
    expect(() =>
      prepareTransaction({
        ...inputs([invoice(), invoice({ id: 'inv-2', lab_id: 'lab-2' })]),
        command: command({ allocations: [{ invoiceId: 'inv-2', amount: 1000 }] }),
      }),
    ).toThrow(/another clinic/i);
  });

  it('refuses a voided invoice', () => {
    expect(() =>
      prepareTransaction({
        ...inputs([invoice({ status_v2: 'voided' })]),
        command: command(),
      }),
    ).toThrow(/voided/i);
  });

  it('refuses the same invoice twice', () => {
    expect(() =>
      prepareTransaction({
        ...inputs(),
        command: command({
          amount: 200,
          allocations: [
            { invoiceId: 'inv-1', amount: 100 },
            { invoiceId: 'inv-1', amount: 100 },
          ],
        }),
      }),
    ).toThrow(/more than once/i);
  });

  it('still prepares one valid allocation per invoice', () => {
    const prepared = prepareTransaction({
      ...inputs([invoice(), invoice({ id: 'inv-2', invoice_number: 'INV-0002' })]),
      command: command({
        amount: 200,
        allocations: [
          { invoiceId: 'inv-1', amount: 100 },
          { invoiceId: 'inv-2', amount: 100 },
        ],
      }),
    });
    expect(prepared.invoiceSlices).toHaveLength(2);
    expect(prepared.unappliedAmount).toBe(0);
  });
});
