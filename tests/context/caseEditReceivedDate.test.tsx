// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { labsRepo, casesRepo, invoicesRepo } from '../../src/db/repos';
import { AppProvider, useApp } from '../../src/context/AppContext';

/**
 * CASE-05: a case registered before migration 019 has `received_date = NULL`.
 * Its invoice posts to the day the row was keyed (`issue_date`/`created_at`).
 * Any edit used to re-date that invoice to today because the modal always sent
 * its seeded received date; a phone-number change moved the case into the
 * current month for statements, the daily report and month close.
 *
 * The invoice may only move when the received day was actually corrected.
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

  // A pre-migration-019 row, exactly as the old schema left it: no received
  // date, and an invoice booked on the day it was keyed.
  labsRepo.insert({
    id: 'lab-legacy',
    name: 'Legacy Clinic',
    contact_person: 'Dr Legacy',
    phone: '0300-2222222',
    email: 'legacy@example.test',
    address: '3 Legacy Street',
  });
  casesRepo.insert({
    id: 'case-legacy',
    case_number: 'DS-LEGACY-1',
    patient_name: 'Old Patient',
    lab_id: 'lab-legacy',
    lab_name: 'Legacy Clinic',
    case_type_id: 'ct-zirconia',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Legacy',
    selected_teeth: [11],
    shade: 'A2',
    material: 'Zirconia',
    delivery_date: '2026-12-20',
    received_date: null,
    priority: 'normal',
    price: 30000,
    discount: 0,
    final_price: 30000,
    instructions: '',
    photo_url: '',
    status: 'received',
    created_at: '2026-10-02 09:15',
  });
  invoicesRepo.insert({
    id: 'inv-legacy',
    invoice_number: 'INV-LEGACY-1',
    case_id: 'case-legacy',
    case_number: 'DS-LEGACY-1',
    lab_id: 'lab-legacy',
    lab_name: 'Legacy Clinic',
    case_type_id: 'ct-zirconia',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Legacy',
    patient_name: 'Old Patient',
    amount: 30000,
    discount: 0,
    final_amount: 30000,
    amount_paid: 0,
    payment_status: 'unpaid',
    status_v2: 'open',
    issue_date: '2026-10-02',
    due_date: '2026-12-20',
    created_at: '2026-10-02 09:15',
  });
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

const legacyInvoice = () => app().invoices.find((i) => i.id === 'inv-legacy')!;

describe('editing a pre-migration case (CASE-05)', () => {
  it('does not move the invoice day when the received date was not changed', async () => {
    await boot();
    expect(legacyInvoice().issue_date).toBe('2026-10-02');
    expect(legacyInvoice().created_at).toBe('2026-10-02 09:15');

    // What a corrected modal sends when seeded from the case's own creation
    // day: the day the invoice already posts to, not today.
    act(() => {
      app().updateCase('case-legacy', { shade: 'A3', received_date: '2026-10-02' });
    });

    expect(legacyInvoice().issue_date).toBe('2026-10-02');
    // The posting timestamp keeps its time-of-day: an edit is not a re-issue.
    expect(legacyInvoice().created_at).toBe('2026-10-02 09:15');
    expect(app().cases.find((c) => c.id === 'case-legacy')!.shade).toBe('A3');
  });

  it('moves the invoice day when the received date is actually corrected', async () => {
    await boot();

    act(() => {
      app().updateCase('case-legacy', { received_date: '2026-11-05' });
    });

    expect(legacyInvoice().issue_date).toBe('2026-11-05');
    expect(legacyInvoice().created_at?.slice(0, 10)).toBe('2026-11-05');
  });
});
