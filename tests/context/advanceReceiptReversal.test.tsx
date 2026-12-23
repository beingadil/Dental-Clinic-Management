// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useState } from 'react';
import type {
  AccountAdjustment,
  AdvancePayment,
  Invoice,
  JournalEntry,
  PaymentAllocation,
  PaymentRecord,
  ReconciliationItem,
} from '../../src/types';
import { useTransactionCommands } from '../../src/context/hooks/useTransactionCommands';

/**
 * Deleting a receipt must reverse its WHOLE footprint: the invoice slice, the
 * advance wallet it consumed (via the allocation records), the remainder
 * advance it created, and its journal.
 */

const CLINIC = { id: 'lab-1', name: 'Cases Clinic' };

const allocation = (over: Partial<PaymentAllocation> = {}): PaymentAllocation => ({
  id: 'alloc-1',
  source_type: 'advance',
  source_id: 'pay-adv-1',
  source_ref: 'PAY-ADV-1',
  invoice_id: 'inv-1',
  invoice_number: 'INV-0042',
  amount: 5000,
  allocated_at: '2026-10-05 09:00',
  allocated_by: 'Manager',
  ...over,
});

const advance = (over: Partial<AdvancePayment> = {}): AdvancePayment => ({
  id: 'adv-1',
  payment_number: 'ADV-2026-0001',
  receipt_number: 'REC-2026-0001',
  lab_id: CLINIC.id,
  lab_name: CLINIC.name,
  amount: 5000,
  allocated_amount: 5000,
  remaining_amount: 0,
  payment_method: 'cash',
  payment_date: '2026-10-01',
  recorded_by: 'Manager',
  created_at: '2026-10-01 09:00',
  status: 'fully_allocated',
  allocations: [allocation()],
  ...over,
});

const advanceSlice = (over: Partial<PaymentRecord> = {}): PaymentRecord => ({
  id: 'pay-adv-1',
  payment_number: 'PAY-ADV-1',
  invoice_id: 'inv-1',
  invoice_number: 'INV-0042',
  lab_id: CLINIC.id,
  lab_name: CLINIC.name,
  amount: 5000,
  payment_method: 'advance',
  payment_date: '2026-10-05',
  recorded_by: 'Manager',
  payment_type: 'advance_allocation',
  reference_number: 'ADV-2026-0001',
  journal_id: 'jrn-adv',
  ...over,
});

const invoice = (payment: PaymentRecord | null): Invoice => ({
  id: 'inv-1',
  invoice_number: 'INV-0042',
  case_id: 'case-1',
  case_number: 'DS-2001',
  lab_id: CLINIC.id,
  lab_name: CLINIC.name,
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr Tariq',
  patient_name: 'Ali Raza',
  amount: 30000,
  discount: 0,
  final_amount: 30000,
  amount_paid: payment ? payment.amount : 0,
  payment_status: payment ? 'partial' : 'unpaid',
  due_date: '2099-12-31',
  created_at: '2026-10-05 09:00',
  payments: payment ? [payment] : [],
});

const applicationJournal = (): JournalEntry => ({
  id: 'jrn-adv',
  journal_number: 'JRN-ADV-1',
  date: '2026-10-05',
  event_type: 'advance_applied',
  reference_type: 'invoice',
  reference_id: 'inv-1',
  // The application journal is numbered by the INVOICE, not the receipt.
  reference_number: 'INV-0042',
  lab_id: CLINIC.id,
  lab_name: CLINIC.name,
  description: 'Advance credit applied to INV-0042',
  lines: [
    { id: 'jl-1', account_code: '2100', account_name: 'Customer Advances', account_type: 'liability', debit: 5000, credit: 0 },
    { id: 'jl-2', account_code: '1100', account_name: 'Accounts Receivable', account_type: 'asset', debit: 0, credit: 5000 },
  ],
  created_at: '2026-10-05 09:00',
  created_by: 'Manager',
});

const harness = (initial: { advances: AdvancePayment[]; journals: JournalEntry[]; payment: PaymentRecord | null }) =>
  renderHook(() => {
    const [invoices, setInvoices] = useState<Invoice[]>([invoice(initial.payment)]);
    const [advancePayments, setAdvancePayments] = useState<AdvancePayment[]>(initial.advances);
    const [accountAdjustments, setAccountAdjustments] = useState<AccountAdjustment[]>([]);
    const [journalEntries, setJournalEntries] = useState<JournalEntry[]>(initial.journals);
    const [auditEvents, setAuditEvents] = useState<{ action: string }[]>([]);
    const [reconciliationItems, setReconciliationItems] = useState<ReconciliationItem[]>([]);

    const api = useTransactionCommands({
      labs: [CLINIC],
      invoices,
      setInvoices,
      advancePayments,
      setAdvancePayments,
      accountAdjustments,
      setAccountAdjustments,
      journalEntries,
      setJournalEntries,
      auditEvents,
      setAuditEvents,
      reconciliationItems,
      setReconciliationItems,
      allPayments: invoices.flatMap((i) => i.payments || []),
      actorName: 'Manager',
      pushNotifications: () => {},
      genId: (prefix: string) => `${prefix}-1`,
      saveVoucherToSystem: () => ({}),
    } as never);

    return { api, invoices, advancePayments, journalEntries };
  });

afterEach(cleanup);

describe('a receipt must belong to a real clinic', () => {
  it('refuses an unknown clinic and writes nothing', () => {
    const { result } = harness({ advances: [], journals: [], payment: null });

    expect(() =>
      result.current.api.recordTransactionV2({
        clinicId: 'lab-missing',
        amount: 3250000,
        method: 'cash',
        date: '2026-12-18',
        allocations: [{ invoiceId: 'inv-1', amount: 3250000 }],
      }),
    ).toThrow(/clinic/i);

    expect(result.current.invoices[0].amount_paid).toBe(0);
    expect(result.current.invoices[0].payments || []).toHaveLength(0);
  });
});

describe('deleting an advance-funded receipt', () => {
  it('restores the wallet, drops the allocation record and removes the application journal', () => {
    const { result } = harness({
      advances: [advance()],
      journals: [applicationJournal()],
      payment: advanceSlice(),
    });

    act(() => {
      result.current.api.deletePaymentV2('pay-adv-1');
    });

    const adv = result.current.advancePayments[0];
    expect(adv.remaining_amount).toBe(5000);
    expect(adv.allocated_amount).toBe(0);
    expect(adv.allocations || []).toHaveLength(0);
    expect(result.current.invoices[0].amount_paid).toBe(0);
    expect(result.current.journalEntries).toHaveLength(0);
  });
});

describe('applying advance credit writes the linkage a reversal needs', () => {
  it('records the allocation and journal on the slice, then deletion restores the wallet', () => {
    const { result } = harness({
      advances: [
        advance({ allocated_amount: 0, remaining_amount: 5000, status: 'available', allocations: [] }),
      ],
      journals: [],
      payment: null,
    });

    act(() => {
      expect(
        result.current.api.applyAdvanceCreditV2({ clinicId: CLINIC.id, invoiceId: 'inv-1', amount: 5000 }),
      ).toBe(true);
    });

    const adv = result.current.advancePayments[0];
    expect(adv.remaining_amount).toBe(0);
    expect(adv.allocations).toHaveLength(1);

    const slice = result.current.invoices[0].payments![0];
    expect(adv.allocations![0].source_id).toBe(slice.id);
    expect(slice.journal_id).toBeTruthy();

    act(() => {
      result.current.api.deletePaymentV2(slice.id);
    });
    expect(result.current.advancePayments[0].remaining_amount).toBe(5000);
    expect(result.current.advancePayments[0].allocations || []).toHaveLength(0);
  });
});

describe('editing an advance-funded receipt', () => {
  it('is refused instead of rebuilding a stale journal', () => {
    const { result } = harness({
      advances: [advance()],
      journals: [applicationJournal()],
      payment: advanceSlice(),
    });

    let ok: boolean | undefined;
    act(() => {
      ok = result.current.api.updatePaymentV2('pay-adv-1', { amount: 4000 });
    });

    expect(ok).toBe(false);
    expect(result.current.invoices[0].amount_paid).toBe(5000);
    expect(result.current.advancePayments[0].remaining_amount).toBe(0);
    expect(result.current.journalEntries).toHaveLength(1);
  });
});

describe('deleting a receipt that saved a remainder advance', () => {
  it('removes the remainder advance it created', () => {
    const remainder = advance({
      id: 'adv-rem-1',
      payment_number: 'ADV-2026-0002',
      receipt_number: 'REC-2026-0001',
      amount: 2000,
      allocated_amount: 0,
      remaining_amount: 2000,
      status: 'available',
      notes: 'Unapplied remainder from payment PAY-2026-0001',
      allocations: [],
    });
    const { result } = harness({
      advances: [remainder],
      journals: [],
      payment: advanceSlice({
        id: 'pay-rem-1',
        payment_number: 'PAY-2026-0001',
        payment_method: 'bank',
        payment_type: 'invoice_payment',
        amount: 3000,
        journal_id: 'jrn-rem',
        unapplied_amount: 2000,
        receipt_number: 'REC-2026-0001',
      }),
    });

    act(() => {
      result.current.api.deletePaymentV2('pay-rem-1');
    });

    expect(result.current.advancePayments).toHaveLength(0);
  });
});
