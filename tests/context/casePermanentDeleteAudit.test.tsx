// @vitest-environment jsdom
/**
 * BILL-20 (remainder) · permanently deleting an archived case must leave a
 * case-level audit row.
 *
 * `deleteCasePermanently` removed the case, its notes, attachments and QC rows
 * and nothing else. The only record that the case ever existed was the row that
 * was deleted - unlike `deleteCase`, which voids the invoice with an audit
 * entry, and `deleteLab`, which writes CLINIC_DELETED before the cascade.
 * A permanent delete is the one case action that cannot be undone, so the trail
 * has to outlive the data.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { casesRepo, caseNotesRepo, attachmentsRepo, labsRepo, usersRepo } from '../../src/db/repos';
import type { UserProfile } from '../../src/types';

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

const CASE_ID = 'case-permanent-audit';

const admin = (): UserProfile =>
  ({
    id: 'u-audit-admin',
    name: 'Audit Admin',
    username: 'auditadmin',
    email: 'auditadmin@localhost',
    role: 'Super Admin',
    permissions: [],
    isSuperAdmin: true,
  }) as unknown as UserProfile;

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
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);

  labsRepo.insert({ id: 'lab-audit', name: 'Audit Clinic', doctor_name: 'Dr Audit' });
  usersRepo.insert({
    id: 'u-audit-admin',
    username: 'auditadmin',
    email: 'auditadmin@localhost',
    name: 'Audit Admin',
    role: 'Super Admin',
    password_hash: 'x',
    password_salt: 'y',
  });
  casesRepo.insert({
    id: CASE_ID,
    case_number: 'DS-8801',
    patient_name: 'Retained Patient',
    lab_id: 'lab-audit',
    lab_name: 'Audit Clinic',
    case_type_id: 'ct-audit',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Audit',
    selected_teeth: [11],
    shade: 'A2',
    material: 'Zirconia',
    delivery_date: '2026-12-20',
    received_date: '2026-12-01',
    priority: 'normal',
    price: 1500,
    discount: 0,
    final_price: 1500,
    status: 'delivered',
    archived_at: '2026-12-10 10:00',
  });
  caseNotesRepo.insert({ case_id: CASE_ID, note_text: 'clinical note that goes with it', author: 'Seed' });
  attachmentsRepo.insert({
    id: 'att-audit-1',
    entity_type: 'case',
    entity_id: CASE_ID,
    original_filename: 'scan.png',
    stored_filename: 'scan.png',
    mime_type: 'image/png',
    storage_path: 'attachments/scan.png',
    uploaded_by: 'Seed',
  });
});

afterEach(() => {
  cleanup();
  latest = null;
});

describe('BILL-20 - permanent case deletion writes a case-level audit row', () => {
  it('records who deleted which case, and what went with it, before the row disappears', async () => {
    authState.user = admin();
    render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    await waitFor(() => expect(app().user).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(app().cases.some((c) => c.id === CASE_ID)).toBe(true);
    act(() => app().deleteCasePermanently(CASE_ID));

    expect(app().cases.some((c) => c.id === CASE_ID)).toBe(false);
    const row = app().auditEvents.find((e) => e.action === 'CASE_PERMANENTLY_DELETED' && e.entity_id === CASE_ID);
    expect(row).toBeTruthy();
    expect(row!.entity_type).toBe('case');
    expect(row!.entity_ref).toBe('DS-8801');
    expect(row!.actor).toBe('Audit Admin');
    expect(row!.old_state).toMatchObject({
      case_number: 'DS-8801',
      patient_name: 'Retained Patient',
      status: 'delivered',
    });
    // The note and the attachment are part of what the delete destroyed.
    expect(row!.notes).toMatch(/1 note/);
    expect(row!.notes).toMatch(/1 attachment/);
  });
});
