import React from 'react';

export interface ReportScopeItem {
  label: string;
  value: string;
}

export interface ReportShellProps {
  title: string;
  description?: string;
  /** What the reader is looking at: clinic, period, rows. Rendered as a strip. */
  scope?: ReportScopeItem[];
  /** Exports and period controls. Same slot on every report. */
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

/**
 * The shared shell for every report page.
 *
 * Statements and the clinic-payments register used to invent their own header:
 * one carried a stat strip, the other a toolbar, and the two disagreed about
 * where the title, the period and the exports lived. That is the cost of a
 * report without a shell — every report is a different document to learn.
 *
 * The shell fixes the order the reader needs it in: what this is, what it
 * covers, what you can do with it, then the figures. Scope is a strip of
 * key/value pairs rather than prose, because a report is always read in the
 * context of "which clinic, which period" and those two must be visible above
 * the fold on every one.
 *
 * It is a PLANE, not a glass pane: a report is a document, and the glass budget
 * belongs to chrome and overlays.
 */
export const ReportShell: React.FC<ReportShellProps> = ({
  title,
  description,
  scope,
  actions,
  children,
  className = '',
}) => (
  <section className={`ds-report ${className}`} data-purpose="report-shell">
    <header className="ds-report-head">
      <div className="min-w-0">
        <h2 className="ds-report-title">{title}</h2>
        {description && <p className="ds-report-desc">{description}</p>}
      </div>
      {actions && <div className="ds-report-actions">{actions}</div>}
    </header>

    {scope && scope.length > 0 && (
      <dl className="ds-report-scope">
        {scope.map((item) => (
          <div key={item.label} className="ds-report-scope-item">
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
    )}

    <div className="ds-report-body">{children}</div>
  </section>
);

export interface ScopeChip {
  label: string;
  value: string;
}

export interface ScopeBarProps {
  chips: ScopeChip[];
  /** Quick ranges or other controls, right-aligned. */
  children?: React.ReactNode;
}

/**
 * The sticky scope bar.
 *
 * Long tables scroll the filters off the top of the screen, and then an operator
 * reading row 200 has no way to see which clinic or which date window produced
 * it. This pins that answer above the rows: it does not repeat the filters, it
 * states what they resolved to.
 *
 * Sticky rather than fixed, and translucent-on-blur only because it overlays
 * moving content — the one case the glass budget allows outside dialogs.
 */
export const ScopeBar: React.FC<ScopeBarProps> = ({ chips, children }) => (
  <div className="ds-scope-bar" role="group" aria-label="Current report scope">
    <div className="ds-scope-chips">
      {chips.map((chip) => (
        <span key={chip.label} className="ds-scope-chip">
          {chip.label}
          <b>{chip.value}</b>
        </span>
      ))}
    </div>
    {children && <div className="ds-scope-actions">{children}</div>}
  </div>
);
