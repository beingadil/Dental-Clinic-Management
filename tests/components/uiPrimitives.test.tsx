// @vitest-environment jsdom
import { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import { Field, MoneyInput, StatusChip } from '../../src/components/common/ui';

/*
 * The v3 foundation primitives.
 *
 * These are the pieces every module will be rebuilt on, so the contract each
 * one promises is pinned here rather than in the forty screens that adopt it:
 * a status is a SIGNAL (data-tone) and a word, a field's ARIA is wired by the
 * primitive and not by the caller, and money is digits in / number out in both
 * directions.
 */

afterEach(cleanup);

describe('v3 primitives', () => {
  it('StatusChip carries the tone as data, never as a colour class', () => {
    render(
      <StatusChip tone="late" dot>
        Overdue
      </StatusChip>,
    );
    const chip = screen.getByText('Overdue');
    expect(chip.getAttribute('data-tone')).toBe('late');
    expect(chip.className).toContain('ds-chip');
    // The word is always present; the dot is an extra signal, not the only one.
    expect(chip.textContent).toBe('Overdue');
  });

  it('Field wires the label, the error and the ARIA to the control it renders', () => {
    render(
      <Field label="Base price" error="Enter a price" required>
        {(control) => <input {...control} />}
      </Field>,
    );

    const input = screen.getByLabelText(/Base price/);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-required')).toBe('true');

    const describedBy = input.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    // The id in aria-describedby must be the element that actually holds the
    // message; a dangling reference is the bug this primitive exists to stop.
    expect(document.getElementById(describedBy!)?.textContent).toBe('Enter a price');
  });

  it('Field points at the hint when there is no error', () => {
    render(
      <Field label="Shade" hint="e.g. A2">
        {(control) => <input {...control} />}
      </Field>,
    );
    const input = screen.getByLabelText('Shade');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(
      'e.g. A2',
    );
  });

  const Harness = ({ initial, max }: { initial: number; max?: number }) => {
    const [value, setValue] = useState(initial);
    return (
      <MoneyInput value={value} onValueChange={setValue} max={max} aria-label="Amount" />
    );
  };

  it('MoneyInput groups at rest, shows raw digits while editing, and emits a number', () => {
    render(<Harness initial={1250000} />);
    const input = screen.getByLabelText('Amount') as HTMLInputElement;

    expect(input.value).toBe('1,250,000');

    fireEvent.focus(input);
    expect(input.value).toBe('1250000');

    fireEvent.change(input, { target: { value: '12,500' } });
    expect(input.value).toBe('12500');

    fireEvent.blur(input);
    expect(input.value).toBe('12,500');
  });

  it('MoneyInput clamps to the maximum and ignores a pasted currency prefix', () => {
    const onValueChange = vi.fn();
    render(
      <MoneyInput
        value={0}
        onValueChange={onValueChange}
        max={1000}
        aria-label="Payment"
      />,
    );
    const input = screen.getByLabelText('Payment') as HTMLInputElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'PKR 5,000' } });
    expect(onValueChange).toHaveBeenLastCalledWith(1000);
  });

  it('MoneyInput renders empty for null rather than a zero', () => {
    render(<MoneyInput value={null} onValueChange={() => {}} aria-label="Discount" />);
    expect((screen.getByLabelText('Discount') as HTMLInputElement).value).toBe('');
  });
});
