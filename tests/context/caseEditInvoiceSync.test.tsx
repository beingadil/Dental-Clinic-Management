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
 * Correcting a case's procedure must move its invoice with it.
 *
 * The invoice stores a copy of the case's procedure, and the General Ledger
 * renders that copy. Before the fix the copy was written once at creation, so a
 * case re-labelled to Zirconia kept a ledger row naming Acrylic Denture and
 * raised a false "Check procedure" flag against itself.
 *
 * This drives the real `updateCase` command (not a copy of its logic): the
 * linked invoice follows and its issuance-journal caption follows with it.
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

const newCase = (typeId: string, typeName: string, patient = 'Asif Ismail') =>
  app().addCase({
    patient_name: patient,
    lab_id: 'lab-sync',
    lab_name: 'Sync Clinic',
    case_type_id: typeId,
    case_type_name: typeName,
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

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
});

afterEach(cleanup);

describe('updateCase keeps the invoice procedure in step', () => {
  it('moves the linked invoice and its journal caption to the corrected procedure', async () => {
    render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    await waitFor(() => expect(latest).not.toBeNull());
    // Let the provider's boot hydration settle before adding through the UI
    // command surface, so hydration cannot overwrite the new case.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    let created: DentalCase | null = null;
    act(() => {
      created = newCase('ct-acrylic', 'Acrylic Denture');
    });
    const caseId = created!.id;

    const invoiceBefore = app().invoices.find((i) => i.case_id === caseId);
    expect(invoiceBefore?.case_type_name).toBe('Acrylic Denture');
    // The invoice is stamped with the product identity it was copied from.
    expect(invoiceBefore?.case_type_id).toBe('ct-acrylic');

    act(() => {
      app().updateCase(caseId, { case_type_name: 'Zirconia', case_type_id: 'ct-zirconia' });
    });

    const invoiceAfter = app().invoices.find((i) => i.case_id === caseId);
    expect(invoiceAfter?.case_type_name).toBe('Zirconia');
    expect(invoiceAfter?.case_type_id).toBe('ct-zirconia');

    const journal = app().journalEntries.find(
      (j) => j.event_type === 'invoice_issued' && j.reference_id === invoiceAfter?.id,
    );
    expect(journal?.description).toContain('Zirconia');
    expect(journal?.description).not.toContain('Acrylic Denture');
  });
});
