// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import { Profiler } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import {
  AppProvider,
  useApp,
  useAppActions,
  useAppAuth,
  useAppData,
  useAppToast,
  useAppUi,
} from '../../src/context/AppContext';
import type { DentalCase } from '../../src/types';

/**
 * Render budget per context action.
 *
 * The provider used to hand every consumer ONE object rebuilt on every render,
 * so a case edit (or a toast, or a sidebar toggle) re-rendered the whole app
 * shell. The value is now published as five slices; this measures with the
 * React Profiler how many of five independent consumers commit per action.
 *
 * Measured baseline before the split (every probe read useApp()):
 *   one case edit -> data 1, auth 1, actions 1, ui 1, toast 1 (5 of 5)
 * After the split:
 *   one case edit -> data 1, auth 0, actions 0, ui 0, toast 0
 *   one toast     -> toast 1, data 0, auth 0, actions 0, ui 0
 *   sidebar toggle-> ui 1, data 0, auth 0, actions 0, toast 0
 *
 * The Profiler lives INSIDE each probe on purpose: a Profiler element passed
 * through as stable `children` never re-renders itself, and React then reports
 * nothing for the context update underneath it.
 */

let engine: SqliteEngine;
type App = ReturnType<typeof useApp>;
let latest: App | null = null;

const commits: Record<string, number> = { data: 0, auth: 0, actions: 0, ui: 0, toast: 0, legacy: 0 };

const resetCommits = () => {
  for (const key of Object.keys(commits)) commits[key] = 0;
};

const onRender = (id: string) => () => {
  commits[id] += 1;
};

const DataProbe = () => {
  const app = useAppData();
  void app.cases;
  return <Profiler id="data" onRender={onRender('data')}><span /></Profiler>;
};
const AuthProbe = () => {
  const app = useAppAuth();
  void app.user;
  return <Profiler id="auth" onRender={onRender('auth')}><span /></Profiler>;
};
const ActionsProbe = () => {
  const app = useAppActions();
  void app.updateCase;
  return <Profiler id="actions" onRender={onRender('actions')}><span /></Profiler>;
};
const UiProbe = () => {
  const app = useAppUi();
  void app.setCurrentView;
  return <Profiler id="ui" onRender={onRender('ui')}><span /></Profiler>;
};
const ToastProbe = () => {
  const app = useAppToast();
  void app.toast;
  return <Profiler id="toast" onRender={onRender('toast')}><span /></Profiler>;
};

/* Legacy consumer: keeps the compatibility contract visible - useApp() still
   returns the whole surface and still re-renders on anything. */
const LegacyProbe = () => {
  latest = useApp();
  return <Profiler id="legacy" onRender={onRender('legacy')}><span /></Profiler>;
};

const app = (): App => {
  if (!latest) throw new Error('AppProvider did not render');
  return latest;
};

const newCase = (patient: string) =>
  app().addCase({
    patient_name: patient,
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

const mountApp = async () => {
  const view = render(
    <AppProvider>
      <DataProbe />
      <AuthProbe />
      <ActionsProbe />
      <UiProbe />
      <ToastProbe />
      <LegacyProbe />
    </AppProvider>,
  );
  await waitFor(() => expect(latest).not.toBeNull());
  // Let boot hydration settle so its own commits are not counted.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  resetCommits();
  return view;
};

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
});

afterEach(cleanup);

describe('AppContext render budget', () => {
  it('one case edit commits only the consumers that read the changed data', async () => {
    const view = await mountApp();

    let created: DentalCase | null = null;
    act(() => {
      created = newCase('Budget Patient');
    });
    resetCommits();
    act(() => {
      app().updateCase(created!.id, { instructions: 'edited' });
    });
    await settle();

    expect(commits.data).toBe(1);
    expect(commits.data).toBeLessThanOrEqual(4); // budget: a case edit is a few commits
    expect(commits.legacy).toBe(1);
    expect(commits.toast, 'toast consumers must not commit for a case edit').toBe(0);
    expect(commits.ui, 'ui consumers must not commit for a case edit').toBe(0);
    expect(commits.auth, 'auth consumers must not commit for a case edit').toBe(0);
    expect(commits.actions, 'actions consumers must not commit for a case edit').toBe(0);
    view.unmount();
  });

  it('one toast commits only the toast consumer', async () => {
    const view = await mountApp();

    act(() => {
      app().showToast('Saved', 'success');
    });
    await settle();

    expect(commits.toast).toBe(1);
    expect(commits.toast).toBeLessThanOrEqual(2); // budget
    expect(commits.data).toBe(0);
    expect(commits.ui).toBe(0);
    expect(commits.auth).toBe(0);
    expect(commits.actions).toBe(0);
    expect(commits.legacy).toBe(1);
    view.unmount();
  });

  it('one sidebar toggle commits only the ui consumer', async () => {
    const view = await mountApp();

    act(() => {
      app().setSidebarOpen(true);
    });
    await settle();

    expect(commits.ui).toBe(1);
    expect(commits.ui).toBeLessThanOrEqual(2); // budget
    expect(commits.data).toBe(0);
    expect(commits.toast).toBe(0);
    expect(commits.auth).toBe(0);
    expect(commits.actions).toBe(0);
    view.unmount();
  });

  it('keeps command identities stable while forwarding to the latest state', async () => {
    const view = await mountApp();

    const earlyUpdate = app().updateCase;
    let created: DentalCase | null = null;
    act(() => {
      created = newCase('Facade Patient');
    });
    // A new render has happened; the captured command is still the same object.
    expect(app().updateCase).toBe(earlyUpdate);

    // Called from the OLD reference, it must still see the case added after it
    // was captured - the facade forwards to the latest committed closure.
    act(() => {
      earlyUpdate(created!.id, { instructions: 'via captured action' });
    });
    await settle();

    expect(app().cases.find((c) => c.id === created!.id)?.instructions).toBe('via captured action');
    view.unmount();
  });
});



