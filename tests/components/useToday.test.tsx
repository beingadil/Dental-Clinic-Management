// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { useToday } from '../../src/components/common/useToday';

/**
 * SHELL-25: `todayStr` was computed once per render and never advanced, so an
 * app left open overnight kept yesterday's date for today filters, overdue
 * badges and reminder sweeps. The hook must roll over at local midnight and
 * catch up when the window is shown again (timers throttle in background tabs).
 */

const Clock = () => <span data-testid="today">{useToday()}</span>;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useToday (SHELL-25)', () => {
  it('returns the local day and advances it at midnight', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 30));
    render(<Clock />);
    expect(screen.getByTestId('today').textContent).toBe('2026-12-31');

    act(() => {
      vi.advanceTimersByTime(60 * 1000);
    });
    expect(screen.getByTestId('today').textContent).toBe('2027-01-01');
  });

  it('re-reads the day when the window becomes visible again', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 10, 22, 0, 0));
    render(<Clock />);
    expect(screen.getByTestId('today').textContent).toBe('2026-07-10');

    // Sleep/wake: the clock moved but the midnight timer was throttled.
    vi.setSystemTime(new Date(2026, 6, 11, 8, 0, 0));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByTestId('today').textContent).toBe('2026-07-11');
  });
});
