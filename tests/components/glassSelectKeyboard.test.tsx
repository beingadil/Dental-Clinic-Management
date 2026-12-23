// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { GlassSelect } from '../../src/components/common/ui/GlassSelect';

/**
 * SHELL-19: options had no ids and the focused control no
 * `aria-activedescendant`, so a screen reader could not follow the highlighted
 * row. For non-searchable selects focus stayed on the trigger while the
 * keydown handler lived on the portalled listbox - which the trigger's events
 * never reach - so ArrowDown just re-opened the menu instead of moving.
 */

afterEach(cleanup);

const TWO = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];
const MANY = [...TWO, { value: 'c', label: 'Gamma' }, { value: 'd', label: 'Delta' }, { value: 'e', label: 'Epsilon' }, { value: 'f', label: 'Zeta' }];

const Single = ({ options, searchable }: { options: typeof TWO; searchable?: boolean }) => {
  const [value, setValue] = useState('');
  return (
    <GlassSelect
      ariaLabel="Clinic"
      value={value}
      onChange={setValue}
      options={options}
      searchable={searchable}
    />
  );
};

const trigger = () => screen.getByRole('button', { name: 'Clinic' });

describe('GlassSelect keyboard + activedescendant (SHELL-19)', () => {
  it('navigates a non-searchable menu with the arrow keys from the trigger', () => {
    render(<Single options={TWO} searchable={false} />);
    const t = trigger();
    t.focus();

    fireEvent.keyDown(t, { key: 'ArrowDown' });
    const options = screen.getAllByRole('option');
    expect(t.getAttribute('aria-activedescendant')).toBe(options[0].id);

    fireEvent.keyDown(t, { key: 'ArrowDown' });
    expect(t.getAttribute('aria-activedescendant')).toBe(options[1].id);

    fireEvent.keyDown(t, { key: 'ArrowUp' });
    expect(t.getAttribute('aria-activedescendant')).toBe(options[0].id);

    fireEvent.keyDown(t, { key: 'Enter' });
    expect(trigger().textContent).toContain('Alpha');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('points the search field at the highlighted option', () => {
    render(<Single options={MANY} />);
    fireEvent.click(trigger());
    const input = screen.getByRole('textbox', { name: /search clinic/i });
    const options = screen.getAllByRole('option');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);

    // Home/End stay text-field caret keys while typing; arrows keep moving.
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);
  });
});
