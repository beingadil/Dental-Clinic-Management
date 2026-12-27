// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

/**
 * SHELL-09: below `lg` the rail is a drawer. It used to be an always-mounted
 * aside translated off-screen with `-translate-x-full` - a transform does not
 * remove anything from the tab order, so keyboard users tabbed through ~20
 * invisible rail controls before reaching the page, and a screen reader
 * announced the hidden drawer as if it were visible. When open there was no
 * Escape, no focus move and no trap.
 */

const shell = vi.hoisted(() => ({
  sidebarOpen: false,
  setSidebarOpen: vi.fn(),
  setCurrentView: vi.fn(),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    currentView: 'dashboard',
    setCurrentView: shell.setCurrentView,
    sidebarOpen: shell.sidebarOpen,
    setSidebarOpen: shell.setSidebarOpen,
    unreadCount: 0,
    overdueCount: 0,
    invoices: [],
    brandingSettings: { appName: 'Dental Solutions', logoUrl: null, tagline: '' },
    user: { id: 'u-1', role: 'Super Admin', isSuperAdmin: true },
  }),
  navActionFor: () => 'dashboard:view',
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

import { Sidebar } from '../../src/components/common/Sidebar';

const setViewport = (desktop: boolean) => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes('min-width: 1024px') ? desktop : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
};

beforeEach(() => {
  shell.sidebarOpen = false;
  shell.setSidebarOpen.mockClear();
  setViewport(false);
});

afterEach(cleanup);

const rail = () => document.querySelector('aside') as HTMLElement;

describe('mobile navigation drawer (SHELL-09)', () => {
  it('is inert and hidden from assistive tech while closed on small screens', () => {
    render(<Sidebar />);
    expect(rail().hasAttribute('inert')).toBe(true);
    expect(rail().getAttribute('aria-hidden')).toBe('true');
  });

  it('stays fully interactive on desktop even when the drawer state is closed', () => {
    setViewport(true);
    render(<Sidebar />);
    expect(rail().hasAttribute('inert')).toBe(false);
    expect(rail().getAttribute('aria-hidden')).toBeNull();
  });

  it('moves focus into the drawer when opened', () => {
    shell.sidebarOpen = true;
    render(<Sidebar />);
    expect(rail().hasAttribute('inert')).toBe(false);
    expect(rail().contains(document.activeElement)).toBe(true);
  });

  it('closes on Escape while open', () => {
    shell.sidebarOpen = true;
    render(<Sidebar />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(shell.setSidebarOpen).toHaveBeenCalledWith(false);
  });

  it('keeps Tab inside the open drawer', () => {
    shell.sidebarOpen = true;
    render(<Sidebar />);
    const focusables = Array.from(
      rail().querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    expect(first).toBeTruthy();
    expect(last).not.toBe(first);

    last.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });
});
