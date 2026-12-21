// @vitest-environment jsdom
/**
 * QC-02 · the QC stream is append-only, so authorization must come first.
 *
 * The old order was: build the row, insert it into SQLite, then call
 * `updateCase` - which throws for a role without `case:edit`. A read-only
 * Audit Checker could therefore mint an immutable inspection row (feeding the
 * QC KPIs and the case's quality history) while the case status never moved
 * and no receipt was shown. Rows in this stream can never be edited or
 * deleted, so the check has to precede the write.
 *
 * The second half pins the failure atomicity: once authorized, the status is
 * applied before the row is appended, and a refused append (duplicate dedupe
 * key) must put the status back.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { casesRepo, labsRepo, qcInspectionsRepo, usersRepo } from '../../src/db/repos';
import type { CaseStatus, QcInspection, QcReceipt, UserProfile } from '../../src/types';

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

const userWith = (permissions: string[]): UserProfile =>
  ({
    id: 'u-qc',
    name: 'QC Fixture',
    username: 'qcfixture',
    email: 'qcfixture@localhost',
    role: 'Custom Role',
    permissions,
    isSuperAdmin: false,
  }) as unknown as UserProfile;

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

let seq = 0;
const seedCase = (status: CaseStatus): string => {
  seq += 1;
  const id = `case-qc-${seq}`;
  casesRepo.insert({
    id,
    case_number: `DS-9${String(seq).padStart(3, '0')}`,
    patient_name: `QC Patient ${seq}`,
    lab_id: 'lab-qc',
    lab_name: 'QC Clinic',
    case_type_id: 'ct-qc',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr QC',
    selected_teeth: [11],
    shade: 'A2',
    delivery_date: '2026-12-20',
    received_date: '2026-12-01',
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    status,
  });
  return id;
};

const statusOf = (id: string) => app().cases.find((c) => c.id === id)!.status;

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
  labsRepo.insert({ id: 'lab-qc', name: 'QC Clinic', doctor_name: 'Dr QC' });
  usersRepo.insert({
    id: 'u-qc',
    username: 'qcfixture',
    email: 'qcfixture@localhost',
    name: 'QC Fixture',
    role: 'Custom Role',
    password_hash: 'x',
    password_salt: 'y',
  });
});

beforeEach(() => {
  latest = null;
  engine.run('DELETE FROM qc_inspections');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const boot = async () => {
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(app().user).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

describe('recordQcCase authorization', () => {
  it('refuses a read-only role before writing an immutable row or moving the status', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view']);
    const caseId = seedCase('qc');
    await boot();

    let receipt: QcReceipt | undefined;
    act(() => {
      receipt = app().recordQcCase({ action: 'record', case_id: caseId, result: 'pass' });
    });

    expect(receipt!.inspection).toBeUndefined();
    expect(receipt!.notified).toBe(false);
    expect(app().qcInspections).toHaveLength(0);
    expect(qcInspectionsRepo.count()).toBe(0);
    expect(statusOf(caseId)).toBe('qc');
    expect(app().toast?.message).toBe('Insufficient permission');
    expect(app().toast?.type).toBe('error');
  });

  it('still records a pass for a role that may edit cases, and moves the status', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view', 'case:edit']);
    const caseId = seedCase('qc');
    await boot();

    let receipt: QcReceipt | undefined;
    act(() => {
      receipt = app().recordQcCase({ action: 'record', case_id: caseId, result: 'pass' });
    });

    expect(receipt!.inspection).toBeDefined();
    expect(app().qcInspections).toHaveLength(1);
    expect(qcInspectionsRepo.count()).toBe(1);
    expect(statusOf(caseId)).toBe('ready');
  });

  it('puts the status back when the append is refused as a duplicate', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view', 'case:edit']);
    const caseId = seedCase('qc');
    await boot();

    /* The row exists in SQLite but not in state (a stale mirror): the append
       fails on the UNIQUE dedupe key AFTER the status was applied. */
    const existing: QcInspection = {
      id: 'qc-existing',
      case_id: caseId,
      case_number: `DS-9${String(seq).padStart(3, '0')}`,
      inspection_no: 1,
      kind: 'inspection',
      result: 'pass',
      reason_code: null,
      reason_text: null,
      checklist: null,
      inspector: 'Seed',
      notes: null,
      supersedes_id: null,
      dedupe_key: `inspection:${caseId}:1:pass`,
      created_at: '2026-12-19 09:00',
    };
    qcInspectionsRepo.insert(existing);

    let receipt: QcReceipt | undefined;
    act(() => {
      receipt = app().recordQcCase({ action: 'record', case_id: caseId, result: 'pass' });
    });

    expect(receipt!.inspection).toBeUndefined();
    expect(statusOf(caseId)).toBe('qc');
    expect(app().qcInspections).toHaveLength(0);
    expect(qcInspectionsRepo.count()).toBe(1);
    expect(app().toast?.message).toMatch(/already recorded/i);
  });
});
