import React from 'react';

export interface SaveBarProps {
  /** Rendered only while there is something to save. */
  show: boolean;
  message?: string;
  /** Save and Discard, in that order, on the right. */
  children: React.ReactNode;
}

/**
 * The settings save affordance.
 *
 * Settings tabs hold long forms whose Save button sits at the bottom of the
 * scroll. An operator who edits a field near the top, then scrolls to check
 * another section, reaches the bottom having lost track of whether the first
 * edit was saved. The bar answers that while it is still true: it appears only
 * when the draft differs from the stored settings, and it stays on screen until
 * the draft is saved or discarded.
 *
 * Deliberately NOT auto-save. Every one of these tabs writes to the clinic's
 * identity, print contract or defaults; a write that happens while the operator
 * is still deciding is a write they cannot review. The bar makes the pending
 * decision visible instead of removing it.
 */
export const SaveBar: React.FC<SaveBarProps> = ({ show, message = 'Unsaved changes', children }) => {
  if (!show) return null;
  return (
    <div className="ds-savebar" role="status" aria-live="polite">
      <span className="ds-savebar-dot" aria-hidden="true" />
      <span className="ds-savebar-text">{message}</span>
      <div className="ds-savebar-actions">{children}</div>
    </div>
  );
};
