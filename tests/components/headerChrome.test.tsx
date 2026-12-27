// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

/**
 * Header chrome regressions (SHELL-06, SHELL-19 header half, SHELL-21 header half).
 *
 * SHELL-06: the outside-click listener used to be added and removed in the same
 * effect body, so the notification and account menus never closed when the
 * operator clicked elsewhere. A mousedown outside must dismiss them.
 */

const app = vi.hoisted(() => ({
  setCurrentView: vi.fn(),
  setSidebarOpen: vi.fn(),
  updateUserPreferences: vi.fn(),
  userPreferences: { theme_mode: 'light' as string },
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    user: { id: 'u-1', name: 'Adil Shah', role: 'Super Admin', email: 'adil@example.com' },
    logout: vi.fn(),
    notifications: [
      {
        id: 'n-1',
        title: 'Overdue case',
        message: 'DS-0001 is past its delivery date',
        type: 'overdue_case',
        created_at: '2026-12-01',
        is_read: false,
      },
    ],
    unreadCount: 1,
    markNotificationRead: vi.fn(),
    markAllNotificationsRead: vi.fn(),
    sidebarOpen: false,
    setSidebarOpen: app.setSidebarOpen,
    setCurrentView: app.setCurrentView,
    searchTerm: '',
    setSearchTerm: vi.fn(),
    cases: [],
    labs: [],
    invoices: [],
    brandingSettings: { appName: 'Dental Solutions', logoUrl: null },
    setSelectedCaseForModal: vi.fn(),
    userPreferences: app.userPreferences,
    updateUserPreferences: app.updateUserPreferences,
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
    useAppSearch: __app.useAppSearch ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { Header } from '../../src/components/common/Header';

afterEach(() => {
  cleanup();
  app.setCurrentView.mockClear();
  app.updateUserPreferences.mockClear();
});

const bell = () => screen.getByRole('button', { name: /^notifications/i });
const account = () => screen.getByRole('button', { name: 'Account menu' });

describe('Header menus (SHELL-06)', () => {
  it('closes the notification menu on a mousedown outside it', () => {
    render(<Header />);
    fireEvent.click(bell());
    expect(screen.getByText('Overdue case')).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Overdue case')).toBeNull();
  });

  it('closes the account menu on a mousedown outside it', () => {
    render(<Header />);
    fireEvent.click(account());
    expect(screen.getByText('Settings & preferences')).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Settings & preferences')).toBeNull();
  });

  it('keeps a menu open when the mousedown is inside it', () => {
    render(<Header />);
    fireEvent.click(bell());
    fireEvent.mouseDown(screen.getByText('Overdue case'));
    expect(screen.getByText('Overdue case')).toBeTruthy();
  });
});

describe('Header search combobox (SHELL-19)', () => {
  it('controls a dialog-shaped results panel, not a listbox of non-options', () => {
    render(<Header />);
    const input = screen.getByRole('combobox', { name: /search cases/i });
    fireEvent.focus(input);

    const popup = document.getElementById(input.getAttribute('aria-controls') || '');
    expect(popup).toBeTruthy();
    // A listbox may only contain options/groups. This popup holds headings,
    // suggestion buttons and grouped result sections, so it is a dialog.
    expect(popup!.getAttribute('role')).toBe('dialog');
  });
});

describe('Header theme switch (SHELL-21)', () => {
  it('is in the header at every width, not hidden below sm', () => {
    render(<Header />);
    const group = screen.getByRole('radiogroup', { name: 'Interface theme' });
    // The old wrapper was `hidden sm:block`, which removed the control (and its
    // keyboard access) from phone-width windows entirely.
    expect(group.closest('.hidden')).toBeNull();
  });
});
