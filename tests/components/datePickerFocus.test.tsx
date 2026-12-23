// @vitest-environment jsdom
import { useState } from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { DatePickerRange } from '../../src/components/common/DatePickerRange';

/**
 * SHELL-10: opening the range popup left focus on the trigger while the panel
 * was portalled to the end of <body>, so the next Tab walked the rest of the
 * page instead of the calendar. Open must move focus in, Tab must stay in, and
 * Escape must close and hand focus back.
 */

afterEach(cleanup);

function Harness() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  return <DatePickerRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />;
}

const openPicker = () => {
  const trigger = screen.getByRole('button', { name: /all time/i });
  trigger.focus();
  fireEvent.click(trigger);
  return trigger;
};

describe('DatePickerRange focus management (SHELL-10)', () => {
  it('moves focus into the portalled panel on open', () => {
    render(<Harness />);
    openPicker();
    const dialog = screen.getByRole('dialog', { name: /choose date range/i });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('traps Tab inside the panel', () => {
    render(<Harness />);
    openPicker();
    const dialog = screen.getByRole('dialog', { name: /choose date range/i });
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled])'),
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    last.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
  });

  it('closes on Escape and returns focus to the trigger', () => {
    render(<Harness />);
    const trigger = openPicker();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /choose date range/i })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
