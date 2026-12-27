// @vitest-environment jsdom
/**
 * A full inbox holds up to 500 alerts. Only one page of rows is mounted, so a
 * slow laptop does not build 500 row trees with badges and action buttons.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import type { AppNotification } from '../../src/types';

const notes: AppNotification[] = Array.from({ length: 120 }, (_, i) => ({
  id: `n-${i + 1}`,
  type: 'status_change',
  title: `Alert ${i + 1}`,
  message: 'message',
  is_read: false,
  is_archived: false,
  created_at: '2026-12-01 09:00',
})) as AppNotification[];

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
    useApp: () => ({
      notifications: notes,
      markNotificationRead: vi.fn(),
      markNotificationUnread: vi.fn(),
      markAllNotificationsRead: vi.fn(),
      clearReadNotifications: vi.fn(),
      clearAllNotifications: vi.fn(),
      archiveNotification: vi.fn(),
      restoreNotification: vi.fn(),
      deleteNotification: vi.fn(),
      addNotification: vi.fn(),
      setCurrentView: vi.fn(),
      setSearchTerm: vi.fn(),
      cases: [],
      setSelectedCaseForModal: vi.fn(),
      user: { id: 'u', name: 'Admin', username: 'admin', email: 'a@b.c', role: 'Super Admin' },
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

import { NotificationsView } from '../../src/components/notifications/NotificationsView';

afterEach(cleanup);

describe('notifications pagination', () => {
  it('mounts only the current page and moves to the next page', () => {
    render(<NotificationsView />);

    expect(screen.getAllByText(/^Alert \d+$/)).toHaveLength(50);
    expect(screen.getByText('Alert 1')).toBeTruthy();
    expect(screen.queryByText('Alert 51')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));

    expect(screen.getAllByText(/^Alert \d+$/)).toHaveLength(50);
    expect(screen.getByText('Alert 51')).toBeTruthy();
    expect(screen.queryByText('Alert 1')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Page 3' }));

    expect(screen.getAllByText(/^Alert \d+$/)).toHaveLength(20);
    expect(screen.getByText('Alert 120')).toBeTruthy();
  });
});
