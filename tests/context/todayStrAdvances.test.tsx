// @vitest-environment jsdom
/**
 * SHELL-25 (remainder) · `todayStr` was computed during every render and never
 * advanced on its own, so an app left open overnight kept yesterday's date for
 * overdue badges and the reminder sweeps until an unrelated state change
 * forced a re-render.
 *
 * The provider now reads the day from `useToday`, which rolls over at local
 * midnight and re-reads on wake. This test drives the wake path (a background
 * tab's midnight timer is throttled, which is exactly why the hook re-checks on
 * focus) and asserts a context consumer sees both the new day and the
 * recomputed overdue count.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { getDateStr } from '../../src/utils/dateUtils';
import type { DentalCase } from '../../src/types';

import { AppProvider, useApp } from '../../src/context/AppContext';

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
  vi.useRealTimers();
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

describe('todayStr is reactive in context consumers (SHELL-25)', () => {
  it('advances the day and re-flags a case due "today" as overdue after midnight/wake', async () => {
    const now = new Date();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8, 0, 0);
    const todayStr = getDateStr(now);

    await boot();
    expect(app().todayStr).toBe(todayStr);

    let created: DentalCase | null = null;
    act(() => {
      created = app().addCase({
        patient_name: 'Midnight Patient',
        lab_id: 'lab-midnight',
        lab_name: 'Midnight Clinic',
        case_type_id: 'ct-midnight',
        case_type_name: 'Zirconia Crown',
        doctor_name: 'Dr Midnight',
        selected_teeth: [11],
        shade: 'A2',
        delivery_date: todayStr,
        received_date: todayStr,
        priority: 'normal',
        price: 1000,
        discount: 0,
        final_price: 1000,
        instructions: '',
        photo_url: '',
        status: 'received',
      } as unknown as Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>);
    });
    const overdueBefore = app().overdueCount;

    // The clock crosses midnight; only Date is faked so the provider's real
    // async work (sql.js, autosave) keeps running.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(tomorrow);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    expect(app().todayStr).toBe(getDateStr(tomorrow));
    expect(app().cases.find((c) => c.id === created!.id)).toBeTruthy();
    expect(app().overdueCount).toBe(overdueBefore + 1);
  });
});
