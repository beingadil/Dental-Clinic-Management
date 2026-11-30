import { formatPKR } from '../../services/financeDomain';
import React from 'react';
import { getTodayStr } from '../../utils/dateUtils';
import {
  X,
  Pencil,
  Calendar,
  User,
  Building2,
  Hash,
  Palette,
  CircleDollarSign,
  History,
  ArrowLeft,
} from 'lucide-react';
import type { DentalCase, PriorityLevel } from '../../types';
import { formatDoctorName } from '../../utils/doctorName';
import { CaseNotesPanel } from './CaseNotesPanel';
import { CaseAttachmentsPanel } from './CaseAttachmentsPanel';
import { CaseProgressIndicator } from './CaseProgressIndicator';

interface CaseDetailViewProps {
  caseData: DentalCase;
  onClose: () => void;
  onEdit: (c: DentalCase) => void;
  onStatusChange: (caseId: string, updates: Partial<DentalCase>, note?: string) => void;
}

/* Priority tones come from the semantic status tokens rather than raw rose /
   amber / slate utilities, so a theme flip repaints the badge with the rest of
   the deck and the pairings stay inside the audited set. */
const PRIORITY_STYLES: Record<PriorityLevel, string> = {
  urgent: 'bg-ds-risk-soft text-ds-risk-ink border-ds-risk/30',
  high: 'bg-ds-warn-soft text-ds-warn-ink border-ds-warn/30',
  normal: 'bg-ds-sunken text-ds-body border-ds-line',
  low: 'bg-ds-dispatch-soft text-ds-dispatch-ink border-ds-dispatch/30',
};

const formatDate = (d?: string) => {
  if (!d) return '—';
  const parsed = new Date(d);
  return isNaN(parsed.getTime()) ? d : parsed.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

export const CaseDetailView: React.FC<CaseDetailViewProps> = ({ caseData, onClose, onEdit, onStatusChange }) => {
  const c = caseData;
  const isOverdue = c.delivery_date < getTodayStr() && c.status !== 'delivered' && c.status !== 'cancelled';

  return (
    /* `absolute`, not `fixed inset-0`. The shell is `flex` with the nav rail as
       one sibling and this content column as the other, so an absolutely
       positioned layer fills ONLY the content column. `fixed` resolved against
       the viewport instead and covered the rail — opening a case job appeared to
       minimise the navigation, and the case number, patient and history in its
       left column were unreachable. Confining it here also means the rail keeps
       working while a case is open, and it tracks the rail for free whether the
       rail is expanded (w-64) or collapsed (w-20). */
    <div className="ds-cases cdx-page ms-sheet absolute inset-0 z-40 overflow-y-auto">
      {/* Sticky header — a lit plate, so the case number stays legible over the
          reader's own aurora while the body scrolls under it. */}
      <div className="cdx-page-head sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={onClose}
              className="cdx-chip cdx-chip-icon"
              title="Back to board"
              aria-label="Back to board"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="cdx-page-title text-lg font-bold truncate">{c.case_number}</h1>
                <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider border ${PRIORITY_STYLES[c.priority]}`}>
                  {c.priority}
                </span>
                {isOverdue && (
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-ds-risk-soft text-ds-risk-ink border border-ds-risk/30">
                    Overdue
                  </span>
                )}
              </div>
              <p className="cdx-page-sub text-xs truncate">
                {c.patient_name ? `${c.patient_name} • ` : ''}{c.case_type_name} • {c.lab_name}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => onEdit(c)}
              className="cdx-chip"
            >
              <Pencil className="w-3.5 h-3.5" />
              Edit Case
            </button>
            <button
              onClick={onClose}
              className="cdx-chip cdx-chip-icon"
              title="Close"
              aria-label="Close case view"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Stage stepper — change stage from the view itself */}
        <div className="max-w-6xl mx-auto px-4 pb-3">
          <CaseProgressIndicator
            status={c.status}
            onStatusChange={(s) => onStatusChange(c.id, { status: s }, `Stage set to ${s.replace('_', ' ')} from case view`)}
            variant="compact"
            showLabels={true}
          />
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-4 py-6 space-y-6">
        {/* Case facts grid — the values are the loud objects; the captions are
            telemetry, not labels. */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { icon: Building2, label: 'Clinic', value: c.lab_name, sub: c.lab_id },
            // Formatted, not raw: `doctor_name` is stored bare, so printing the
            // column verbatim here is the one surface that would drop the honorific.
            { icon: User, label: 'Doctor', value: formatDoctorName(c.doctor_name), sub: c.patient_name ? `Patient: ${c.patient_name}` : undefined },
            // Dropped entirely when the product is not per-tooth work: an empty-teeth tile
            // reading "—" would imply charting was forgotten rather than not applicable.
            ...(c.selected_teeth.length > 0
              ? [{ icon: Palette, label: 'Teeth & Shade', value: c.selected_teeth.map((t) => `#${t}`).join(' '), sub: c.shade ? `Shade ${c.shade}` : undefined }]
              : []),
            { icon: CircleDollarSign, label: 'Price', value: formatPKR(c.final_price), sub: c.discount > 0 ? `${formatPKR(c.price)} − ${formatPKR(c.discount)} discount` : `List ${formatPKR(c.price)}` },
            { icon: Calendar, label: 'Delivery Due', value: formatDate(c.delivery_date), sub: isOverdue ? 'Past due' : 'On schedule' },
            { icon: Hash, label: 'Registered', value: formatDate(c.created_at), sub: `Updated ${formatDate(c.updated_at)}` },
          ].map(({ icon: Icon, label, value, sub }) => (
            <div key={label} className="cdx-fact">
              <div className="cdx-fact-label flex items-center gap-1.5 mb-1.5">
                <Icon className="w-3 h-3" />
                {label}
              </div>
              <div className="cdx-fact-value truncate" title={value}>{value}</div>
              {sub && <div className="cdx-fact-sub truncate mt-0.5">{sub}</div>}
            </div>
          ))}
        </div>

        {/* Notes + Attachments side by side */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          <div className="cdx-sheet p-4">
            <h3 className="cdx-sheet-title mb-3">Clinical Notes</h3>
            <CaseNotesPanel caseId={c.id} />
          </div>
          <div className="cdx-sheet p-4">
            <h3 className="cdx-sheet-title mb-3">Attachments</h3>
            <CaseAttachmentsPanel caseId={c.id} />
          </div>
        </div>

        {/* History timeline — one rail, one dot per event, mono timestamps. */}
        <div className="cdx-sheet p-4">
          <h3 className="cdx-sheet-title mb-4">
            <History className="w-3.5 h-3.5" />
            Status History
          </h3>
          <ol className="cdx-rail space-y-3">
            {(c.history || []).length === 0 && (
              <li className="text-xs text-ds-muted">No history recorded.</li>
            )}
            {(c.history || []).slice().reverse().map((h) => (
              <li key={h.id} className="relative flex items-start gap-2 text-xs">
                <span className="cdx-dot" aria-hidden="true" />
                <div className="min-w-0">
                  <span className="font-bold text-ds-ink capitalize">{h.status.replace('_', ' ')}</span>
                  {h.notes && <span className="text-ds-body"> — {h.notes}</span>}
                  <div className="cdx-time mt-0.5">
                    {h.timestamp} {h.updated_by ? `• ${h.updated_by}` : ''}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
};
