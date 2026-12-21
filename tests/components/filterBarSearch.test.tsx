// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { FilterBar } from '../../src/components/common/ui/FilterBar';

/**
 * SHELL-20: a placeholder is not an accessible name, and it disappears as soon
 * as the operator types. The search field must be announced by its purpose.
 */

afterEach(cleanup);

describe('FilterBar search (SHELL-20)', () => {
  it('names the search input from its placeholder', () => {
    render(
      <FilterBar
        search={{ value: '', onChange: vi.fn(), placeholder: 'Search invoices…' }}
      />,
    );
    expect(screen.getByRole('textbox', { name: 'Search invoices…' })).toBeTruthy();
  });

  it('falls back to a generic name when no placeholder is given', () => {
    render(<FilterBar search={{ value: '', onChange: vi.fn() }} />);
    expect(screen.getByRole('textbox', { name: 'Search' })).toBeTruthy();
  });
});
