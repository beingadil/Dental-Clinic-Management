// @vitest-environment jsdom
/**
 * CASE-08 · a case number was reused after a permanent delete.
 *
 * Permanent deletion keeps the linked invoice (the money trail) and that
 * invoice carries a COPY of the case number. The old minter scanned only the
 * live case array, so deleting the highest case and creating a new one handed
 * out the same DS-n: every id-then-number lookup then attributed the old
 * money/patient to the new case. Two creations inside one render window also
 * collided because both read the same array.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { labsRepo, casesRepo, invoicesRepo } from '../../src/db/repos';
import { AppProvider, useApp } from '../../src/context/AppContext';
import type { DentalCase } from '../../src/types';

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

  labsRepo.insert({ id: 'lab-num', name: 'Number Clinic', doctor_name: 'Dr Num' });
  // The highest case on file, with its invoice. It is permanently deleted in
  // the first test; the invoice stays behind, still saying DS-0042.
  casesRepo.insert({
    id: 'case-old-42',
    case_number: 'DS-0042',
    patient_name: 'Old Patient',
    lab_id: 'lab-num',
    lab_name: 'Number Clinic',
    case_type_id: 'ct-num',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Num',
    selected_teeth: [11],
    shade: 'A2',
    delivery_date: '2026-12-20',
    received_date: '2026-12-01',
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    status: 'delivered',
  });
  invoicesRepo.insert({
    id: 'inv-old-42',
    invoice_number: 'INV-0042',
    case_id: 'case-old-42',
    case_number: 'DS-0042',
    lab_id: 'lab-num',
    lab_name: 'Number Clinic',
    case_type_id: 'ct-num',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Num',
    patient_name: 'Old Patient',
    amount: 1000,
    discount: 0,
    final_amount: 1000,
    amount_paid: 0,
    payment_status: 'unpaid',
    status_v2: 'open',
    issue_date: '2026-12-01',
    due_date: '2026-12-20',
    created_at: '2026-12-01 09:00',
  });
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

const caseData = () =>
  ({
    patient_name: 'New Patient',
    lab_id: 'lab-num',
    lab_name: 'Number Clinic',
    case_type_id: 'ct-num',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Num',
    selected_teeth: [11],
    shade: 'A2',
    delivery_date: '2026-12-20',
    received_date: '2026-12-01',
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    instructions: '',
    photo_url: '',
    status: 'received',
  }) as unknown as Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>;

const createCase = (): DentalCase => {
  let created: DentalCase | null = null;
  act(() => {
    created = app().addCase(caseData());
  });
  return created!;
};

describe('case numbering is never reused while a retained invoice references it', () => {
  it('mints above a deleted case whose invoice is kept', async () => {
    await boot();

    act(() => app().deleteCasePermanently('case-old-42'));
    expect(app().cases.find((c) => c.id === 'case-old-42')).toBeFalsy();
    // The money trail is retained, and it still says DS-0042.
    expect(app().invoices.find((i) => i.case_id === 'case-old-42')?.case_number).toBe('DS-0042');

    const created = createCase();
    expect(created.case_number).not.toBe('DS-0042');
    expect(created.case_number).toBe('DS-0043');
  });

  it('mints distinct numbers for two cases created in one render window', async () => {
    await boot();

    let first: DentalCase | null = null;
    let second: DentalCase | null = null;
    act(() => {
      first = app().addCase(caseData());
      second = app().addCase(caseData());
    });

    expect(first!.case_number).not.toBe(second!.case_number);
  });
});
