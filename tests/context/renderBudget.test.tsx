// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import { Profiler, type ReactNode } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { AppProvider, useAppActions } from '../../src/context/AppContext';
import { Sidebar } from '../../src/components/common/Sidebar';
import { Header } from '../../src/components/common/Header';
import { DashboardView } from '../../src/components/dashboard/DashboardView';
import { VoiceLayer } from '../../src/components/voice/VoiceLayer';
import type { DentalCase } from '../../src/types';

/**
 * Phase 4 component-level render budget: mounting the real shell components
 * inside AppProvider and measuring Profiler commits on one case edit.
 * Domain-sliced contexts should keep unrelated shell surfaces stable.
 */

const commits: Record<string, number> = { sidebar: 0, header: 0, dashboard: 0, voice: 0 };
const reset = () => { for (const k of Object.keys(commits)) commits[k] = 0; };
const probe = (id: string, node: ReactNode) => (
  <Profiler id={id} onRender={() => { commits[id] += 1; }}>{node}</Profiler>
);

let latestActions: ReturnType<typeof useAppActions> | null = null;
const Driver = () => {
  latestActions = useAppActions();
  return null;
};

let engine: SqliteEngine;

beforeAll(async () => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
});

afterEach(cleanup);

describe('Phase 4 shell render budget', () => {
  it('records commits for one case edit across shell surfaces', async () => {
    const view = render(
      <AppProvider>
        <Driver />
        {probe('sidebar', <Sidebar />)}
        {probe('header', <Header />)}
        {probe('dashboard', <DashboardView onOpenNewCaseModal={() => {}} />)}
        {probe('voice', <VoiceLayer />)}
      </AppProvider>,
    );
    await waitFor(() => expect(latestActions).not.toBeNull());
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    reset();

    const created = latestActions!.addCase({
      patient_name: 'Budget Shell Patient',
      lab_id: 'lab-budget',
      lab_name: 'Budget Clinic',
      case_type_id: 'ct-budget',
      case_type_name: 'Zirconia',
      doctor_name: 'Dr Budget',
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
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    reset();

    act(() => {
      latestActions!.updateCase(created.id, { instructions: 'edited' });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    console.info('[perf] one case edit shell commits:', JSON.stringify(commits));
    expect(commits.sidebar, 'sidebar must not re-render on a case edit').toBe(0);
    expect(commits.header, 'header must not re-render on a case edit').toBe(0);
    expect(commits.voice, 'voice gate must not re-render on a case edit').toBe(0);
    expect(commits.dashboard, 'dashboard reads cases, bounded commits').toBeLessThanOrEqual(4);
    expect(Object.values(commits).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(6);
    view.unmount();
  });

  it('one notification edit commits only the shell surfaces that read notifications', async () => {
    const view = render(
      <AppProvider>
        <Driver />
        {probe('sidebar', <Sidebar />)}
        {probe('header', <Header />)}
        {probe('dashboard', <DashboardView onOpenNewCaseModal={() => {}} />)}
        {probe('voice', <VoiceLayer />)}
      </AppProvider>,
    );
    await waitFor(() => expect(latestActions).not.toBeNull());
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });

    act(() => {
      latestActions!.addNotification({
        type: 'system',
        title: 'Shell Budget Notice',
        message: 'Isolation check',
        read: false,
        is_archived: false,
      } as never);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    reset();

    act(() => {
      latestActions!.markAllNotificationsRead();
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    console.info('[perf] one notification edit shell commits:', JSON.stringify(commits));
    expect(commits.dashboard, 'dashboard must not re-render on a notification edit').toBe(0);
    expect(commits.voice, 'voice gate must not re-render on a notification edit').toBe(0);
    expect(Object.values(commits).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(4);
    view.unmount();
  });
});
