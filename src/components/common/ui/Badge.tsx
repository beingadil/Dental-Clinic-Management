import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { CaseStatus, InvoiceStatusV2, PriorityLevel } from '../../../types';
import { StatusChip, type StatusTone } from './StatusChip';

export interface BadgeProps {
  children?: React.ReactNode;
  variant?: 'default' | 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'purple' | 'cyan';
  size?: 'xs' | 'sm' | 'md';
  dot?: boolean;
  className?: string;
}

export const Badge: React.FC<BadgeProps> = ({
  children,
  variant = 'neutral',
  size = 'sm',
  dot = false,
  className = '',
}) => {
  const variantStyles = {
    default: 'bg-slate-100 text-slate-700 border-slate-200/80',
    neutral: 'bg-slate-50 text-slate-600 border-slate-200',
    primary: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    success: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    warning: 'bg-amber-50 text-amber-800 border-amber-200',
    danger: 'bg-rose-50 text-rose-700 border-rose-200',
    info: 'bg-sky-50 text-sky-700 border-sky-200',
    purple: 'bg-purple-50 text-purple-700 border-purple-200',
    cyan: 'bg-cyan-50 text-cyan-800 border-cyan-200',
  };

  const dotColors = {
    default: 'bg-slate-400',
    neutral: 'bg-slate-400',
    primary: 'bg-indigo-500',
    success: 'bg-fill-success',
    warning: 'bg-fill-warning',
    danger: 'bg-fill-danger',
    info: 'bg-sky-500',
    purple: 'bg-purple-500',
    cyan: 'bg-cyan-500',
  };

  const sizeStyles = {
    xs: 'text-[11px] px-2 py-0.5 font-medium tracking-tight',
    sm: 'text-xs px-2.5 py-0.5 font-semibold tracking-tight',
    md: 'text-xs px-3 py-1 font-semibold',
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border transition-colors whitespace-nowrap ${variantStyles[variant]} ${sizeStyles[size]} ${className}`}
    >
      {dot && <span className={`w-1.5 h-1.5 rounded-full ${dotColors[variant]}`} />}
      {children}
    </span>
  );
};

/**
 * A case stage in the five-signal estate.
 *
 * This used to spend six hues: indigo in progress, VIOLET for QC, CYAN for
 * ready, emerald delivered, amber revision, rose cancelled. QC and ready are
 * both "moving through the lab" — different steps, same signal — so they now
 * share `progress`, and the word on the chip says which step it is. Only a
 * stage the operator must act on (ready to dispatch) and a closed case
 * (delivered) get their own tone.
 *
 * The stage is still readable without colour: every chip carries its word, and
 * the words are the same ones the workstation, the job slip and the printed
 * case sheet already use.
 */
export const CaseStatusBadge: React.FC<{ status: CaseStatus; size?: 'xs' | 'sm' | 'md'; className?: string }> = ({
  status,
  className = '',
}) => {
  const map: Record<CaseStatus, { tone: StatusTone; label: string }> = {
    draft: { tone: 'neutral', label: 'Draft' },
    received: { tone: 'neutral', label: 'Received' },
    in_progress: { tone: 'progress', label: 'In Progress' },
    qc: { tone: 'progress', label: 'QC Check' },
    ready: { tone: 'due', label: 'Ready' },
    delivered: { tone: 'settled', label: 'Delivered' },
    revision: { tone: 'due', label: 'Revision' },
    cancelled: { tone: 'neutral', label: 'Cancelled' },
  };
  const entry = map[status] ?? { tone: 'neutral' as StatusTone, label: String(status) };
  return (
    <StatusChip tone={entry.tone} dot className={className}>
      {entry.label}
    </StatusChip>
  );
};

/**
 * Priority, in the same estate as every other signal.
 *
 * The old urgent chip carried a PULSING dot. On a board where a third of the
 * rows were urgent, that was thirty animations competing for the same
 * attention, and the pulse said "alarm" without saying what about. Urgency is
 * the word and the late tone; motion is not a message.
 */
export const PriorityBadge: React.FC<{
  priority: PriorityLevel;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}> = ({ priority, className = '' }) => {
  switch (priority) {
    case 'urgent':
      return (
        <StatusChip tone="late" icon={AlertTriangle} className={`uppercase tracking-wider ${className}`}>
          Urgent
        </StatusChip>
      );
    case 'high':
      return (
        <StatusChip tone="due" dot className={className}>
          High
        </StatusChip>
      );
    case 'normal':
      return (
        <StatusChip tone="neutral" className={className}>
          Normal
        </StatusChip>
      );
    case 'low':
      return (
        <StatusChip tone="neutral" className={className}>
          Low
        </StatusChip>
      );
    default:
      return (
        <StatusChip tone="neutral" className={className}>
          {priority}
        </StatusChip>
      );
  }
};

const INVOICE_STATUS: Record<InvoiceStatusV2, { label: string; tone: StatusTone }> = {
  draft: { label: 'Draft', tone: 'neutral' },
  open: { label: 'Open', tone: 'progress' },
  partially_paid: { label: 'Partial', tone: 'due' },
  paid: { label: 'Paid', tone: 'settled' },
  overdue: { label: 'Overdue', tone: 'late' },
  disputed: { label: 'Disputed', tone: 'due' },
  voided: { label: 'Voided', tone: 'neutral' },
};

/**
 * V-18 — one mapping from an invoice state to a chip, so the same state cannot
 * read emerald in the invoice list and amber in the register. Statuses use the
 * five-signal estate: settled paid, due partial/disputed, late overdue,
 * progress open, neutral draft/void. The word is the same one the ledger badge,
 * the printed invoice and the register use (see financeDomain's SETTLEMENT_LABEL).
 */
export const InvoiceStatusBadge: React.FC<{
  status: InvoiceStatusV2;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}> = ({ status, className = '' }) => {
  const entry = INVOICE_STATUS[status] || { label: String(status), tone: 'neutral' as StatusTone };
  return (
    <StatusChip tone={entry.tone} dot className={`uppercase ${className}`}>
      {entry.label}
    </StatusChip>
  );
};
