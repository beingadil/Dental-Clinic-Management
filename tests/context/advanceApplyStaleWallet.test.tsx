// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useState } from 'react';
import type {
  AccountAdjustment,
  AdvancePayment,
  Invoice,
  JournalEntry,
  ReconciliationItem,
} from '../../src/types';
import { useTransactionCommands } from '../../src/context/hooks/useTransactionCommands';

/**
 * ML-08 / ML-14 in the command layer. `applyAdvanceCreditV2` read the wallet
 * from the render snapshot and then REPLACED the whole advance list: two
 * applications batched in one commit each spent the same credit, and the
 * second write restored what the first had already spent (both invoices kept
 * their credit - a lost update, i.e. a double spend).
 *
 * It also never checked that the target invoice belonged to the clinic whose
 * wallet it was drawing.
 */

const CLINIC = { id: 'lab-1', name: 'Clinic One' };

const advance = (over: Partial<AdvancePayment> = {}): AdvancePayment => ({
  id: 'adv-1',
  payment_number: 'ADV-2026-0001',
  receipt_number: 'REC-2026-0001',
  lab_id: CLINIC.id,
  lab_name: CLINIC.name,
  amount: 5000,
  allocated_amount: 0,
  remaining_amount: 5000,
  payment_method: 'cash',
  payment_date: '2026-10-01',
  recorded_by: 'Manager',
  created_at: '2026-10-01 09:00',
  status: 'available',
  allocations: [],
  ...over,
});

const invoice = (id: string, over: Partial<Invoice> = {}): Invoice => ({
  id,
  invoice_number: `INV-${id}`,
  case_id: `case-${id}`,
  case_number: `DS-${id}`,
  lab_id: CLINIC.id,
  lab_name: CLINIC.name,
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr Tariq',
  patient_name: 'Ali Raza',
  amount: 10000,
  discount: 0,
  final_amount: 10000,
  amount_paid: 0,
  payment_status: 'unpaid',
  due_date: '2099-12-31',
  created_at: '2026-10-05 09:00',
  payments: [],
  ...over,
});

const harness = (initialInvoices: Invoice[], initialAdvances: AdvancePayment[]) =>
  renderHook(() => {
    const [invoices, setInvoices] = useState<Invoice[]>(initialInvoices);
    const [advancePayments, setAdvancePayments] = useState<AdvancePayment[]>(initialAdvances);
    const [accountAdjustments, setAccountAdjustments] = useState<AccountAdjustment[]>([]);
    const [journalEntries, setJournalEntries] = useState<JournalEntry[]>([]);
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

    return { api, invoices, advancePayments };
  });

afterEach(cleanup);

describe('two advance applications in one commit cannot spend the same credit', () => {
  it('caps the second application at what the first left in the wallet', () => {
    const { result } = harness([invoice('inv-1'), invoice('inv-2')], [advance()]);

    act(() => {
      result.current.api.applyAdvanceCreditV2({
        clinicId: CLINIC.id,
        invoiceId: 'inv-1',
        amount: 3000,
      });
      result.current.api.applyAdvanceCreditV2({
        clinicId: CLINIC.id,
        invoiceId: 'inv-2',
        amount: 3000,
      });
    });

    const applied = result.current.invoices.reduce((sum, inv) => sum + (inv.amount_paid || 0), 0);
    expect(applied).toBe(5000);
    expect(result.current.advancePayments[0].remaining_amount).toBe(0);
  });
});

describe('advance credit only pays the clinic that owns the wallet', () => {
  it('refuses an invoice from another clinic and writes nothing', () => {
    const { result } = harness(
      [invoice('inv-1'), invoice('inv-2', { lab_id: 'lab-2', lab_name: 'Other Clinic' })],
      [advance()],
    );

    let ok: boolean | undefined;
    act(() => {
      ok = result.current.api.applyAdvanceCreditV2({
        clinicId: CLINIC.id,
        invoiceId: 'inv-2',
        amount: 1000,
      });
    });

    expect(ok).toBe(false);
    expect(result.current.invoices[1].amount_paid).toBe(0);
    expect(result.current.invoices[1].payments || []).toHaveLength(0);
    expect(result.current.advancePayments[0].remaining_amount).toBe(5000);
  });

  it('refuses a non-finite amount', () => {
    const { result } = harness([invoice('inv-1')], [advance()]);

    let ok: boolean | undefined;
    act(() => {
      ok = result.current.api.applyAdvanceCreditV2({
        clinicId: CLINIC.id,
        invoiceId: 'inv-1',
        amount: Infinity,
      });
    });

    expect(ok).toBe(false);
    expect(result.current.invoices[0].amount_paid).toBe(0);
    expect(result.current.advancePayments[0].remaining_amount).toBe(5000);
  });
});
