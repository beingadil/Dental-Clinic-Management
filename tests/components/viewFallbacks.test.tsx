// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { UnknownView } from '../../src/components/common/ViewFallbacks';

/**
 * SHELL-17: the main area must never be a blank rectangle.
 *
 * An unknown view id (a hallucinated Jarvis target, a stale saved view, a
 * renamed id) used to render nothing at all.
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
