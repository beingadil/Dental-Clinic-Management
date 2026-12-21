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
 * The case status/priority columns carry CHECK constraints. An invalid value
 * (typically from LLM tool arguments cast `as never`) must be rejected at the
 * domain boundary, otherwise the next sync transaction aborts and every
 * unsaved change is lost on reload.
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

describe('updateCase rejects values the schema cannot store', () => {
  it('keeps the previous status and priority when invalid ones are supplied', async () => {
    render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    await waitFor(() => expect(latest).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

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
    const caseId = created!.id;

    act(() => {
      app().updateCase(caseId, {
        status: 'complete' as never,
        priority: 'medium' as never,
      });
    });

    const after = app().cases.find((c) => c.id === caseId)!;
    expect(after.status).toBe('received');
    expect(after.priority).toBe('normal');
  });
});
