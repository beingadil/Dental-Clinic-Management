// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { AppProvider, useApp } from '../../src/context/AppContext';
import type { DentalCase } from '../../src/types';

/**
 * A credit note applied to an invoice is clinic money that the invoice now
 * carries. Deleting the invoice (or its case) must not strand that allocation:
 * the note's credit would stay posted in the ledger but could never be applied
 * again. The delete paths refuse and name the credit instead.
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

afterEach(cleanup);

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

const createCase = (): DentalCase => {
  let created: DentalCase | null = null;
  act(() => {
    created = app().addCase({
      patient_name: 'Asif Ismail',
      lab_id: 'lab-sync',
      lab_name: 'Sync Clinic',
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

const applyCredit = (caseId: string): string => {
  const invoice = app().invoices.find((i) => i.case_id === caseId)!;
  let noteId = '';
  act(() => {
    const note = app().issueCreditNoteV2({
      clinicId: invoice.lab_id,
      invoiceId: invoice.id,
      amount: 4000,
      reasonCode: 'goodwill',
      reasonText: 'test credit',
    });
    noteId = note.id;
  });
  expect(app().invoices.find((i) => i.id === invoice.id)!.credit_notes_total).toBe(4000);
  return noteId;
};

describe('voiding money that carries an applied credit note', () => {
  it('refuses to delete the invoice and keeps the credit allocatable', async () => {
    await boot();
    const created = createCase();
    const invoice = app().invoices.find((i) => i.case_id === created.id)!;
    const noteId = applyCredit(created.id);

    act(() => app().deleteInvoice(invoice.id));

    expect(app().invoices.find((i) => i.id === invoice.id)).toBeTruthy();
    expect(app().accountAdjustments.find((a) => a.id === noteId)).toBeTruthy();
  });

  it('refuses to delete the case while its invoice carries the credit', async () => {
    await boot();
    const created = createCase();
    applyCredit(created.id);

    act(() => app().deleteCase(created.id));

    expect(app().cases.find((c) => c.id === created.id)).toBeTruthy();
    expect(app().invoices.find((i) => i.case_id === created.id)).toBeTruthy();
  });
});
