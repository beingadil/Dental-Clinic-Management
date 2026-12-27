// @vitest-environment jsdom
/**
 * SHELL-02 remainder - the lock must reach the microphone.
 *
 * LockScreen keeps the lock in its own state, but the always-on mic and the
 * push-to-talk recorder live in VoiceShell, a sibling in the same window. The
 * lock therefore has to announce itself on `window` (same-document), both when
 * it engages (idle timer) and when it lifts (unlock), so every capture path can
 * stop instead of listening behind the overlay.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';

const { MOCK } = vi.hoisted(() => ({
  MOCK: { user: { id: 'u1', name: 'Ada', username: 'ada' } },
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({ user: MOCK.user }),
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

const Shell = () => (
  <div id="root">
    <LockScreen />
  </div>
);

/** Record every `dsw-session-lock` detail.locked the window hears. */
const captureLockSignals = () => {
  const seen: Array<boolean | undefined> = [];
  const listener = (e: Event) => seen.push((e as CustomEvent<{ locked?: boolean }>).detail?.locked);
  window.addEventListener('dsw-session-lock', listener);
  return { seen, stop: () => window.removeEventListener('dsw-session-lock', listener) };
};

beforeEach(() => {
  sessionStorage.setItem('dsw_locked', '1');
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('the lock announces itself to the rest of the window (SHELL-02)', () => {
  it('dispatches dsw-session-lock with locked=true when the idle timer engages', () => {
    sessionStorage.clear();
    vi.useFakeTimers();
    const signals = captureLockSignals();
    try {
      render(<Shell />);
      act(() => {
        vi.advanceTimersByTime(15 * 60 * 1000);
      });
      expect(sessionStorage.getItem('dsw_locked')).toBe('1');
      expect(signals.seen).toEqual([true]);
    } finally {
      signals.stop();
    }
  });

  it('dispatches dsw-session-lock with locked=false when the password unlocks', async () => {
    const signals = captureLockSignals();
    try {
      render(<Shell />);
      fireEvent.change(screen.getByPlaceholderText('Your password'), {
        target: { value: 'secret-pass' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(sessionStorage.getItem('dsw_locked')).toBeNull();
      expect(signals.seen).toEqual([false]);
    } finally {
      signals.stop();
    }
  });
});
