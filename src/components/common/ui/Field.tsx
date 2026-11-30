import React, { useId } from 'react';

/**
 * What a control receives from `Field`.
 *
 * These are real DOM props, not a bespoke shape, so a control can spread them
 * onto the element it actually renders. The point is that the wiring is done
 * ONCE: before this, every form repeated `id` + `htmlFor` + an error id +
 * `aria-invalid` + `aria-describedby` by hand, and the failure mode was silent —
 * a field whose error was on screen but never announced, or a label that
 * pointed at nothing.
 */
export interface FieldControlProps {
  id: string;
  className: string;
  'aria-describedby': string | undefined;
  'aria-invalid': true | undefined;
  'aria-required': true | undefined;
}

export interface FieldProps {
  label: string;
  /** Shown under the control when there is no error. */
  hint?: string;
  /** Shown instead of the hint, and announced. */
  error?: string;
  required?: boolean;
  /** Supply one when the id must be stable (tests, anchors); otherwise generated. */
  id?: string;
  className?: string;
  /**
   * A render prop, deliberately: Field cannot inject props into a child it did
   * not create, so the caller is handed the wiring and must apply it. That is
   * the API that makes a silently-unlabelled control impossible to write.
   */
  children: (control: FieldControlProps) => React.ReactNode;
}

/**
 * Label + control + message, in the app's one field rhythm.
 *
 * The label is uppercase micro type and the control owns its own surface, so a
 * form reads as a list of named fields rather than a wall of boxes. The error
 * replaces the hint rather than stacking under it: two lines of help text under
 * one field pushes the next row out of alignment, and the error is the line the
 * operator needs.
 */
export const Field: React.FC<FieldProps> = ({
  label,
  hint,
  error,
  required = false,
  id,
  className = '',
  children,
}) => {
  const generated = useId();
  const controlId = id ?? `field-${generated}`;
  const messageId = `${controlId}-${error ? 'error' : 'hint'}`;
  const message = error ?? hint;

  return (
    <div className={`ds-field ${className}`}>
      <label className="ds-field-label" htmlFor={controlId}>
        {label}
        {required && (
          <span className="ds-field-req" aria-hidden="true">
            *
          </span>
        )}
      </label>

      {children({
        id: controlId,
        className: 'ds-input',
        'aria-describedby': message ? messageId : undefined,
        'aria-invalid': error ? true : undefined,
        'aria-required': required || undefined,
      })}

      {message ? (
        <p
          id={messageId}
          className={error ? 'ds-field-error' : 'ds-field-hint'}
          role={error ? 'alert' : undefined}
        >
          {message}
        </p>
      ) : null}
    </div>
  );
};
