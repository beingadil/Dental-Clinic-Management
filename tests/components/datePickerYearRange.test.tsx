// @vitest-environment jsdom
import { useState } from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { DatePickerRange } from '../../src/components/common/DatePickerRange';
import { DatePickerSingle } from '../../src/components/common/DatePickerSingle';

/**
 * SHELL-24: both calendars offered exactly `currentYear - 5 .. currentYear + 4`
 * in the year dropdown, so a clinic with older records could not jump to them
 * from the year selector even when the value was already an old date.
 */

afterEach(cleanup);

const years = (select: HTMLSelectElement) => Array.from(select.options).map((o) => Number(o.value));

function RangeHarness() {
  const [from, setFrom] = useState('2014-05-01');
  const [to, setTo] = useState('2014-05-31');
  return <DatePickerRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />;
}

function SingleHarness() {
  const [value, setValue] = useState('2010-01-02');
  return <DatePickerSingle label="Received Date" value={value} onChange={setValue} />;
}

describe('date picker year lists (SHELL-24)', () => {
  it('range picker includes the year of the selected range', () => {
    render(<RangeHarness />);
    fireEvent.click(screen.getByRole('button', { name: /2014-05-01/i }));
    const list = years(screen.getByLabelText('Year') as HTMLSelectElement);
    expect(list).toContain(2014);
    expect(list).toContain(new Date().getFullYear());
  });

  it('single picker includes the year of the stored value', () => {
    render(<SingleHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'Received Date' }));
    const list = years(screen.getByLabelText('Year') as HTMLSelectElement);
    expect(list).toContain(2010);
    expect(list).toContain(new Date().getFullYear());
  });
});
