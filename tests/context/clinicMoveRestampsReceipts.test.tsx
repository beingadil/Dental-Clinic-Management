// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { AppProvider, useApp } from '../../src/context/AppContext';
import type { DentalCase, DentalLab, Invoice, PaymentRecord } from '../../src/types';

/**
 * BILL-05: an invoice carries its own clinic AND a nested copy on every receipt
 * slice, and each slice names its receipt journal (which also carries the
 * clinic). Moving a case to another clinic used to re-stamp only the invoice:
 * commission and statements attribute collected money by `payment.lab_id`, so
 * the money kept crediting the old clinic, and the printed receipt still named
 * it. The move must leave all three rows agreeing - or refuse to move at all.
 */

let engine: SqliteEngine;
type App = ReturnType<typeof useApp>;
let latest: App | null = null;

const Probe: React.FC = () => {
  latest = useApp();
  return null;
};

const app = (): App => {
  if (!latest) throw new Error('AppProvider did not render');
  return latest;
};

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
});

afterEach(() => {
  cleanup();
  latest = null;
});

const boot = async () => {
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(latest).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

let seq = 0;
const makeLab = (label: string): DentalLab => {
  let lab: DentalLab | null = null;
  seq += 1;
  act(() => {
    lab = app().addLab({
      name: `${label} Clinic ${seq}`,
      contact_person: 'Dr Move',
      phone: '0300-1111111',
      email: `move${seq}@example.test`,
      address: '1 Move Street',
    });
  });
  return lab!;
};

const newCase = (lab: DentalLab): DentalCase => {
  let created: DentalCase | null = null;
  act(() => {
    created = app().addCase({
      patient_name: 'Move Patient',
      lab_id: lab.id,
      lab_name: lab.name,
      case_type_id: 'ct-zirconia',
      case_type_name: 'Zirconia',
      doctor_name: 'Dr Move',
      selected_teeth: [11],
      shade: 'A2',
      delivery_date: '2026-12-20',
      received_date: '2026-12-01',
      priority: 'normal',
      price: 12000,
      discount: 0,
      final_price: 12000,
      instructions: '',
      photo_url: '',
      status: 'received',
    } as unknown as Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>);
  });
  return created!;
};

const pay = (lab: DentalLab, invoice: Invoice, amount: number): PaymentRecord => {
  let payment: PaymentRecord | null = null;
  act(() => {
    const receipt = app().recordTransactionV2({
      clinicId: lab.id,
      amount,
      method: 'cash',
      date: '2026-12-10',
      allocations: [{ invoiceId: invoice.id, amount }],
    });
    payment = receipt.payment;
  });
  return payment!;
};

describe('moving a case to another clinic moves its receipts too (BILL-05)', () => {
  it('re-stamps the invoice, every nested payment slice and their receipt journals', async () => {
    await boot();
    const from = makeLab('Origin');
    const to = makeLab('Target');

    const created = newCase(from);
    const invoiceBefore = app().invoices.find((i) => i.case_id === created.id)!;
    expect(invoiceBefore.lab_id).toBe(from.id);

    pay(from, invoiceBefore, 5000);

    const paidBefore = app().invoices.find((i) => i.case_id === created.id)!;
    expect(paidBefore.amount_paid).toBe(5000);
    expect(paidBefore.payments.length).toBeGreaterThan(0);
    const sliceBefore = paidBefore.payments[0];
    expect(sliceBefore.lab_id).toBe(from.id);

    act(() => {
      app().updateCase(created.id, { lab_id: to.id, lab_name: to.name });
    });

    const movedCase = app().cases.find((c) => c.id === created.id)!;
    const movedInvoice = app().invoices.find((i) => i.case_id === created.id)!;

    // The case and its invoice lead the move.
    expect(movedCase.lab_id).toBe(to.id);
    expect(movedInvoice.lab_id).toBe(to.id);
    expect(movedInvoice.lab_name).toBe(to.name);

    // Every nested receipt slice follows the invoice.
    expect(movedInvoice.payments.length).toBeGreaterThan(0);
    for (const slice of movedInvoice.payments) {
      expect(slice.lab_id, `slice ${slice.id} follows the invoice`).toBe(to.id);
      expect(slice.lab_name).toBe(to.name);

      // ...and so does the receipt journal the slice posted to.
      const journal = app().journalEntries.find(
        (j) => j.id === slice.journal_id || j.reference_id === slice.id,
      );
      expect(journal, `receipt journal for slice ${slice.id}`).toBeTruthy();
      expect(journal!.lab_id, `journal ${journal!.id} follows its slice`).toBe(to.id);
      expect(journal!.lab_name).toBe(to.name);
    }
  });

  it('reassignLabRecords carries receipts and their journals with the invoices', async () => {
    await boot();
    const from = makeLab('Bulk Origin');
    const to = makeLab('Bulk Target');

    const created = newCase(from);
    const invoice = app().invoices.find((i) => i.case_id === created.id)!;
    pay(from, invoice, 4000);

    let moved = false;
    act(() => {
      moved = app().reassignLabRecords(from.id, to.id);
    });
    expect(moved).toBe(true);

    const movedInvoice = app().invoices.find((i) => i.case_id === created.id)!;
    expect(movedInvoice.lab_id).toBe(to.id);
    expect(movedInvoice.payments.length).toBeGreaterThan(0);
    for (const slice of movedInvoice.payments) {
      expect(slice.lab_id).toBe(to.id);
      expect(slice.lab_name).toBe(to.name);
      const journal = app().journalEntries.find((j) => j.id === slice.journal_id);
      expect(journal, `receipt journal for slice ${slice.id}`).toBeTruthy();
      expect(journal!.lab_id).toBe(to.id);
      expect(journal!.lab_name).toBe(to.name);
    }
  });
});
