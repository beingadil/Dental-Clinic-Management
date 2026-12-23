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
  UserProfile,
} from '../../src/types';
import { useTransactionCommands } from '../../src/context/hooks/useTransactionCommands';

/**
 * Issuing a credit note takes money off a clinic's account. The voice shell and
 * the UI are not the authority: the service itself must refuse a role without
 * `credit:issue`, and it must refuse before writing anything.
 */

const CLINIC = { id: 'lab-1', name: 'Cases Clinic' };

const invoice: Invoice = {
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
  amount_paid: 0,
  payment_status: 'unpaid',
  due_date: '2099-12-31',
  created_at: '2026-10-05 09:00',
  payments: [],
};

const manager = {
  id: 'u1',
  name: 'Entry Manager',
  username: 'entry',
  role: 'Clinic Entry Manager',
  permissions: [],
} as unknown as UserProfile;

const harness = (user: UserProfile | null) =>
  renderHook(() => {
    const [invoices, setInvoices] = useState<Invoice[]>([invoice]);
    const [advancePayments, setAdvancePayments] = useState<AdvancePayment[]>([]);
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
      actorName: 'Entry Manager',
      user,
      pushNotifications: () => {},
      genId: (prefix: string) => `${prefix}-1`,
      saveVoucherToSystem: () => ({}),
    } as never);

    return { api, invoices, accountAdjustments, journalEntries };
  });

afterEach(cleanup);

describe('issueCreditNoteV2 authorization', () => {
  it('refuses a role without credit:issue and writes nothing', () => {
    const { result } = harness(manager);

    let error: unknown;
    act(() => {
      try {
        result.current.api.issueCreditNoteV2({
          clinicId: CLINIC.id,
          invoiceId: invoice.id,
          amount: 500,
          reasonCode: 'goodwill',
          reasonText: 'test',
        });
      } catch (e) {
        error = e;
      }
    });

    expect(error).toBeTruthy();
    expect(result.current.accountAdjustments).toHaveLength(0);
    expect(result.current.invoices[0].credit_notes_total || 0).toBe(0);
  });
});
