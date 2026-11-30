import React, { useState } from 'react';

export interface MoneyInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'value' | 'onChange' | 'type' | 'prefix' | 'defaultValue'
  > {
  /** Whole rupees. `null` renders an empty field rather than a zero. */
  value: number | null;
  onValueChange: (value: number) => void;
  /** Printed at the head of the field. Defaults to the app's currency. */
  currency?: string;
  min?: number;
  max?: number;
  className?: string;
}

const group = (n: number) => n.toLocaleString('en-US');

/**
 * A money field.
 *
 * Three things make it different from `<input type="number">`:
 *
 *  1. The operator types DIGITS. Grouping separators, spaces and the currency
 *     are the field's job, not theirs — so pasting "PKR 45,000" from a clinic's
 *     message still lands as 45000, and a stray letter cannot become NaN in a
 *     price.
 *  2. The value is grouped while it rests and plain while it is being edited.
 *     Grouped digits under the caret are untypeable: insert a character in
 *     "450,00" and the caret jumps. Editing shows the raw number; blur restores
 *     the readout.
 *  3. It is clamped on BLUR, not on keystroke. Clamping while typing makes a
 *     maximum of 10000 impossible to pass through on the way to 100000.
 *
 * The number is emitted on every keystroke that produces one, so a live total
 * beside the field keeps up without the caller re-parsing a display string.
 */
export const MoneyInput: React.FC<MoneyInputProps> = ({
  value,
  onValueChange,
  currency = 'PKR',
  min = 0,
  max,
  className = '',
  disabled,
  ...rest
}) => {
  // `null` = not editing, so the field shows the formatted prop value.
  const [draft, setDraft] = useState<string | null>(null);

  const shown = draft ?? (value === null ? '' : group(value));

  const clamp = (n: number) => {
    let next = Math.max(min, Math.round(n));
    if (typeof max === 'number') next = Math.min(max, next);
    return next;
  };

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    // Digits only. A minus sign is ignored on purpose: a payment or a price is
    // never negative here, and a sign that silently flips a balance is a worse
    // outcome than a field that refuses it.
    const digits = event.target.value.replace(/\D/g, '');
    setDraft(digits);
    if (digits !== '') onValueChange(clamp(Number(digits)));
  };

  const handleBlur = (event: React.FocusEvent<HTMLInputElement>) => {
    if (draft !== null && draft !== '') onValueChange(clamp(Number(draft)));
    setDraft(null);
    rest.onBlur?.(event);
  };

  return (
    <div className={`ds-input ds-money ${className}`} aria-disabled={disabled || undefined}>
      {currency ? (
        <span className="ds-money-prefix" aria-hidden="true">
          {currency}
        </span>
      ) : null}
      <input
        {...rest}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        className="ds-money-input"
        value={shown}
        disabled={disabled}
        onFocus={(event) => {
          setDraft(value === null ? '' : String(value));
          rest.onFocus?.(event);
        }}
        onChange={handleChange}
        onBlur={handleBlur}
      />
    </div>
  );
};
