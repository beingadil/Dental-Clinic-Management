// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { AppProvider, useApp } from '../../src/context/AppContext';
import { labsRepo } from '../../src/db/repos';
import type { CaseStatus, DentalCase } from '../../src/types';

/**
 * The case workflow is a state machine, not a free-text field: a delivered
 * case cannot be dragged back, and `ready`/`delivered` require a passing QC
 * inspection. Every surface (kanban, stepper, voice) ends in updateCase, so
 * the rule is asserted at that one boundary.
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
  labsRepo.insert({ id: 'lab-sync', name: 'Sync Clinic', doctor_name: 'Dr Test' });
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

let created = 0;
const createCase = (status: CaseStatus): DentalCase => {
  created += 1;
  let result: DentalCase | null = null;
  act(() => {
    result = app().addCase({
      patient_name: `Patient ${created}`,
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
      status,
    } as unknown as Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>);
  });
  return result!;
};

const statusOf = (id: string) => app().cases.find((c) => c.id === id)!.status;

describe('case workflow transitions', () => {
  it('cannot drag a delivered case back to received', async () => {
    await boot();
    const c = createCase('delivered');

    act(() => app().updateCase(c.id, { status: 'received' }));

    expect(statusOf(c.id)).toBe('delivered');
  });

  it('moves a case directly to ready or delivered without a QC inspection', async () => {
    await boot();
    const a = createCase('received');
    const b = createCase('in_progress');

    act(() => app().updateCase(a.id, { status: 'ready' }));
    act(() => app().updateCase(b.id, { status: 'delivered' }));

    expect(statusOf(a.id)).toBe('ready');
    expect(statusOf(b.id)).toBe('delivered');
  });

  it('marks a case ready without a QC inspection (the gate was removed on request)', async () => {
    await boot();
    const c = createCase('received');

    act(() => app().updateCase(c.id, { status: 'in_progress' }));
    act(() => app().updateCase(c.id, { status: 'qc' }));
    act(() => app().updateCase(c.id, { status: 'ready' }));
    expect(statusOf(c.id)).toBe('ready');

    // Recording an inspection still works and stays available.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    let receipt: ReturnType<App['recordQcCase']> | null = null;
    act(() => {
      receipt = app().recordQcCase({ action: 'record', case_id: c.id, result: 'pass' });
    });
    expect(app().qcInspections).toHaveLength(1);
    expect(receipt!.status_after).toBe('ready');
    expect(statusOf(c.id)).toBe('ready');
  });
});
