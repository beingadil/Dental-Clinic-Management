// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { UnknownView, ViewLoadingFallback } from '../../src/components/common/ViewFallbacks';

/**
 * SHELL-17 / SHELL-23: the main area must never be a blank rectangle.
 *
 * An unknown view id (a hallucinated Jarvis target, a stale saved view, a
 * renamed id) used to render nothing at all; a lazy view chunk resolving used
 * to render nothing at all. Both read to the operator as "the app hung".
 */

afterEach(cleanup);

describe('UnknownView (SHELL-17)', () => {
  it('names the unknown screen and offers a way home', () => {
    const onGoHome = vi.fn();
    render(<UnknownView view="inbox" onGoHome={onGoHome} />);

    expect(screen.getByRole('alert').textContent).toContain('inbox');
    fireEvent.click(screen.getByRole('button', { name: /go to dashboard/i }));
    expect(onGoHome).toHaveBeenCalledTimes(1);
  });
});

describe('ViewLoadingFallback (SHELL-23)', () => {
  it('renders an announced loading state instead of null', () => {
    render(<ViewLoadingFallback />);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.getAttribute('aria-label')).toBe('Loading view');
  });
});
