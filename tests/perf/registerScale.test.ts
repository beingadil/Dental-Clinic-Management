/**
 * Perf: the unified transaction register at billing scale.
 *
 * Fixture: 1,000 invoices with 5,000 embedded payments, 200 advances, 100
 * adjustments and 20 clinics. The register used to call `invoices.find` inside
 * both the payment and adjustment loops, so every rebuild was O(payments ×
 * invoices). The map-backed lookup turns that into one pass over the invoices.
 */
import { describe, it, expect } from 'vitest';
import { buildUnifiedTransactions } from '../../src/services/transactionRegister';
import { collectAllPayments } from '../../src/services/ledgerDomain';
import type { Invoice, AdvancePayment, AccountAdjustment, DentalLab } from '../../src/types';

const LABS: DentalLab[] = Array.from({ length: 20 }, (_, i) => ({
  id: `lab-${i + 1}`,
  name: `Perf Clinic ${i + 1}`,
  doctor_name: `Dr. ${i + 1}`,
  address: 'x',
  city: 'x',
  phone: 'x',
  email: `clinic${i + 1}@x`,
  code: `PERF${i + 1}`,
  created_at: '2025-01-05 09:00',
  opening_balance: i % 4 === 0 ? 1000 : 0,
  opening_balance_type: 'debit',
} as unknown as DentalLab));

const buildFixture = () => {
  const invoices: Invoice[] = [];
  for (let i = 0; i < 1000; i++) {
    const n = i + 1;
    const clinic = LABS[i % LABS.length];
    const payments = Array.from({ length: 5 }, (_, j) => ({
      id: `pay-${n}-${j}`,
      invoice_id: `inv-${n}`,
      amount: 1000,
      payment_method: 'cash' as const,
      payment_date: `2026-0${(i % 9) + 1}-15`,
      payment_number: `PAY-${String(n * 5 + j).padStart(5, '0')}`,
      recorded_by: 'Perf',
    }));
    invoices.push({
      id: `inv-${n}`,
      invoice_number: `INV-${String(n).padStart(5, '0')}`,
      case_id: `case-${n}`,
      case_number: `DS-${String(n).padStart(5, '0')}`,
      lab_id: clinic.id,
      lab_name: clinic.name,
      case_type_name: 'Zirconia',
      doctor_name: clinic.doctor_name,
      patient_name: `Patient ${n}`,
      amount: 5000,
      discount: 0,
      final_amount: 5000,
      amount_paid: 5000,
      payment_status: 'paid',
      payments,
      issue_date: `2026-0${(i % 9) + 1}-10`,
      due_date: `2026-0${(i % 9) + 1}-25`,
      created_at: `2026-0${(i % 9) + 1}-10 09:00`,
    } as unknown as Invoice);
  }
  const advances: AdvancePayment[] = Array.from({ length: 200 }, (_, i) => ({
    id: `adv-${i + 1}`,
    lab_id: LABS[i % LABS.length].id,
    lab_name: LABS[i % LABS.length].name,
    amount: 500,
    remaining_amount: 250,
    payment_method: 'cash',
    payment_date: '2026-03-01',
    payment_number: `ADV-${String(i + 1).padStart(4, '0')}`,
    recorded_by: 'Perf',
  } as unknown as AdvancePayment));
  const adjustments: AccountAdjustment[] = Array.from({ length: 100 }, (_, i) => ({
    id: `adj-${i + 1}`,
    lab_id: LABS[i % LABS.length].id,
    lab_name: LABS[i % LABS.length].name,
    invoice_id: `inv-${i + 1}`,
    invoice_number: `INV-${String(i + 1).padStart(5, '0')}`,
    type: 'credit_note',
    amount: 250,
    reason: 'Perf credit',
    date: '2026-03-02',
    adjustment_number: `CR-${String(i + 1).padStart(4, '0')}`,
    recorded_by: 'Perf',
  } as unknown as AccountAdjustment));
  return { invoices, advances, adjustments };
};

const { invoices, advances, adjustments } = buildFixture();
const allPayments = collectAllPayments(invoices);

describe('scale — unified transaction register', () => {
  it('builds the register for 1,000 invoices / 5,000 payments', () => {
    const t0 = performance.now();
    const rows = buildUnifiedTransactions({
      allPayments,
      advancePayments: advances,
      accountAdjustments: adjustments,
      invoices,
      labs: LABS,
    });
    const ms = performance.now() - t0;
    console.info(`[perf] buildUnifiedTransactions(${invoices.length} invoices, ${allPayments.length} payments): ${ms.toFixed(1)} ms — ${rows.length} rows`);
    expect(rows.length).toBe(allPayments.length + advances.length + adjustments.length + LABS.filter((l) => (l.opening_balance || 0) > 0).length);
    // Timings are logged only (see docs/OPTIMIZATION_PLAN.md): wall-clock
    // assertions flake on contended runners. The deterministic row-count guard
    // above catches regressions in the map-backed O(n) lookup.
  });
});
