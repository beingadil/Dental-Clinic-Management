// @vitest-environment jsdom
/**
 * CASE-13 · deleting a catalog product left cases and invoices pointing at an
 * identity that no longer exists.
 *
 * `deleteCaseType` only checked `catalog:edit` and then filtered the product
 * out of state. Every case (and its invoice snapshot) that kept the dead
 * `case_type_id` became unrepairable: no selector can show the product, and
 * `syncCore` rebuilds `case_types` from state, so the row is really gone.
 *
 * The command must refuse while anything still references the product, and the
 * refusal must be non-destructive. The supported reassign path is `updateCase`
 * with a new product identity - it already syncs the invoice copy.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { labsRepo, usersRepo } from '../../src/db/repos';
import type { CaseType, DentalCase, UserProfile } from '../../src/types';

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

const superAdmin = (): UserProfile =>
  ({
    id: 'u-cat',
    name: 'Catalog Fixture',
    username: 'catfixture',
    email: 'catfixture@localhost',
    role: 'Super Admin',
    permissions: [],
    isSuperAdmin: true,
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
  labsRepo.insert({ id: 'lab-cat', name: 'Catalog Clinic', doctor_name: 'Dr Catalog' });
  usersRepo.insert({
    id: 'u-cat',
    username: 'catfixture',
    email: 'catfixture@localhost',
    name: 'Catalog Fixture',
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

const boot = async () => {
  authState.user = superAdmin();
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

let seq = 0;
const makeProduct = async (name: string): Promise<CaseType> => {
  // addCaseType mints `ct-${Date.now()}` and returns nothing; space calls out
  // so two products in one test cannot collide on the same millisecond, then
  // read the product back by its unique name.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  act(() => {
    app().addCaseType({ name, base_price: 1200 });
  });
  const made = app().caseTypes.find((ct) => ct.name === name);
  if (!made) throw new Error(`addCaseType did not register ${name}`);
  return made;
};

const makeCase = (product: CaseType): DentalCase => {
  seq += 1;
  let created: DentalCase | null = null;
  act(() => {
    created = app().addCase({
      patient_name: `Catalog Patient ${seq}`,
      lab_id: 'lab-cat',
      lab_name: 'Catalog Clinic',
      case_type_id: product.id,
      case_type_name: product.name,
      doctor_name: 'Dr Catalog',
      selected_teeth: [11],
      shade: 'A2',
      delivery_date: '2026-12-20',
      received_date: '2026-12-01',
      priority: 'normal',
      price: 1200,
      discount: 0,
      final_price: 1200,
      instructions: '',
      photo_url: '',
      status: 'received',
    } as unknown as Omit<DentalCase, 'id' | 'case_number' | 'created_at' | 'updated_at' | 'history'>);
  });
  return created!;
};

/** Every case and invoice product identity must resolve to a live product. */
const expectNoDanglingProduct = () => {
  const live = new Set(app().caseTypes.map((ct) => ct.id));
  for (const c of app().cases) {
    expect(live.has(c.case_type_id), `case ${c.case_number} points at ${c.case_type_id}`).toBe(true);
  }
  for (const i of app().invoices) {
    if (i.case_type_id) {
      expect(live.has(i.case_type_id), `invoice ${i.invoice_number} points at ${i.case_type_id}`).toBe(true);
    }
  }
};

describe('deleteCaseType refuses while a case or invoice references the product (CASE-13)', () => {
  it('blocks the delete, keeps the product, and leaves no dangling case/invoice', async () => {
    await boot();
    const product = await makeProduct('Referenced Zirconia');
    const patientCase = makeCase(product);

    expect(app().invoices.some((i) => i.case_id === patientCase.id && i.case_type_id === product.id)).toBe(true);

    expect(() => act(() => app().deleteCaseType(product.id))).toThrow(/reassign/i);

    // The refusal is non-destructive and nothing points at a dead identity.
    expect(app().caseTypes.some((ct) => ct.id === product.id)).toBe(true);
    expect(app().cases.find((c) => c.id === patientCase.id)?.case_type_id).toBe(product.id);
    expectNoDanglingProduct();
  });

  it('allows the delete after the case is reassigned to another product', async () => {
    await boot();
    const oldProduct = await makeProduct('Old Product');
    const newProduct = await makeProduct('New Product');
    const patientCase = makeCase(oldProduct);

    act(() => {
      app().updateCase(patientCase.id, {
        case_type_id: newProduct.id,
        case_type_name: newProduct.name,
      });
    });

    // The invoice snapshot follows the case, so the old product is now free.
    expect(app().invoices.find((i) => i.case_id === patientCase.id)?.case_type_id).toBe(newProduct.id);

    act(() => app().deleteCaseType(oldProduct.id));

    expect(app().caseTypes.some((ct) => ct.id === oldProduct.id)).toBe(false);
    expectNoDanglingProduct();
  });

  it('still deletes an unreferenced product', async () => {
    await boot();
    const spare = await makeProduct('Unreferenced Product');

    act(() => app().deleteCaseType(spare.id));

    expect(app().caseTypes.some((ct) => ct.id === spare.id)).toBe(false);
  });
});
