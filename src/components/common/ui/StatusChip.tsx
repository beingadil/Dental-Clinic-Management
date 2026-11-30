import React from 'react';
import { LucideIcon } from 'lucide-react';

/**
 * The five states the app is allowed to colour.
 *
 * These are SIGNALS, not modules. `progress` absorbs every "moving normally"
 * state the old palette split across indigo, violet (QC) and cyan (dispatch):
 * three hues for one meaning made a board read as busier than it was, and none
 * of the three told the operator anything the word beside it did not.
 *
 *   late      past its date — money owed or work overdue
 *   due       approaching its date
 *   settled   closed and correct
 *   progress  moving normally
 *   neutral   no action needed; not a state
 */
export type StatusTone = 'late' | 'due' | 'settled' | 'progress' | 'neutral';

export interface StatusChipProps {
  /** The signal. Colour never carries it alone — `children` is the word. */
  tone: StatusTone;
  children: React.ReactNode;
  /** A leading dot. Off by default; use it in dense tables where the word is short. */
  dot?: boolean;
  /** An optional 12px lucide glyph, for a legend or a summary row. */
  icon?: LucideIcon;
  title?: string;
  className?: string;
}

/**
 * One status chip for the whole app.
 *
 * Replaces the `bg-*-50 text-*-700 border-*-200` run every module wrote by
 * hand: that pattern had drifted into four border alphas and two vocabularies
 * for the same state, and a status tone could not be changed in one place
 * because there was no one place. The tone lives in `data-tone`, so a module
 * passes a signal and never a colour.
 */
export const StatusChip: React.FC<StatusChipProps> = ({
  tone,
  children,
  dot = false,
  icon: Icon,
  title,
  className = '',
}) => (
  <span className={`ds-chip ${className}`} data-tone={tone} title={title}>
    {Icon ? (
      <Icon className="ds-chip-icon" aria-hidden="true" />
    ) : dot ? (
      <span className="ds-chip-dot" aria-hidden="true" />
    ) : null}
    {children}
  </span>
);
