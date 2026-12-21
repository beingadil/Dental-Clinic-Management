// @vitest-environment jsdom
/**
 * LAB-01 · lab contacts/addresses and pricing overrides bypassed
 * `contacts:edit` / `pricing:edit`.
 *
 * The six commands in AppContext mutated state with no permission check, so a
 * read-only Audit Checker could add or delete a clinic's contacts and its
 * contract prices (a money write - future cases bill from the override). The
 * command layer is the enforcement point; the UI gating is only a hint.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { caseTypesRepo, labAddressesRepo, labContactsRepo, labPricingOverridesRepo, labsRepo, usersRepo } from '../../src/db/repos';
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

const userWith = (permissions: string[]): UserProfile =>
  ({
    id: 'u-labperm',
    name: 'Lab Permission Fixture',
    username: 'labperm',
    email: 'labperm@localhost',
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

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);
  usersRepo.insert({
    id: 'u-labperm',
    username: 'labperm',
    email: 'labperm@localhost',
    name: 'Lab Permission Fixture',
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

const boot = async (permissions: string[]) => {
  authState.user = userWith(permissions);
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
/** One isolated clinic + product + contact/address/override, all in SQLite
 *  before boot so the provider hydrates them into state. */
const seedFixture = () => {
  seq += 1;
  const tag = `lab-perm-${seq}`;
  const ids = {
    lab: tag,
    product: `ct-${tag}`,
    product2: `ct2-${tag}`,
    contact: `lc-${tag}`,
    address: `la-${tag}`,
    override: `lpo-${tag}`,
  };
  labsRepo.insert({ id: ids.lab, name: `Permission Clinic ${seq}`, doctor_name: 'Dr Perm' });
  caseTypesRepo.insert({ id: ids.product, name: `Perm Crown ${seq}`, base_price: 1000 });
  caseTypesRepo.insert({ id: ids.product2, name: `Perm Bridge ${seq}`, base_price: 2000 });
  labContactsRepo.insert({
    id: ids.contact,
    lab_id: ids.lab,
    name: 'Seeded Contact',
    phone: '0300-0000000',
    email: 'contact@example.test',
    is_primary: 1,
  });
  labAddressesRepo.insert({
    id: ids.address,
    lab_id: ids.lab,
    type: 'billing',
    street: '1 Seeded Street',
    city: 'Lahore',
    state: 'Punjab',
    postal_code: '54000',
    country: 'PK',
    is_default: 1,
  });
  labPricingOverridesRepo.insert({
    id: ids.override,
    lab_id: ids.lab,
    case_type_id: ids.product,
    case_type_name: `Perm Crown ${seq}`,
    standard_price: 1000,
    custom_price: 900,
  });
  return ids;
};

describe('lab contact/address/pricing commands are permission-checked (LAB-01)', () => {
  it('a role without contacts:edit or pricing:edit cannot mutate any of the six collections', async () => {
    const ids = seedFixture();
    await boot(['dashboard:view', 'cases:view', 'clinics:view']);

    expect(() =>
      act(() => app().addLabContact({ lab_id: ids.lab, name: 'Sneaky', phone: 'x', email: 'x@x', is_primary: false })),
    ).toThrow(/permission/i);
    expect(() => act(() => app().deleteLabContact(ids.contact))).toThrow(/permission/i);
    expect(() =>
      act(() => app().addLabAddress({ lab_id: ids.lab, type: 'shipping', street: 'x', city: 'x', state: 'x', postal_code: 'x', country: 'x', is_default: false })),
    ).toThrow(/permission/i);
    expect(() => act(() => app().deleteLabAddress(ids.address))).toThrow(/permission/i);
    expect(() =>
      act(() => app().addPricingOverride({ lab_id: ids.lab, case_type_id: ids.product2, case_type_name: 'Perm Bridge', standard_price: 2000, custom_price: 1800 })),
    ).toThrow(/permission/i);
    expect(() => act(() => app().deletePricingOverride(ids.override))).toThrow(/permission/i);

    expect(app().labContacts.some((c) => c.id === ids.contact)).toBe(true);
    expect(app().labAddresses.some((a) => a.id === ids.address)).toBe(true);
    expect(app().pricingOverrides.some((p) => p.id === ids.override)).toBe(true);
    expect(app().labContacts.some((c) => c.name === 'Sneaky')).toBe(false);
  });

  it('a role holding contacts:edit and pricing:edit can add and delete through the same commands', async () => {
    const ids = seedFixture();
    await boot(['dashboard:view', 'cases:view', 'clinics:view', 'contacts:edit', 'pricing:edit']);

    act(() =>
      app().addLabContact({ lab_id: ids.lab, name: 'Allowed Contact', phone: '0311-1111111', email: 'ok@example.test', is_primary: false }),
    );
    const addedContact = app().labContacts.find((c) => c.name === 'Allowed Contact');
    expect(addedContact).toBeTruthy();
    act(() => app().deleteLabContact(addedContact!.id));
    expect(app().labContacts.some((c) => c.name === 'Allowed Contact')).toBe(false);
    act(() => app().deleteLabContact(ids.contact));
    expect(app().labContacts.some((c) => c.id === ids.contact)).toBe(false);

    act(() =>
      app().addLabAddress({ lab_id: ids.lab, type: 'shipping', street: '2 Allowed Street', city: 'Karachi', state: 'Sindh', postal_code: '74000', country: 'PK', is_default: false }),
    );
    const addedAddress = app().labAddresses.find((a) => a.street === '2 Allowed Street');
    expect(addedAddress).toBeTruthy();
    act(() => app().deleteLabAddress(addedAddress!.id));
    expect(app().labAddresses.some((a) => a.street === '2 Allowed Street')).toBe(false);
    act(() => app().deleteLabAddress(ids.address));
    expect(app().labAddresses.some((a) => a.id === ids.address)).toBe(false);

    act(() =>
      app().addPricingOverride({ lab_id: ids.lab, case_type_id: ids.product2, case_type_name: 'Perm Bridge', standard_price: 2000, custom_price: 1750 }),
    );
    const addedOverride = app().pricingOverrides.find((p) => p.case_type_id === ids.product2 && p.lab_id === ids.lab);
    expect(addedOverride?.custom_price).toBe(1750);
    expect(app().auditEvents.some((a) => a.action === 'PRICING_OVERRIDE_ADDED' && a.entity_id === addedOverride!.id)).toBe(true);
    act(() => app().deletePricingOverride(addedOverride!.id));
    expect(app().pricingOverrides.some((p) => p.id === addedOverride!.id)).toBe(false);
    expect(app().auditEvents.some((a) => a.action === 'PRICING_OVERRIDE_DELETED' && a.entity_id === addedOverride!.id)).toBe(true);
    act(() => app().deletePricingOverride(ids.override));
    expect(app().pricingOverrides.some((p) => p.id === ids.override)).toBe(false);
  });
});
