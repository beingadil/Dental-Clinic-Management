// @vitest-environment jsdom
/**
 * 08-021: Settings opened on "Branding & Identity" for every role. A Clinic
 * Entry Manager has `settings:view` but not `branding:edit`, so the page
 * rendered an empty content area with no nav item selected.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    user: {
      id: 'u-entry',
      name: 'Entry Manager',
      username: 'entry',
      email: 'entry@lab.local',
      role: 'Clinic Entry Manager',
    },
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

vi.mock('../../src/services/backupScheduler', () => ({ initBackupScheduler: vi.fn() }));

vi.mock('../../src/components/settings/AccountTab', () => ({
  AccountTab: () => <div>account tab</div>,
}));
vi.mock('../../src/components/settings/BrandingTab', () => ({
  BrandingTab: () => <div>branding tab</div>,
}));

import { SettingsView } from '../../src/components/settings/SettingsView';

afterEach(cleanup);

describe('Settings default tab (08-021)', () => {
  it('opens on the first tab the role can see, not a hidden Branding tab', async () => {
    render(<SettingsView />);

    expect(await screen.findByText('account tab')).toBeTruthy();
    expect(screen.queryByText('branding tab')).toBeNull();
    // The rail marks the same tab as current, so the page is never blank.
    const current = document.querySelector('[aria-current="page"]');
    expect(current?.textContent).toContain('My Account & Security');
  });
});
