// @vitest-environment jsdom
/**
 * 08-018: an escalated unpaid invoice vanished from the "Invoices & Billing"
 * tab and its badge - exactly when it was most urgent - because the tab only
 * accepted `unpaid_invoice`.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import type { AppNotification } from '../../src/types';

const note = (over: Partial<AppNotification>): AppNotification =>
  ({
    id: 'n1',
    type: 'unpaid_invoice',
    title: 'Payment Due',
    message: 'message',
    is_read: false,
    is_archived: false,
    created_at: '2026-12-01 09:00',
    ...over,
  }) as AppNotification;

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    notifications: [
      note({ id: 'n-unpaid', type: 'unpaid_invoice', title: 'Payment Due — INV-0001' }),
      note({ id: 'n-esc', type: 'escalation', title: 'Escalated — INV-0002' }),
      note({ id: 'n-status', type: 'status_change', title: 'Status updated' }),
    ],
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

describe('Invoices & Billing tab (08-018)', () => {
  it('lists escalation alerts together with unpaid invoices', () => {
    render(<NotificationsView />);

    fireEvent.click(screen.getByRole('button', { name: /Invoices & Billing/ }));

    expect(screen.getByText('Payment Due — INV-0001')).toBeTruthy();
    expect(screen.getByText('Escalated — INV-0002')).toBeTruthy();
    expect(screen.queryByText('Status updated')).toBeNull();
  });
});
