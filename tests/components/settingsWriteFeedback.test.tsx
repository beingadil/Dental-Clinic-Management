// @vitest-environment jsdom
/**
 * 08-006: the settings forms announced success for writes that were rejected
 * or failed. A one-character password reset flashed "reset successfully" while
 * useAuthDomain had refused it; an add-user whose write returned nothing still
 * closed its dialog with "created successfully"; the account form flashed
 * success before its profile write had settled.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';

const app = vi.hoisted(() => ({
  addUser: vi.fn(),
  updateUser: vi.fn(),
  changePassword: vi.fn(),
  logout: vi.fn(),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    user: { id: 'u-admin', name: 'Admin', username: 'admin', email: 'admin@lab.local', role: 'Super Admin' },
    users: [
      { id: 'u-admin', name: 'Admin', username: 'admin', email: 'admin@lab.local', role: 'Super Admin', isSuperAdmin: true },
      { id: 'u-1', name: 'Usman Tech', username: 'usman', email: 'usman@lab.local', role: 'Clinic Entry Manager' },
    ],
    labs: [],
    roles: [{ id: 'r1', name: 'Clinic Entry Manager', description: '', permissions: [], is_system: true }],
    addUser: app.addUser,
    updateUser: app.updateUser,
    deleteUser: vi.fn(),
    setUserClinicScope: vi.fn(),
    setUserPermissions: vi.fn(),
    addRole: vi.fn(),
    updateRole: vi.fn(),
    deleteRole: vi.fn(),
    changePassword: app.changePassword,
    logout: app.logout,
  }),
};
  return {
    ...__app,
    useAppData: __app.useAppData ?? __app.useApp,
    useAppCases: __app.useAppCases ?? __app.useAppData ?? __app.useApp,

    useAppBilling: __app.useAppBilling ?? __app.useAppData ?? __app.useApp,

    useAppLabs: __app.useAppLabs ?? __app.useAppData ?? __app.useApp,

    useAppNotifications: __app.useAppNotifications ?? __app.useAppData ?? __app.useApp,

    useAppAudit: __app.useAppAudit ?? __app.useAppData ?? __app.useApp,

    useAppCascade: __app.useAppCascade ?? __app.useAppData ?? __app.useApp,

    useAppSettings: __app.useAppSettings ?? __app.useAppData ?? __app.useApp,

    useAppAuth: __app.useAppAuth ?? __app.useApp,
    useAppActions: __app.useAppActions ?? __app.useApp,
    useAppUi: __app.useAppUi ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { UsersTab } from '../../src/components/settings/UsersTab';
import { AccountTab } from '../../src/components/settings/AccountTab';

afterEach(() => {
  cleanup();
  app.addUser.mockReset();
  app.updateUser.mockReset();
  app.changePassword.mockReset();
  app.logout.mockReset();
});

describe('user writes (08-006)', () => {
  it('keeps the reset dialog open with the error when the password is rejected', async () => {
    app.updateUser.mockResolvedValue(undefined);
    render(<UsersTab />);

    fireEvent.click(screen.getByTitle('Reset Password'));
    fireEvent.change(screen.getByPlaceholderText('Enter new password'), { target: { value: 'a' } });
    fireEvent.click(screen.getByRole('button', { name: /Update Password/ }));

    expect(await screen.findByText(/at least 8 characters/i)).toBeTruthy();
    expect(app.updateUser).not.toHaveBeenCalled();
    expect(screen.queryByText(/password reset successfully/i)).toBeNull();
    // The dialog is still there, with the value the operator can correct.
    expect(screen.getByPlaceholderText('Enter new password')).toBeTruthy();
  });

  it('closes the reset dialog and flashes success only after the write resolves', async () => {
    app.updateUser.mockResolvedValue(undefined);
    render(<UsersTab />);

    fireEvent.click(screen.getByTitle('Reset Password'));
    fireEvent.change(screen.getByPlaceholderText('Enter new password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Update Password/ }));

    await waitFor(() => expect(app.updateUser).toHaveBeenCalledWith('u-1', { password: 'password123' }));
    expect(await screen.findByText(/password reset successfully/i)).toBeTruthy();
    expect(screen.queryByPlaceholderText('Enter new password')).toBeNull();
  });

  it('keeps the add-user dialog open when the write returns nothing', async () => {
    app.addUser.mockResolvedValue(undefined);
    render(<UsersTab />);

    fireEvent.click(screen.getByRole('button', { name: /Add New User/ }));
    fireEvent.change(screen.getByPlaceholderText('e.g. Usman Tech'), { target: { value: 'New Person' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. usman'), { target: { value: 'newperson' } });
    fireEvent.change(screen.getByPlaceholderText('Set initial password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Create User/ }));

    await waitFor(() => expect(app.addUser).toHaveBeenCalled());
    expect(await screen.findByText(/could not create/i)).toBeTruthy();
    expect(screen.queryByText(/created successfully/i)).toBeNull();
    // Dialog still open for a correction.
    expect(screen.getByRole('button', { name: /Create User/ })).toBeTruthy();
  });

  it('closes the add-user dialog and flashes success when the user was created', async () => {
    app.addUser.mockResolvedValue({ id: 'u-2', name: 'New Person', username: 'newperson' });
    render(<UsersTab />);

    fireEvent.click(screen.getByRole('button', { name: /Add New User/ }));
    fireEvent.change(screen.getByPlaceholderText('e.g. Usman Tech'), { target: { value: 'New Person' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. usman'), { target: { value: 'newperson' } });
    fireEvent.change(screen.getByPlaceholderText('Set initial password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Create User/ }));

    expect(await screen.findByText(/created successfully/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create User/ })).toBeNull();
  });
});

describe('account form (08-006)', () => {
  it('does not announce success before the profile write settles', async () => {
    let settle!: () => void;
    app.updateUser.mockImplementationOnce(
      () => new Promise<void>((resolve) => { settle = resolve; }),
    );
    render(<AccountTab />);

    fireEvent.click(screen.getByRole('button', { name: /Edit/ }));
    fireEvent.click(screen.getByRole('button', { name: /Save Profile Changes/ }));

    // The write is still pending: no success yet.
    expect(screen.queryByText(/updated successfully/i)).toBeNull();

    await act(async () => { settle(); });
    expect(await screen.findByText(/updated successfully/i)).toBeTruthy();
  });
});
