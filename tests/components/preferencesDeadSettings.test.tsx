// @vitest-environment jsdom
/**
 * 08-007: four preferences were stored and rendered but read by nothing:
 * date_format, number_format, time_zone and auto_backup_interval_min. The
 * backup one was the dangerous one - setting "every 15 minutes" looked like
 * automatic snapshots while the scheduler ran off its own setting. Controls
 * that do nothing are removed until a consumer exists.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    userPreferences: {},
    updateUserPreferences: vi.fn(),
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

import { PreferencesTab } from '../../src/components/settings/PreferencesTab';

afterEach(cleanup);

describe('preferences that no reader consumes (08-007)', () => {
  it('does not offer date/number/time-zone or auto-backup controls', () => {
    render(<PreferencesTab />);

    expect(screen.queryByText('Date format')).toBeNull();
    expect(screen.queryByText('Number format')).toBeNull();
    expect(screen.queryByText('Time zone')).toBeNull();
    expect(screen.queryByText('Auto-backup interval')).toBeNull();

    // The preferences that ARE consumed stay.
    expect(screen.getByText('Theme')).toBeTruthy();
    expect(screen.getByText('Interface zoom')).toBeTruthy();
    expect(screen.getByText('Default turnaround')).toBeTruthy();
  });
});
