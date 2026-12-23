// @vitest-environment jsdom
/**
 * SHELL-05 · side effects inside setState updaters run more than once.
 *
 * React may invoke a state updater more than once for the same dispatch
 * (StrictMode does it on purpose to expose impurities; concurrent rendering
 * can replay it in production). `updateCase` minted notifications and fired
 * agent workflows inside `setCases(prev => prev.map(...))`, and `bulkMarkPaid`
 * pushed journals and audit rows into external arrays from inside
 * `setInvoices(...)`. One user action therefore produced duplicate
 * notifications, journals and audit rows.
 *
 * Rendered in StrictMode so the impurity is observable: after the fix the
 * updaters are pure and every side effect happens exactly once.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { casesRepo, labsRepo, qcInspectionsRepo, usersRepo } from '../../src/db/repos';
import type { DentalCase, UserProfile } from '../../src/types';

const authState = vi.hoisted(() => ({ user: null as unknown as UserProfile | null }));

vi.mock('../../src/context/hooks/useAuthDomain', async () => {
  const React = await import('react');
  return {
    useAuthDomain: (deps: { setUser: (u: UserProfile | null) => void }) => {
      React.useEffect(() => {
        deps.setUser(authState.user);
      }, [deps.setUser]);
      return {
        createInitialAdmin: async () => {},
        login: async () => true,
        logout: () => {},
        addUser: async () => undefined,
        updateUser: () => {},
        deleteUser: () => {},
        changePassword: async () => ({ success: false, message: '' }),
        setUserPermissions: () => {},
        setUserClinicScope: () => {},
        getBackupData: () => ({}),
        wipeAllData: () => {},
      };
    },
  };
});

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

const superAdmin = (): UserProfile =>
  ({
    id: 'u-purity-admin',
    name: 'Purity Admin',
    username: 'purityadmin',
    email: 'purityadmin@localhost',
    role: 'Super Admin',
    permissions: [],
    isSuperAdmin: true,
  }) as unknown as UserProfile;

const QC_CASE = 'case-purity-qc';

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);

  labsRepo.insert({ id: 'lab-purity', name: 'Purity Clinic', doctor_name: 'Dr Purity' });
  usersRepo.insert({
    id: 'u-purity-admin',
    username: 'purityadmin',
    email: 'purityadmin@localhost',
    name: 'Purity Admin',
    role: 'Super Admin',
    password_hash: 'x',
    password_salt: 'y',
  });

  // A case sitting in QC with a passing inspection: the one status move that
  // also mints a notification (`ready`/`delivered`).
  casesRepo.insert({
    id: QC_CASE,
    case_number: 'DS-8201',
    lab_id: 'lab-purity',
    lab_name: 'Purity Clinic',
    case_type_id: 'ct-purity',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Purity',
    selected_teeth: [11],
    shade: 'A2',
    delivery_date: '2026-12-20',
    received_date: '2026-12-01',
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    status: 'qc',
    archived_at: null,
  } as never);
  qcInspectionsRepo.insert({
    id: 'qc-purity-pass',
    case_id: QC_CASE,
    case_number: 'DS-8201',
    inspection_no: 1,
    kind: 'inspection',
    result: 'pass',
    inspector: 'QC Fixture',
    dedupe_key: 'inspection:case-purity-qc:1:pass',
    created_at: '2026-12-10 09:00',
  });
});

afterEach(() => {
  cleanup();
  latest = null;
  vi.clearAllMocks();
});

const boot = async () => {
  authState.user = superAdmin();
  render(
    <React.StrictMode>
      <AppProvider>
        <Probe />
      </AppProvider>
    </React.StrictMode>,
  );
  await waitFor(() => expect(app().user).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

describe('SHELL-05 - setState updaters are pure', () => {
  it('pushes one status notification per case update, not one per updater replay', async () => {
    await boot();

    const statusNotifications = () =>
      app().notifications.filter((n) => n.case_id === QC_CASE && n.type === 'status_change');
    expect(statusNotifications()).toHaveLength(0);

    act(() => app().updateCase(QC_CASE, { status: 'ready' }));

    expect(app().cases.find((c) => c.id === QC_CASE)!.status).toBe('ready');
    expect(statusNotifications()).toHaveLength(1);
  });

  it('posts one journal and one audit row per bulk-settled invoice', async () => {
    await boot();

    let created: DentalCase | null = null;
    act(() => {
      created = app().addCase({
        patient_name: 'Bulk Patient',
        lab_id: 'lab-purity',
        lab_name: 'Purity Clinic',
        case_type_id: 'ct-purity',
        case_type_name: 'Zirconia Crown',
        doctor_name: 'Dr Purity',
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
      } as unknown as Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>);
    });
    const invoice = app().invoices.find((i) => i.case_id === created!.id)!;
    expect(invoice).toBeTruthy();

    const journalsBefore = app().journalEntries.length;
    act(() => app().bulkMarkPaid([invoice.id]));

    expect(app().journalEntries.length - journalsBefore).toBe(1);
    expect(
      app().auditEvents.filter((a) => a.action === 'BULK_PAYMENT_RECORDED' && a.entity_id === invoice.id),
    ).toHaveLength(1);
    expect(app().invoices.find((i) => i.id === invoice.id)!.payments).toHaveLength(1);
  });
});
