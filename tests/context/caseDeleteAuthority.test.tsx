// @vitest-environment jsdom
/**
 * BILL-20 (remainder) · deleting a case voids its invoice.
 *
 * `deleteCase` removed the linked invoice and its issuance journal behind only
 * a `case:delete` check, while `deleteInvoice` itself requires `invoice:void`.
 * A role holding `case:delete` but not `invoice:void` could therefore void
 * money records from the case editor. The case path must ask for the same
 * authority whenever it is about to void an invoice.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { labsRepo, usersRepo } from '../../src/db/repos';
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

const userWith = (permissions: string[], superAdmin = false): UserProfile =>
  ({
    id: 'u-del',
    name: 'Delete Fixture',
    username: 'delfixture',
    email: 'delfixture@localhost',
    role: superAdmin ? 'Super Admin' : 'Custom Role',
    permissions,
    isSuperAdmin: superAdmin,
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

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
  labsRepo.insert({ id: 'lab-del', name: 'Delete Clinic', doctor_name: 'Dr Del' });
  usersRepo.insert({
    id: 'u-del',
    username: 'delfixture',
    email: 'delfixture@localhost',
    name: 'Delete Fixture',
    role: 'Custom Role',
    password_hash: 'x',
    password_salt: 'y',
  });
});

afterEach(() => {
  cleanup();
  latest = null;
  vi.clearAllMocks();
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

let created = 0;
const createCase = (): DentalCase => {
  created += 1;
  let result: DentalCase | null = null;
  act(() => {
    result = app().addCase({
      patient_name: `Delete Patient ${created}`,
      lab_id: 'lab-del',
      lab_name: 'Delete Clinic',
      case_type_id: 'ct-del',
      case_type_name: 'Zirconia Crown',
      doctor_name: 'Dr Del',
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
  return result!;
};

describe('deleteCase requires invoice:void when it voids an invoice', () => {
  it('refuses a role with case:delete but no invoice:void, keeping the money records', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view', 'case:create', 'case:edit', 'case:delete']);
    await boot();
    const victim = createCase();
    expect(app().invoices.some((i) => i.case_id === victim.id)).toBe(true);

    act(() => app().deleteCase(victim.id));

    expect(app().cases.find((c) => c.id === victim.id)).toBeTruthy();
    expect(app().invoices.some((i) => i.case_id === victim.id)).toBe(true);
    expect(app().toast?.message).toMatch(/void invoice/i);
    expect(app().toast?.type).toBe('error');
  });

  it('lets a Super Admin (who holds invoice:void) delete the case and its invoice', async () => {
    authState.user = userWith([], true);
    await boot();
    const victim = createCase();

    act(() => app().deleteCase(victim.id));

    expect(app().cases.find((c) => c.id === victim.id)).toBeFalsy();
    expect(app().invoices.some((i) => i.case_id === victim.id)).toBe(false);
  });
});
