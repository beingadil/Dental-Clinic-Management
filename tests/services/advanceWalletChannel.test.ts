import { describe, it, expect } from 'vitest';
import { prepareTransaction } from '../../src/services/transactionDomain';
import type { Invoice } from '../../src/types';

/**
 * The "Clinic Credit Wallet" channel used to settle an invoice without
 * deducting the advance wallet (and journaled the receipt as cash). Applying
 * held credit is `applyAdvanceCreditV2`'s job: it deducts FIFO and posts the
 * 0/0 memo. The receipt path must refuse the channel outright.
 */

const invoice = {
  id: 'inv-1',
  invoice_number: 'INV-0001',
  case_id: 'case-1',
  case_number: 'DS-0001',
  lab_id: 'lab-1',
  lab_name: 'Clinic',
  final_amount: 10000,
} as unknown as Invoice;

const inputs = {
  invoices: [invoice],
  existingPaymentNumbers: [] as string[],
  existingAdvanceNumbers: [] as string[],
  existingReceiptNumbers: [] as string[],
  labName: 'Clinic',
  actor: 'Cashier',
  paymentId: 'pay-1',
};

describe('Clinic Credit Wallet is not a receipt channel', () => {
  it('refuses method "advance" with an explanation pointing at the credit flow', () => {
    expect(() =>
      prepareTransaction({
        ...inputs,
        command: {
          clinicId: 'lab-1',
          amount: 10000,
          method: 'advance',
          date: '2026-12-18',
          allocations: [{ invoiceId: 'inv-1', amount: 10000 }],
        },
      }),
    ).toThrow(/Clinic Credit Wallet|advance credit/i);
  });

  it('refuses a receipt with no clinic selected', () => {
    expect(() =>
      prepareTransaction({
        ...inputs,
        command: {
          clinicId: '',
          amount: 1000,
          method: 'cash',
          date: '2026-12-18',
          allocations: [],
        },
      }),
    ).toThrow(/clinic/i);
  });

  it('still prepares an ordinary cash receipt', () => {
    const prepared = prepareTransaction({
      ...inputs,
      command: {
        clinicId: 'lab-1',
        amount: 10000,
        method: 'cash',
        date: '2026-12-18',
        allocations: [{ invoiceId: 'inv-1', amount: 10000 }],
      },
    });
    expect(prepared.payment.payment_method).toBe('cash');
    expect(prepared.invoiceSlices).toHaveLength(1);
  });
});

/**
 * ML-04 / BILL-14 / J-04. The journal credits CUSTOMER_ADVANCES for whatever a
 * payment does not allocate, so a receipt with an unapplied remainder that is
 * not saved as an advance posts a liability with no document behind it: the
 * money cannot be spent, refunded or reconciled. The two decisions have to
 * travel together.
 */
describe('an unapplied remainder is never silently stranded', () => {
  const command = {
    clinicId: 'lab-1',
    amount: 5000,
    method: 'cash' as const,
    date: '2026-12-18',
    allocations: [{ invoiceId: 'inv-1', amount: 3000 }],
  };

  it('refuses a 5,000 receipt with 3,000 allocated when the remainder is not kept', () => {
    expect(() => prepareTransaction({ ...inputs, command })).toThrow(/not applied|advance/i);
  });

  it('treats an explicit false exactly like an unspecified flag', () => {
    expect(() =>
      prepareTransaction({ ...inputs, command: { ...command, saveRemainingAsAdvance: false } }),
    ).toThrow(/not applied|advance/i);
  });

  it('builds the 2,000 remainder advance when the caller keeps it in the wallet', () => {
    const prepared = prepareTransaction({
      ...inputs,
      command: { ...command, saveRemainingAsAdvance: true },
    });
    expect(prepared.unappliedAmount).toBe(2000);
    expect(prepared.payment.unapplied_amount).toBe(2000);
    expect(prepared.remainderAdvance?.amount).toBe(2000);
    expect(prepared.remainderAdvance?.remaining_amount).toBe(2000);
    expect(prepared.remainderAdvance?.status).toBe('available');
  });

  it('does not require the flag when everything is allocated', () => {
    const prepared = prepareTransaction({
      ...inputs,
      command: { ...command, amount: 3000 },
    });
    expect(prepared.unappliedAmount).toBe(0);
    expect(prepared.remainderAdvance).toBeNull();
  });
});
