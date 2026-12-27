// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

/**
 * SHELL-21: the theme switch declared `role="radiogroup"`/`role="radio"` but
 * implemented no arrow keys - the behaviour every screen reader user expects
 * from a radio group - and the header hid it below `sm` entirely.
 */

const app = vi.hoisted(() => ({
  updateUserPreferences: vi.fn(),
  userPreferences: { theme_mode: 'light' as string },
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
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
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { ThemeToggle } from '../../src/components/common/ThemeToggle';

afterEach(() => {
  cleanup();
  app.updateUserPreferences.mockClear();
  app.userPreferences = { theme_mode: 'light' };
});

const radio = (name: RegExp) => screen.getByRole('radio', { name });

describe('ThemeToggle keyboard (SHELL-21)', () => {
  it('gives the group one tab stop - the active radio', () => {
    render(<ThemeToggle />);
    expect(radio(/always light/i).getAttribute('tabindex')).toBe('0');
    expect(radio(/always dark/i).getAttribute('tabindex')).toBe('-1');
  });

  it('moves the selection with ArrowRight / ArrowLeft and wraps', () => {
    render(<ThemeToggle />);
    fireEvent.keyDown(radio(/always light/i), { key: 'ArrowRight' });
    expect(app.updateUserPreferences).toHaveBeenLastCalledWith({ theme_mode: 'dark' });
    expect(document.activeElement).toBe(radio(/always dark/i));

    fireEvent.keyDown(radio(/always dark/i), { key: 'ArrowRight' });
    expect(app.updateUserPreferences).toHaveBeenLastCalledWith({ theme_mode: 'system' });

    // Wrapping is measured from the FOCUSED radio: focus is on System now, so
    // walk it back to Light first, then ArrowLeft must wrap to the last one.
    radio(/always light/i).focus();
    fireEvent.keyDown(radio(/always light/i), { key: 'ArrowLeft' });
    expect(app.updateUserPreferences).toHaveBeenLastCalledWith({ theme_mode: 'system' });
  });

  it('honours Home and End', () => {
    render(<ThemeToggle />);
    fireEvent.keyDown(radio(/always dark/i), { key: 'Home' });
    expect(app.updateUserPreferences).toHaveBeenLastCalledWith({ theme_mode: 'light' });
    fireEvent.keyDown(radio(/always light/i), { key: 'End' });
    expect(app.updateUserPreferences).toHaveBeenLastCalledWith({ theme_mode: 'system' });
  });
});
