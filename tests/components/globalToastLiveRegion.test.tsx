// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

/**
 * SHELL-12: the toast is the app's only channel for permission denials, save
 * errors and validation failures. Without a live region a screen reader hears
 * nothing; errors should interrupt, everything else should wait its turn.
 */

const state = vi.hoisted(() => ({ toast: null as null | { message: string; type?: string } }));

vi.mock('../../src/context/AppContext', () => ({
  useApp: () => ({ toast: state.toast, hideToast: vi.fn() }),
}));

import { GlobalToast } from '../../src/components/common/GlobalToast';

afterEach(() => {
  cleanup();
  state.toast = null;
});

describe('GlobalToast live region (SHELL-12)', () => {
  it('announces a success politely', () => {
    state.toast = { message: 'Invoice saved', type: 'success' };
    render(<GlobalToast />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toContain('Invoice saved');
  });

  it('announces an error assertively', () => {
    state.toast = { message: 'Database sync failed', type: 'error' };
    render(<GlobalToast />);
    const region = screen.getByRole('alert');
    expect(region.textContent).toContain('Database sync failed');
  });

  it('gives the dismiss button an accessible name', () => {
    state.toast = { message: 'Saved', type: 'info' };
    render(<GlobalToast />);
    expect(screen.getByRole('button', { name: /dismiss/i })).toBeTruthy();
  });
});
