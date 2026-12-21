// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { AppProvider, useApp } from '../../src/context/AppContext';
import type { DentalCase, DentalLab, Invoice } from '../../src/types';

/**
 * Two money rules on the case-edit reprice block:
 *
 *  - BILL-04: a case cannot be re-priced below the money already settled on its
 *    invoice (receipts + credit notes). The old code rewrote the invoice to the
 *    lower amount while the receipt stayed, leaving an unexplained clinic
 *    credit, and left `status_v2` stale.
 *  - CASE-04: the re-derived payment status must count credit notes, or a
 *    credit-settled invoice flips to `unpaid` on the next (even shade-only)
 *    case edit.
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

let clinicSeq = 0;
const makeLab = (): DentalLab => {
  let lab: DentalLab | null = null;
  clinicSeq += 1;
  act(() => {
    lab = app().addLab({
      name: `Reprice Clinic ${clinicSeq}`,
      contact_person: 'Dr Reprice',
      phone: '0300-1111111',
      email: `reprice${clinicSeq}@example.test`,
      address: '2 Reprice Street',
    });
  });
  return lab!;
};

const createCase = (lab: DentalLab): DentalCase => {
  let created: DentalCase | null = null;
  act(() => {
    created = app().addCase({
      patient_name: 'Asif Ismail',
      lab_id: lab.id,
      lab_name: lab.name,
      case_type_id: 'ct-zirconia',
      case_type_name: 'Zirconia Crown',
      doctor_name: 'Dr Test',
      selected_teeth: [11],
      shade: 'A2',
      delivery_date: '2026-12-20',
      received_date: '2026-12-01',
      priority: 'normal',
      price: 30000,
      discount: 0,
      final_price: 30000,
      instructions: '',
      photo_url: '',
      status: 'received',
    } as unknown as Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>);
  });
  return created!;
};

const invoiceFor = (caseId: string): Invoice =>
  app().invoices.find((i) => i.case_id === caseId)!;

const payFully = (lab: DentalLab, invoice: Invoice) => {
  act(() => {
    app().recordTransactionV2({
      clinicId: lab.id,
      amount: invoice.final_amount,
      method: 'cash',
      date: '2026-12-10',
      allocations: [{ invoiceId: invoice.id, amount: invoice.final_amount }],
    });
  });
  expect(invoiceFor(invoice.case_id!).amount_paid).toBe(invoice.final_amount);
};

describe('reprising a paid case (BILL-04)', () => {
  it('refuses to drop the invoice below what was paid and keeps both records in step', async () => {
    await boot();
    const lab = makeLab();
    const created = createCase(lab);
    payFully(lab, invoiceFor(created.id));

    act(() => {
      app().updateCase(created.id, {
        price: 20000,
        discount: 0,
        final_price: 20000,
        shade: 'B1',
      });
    });

    const afterCase = app().cases.find((c) => c.id === created.id)!;
    const afterInvoice = invoiceFor(created.id);
    // The reprice is refused as a whole: the invoice still bills 30,000 and the
    // case cannot claim a different price than the invoice it owns.
    expect(afterInvoice.final_amount).toBe(30000);
    expect(afterInvoice.amount_paid).toBe(30000);
    expect(afterInvoice.payment_status).toBe('paid');
    expect(afterCase.price).toBe(30000);
    // A non-money field in the same edit still saves.
    expect(afterCase.shade).toBe('B1');
    // The refusal is on the audit trail.
    expect(
      app().auditEvents.some((e) => e.action === 'CASE_REPRICE_REJECTED'),
    ).toBe(true);
  });
});

describe('editing a case whose invoice was settled by a credit note (CASE-04)', () => {
  it('keeps payment_status and status_v2 paid on a shade-only edit', async () => {
    await boot();
    const lab = makeLab();
    const created = createCase(lab);
    const invoice = invoiceFor(created.id);

    act(() => {
      app().issueCreditNoteV2({
        clinicId: lab.id,
        invoiceId: invoice.id,
        amount: 30000,
        reasonCode: 'goodwill',
        reasonText: 'Full credit settlement',
      });
    });

    const credited = invoiceFor(created.id);
    expect(credited.credit_notes_total).toBe(30000);
    expect(credited.status_v2).toBe('paid');

    // The modal sends price/discount/final_price on EVERY save, so this is what
    // a shade-only edit actually looks like.
    act(() => {
      app().updateCase(created.id, {
        price: 30000,
        discount: 0,
        final_price: 30000,
        shade: 'A3',
      });
    });

    const after = invoiceFor(created.id);
    expect(app().cases.find((c) => c.id === created.id)!.shade).toBe('A3');
    expect(after.credit_notes_total).toBe(30000);
    expect(after.payment_status).toBe('paid');
    expect(after.status_v2).toBe('paid');
  });

  it('still refuses a reprice below the credit-settled amount', async () => {
    await boot();
    const lab = makeLab();
    const created = createCase(lab);
    const invoice = invoiceFor(created.id);

    act(() => {
      app().issueCreditNoteV2({
        clinicId: lab.id,
        invoiceId: invoice.id,
        amount: 30000,
        reasonCode: 'goodwill',
        reasonText: 'Full credit settlement',
      });
    });

    act(() => {
      app().updateCase(created.id, { price: 10000, discount: 0, final_price: 10000 });
    });

    expect(invoiceFor(created.id).final_amount).toBe(30000);
    expect(app().cases.find((c) => c.id === created.id)!.price).toBe(30000);
  });
});
