// @vitest-environment jsdom
/**
 * SHELL-02 - the session lock is a real modal, not a tinted overlay.
 *
 * The regressions pinned here are the ones the audit found by hand:
 * Tab walked out into the rail behind the lock, Escape closed nothing but
 * nothing stopped it either, toasts at z-[9999] painted above the lock, and
 * a screen-reader cursor could still read the shell underneath.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const { MOCK } = vi.hoisted(() => ({
  MOCK: {
    user: { id: 'u1', name: 'Ada', username: 'ada' },
    toast: { id: 't1', message: 'Payment received for INV-1', type: 'info' as const },
    hideToast: vi.fn(),
  },
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({ user: MOCK.user, toast: MOCK.toast, hideToast: MOCK.hideToast }),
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

vi.mock('../../src/db/crypto', () => ({ verifyPassword: vi.fn(async () => true) }));

vi.mock('../../src/db/repos', () => ({
  usersRepo: { byId: vi.fn(() => ({ id: 'u1', password_hash: 'hash', is_active: 1 })) },
  auditRepo: { log: vi.fn() },
}));

vi.mock('../../src/db/atRestSession', () => ({
  ensureUserKey: vi.fn(async () => true),
  lockAtRest: vi.fn(),
  unlockAtRest: vi.fn(async () => 'ok'),
}));

import { LockScreen } from '../../src/components/common/LockScreen';
import { GlobalToast } from '../../src/components/common/GlobalToast';
import { auditRepo, usersRepo } from '../../src/db/repos';
import { unlockAtRest } from '../../src/db/atRestSession';

/** The shell the lock covers: a focusable app behind it and a toast above it. */
const Shell = () => (
  <div id="root">
    <button type="button">Behind the lock</button>
    <GlobalToast />
    <LockScreen />
  </div>
);

/** Numeric value of a Tailwind `z-[N]` class, for stacking comparisons. */
const zIndexOf = (el: Element | null): number => {
  const cls = Array.from(el?.classList ?? []).find((c) => /^z-\[\d+\]$/.test(c));
  return cls ? Number(cls.slice(3, -1)) : 0;
};

beforeEach(() => {
  // The idle timer writes this flag; setting it boots straight into the lock.
  sessionStorage.setItem('dsw_locked', '1');
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
});

describe('LockScreen (SHELL-02)', () => {
  it('renders as a modal dialog with an accessible name', () => {
    render(<Shell />);

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBe('lock-screen-title');
    expect(screen.getByRole('heading', { name: 'Session locked' })).toBeTruthy();
  });

  it('portals above every overlay in the shell', () => {
    render(<Shell />);

    const dialog = screen.getByRole('dialog');
    const lockLayer = dialog.parentElement!;
    const toastLayer = document.querySelector('aside[aria-label="Notification"]')!;

    expect(lockLayer.classList.contains('z-[10000]')).toBe(true);
    expect(zIndexOf(lockLayer)).toBeGreaterThan(zIndexOf(toastLayer));
    // A portal, not a child of the shell it is hiding.
    expect(document.getElementById('root')!.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
  });

  it('traps Tab inside the lock', () => {
    render(<Shell />);

    const input = screen.getByPlaceholderText('Your password');
    expect(document.activeElement).toBe(input);

    // Focus that escaped to the document is pulled back on the next Tab.
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
    outside.remove();

    // With the submit enabled: Tab wraps last -> first, shift-Tab first -> last.
    fireEvent.change(input, { target: { value: 'secret-pass' } });
    const unlock = screen.getByRole('button', { name: 'Unlock' });
    unlock.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(unlock);
  });

  it('ignores Escape - the password is the only way out', () => {
    render(<Shell />);

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(sessionStorage.getItem('dsw_locked')).toBe('1');
  });

  it('marks the shell inert and hidden from assistive tech while locked', () => {
    render(<Shell />);

    const root = document.getElementById('root')!;
    expect(root.hasAttribute('inert')).toBe(true);
    expect(root.getAttribute('aria-hidden')).toBe('true');
    // The shell is gone from the accessibility tree, not merely painted over.
    expect(screen.queryByRole('button', { name: 'Behind the lock' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Behind the lock', hidden: true })).toBeTruthy();
  });

  it('lifts the inert shell when the lock unmounts', () => {
    const { unmount } = render(<Shell />);
    const root = document.getElementById('root')!;
    expect(root.hasAttribute('inert')).toBe(true);

    unmount();

    expect(root.hasAttribute('inert')).toBe(false);
    expect(root.hasAttribute('aria-hidden')).toBe(false);
  });

  it('renders nothing and leaves the shell alone when not locked', () => {
    sessionStorage.clear();
    render(<Shell />);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.getElementById('root')!.hasAttribute('inert')).toBe(false);
  });

  it('refuses to unlock a disabled account, even with the right password', async () => {
    // is_active = 0: the login path already refuses this row; the lock must too,
    // or a disable would only bite on the next sign-in, not on this session.
    vi.mocked(usersRepo.byId).mockReturnValueOnce({
      id: 'u1', password_hash: 'hash', is_active: 0,
    } as ReturnType<typeof usersRepo.byId>);

    render(<Shell />);
    fireEvent.change(screen.getByPlaceholderText('Your password'), {
      target: { value: 'secret-pass' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    expect(await screen.findByText(/account is disabled/i)).toBeTruthy();
    // Still locked: the overlay is up and the session flag was not cleared.
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(sessionStorage.getItem('dsw_locked')).toBe('1');
    // The database key was never asked for.
    expect(unlockAtRest).not.toHaveBeenCalled();
    // The refusal is audited like a failed unlock.
    expect(auditRepo.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auth.lock.failed', reason: 'inactive_account' }),
    );
  });

  it('still unlocks an active account with the right password', async () => {
    render(<Shell />);
    fireEvent.change(screen.getByPlaceholderText('Your password'), {
      target: { value: 'secret-pass' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sessionStorage.getItem('dsw_locked')).toBeNull();
    expect(unlockAtRest).toHaveBeenCalledWith('ada', 'secret-pass');
  });
});
