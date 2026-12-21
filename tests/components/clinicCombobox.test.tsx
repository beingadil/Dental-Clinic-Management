// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ClinicPicker } from '../../src/components/common/ui/ClinicPicker';
import { ClinicFilter } from '../../src/components/common/ui/ClinicFilter';
import type { DentalLab } from '../../src/types';

/**
 * SHELL-19 clinic half: both clinic choosers put `role="combobox"` on a div
 * with no `aria-controls`, gave their options no ids, and had no arrow-key
 * movement - so the listbox was decorative for keyboard and screen-reader
 * users. Tab could reach every option, but the highlighted row was never
 * announced and could not be chosen with Enter.
 */

const CLINICS = [
  { id: 'c1', name: 'Alpha Dental', doctor_name: 'Dr A', city: 'Lahore', code: 'A1', phone: '111' },
  { id: 'c2', name: 'Beta Dental', doctor_name: 'Dr B', city: 'Karachi', code: 'B2', phone: '222' },
  { id: 'c3', name: 'Gamma Dental', doctor_name: 'Dr C', city: 'Multan', code: 'C3', phone: '333' },
] as unknown as DentalLab[];

afterEach(cleanup);

describe('ClinicPicker combobox (SHELL-19)', () => {
  it('controls its listbox and moves the active option with arrow keys', () => {
    const onChange = vi.fn();
    const Harness = () => {
      const [value, setValue] = useState<string | null>(null);
      return (
        <ClinicPicker
          clinics={CLINICS}
          value={value}
          onChange={(id) => { setValue(id); onChange(id); }}
        />
      );
    };
    render(<Harness />);

    const combo = screen.getByRole('combobox', { name: /select dental clinic/i });
    fireEvent.click(combo);

    const listbox = screen.getByRole('listbox');
    expect(combo.getAttribute('aria-controls')).toBe(listbox.id);

    const input = screen.getByRole('textbox', { name: /filter clinics/i });
    const options = screen.getAllByRole('option');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('c2');
  });
});

describe('ClinicFilter combobox (SHELL-19)', () => {
  it('toggles the active clinic with Enter after arrow navigation', () => {
    const onChange = vi.fn();
    render(<ClinicFilter clinics={CLINICS} selected={[]} onChange={onChange} />);

    const combo = screen.getByRole('combobox', { name: /filter by dental clinic/i });
    fireEvent.click(combo);

    const input = screen.getByRole('textbox', { name: /filter clinics/i });
    const options = screen.getAllByRole('option');
    expect(combo.getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id);
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['c2']);
  });
});
