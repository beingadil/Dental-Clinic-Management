// @vitest-environment jsdom
/**
 * AUTH-18 · a privileged command must not inherit authority from a MISSING user.
 *
 * The guards used the shape `if (user && !can(user, ...))`: with `user = null`
 * the condition is false, so the check was skipped instead of failed. Any
 * background job, restore path or async continuation running while signed out
 * inherited full authority.
 *
 * The policy pinned here: a privileged command (delete / void / bulk money /
 * pricing / catalog identity) needs an accountable actor - either a signed-in
 * user the matrix allows, or an EXPLICIT `{ system: true }` from an internal
 * caller. Silence is a denial, and ordinary reads keep working.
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
    id: 'u-priv-admin',
    name: 'Privileged Admin',
    username: 'privadmin',
    email: 'privadmin@localhost',
    role: 'Super Admin',
    permissions: [],
    isSuperAdmin: true,
  }) as unknown as UserProfile;

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
  labsRepo.insert({ id: 'lab-priv', name: 'Privilege Clinic', doctor_name: 'Dr Priv' });
  usersRepo.insert({
    id: 'u-priv-admin',
    username: 'privadmin',
    email: 'privadmin@localhost',
    name: 'Privileged Admin',
    role: 'Super Admin',
    password_hash: 'x',
    password_salt: 'y',
  });
});

afterEach(() => {
  cleanup();
  latest = null;
  vi.clearAllMocks();
});

const boot = async (expectedUser: UserProfile | null) => {
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(app()).toBeTruthy());
  if (expectedUser) {
    await waitFor(() => expect(app().user).not.toBeNull());
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

let seq = 0;
const createCase = (): DentalCase => {
  seq += 1;
  let created: DentalCase | null = null;
  act(() => {
    created = app().addCase({
      patient_name: `Authority Patient ${seq}`,
      lab_id: 'lab-priv',
      lab_name: 'Privilege Clinic',
      case_type_id: 'ct-priv',
      case_type_name: 'Zirconia Crown',
      doctor_name: 'Dr Priv',
      selected_teeth: [11],
      shade: 'A2',
      delivery_date: '2026-12-31',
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
  return created!;
};

describe('AUTH-18 - privileged commands need an accountable actor', () => {
  it('denies a null user instead of skipping the check', async () => {
    authState.user = null;
    await boot(null);
    expect(app().user).toBeNull();

    const victim = createCase();
    const invoice = app().invoices.find((i) => i.case_id === victim.id)!;
    expect(invoice).toBeTruthy();

    // Reading is not privileged: the data stays available.
    expect(app().cases.some((c) => c.id === victim.id)).toBe(true);

    act(() => app().deleteCase(victim.id));
    expect(app().cases.some((c) => c.id === victim.id)).toBe(true);
    expect(app().toast?.message).toBe('Insufficient permission');
    expect(app().toast?.type).toBe('error');

    act(() => app().deleteInvoice(invoice.id));
    expect(app().invoices.some((i) => i.id === invoice.id)).toBe(true);

    expect(() => act(() => app().bulkMarkPaid([invoice.id]))).toThrow(/permission/i);

    expect(() => act(() => app().deleteLab('lab-priv'))).toThrow(/permission/i);
    expect(app().labs.some((l) => l.id === 'lab-priv')).toBe(true);
  });

  it('denies a null user for catalog identity and pricing deletes too', async () => {
    authState.user = null;
    await boot(null);

    act(() => app().addCaseType({ name: 'Authority Product', base_price: 100 } as never));
    const product = app().caseTypes.find((ct) => ct.name === 'Authority Product')!;
    expect(product).toBeTruthy();
    expect(() => act(() => app().deleteCaseType(product.id))).toThrow(/permission/i);
    expect(app().caseTypes.some((ct) => ct.id === product.id)).toBe(true);

    act(() =>
      app().addPricingOverride({
        lab_id: 'lab-priv',
        case_type_id: product.id,
        case_type_name: 'Authority Product',
        standard_price: 100,
        custom_price: 90,
      }),
    );
    const override = app().pricingOverrides.find((p) => p.case_type_id === product.id)!;
    expect(override).toBeTruthy();
    expect(() => act(() => app().deletePricingOverride(override.id))).toThrow(/permission/i);
    expect(app().pricingOverrides.some((p) => p.id === override.id)).toBe(true);
  });

  it('still runs an explicit system call with no user', async () => {
    authState.user = null;
    await boot(null);

    const victim = createCase();
    act(() => app().deleteCase(victim.id, { system: true }));

    expect(app().cases.some((c) => c.id === victim.id)).toBe(false);
    expect(app().invoices.some((i) => i.case_id === victim.id)).toBe(false);
  });

  it('still runs the commands for a signed-in administrator', async () => {
    authState.user = superAdmin();
    await boot(authState.user);

    const victim = createCase();
    const invoice = app().invoices.find((i) => i.case_id === victim.id)!;
    act(() => app().deleteInvoice(invoice.id));
    expect(app().invoices.some((i) => i.id === invoice.id)).toBe(false);

    act(() => app().deleteCase(victim.id));
    expect(app().cases.some((c) => c.id === victim.id)).toBe(false);
    expect(app().invoices.some((i) => i.case_id === victim.id)).toBe(false);
  });
});
