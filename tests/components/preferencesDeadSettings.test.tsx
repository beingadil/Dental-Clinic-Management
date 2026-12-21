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

vi.mock('../../src/context/AppContext', () => ({
  useApp: () => ({
    userPreferences: {},
    updateUserPreferences: vi.fn(),
  }),
}));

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
