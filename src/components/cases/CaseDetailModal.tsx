import { formatPKR, roundMoney } from '../../services/financeDomain';
import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useTransientMessage } from '../common/useTransient';
import { useAppAuth, useAppActions, useAppLabs, useAppCases, useAppBilling, useAppSettings } from '../../context/AppContext';
import { can, canPost } from '../../services/permissions';
import { DentalCase, CaseStatus, PriorityLevel, ToothDetail, CaseAttachment } from '../../types';
import Odontogram, { type OdontogramData } from './Odontogram';
import { CaseNotesPanel } from './CaseNotesPanel';
import { CaseQcPanel } from './CaseQcPanel';
import { CaseJobSlipModal } from './CaseJobSlipModal';
import { CaseProgressIndicator } from './CaseProgressIndicator';
import { openFileInBrowser, isSafeFileUrl, readFileAsDataUrl } from '../../utils/fileUtils';
import { CASE_ATTACHMENT_FILE_OPTIONS, validateFileContent } from '../../services/fileValidation';
import { useDialogBehavior } from '../common/ui/useDialogBehavior';
import { GlassSelect } from '../common/ui/GlassSelect';
import { ConfirmDialog } from '../common/ui/ConfirmDialog';
import { stripDoctorHonorific } from '../../utils/doctorName';
import { catalogNeedsTeeth, billingUnitsForCase } from '../../utils/catalogToothRequirement';
import {
  X,
  Check,
  Trash2,
  Bookmark,
  FileText,
  Paperclip,
  AlertCircle,
  Printer,
  Maximize2,
  Minimize2,
  Download,
  Upload,
  CheckCircle2,
  Box,
  Layers,
  ExternalLink,
  ArrowRight,
  ArrowLeft,
} from 'lucide-react';
import { PRIORITY_SLA_DAYS, prioritySlaLabel, computeSlaDueDate } from '../../services/prioritySla';
import { resolveOverrideForCase } from '../../services/pricingOverride';
import { useJarvisForm } from '../../services/jarvisForms';
import { DatePickerSingle } from '../common/DatePickerSingle';
import { addDaysISO, todayISO } from '../common/DatePickerRange';
import { receivedDateFor } from '../../utils/dateUtils';

/* ------------------------------------------------------------------ */
/*  Design system — Soft Structuralism                                 */
/*  Warm cream canvas · espresso ink · teal accent · hairline bezels   */
/* ------------------------------------------------------------------ */

const EASE = 'ease-[cubic-bezier(0.32,0.72,0,1)]';

/* Module-level field primitives (no hooks — safe to define here) */

/* Eyebrows deliberately carry no ordinal. The wizard stepper already owns
   01/02/03, so the cards used to carry a second, never-completed numbering
   that duplicated `02` and skipped the financial card. Names only. */
const Eyebrow: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = '' }) => (
  <span className={`inline-flex items-center rounded-full px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-ink-muted ${className}`}>
    {children}
  </span>
);

/**
 * `htmlFor` is what makes this a real label. As a bare <span> the visual
 * caption was invisible to assistive tech and to clicking, so every control
 * below announced only its placeholder. Pass the control's id.
 */
const FieldLabel: React.FC<{ children: React.ReactNode; required?: boolean; htmlFor?: string }> = ({
  children,
  required,
  htmlFor,
}) => {
  const className = 'mb-1.5 block text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-body';
  const content = (
    <>
      {children}
      {required && <span className="ml-1 text-brand-600" aria-hidden="true">*</span>}
    </>
  );
  return htmlFor ? (
    <label htmlFor={htmlFor} className={className}>{content}</label>
  ) : (
    <span className={className}>{content}</span>
  );
};

const inputCls = `w-full rounded-xl bg-ds-surface/60 px-3.5 py-2.5 text-sm text-ds-ink ring-1 ring-ds-line
  placeholder:text-ink-muted shadow-[inset_0_1px_0_rgba(255,255,255,0.6)] transition-all duration-500 ${EASE}
  hover:ring-ds-line/80 focus:outline-none focus:ring-2 focus:ring-brand-600/40`;

/* One deck plate, drawn by `.cdx-plate` / `.cdx-plate-inner` in
   cases-kinetic.css: outer rim, inner sheet, single hairline. The two names stay
   because the markup nests them and the inner one owns the padding. */
const bezelCard = `cdx-plate`;
const bezelCardInner = `cdx-plate-inner`;

/**
 * A nested overlay (attachment preview, preset template) opened from inside the
 * wizard. It registers with the same dialog stack `useDialogBehavior` uses, so
 * while it is on top the wizard's own Escape handler stands down and Tab stays
 * trapped in the overlay. Without this a nested Escape would close the whole
 * wizard out from under the overlay.
 */
const NestedDialog: React.FC<{ onClose: () => void; label: string; children: React.ReactNode }> = ({
  onClose,
  label,
  children,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  useDialogBehavior(ref, true, onClose);
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="cdx-nested-scrim absolute inset-0 z-[60] flex items-center justify-center p-4"
    >
      {children}
    </div>
  );
};

interface CaseDetailModalProps {
  initialCase?: DentalCase | null; // null if creating new case
  /** Pre-selected shade for a NEW case (e.g. picked in the dashboard shade guide). */
  initialShade?: string | null;
  onClose: () => void;
}

/* Wizard step definitions — attachments are NOT a creation gate: they are
   managed inside the Teeth & Shade step once the case exists. There is no
   fourth "review" step: step 3 is the last one and it ends with Create. */
type StepKey = 'basics' | 'chart' | 'schedule';

/* The footer carries a `Step N of M - Name` line at `sm:block md:hidden`, and
     that breakpoint pair is deliberate rather than accidental: this full nav is
     on screen from `md:` up, so at desktop the step was being named twice on
     one screen - here, and again in the footer. Below `md` this collapses to a
     bare dot strip that carries no label, which is the only place the footer
     line earns its keep. */
  const STEPS: { key: StepKey; numeral: string; label: string; caption: string }[] = [
  { key: 'basics', numeral: '01', label: 'Procedure', caption: 'Clinic, doctor & case type' },
  { key: 'chart', numeral: '02', label: 'Teeth & Shade', caption: 'FDI charting & aesthetics' },
  { key: 'schedule', numeral: '03', label: 'Schedule & Price', caption: 'SLA, delivery, billing & review' },
];

const CaseDetailModalInner: React.FC<CaseDetailModalProps> = ({
  initialCase,
  initialShade,
  onClose,
}) => {
  const { user } = useAppAuth();
  const { labs, caseTypes, pricingOverrides, getDoctorPreferredLab } = useAppLabs();
const { cases, caseAttachments } = useAppCases();
const { invoices } = useAppBilling();
const { userPreferences } = useAppSettings();
  const { addCase, updateCase, deleteCase, saveAsTemplate, setDoctorPreferredLab, addCaseAttachment, deleteCaseAttachment } = useAppActions();

  /* The `normal`-priority turnaround fallback from Settings → Preferences. That
   * preference is a real control with real input, and for years nothing read
   * it — the SLA table ignored it and the promise came from the table alone. */
  const normalFallbackDays = userPreferences?.default_turnaround_days;

  const isEdit = Boolean(initialCase?.id);
  const attachmentsForCase = isEdit && initialCase ? (caseAttachments[initialCase.id] || []) : [];

  /* Jarvis fill_form: voice pre-fills basics for a NEW case — patient,
     procedure/type, price, shade, delivery date, instructions — while the
     operator reviews on screen before pressing Create. */
  useJarvisForm('case-detail-modal', !isEdit, {
    patientName: (v) => setPatientName(String(v || '')),
    caseTypeId: (v) => setCaseTypeId(String(v || '')),
    price: (v) => setPrice(Number(v) || 0),
    shade: (v) => setShade(String(v || '')),
    deliveryDate: (v) => setDeliveryDate(String(v || '')),
    instructions: (v) => setInstructions(String(v || '')),
  });

  /* ---------------------------- form state (preserved) ---------------------------- */
  const [patientName, setPatientName] = useState(initialCase?.patient_name || '');
  const [labId, setLabId] = useState(initialCase?.lab_id || labs[0]?.id || '');
  const [caseTypeId, setCaseTypeId] = useState(
    initialCase?.case_type_id || caseTypes[0]?.id || ''
  );
  /* The clinic's doctor is stored in `contact_person` by the clinic form
     (`doctor_name` on a lab is an optional legacy alias), so both are read.
     The picker's onChange never runs for the value a new case starts on, so
     the first clinic's doctor is filled here too. */
  const doctorOfClinic = (clinic?: { doctor_name?: string; contact_person?: string }) =>
    clinic?.doctor_name || clinic?.contact_person || '';
  const [doctorName, setDoctorName] = useState(
    initialCase?.doctor_name || (initialCase ? '' : doctorOfClinic(labs[0])),
  );
  const [pendingAttachments, setPendingAttachments] = useState<Omit<CaseAttachment, 'id' | 'case_id' | 'uploaded_at'>[]>([]);
  /* Charting starts EMPTY on a new case.
     This used to default to [11, 21], which silently charted two teeth the
     operator never selected — they appeared on the odontogram, in the saved
     tooth_details, on the job slip, and in the unit count behind the auto-price,
     all from one unasked-for default. A case must start at what was actually
     chosen. An existing case or a template still restores its own teeth. */
  const [selectedTeeth, setSelectedTeeth] = useState<number[]>(
    initialCase?.selected_teeth || []
  );
  const [toothDetails, setToothDetails] = useState<Record<number, ToothDetail>>(
    initialCase?.tooth_details || {}
  );
  const [material, setMaterial] = useState<string>(
    initialCase?.material || 'Zirconia (Multi-layer 3D Pro)'
  );
  /* Bench routing (migration 015). Empty means "not routed yet", which the
     dashboard reports as Unassigned rather than guessing. */
  const [shade, setShade] = useState(initialCase?.shade || initialShade || 'A2');

  /* Priority seed: an existing case keeps what it has. New cases start at
     Medium ('normal'), matching the v2.31.26 behaviour — the Settings control
     "Default Priority for New Cases" is inert on this build (it is hidden in
     Settings) and is pending either full restoration or removal. */
  const seedPriority: PriorityLevel = initialCase?.priority || 'normal';

  const [priority, setPriority] = useState<PriorityLevel>(seedPriority);
  /* A new case has no delivery date of its own yet, so it always derives one
     from its (Medium by default) priority's SLA — even when a caller hands us
     a placeholder date. Editing an existing case keeps the date it had. */
  const [deliveryDate, setDeliveryDate] = useState(
    isEdit
      ? initialCase?.delivery_date || computeSlaDueDate(seedPriority, new Date(), normalFallbackDays)
      : computeSlaDueDate(seedPriority, new Date(), normalFallbackDays)
  );
  /* Day the lab received the job — what the slip prints. Optional and
     pre-filled with today for a NEW case: a job normally arrives today, and an
     operator registering a backlog case can back-date it. Never blocks the
     save.
     An EXISTING case seeds from its own day: received_date when set, else the
     day it was keyed (pre-migration-019 rows have no received date). Seeding
     today here re-dated every old invoice on the next edit. */
  const [receivedDate, setReceivedDate] = useState(
    initialCase ? receivedDateFor(initialCase) : todayISO()
  );
  /* Only a date the operator actually picked is sent back. The seeded value is
     already on the invoice; echoing it on every save moved pre-migration
     invoices into the current month. */
  const [receivedDateDirty, setReceivedDateDirty] = useState(false);
  /* Clear Aligners job type (migration 031). Entered AFTER the series is
     produced and packed; counts drive the printed tray list and the price. */
  const [alignerUpper, setAlignerUpper] = useState<number>(
    initialCase?.aligner_upper_count ?? 0
  );
  const [alignerLower, setAlignerLower] = useState<number>(
    initialCase?.aligner_lower_count ?? 0
  );
  /* Both are transient notices owned by the hook now, so the timer is cleared on
     unmount and re-armed per trigger. They previously used bare setTimeouts —
     changing priority twice inside 2.5s stacked two timers and cleared the
     feedback early, and closing the modal mid-window left a timer writing to a
     state with no component behind it. */
  const [priorityFeedback, flashPriorityFeedback] = useTransientMessage(2500);
  const [previewModalAttachment, setPreviewModalAttachment] = useState<{
    filename: string;
    file_type: string;
    file_url: string;
    uploaded_by?: string;
    uploaded_at?: string;
    file_size?: string;
    id?: string;
  } | null>(null);
  const [uploadNotice, flashUploadNotice] = useTransientMessage(3000);

  const [price, setPrice] = useState<number>(
    initialCase?.price || caseTypes.find((ct) => ct.id === initialCase?.case_type_id)?.base_price || caseTypes[0]?.base_price || 0
  );
  const [discount, setDiscount] = useState<number>(initialCase?.discount || 0);
  const [instructions, setInstructions] = useState(
    initialCase?.instructions || ''
  );
  const [status, setStatus] = useState<CaseStatus>(initialCase?.status || 'received');
  /* CASE-09: `status` is a snapshot taken when the editor opened, but the case
     can move underneath it — recording a QC result writes the live case at
     once (a pass moves it to `ready`). Only a stage the operator actually
     clicked may be submitted, or the next Save silently undoes the QC
     decision. The live case is read for display and gating. */
  const [statusTouched, setStatusTouched] = useState(false);
  const liveCase = isEdit && initialCase ? (cases || []).find((c) => c.id === initialCase.id) : undefined;
  const effectiveStatus: CaseStatus = statusTouched ? status : (liveCase?.status ?? status);
  /* QC-01: the QC lock is about the STORED case, not the stepper's local edit.
     A click on "Received" used to unlock a delivered case's inspection panel;
     the lock must follow the live row even while the operator is browsing
     stages. `effectiveStatus` stays the display value for the stepper. */
  const qcLockStatus: CaseStatus = liveCase?.status ?? status;
  const qcLocked = qcLockStatus === 'delivered' || qcLockStatus === 'cancelled';
  const linkedInvoices = isEdit && initialCase ? (invoices || []).filter((inv) => inv.case_id === initialCase.id) : [];
  const mayDeleteCase = can(user, 'case:delete');
  // Deleting the case voids its invoices: same authority as deleteInvoice.
  const mayVoidLinkedInvoice = linkedInvoices.length === 0 || canPost(user, 'invoice:void');
  const [photoUrl, setPhotoUrl] = useState<string>(initialCase?.photo_url || '');

  const [isFullScreen, setIsFullScreen] = useState(false);
  const [statusNote, setStatusNote] = useState('');
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [templateNameInput, setTemplateNameInput] = useState('');
  const [showJobSlipModal, setShowJobSlipModal] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  /* ---------------------------- wizard state ---------------------------- */
  const STEP_SETTLE_MS = 350;
  const stepEnteredAtRef = React.useRef(0);
  const committingRef = useRef(false);
  /* V-19 dialog behaviour: focus moves in, Tab stays inside, Escape closes,
     focus returns to the row that opened the wizard. */
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogBehavior(dialogRef, true, onClose);
  const [step, setStep] = useState(0);
  /* Editing jumps straight to any step — the record already exists, so nothing
     is being bypassed. Creating starts locked to step 1. */
  const [maxVisited, setMaxVisited] = useState(isEdit ? STEPS.length - 1 : 0);
  const [attempted, setAttempted] = useState(false);

  /* Catalog products that are not per-tooth work opt out of charting. An unknown
     or unset flag is read as "required", so every product saved before migration
     021 behaves exactly as it did. The teeth/shade state is deliberately left
     untouched when the flag flips: it is only cleared on commit, so switching
     back to a per-tooth product does not silently discard a charted case. */
  const needsTeeth = catalogNeedsTeeth(caseTypes.find((ct) => ct.id === caseTypeId));

  /* Clear Aligners (migration 031). Detection reads the TYPE NAME so a renamed
     catalog row stays recognisable to the wizard; the rate comes from the
     catalog base price (the operator edits it in the price list). */
  const selectedType = caseTypes.find((ct) => ct.id === caseTypeId);
  const isAlignerType = !!selectedType && /aligner/i.test(selectedType.name);
  const stageRate = isAlignerType ? Number(selectedType?.base_price) || 0 : 0;
  const alignerStages = alignerUpper + alignerLower;

  const stepValid: Record<StepKey, boolean> = {
    basics: !!(labId && caseTypeId && doctorName.trim().length >= 2 && doctorName.trim().length <= 100),
    chart: needsTeeth ? selectedTeeth.length > 0 : (isAlignerType ? alignerStages > 0 : true),
    schedule:
      !!deliveryDate &&
      !isNaN(new Date(deliveryDate).getTime()) &&
      new Date(deliveryDate).getTime() <= Date.now() + 365 * 24 * 60 * 60 * 1000 &&
      price > 0 &&
      !isNaN(price) &&
      discount >= 0 &&
      !isNaN(discount) &&
      discount <= price,
  };

  const stepError: Record<StepKey, string | null> = {
    basics: !doctorName.trim()
      ? 'Doctor name is required'
      : doctorName.trim().length < 2 || doctorName.trim().length > 100
      ? 'Doctor name must be between 2 and 100 characters'
      : !labId
      ? 'Please select a dental clinic'
      : !caseTypeId
      ? 'Please select a case procedure / type'
      : null,
    chart: needsTeeth && selectedTeeth.length === 0
      ? 'At least one tooth must be selected on the FDI chart'
      : isAlignerType && alignerStages === 0
      ? 'Enter stages for at least one arch'
      : null,
    schedule: !deliveryDate || isNaN(new Date(deliveryDate).getTime())
      ? 'Delivery date is required'
      : new Date(deliveryDate).getTime() > Date.now() + 365 * 24 * 60 * 60 * 1000
      ? 'Delivery date cannot be more than 1 year in the future'
      : price <= 0 || isNaN(price)
      ? 'Base price must be a positive number'
      : discount < 0 || isNaN(discount)
      ? 'Discount cannot be negative'
      : discount > price
      ? 'Discount cannot exceed case price'
      : null,
  };

  const goToStep = (i: number) => {
    if (i <= maxVisited) {
      setStep(i);
      setAttempted(false);
    }
  };

  const goNext = () => {
    if (!stepValid[STEPS[step].key]) {
      setAttempted(true);
      return;
    }
    setAttempted(false);
    const n = Math.min(step + 1, STEPS.length - 1);
    setStep(n);
    setMaxVisited((m) => Math.max(m, n));
  };

  const goBack = () => {
    setAttempted(false);
    setStep((s) => Math.max(0, s - 1));
  };

  /* ---------------------------- helpers (preserved) ---------------------------- */

  const getAttachmentCategory = (filename?: string, file_type?: string) => {
    const lowerName = (filename || '').toLowerCase();
    const ext = lowerName.split('.').pop() || '';
    const safeType = (file_type || '').toLowerCase();
    if (['stl', 'ply', 'obj', 'cad'].includes(ext) || safeType.includes('sla') || safeType.includes('model')) {
      return {
        category: '3D Dental Scan / CAD Model',
        badge: 'bg-brand-50 text-brand-700 ring-1 ring-brand-600/20',
        kind: 'cad'
      };
    }
    if (['dcm', 'dicom'].includes(ext) || safeType.includes('dicom')) {
      return {
        category: 'CBCT / DICOM Scan',
        badge: 'bg-violet-50 text-violet-800 ring-1 ring-violet-600/20',
        kind: 'dicom'
      };
    }
    if (['jpg', 'jpeg', 'png', 'webp', 'heic', 'svg'].includes(ext) || safeType.startsWith('image/')) {
      return {
        category: 'Patient Photo / Shade Image',
        badge: 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-600/20',
        kind: 'image'
      };
    }
    if (['pdf', 'doc', 'docx', 'txt'].includes(ext) || safeType.includes('pdf') || safeType.includes('word')) {
      return {
        category: 'Prescription / Clinical Notes',
        badge: 'bg-amber-50 text-amber-800 ring-1 ring-amber-600/20',
        kind: 'doc'
      };
    }
    return {
      category: 'Case File Attachment',
      badge: 'bg-slate-100 text-slate-600 ring-1 ring-slate-200',
      kind: 'file'
    };
  };

  const handlePriorityToggle = (newP: PriorityLevel) => {
    setPriority(newP);
    const label = prioritySlaLabel(newP);
    if (isEdit && initialCase) {
      updateCase(initialCase.id, { priority: newP }, `Priority set (${label})`);
      flashPriorityFeedback('success', `Priority set: ${label}`);
    } else {
      setDeliveryDate(computeSlaDueDate(newP, new Date(), normalFallbackDays));
      flashPriorityFeedback('success', `Priority set: ${label} — delivery auto-set`);
    }
  };

  const handleLocalFileUpload = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    let added = 0;

    for (const file of Array.from(fileList)) {
      /* CASE-15 / ADV-08: the size cap and the magic-byte check run before the
         base64 read, so nothing unsafe is ever held in state or persisted. */
      const check = await validateFileContent(file, CASE_ATTACHMENT_FILE_OPTIONS);
      if (!check.ok) {
        flashUploadNotice('error', check.error || 'File not accepted.');
        continue;
      }
      const safeType = check.mime || 'application/octet-stream';
      const safeName = file.name || 'unnamed-file';
      try {
        const dataUrl = await readFileAsDataUrl(new Blob([file], { type: safeType }));
        const newAttachment: Omit<CaseAttachment, 'id' | 'case_id' | 'uploaded_at'> = {
          filename: safeName,
          file_type: safeType,
          file_url: dataUrl,
          uploaded_by: user ? user.name : 'Lab Staff',
          file_size: `${(file.size / (1024 * 1024)).toFixed(2)} MB`
        };

        if (isEdit && initialCase) {
          addCaseAttachment(initialCase.id, newAttachment);
        } else {
          setPendingAttachments(prev => [...(prev || []), newAttachment]);
          if (!photoUrl && safeType.startsWith('image/')) {
            setPhotoUrl(dataUrl);
          }
        }
        added++;
      } catch (e) {
        console.warn('Error reading file attachment:', e);
        flashUploadNotice('error', `Could not read ${safeName}.`);
      }
    }
    if (added > 0) flashUploadNotice('success', `Added ${added} file(s) from local storage!`);
  };

  const preferredLab = doctorName ? getDoctorPreferredLab(doctorName) : undefined;

  /* Auto pricing on product / charting changes (create mode).
     ONE effect owns both numbers. They used to be split: the product effect set
     the override's percentage discount from a SINGLE unit, and the charting
     effect re-priced the case without touching the discount. A 1,000 override
     at 10% on 16 units therefore billed 16,000 with a 100 discount (15,900)
     instead of a 1,600 discount (14,400), and the gap grew with every unit
     charted. Deriving both from the same gross total keeps them in step.

     The unit count follows the product's billing basis rather than always the
     tooth count: a 3-unit bridge bills per span and a complete denture per
     arch, so multiplying their base price by 16 teeth would over-bill them.
     `billingUnitsForCase` normalises the catalogue's free-text `unit_basis`;
     unknown or absent text keeps the historic per-tooth behaviour.

     Aligners bill per TRAY STAGE, which the arch panel supplies instead of
     teeth — including zero (an aligner case with no stages committed yet is a
     zero-value job).

     A saved case keeps the figure it was billed at: re-deriving it on open
     would silently restate a price a clinic may already have paid or quoted. */
  useEffect(() => {
    if (isEdit) return;

    const selectedCT = caseTypes.find((ct) => ct.id === caseTypeId);
    if (!selectedCT) return;

    const override = resolveOverrideForCase(pricingOverrides, labId, caseTypeId);
    const unitPrice = override ? override.custom_price : selectedCT.base_price;

    const units = isAlignerType
      ? alignerStages
      : billingUnitsForCase({ unit_basis: selectedCT.unit_basis, selected_teeth: selectedTeeth });

    const gross = roundMoney(unitPrice * units);
    setPrice(gross);
    setDiscount(
      override?.discount_percentage
        ? roundMoney((gross * override.discount_percentage) / 100)
        : 0,
    );
  }, [selectedTeeth, caseTypeId, labId, isEdit, caseTypes, pricingOverrides, alignerStages, isAlignerType]);

  const handleApplyPreferredLab = () => {
    if (preferredLab) {
      setLabId(preferredLab.lab_id);
    }
  };

  const handleSetDoctorPreference = () => {
    if (!doctorName.trim() || !labId) return;
    const selectedLab = labs.find((l) => l.id === labId);
    if (selectedLab) {
      setDoctorPreferredLab(doctorName.trim(), labId, selectedLab.name);
      alert(`Set "${selectedLab.name}" as preferred lab for ${doctorName}`);
    }
  };

  /* ---------------------------- validation & submit (preserved) ---------------------------- */

  const validate = () => {
    const errs: Record<string, string> = {};

    if (!labId) errs.labId = 'Please select a dental clinic';
    if (!caseTypeId) errs.caseTypeId = 'Please select a case material type';

    if (!doctorName.trim()) {
      errs.doctorName = 'Doctor name is required';
    } else if (doctorName.trim().length < 2 || doctorName.trim().length > 100) {
      errs.doctorName = 'Doctor name must be between 2 and 100 characters';
    }

    if (needsTeeth && selectedTeeth.length === 0) {
      errs.selectedTeeth = 'At least one tooth must be selected on the FDI chart';
    }

    if (shade && shade.length > 50) {
      errs.shade = 'Shade text cannot exceed 50 characters';
    }

    if (!deliveryDate) {
      errs.deliveryDate = 'Delivery date is required';
    } else {
      const delTime = new Date(deliveryDate).getTime();
      const maxTime = new Date().getTime() + 365 * 24 * 60 * 60 * 1000;
      if (isNaN(delTime)) {
        errs.deliveryDate = 'Invalid delivery date';
      } else if (delTime > maxTime) {
        errs.deliveryDate = 'Delivery date cannot be more than 1 year in the future';
      }
    }

    if (price <= 0 || isNaN(price)) {
      errs.price = 'Price must be a positive number';
    }

    if (discount < 0 || isNaN(discount)) {
      errs.discount = 'Discount cannot be negative';
    } else if (discount > price) {
      errs.discount = 'Discount cannot exceed case price';
    }

    if (instructions && instructions.length > 1000) {
      errs.instructions = 'Instructions cannot exceed 1000 characters';
    }

    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const jumpToFirstInvalidStep = () => {
    if (!stepValid.basics) { setStep(0); return; }
    if (!stepValid.chart) { setStep(1); return; }
    if (!stepValid.schedule) { setStep(2); return; }
  };

  /* The only place a case is ever written. Reachable from the last step only,
     and never within a moment of arriving there: a fast double click used to
     let the second press land on the freshly mounted submit button and save a
     half-filled case (the "saves on step 2" report). */
  const commitCase = () => {
    if (step < STEPS.length - 1) return;
    if (Date.now() - stepEnteredAtRef.current < STEP_SETTLE_MS) return;

    if (!validate()) {
      jumpToFirstInvalidStep();
      setAttempted(true);
      return;
    }

    const selectedLab = labs.find((l) => l.id === labId);
    const selectedCT = caseTypes.find((ct) => ct.id === caseTypeId);

    const finalPrice = Math.max(0, price - discount);

    /* A product that is not per-tooth work is stored with empty teeth and no
       shade. Every output keys off that emptiness — rather than the catalog flag —
       so a printed slip can never claim a tooth the case does not have. */
    const savedTeeth = needsTeeth ? selectedTeeth : [];
    const savedToothDetails = needsTeeth ? toothDetails : {};
    const savedShade = needsTeeth ? shade.trim() : '';

    if (committingRef.current) return;
    committingRef.current = true;

    if (isEdit && initialCase) {
      const editPayload: Partial<DentalCase> = {
        patient_name: patientName.trim() || initialCase.patient_name,
        lab_id: labId,
        lab_name: selectedLab ? selectedLab.name : initialCase.lab_name,
        case_type_id: caseTypeId,
        case_type_name: selectedCT ? selectedCT.name : initialCase.case_type_name,
        doctor_name: stripDoctorHonorific(doctorName),
        selected_teeth: savedTeeth,
        tooth_details: savedToothDetails,
        shade: savedShade,
        material: material.trim(),
        delivery_date: deliveryDate,
        aligner_upper_count: isAlignerType ? alignerUpper : null,
        aligner_lower_count: isAlignerType ? alignerLower : null,
        priority,
        price,
        discount,
        final_price: finalPrice,
        instructions: instructions.trim(),
        // Only a stage the operator actually clicked: the QC panel can move
        // the live case while this editor is open (CASE-09).
        ...(statusTouched ? { status: status === 'draft' ? 'received' : status } : {}),
        photo_url: photoUrl
      };
      /* Only a date the operator changed: an untouched pre-migration case must
         not drag its invoice into the current month. */
      if (receivedDateDirty) editPayload.received_date = receivedDate || null;
      updateCase(initialCase.id, editPayload, statusNote);
    } else {
      const newCase = addCase({
        patient_name: patientName.trim() || undefined,
        lab_id: labId,
        lab_name: selectedLab ? selectedLab.name : 'Unknown Lab',
        case_type_id: caseTypeId,
        case_type_name: selectedCT ? selectedCT.name : 'Zirconia Crown',
        doctor_name: stripDoctorHonorific(doctorName),
        selected_teeth: savedTeeth,
        tooth_details: savedToothDetails,
        shade: savedShade,
        material: material.trim(),
          delivery_date: deliveryDate,
        received_date: receivedDate || null,
        aligner_upper_count: isAlignerType ? alignerUpper : null,
        aligner_lower_count: isAlignerType ? alignerLower : null,
        priority,
        price,
        discount,
        final_price: finalPrice,
        instructions: instructions.trim(),
        photo_url: photoUrl,
        status: status === 'draft' ? 'received' : status,
      });

      if (newCase && pendingAttachments.length > 0) {
        pendingAttachments.forEach(att => addCaseAttachment(newCase.id, att));
      }
    }

    onClose();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // Enter key / stray submit on a non-final step means "advance", never save.
    if (step < STEPS.length - 1) {
      goNext();
      return;
    }
    commitCase();
  };

  const handleSaveAsTemplate = () => {
    if (!templateNameInput.trim()) return;
    const selectedCT = caseTypes.find((ct) => ct.id === caseTypeId);

    saveAsTemplate(
      templateNameInput.trim(),
      {
        id: '',
        case_number: '',
        lab_id: labId,
        lab_name: '',
        case_type_id: caseTypeId,
        case_type_name: selectedCT ? selectedCT.name : 'Zirconia Crown',
        doctor_name: stripDoctorHonorific(doctorName),
        selected_teeth: selectedTeeth,
        shade,
        delivery_date: deliveryDate,
        priority,
        price,
        discount,
        final_price: price - discount,
        instructions,
        status: effectiveStatus,
        created_at: '',
        updated_at: '',
        history: []
      },
      'Template created from case form'
    );

    setTemplateModalOpen(false);
    setTemplateNameInput('');
    alert('Template saved successfully!');
  };

  const finalComputedPrice = Math.max(0, price - discount);

  /* Tracks when the wizard landed on the current step so the final submit can
     ignore a click that was really aimed at the "Continue" button. */
  useEffect(() => {
    stepEnteredAtRef.current = Date.now();
  }, [step]);

  useEffect(() => {
    committingRef.current = false;
  }, [initialCase?.id]);

  /* Priority visual mapping */
  const priorityDot: Record<PriorityLevel, string> = {
    low: 'bg-sky-500',
    normal: 'bg-brand-600',
    high: 'bg-fill-warning',
    urgent: 'bg-fill-danger',
  };
  const priorityHeaderBadge: Record<PriorityLevel, string> = {
    low: 'bg-sky-400/10 text-sky-300 ring-1 ring-sky-400/30',
    normal: 'bg-brand-50 text-brand-700 ring-1 ring-brand-200',
    high: 'bg-amber-400/10 text-amber-300 ring-1 ring-amber-400/30',
    urgent: 'bg-rose-400/10 text-rose-300 ring-1 ring-rose-400/30',
  };

  /* The Enter chain: patient → dental clinic → doctor → procedure →
     Continue. Clinic comes first because picking it auto-fills the doctor
     from the lab record — the operator never retypes it. Select triggers
     wire their Enter via GlassSelect's onEnterAdvance; the menu remains
     reachable with ArrowDown / Space / click. */
  /* Holds the last doctor value this wizard wrote by auto-fill — so a
     clinic switch can refresh it without ever touching a manual edit. ''
     is the sentinel: real names are ≥ 2 chars, so it never matches. */
  /* Starts holding the auto-filled name (see doctorName), so changing the
     clinic replaces it instead of keeping a stale doctor. */
  const lastAutoDoctorRef = useRef(initialCase ? '' : doctorOfClinic(labs[0]));
  /* A new case opens with the first clinic preselected (long-standing
     behaviour) — carry that clinic's doctor straight into the doctor
     field on mount, so the operator's thumb never leaves the keys. */
  useEffect(() => {
    if (isEdit || doctorName.trim()) return;
    const clinic = labs.find((l) => l.id === labId);
    if (clinic?.doctor_name) {
      setDoctorName(clinic.doctor_name);
      lastAutoDoctorRef.current = clinic.doctor_name;
    }
    // Mount-only: neither labId nor doctorName triggers an auto-fill after boot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const focusField = (id: string) => {
    document.getElementById(id)?.focus();
  };
  const handleAdvanceKey = (e: React.KeyboardEvent<HTMLInputElement>, nextId: string) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    focusField(nextId);
  };

  /* ================================================================== */
  /*  Shared step content — used by the create wizard AND the edit form  */
  /* ================================================================== */

  const renderBasicsSection = () => (
    /* No bezel card. This block used to be a bordered, filled surface with its
       own eyebrow row, INSIDE the modal's own surface - three nested planes for
       four fields, which is why the step read far bigger than the work in it.
       The modal's padding is the boundary now and the section needs one label.

       It also used to carry TWO labels for the same thing: `Referral` and, in
       mono caps, `WHO & WHAT`. One is enough; the second was decoration. */
    <div>
        <div className="mb-4">
          <Eyebrow>Referral</Eyebrow>
          <p className="mt-1 text-[11.5px] text-ink-muted">
            The clinic, doctor and procedure for this case.
          </p>
        </div>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="case-patient-name">Patient Name / ID</FieldLabel>
              <input
                id="case-patient-name"
                type="text"
                value={patientName}
                onChange={(e) => setPatientName(e.target.value)}
                onKeyDown={(e) => handleAdvanceKey(e, 'case-lab-id')}
                placeholder="e.g. Sarah Jenkins"
                className={inputCls}
              />
            </div>
            <div>
              <div className="flex items-end justify-between">
                <FieldLabel required htmlFor="case-lab-id">Dental Clinic</FieldLabel>
                {doctorName && labId && (
                  <button
                    type="button"
                    onClick={handleSetDoctorPreference}
                    className={`mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-brand-700 transition-colors hover:text-brand-600 ${EASE}`}
                  >
                    Set preferred
                  </button>
                )}
              </div>
              <GlassSelect
                value={labId}
                onChange={(v) => {
                  setLabId(v);
                  if (errors.labId) setErrors((prev) => ({ ...prev, labId: '' }));
                  /* Clinics name their referring doctor in the lab record — the
                     operator should not retype it per case. Only fills when
                     the field is empty or still holds the previous
                     auto-filled value; never a manually edited name. */
                  const clinicDoctor = doctorOfClinic(labs.find((l) => l.id === v));
                  if (
                    clinicDoctor &&
                    (doctorName.trim() === '' || doctorName === lastAutoDoctorRef.current)
                  ) {
                    setDoctorName(clinicDoctor);
                    lastAutoDoctorRef.current = clinicDoctor;
                    if (errors.doctorName) setErrors((prev) => ({ ...prev, doctorName: '' }));
                  }
                }}
                onEnterAdvance={() => focusField('case-doctor-name')}
                triggerId="case-lab-id"
                ariaLabel="Laboratory"
                searchable
                className="w-full px-3.5 py-2.5 text-sm"
                options={labs.map((l) => ({
                  value: l.id,
                  label: l.phone ? `${l.name} (${l.phone})` : l.name,
                }))}
              />
              {errors.labId && (
                <p id="case-lab-id-error" className="mt-1 text-[11px] font-medium text-ink-danger">{errors.labId}</p>
              )}
              {preferredLab && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-brand-50/70 px-3 py-2 text-xs text-brand-700 ring-1 ring-brand-600/15">
                  <span className="truncate">
                    Preferred lab: <strong className="font-semibold">{preferredLab.lab_name}</strong>
                  </span>
                  {labId !== preferredLab.lab_id && (
                    <button
                      type="button"
                      onClick={handleApplyPreferredLab}
                      className={`shrink-0 ds-glass-pill px-3 text-[10px] font-bold active:scale-[0.97] ${EASE}`}
                    >
                      Auto-select
                    </button>
                  )}
                </div>
              )}
            </div>
            <div>
              <FieldLabel required htmlFor="case-doctor-name">Doctor Name</FieldLabel>
              <input
                id="case-doctor-name"
                type="text"
                value={doctorName}
                onChange={(e) => {
                  setDoctorName(e.target.value);
                  lastAutoDoctorRef.current = '';
                  if (errors.doctorName) setErrors((prev) => ({ ...prev, doctorName: '' }));
                }}
                onKeyDown={(e) => handleAdvanceKey(e, 'case-type-id')}
                placeholder="e.g. Tariq Mahmood"
                aria-invalid={!!errors.doctorName}
                aria-describedby={errors.doctorName ? 'case-doctor-name-error' : undefined}
                className={inputCls}
              />
              {errors.doctorName && (
                <p id="case-doctor-name-error" className="mt-1 text-[11px] font-medium text-ink-danger">
                  {errors.doctorName}
                </p>
              )}
            </div>
            <div>
              <FieldLabel required htmlFor="case-type-id">Case Procedure / Type</FieldLabel>
              <GlassSelect
                value={caseTypeId}
                onChange={(v) => {
                  setCaseTypeId(v);
                  const ct = caseTypes.find((x) => x.id === v);
                  /* An aligner series runs scan → print → trim → collect — far
                     past the 10-day SLA. When the operator picks the aligner
                     product, seed a 30-day delivery date (still editable). */
                  if (ct && /aligner/i.test(ct.name)) {
                    setDeliveryDate(addDaysISO(todayISO(), 30));
                  }
                }}
                onEnterAdvance={() => focusField('case-step-continue')}
                triggerId="case-type-id"
                ariaLabel="Case procedure / type"
                searchable
                className="w-full px-3.5 py-2.5 text-sm"
                options={caseTypes.map((ct) => ({ value: ct.id, label: `${ct.name} (${formatPKR(ct.base_price)})` }))}
              />
            </div>
          </div>
        </div>
  );

  /* Odontogram is the single most expensive subtree on this surface — one
     render of the 32-tooth chart measured at ~27ms in jsdom. These props used
     to be rebuilt inline on every parent render, so a `memo` wrapper would have
     been pure decoration. Derive them from `toothDetails` once per change and
     keep the change handler stable; the chart then skips re-rendering when
     unrelated modal state moves (file uploads, validation messages). */
  const odontogramRestorations = useMemo(() => {
    return Object.entries(toothDetails || {}).reduce((acc, [t, d]) => {
      const detail = d as ToothDetail | undefined;
      if (detail?.prep_type) acc[Number(t)] = detail.prep_type;
      return acc;
    }, {} as Record<number, string>);
  }, [toothDetails]);

  const odontogramShades = useMemo(() => {
    return Object.entries(toothDetails || {}).reduce((acc, [t, d]) => {
      const detail = d as ToothDetail | undefined;
      if (detail?.shade) acc[Number(t)] = detail.shade;
      return acc;
    }, {} as Record<number, string>);
  }, [toothDetails]);

  const odontogramMaterials = useMemo(() => {
    return Object.entries(toothDetails || {}).reduce((acc, [t, d]) => {
      const detail = d as ToothDetail | undefined;
      if (detail?.material) acc[Number(t)] = detail.material;
      return acc;
    }, {} as Record<number, string>);
  }, [toothDetails]);

  const handleOdontogramChange = useCallback(({
    selected,
    restorationByTooth,
    shadeByTooth,
    materialByTooth,
    toothDetails: generatedDetails,
  }: OdontogramData) => {
    setSelectedTeeth(selected);
    if (errors.selectedTeeth && selected.length > 0) {
      setErrors((prev) => ({ ...prev, selectedTeeth: '' }));
    }
    /* The chart reports a detail object for every selected tooth, but most of
       it is synthesised - a surgical kit, a manufacturer and an implant size
       are filled in even for a crown - and it never carries `implant_brand`.
       Persisting that payload as-is invented clinical facts and erased the ones
       the operator had entered. Merge instead: keep the stored detail, and let
       the chart update only the fields it actually owns. */
    setToothDetails((prevDetails) => {
      const updatedDetails: Record<number, ToothDetail> = {};
      selected.forEach((t) => {
        const existing = prevDetails[t] || ({} as ToothDetail);
        updatedDetails[t] = {
          ...existing,
          tooth_number: t,
          prep_type: (restorationByTooth[t] as any) || existing.prep_type || 'crown',
          shade: shadeByTooth[t] || shade || existing.shade || 'A2',
          material: materialByTooth?.[t] || material || existing.material || 'Zirconia (Multi-layer 3D Pro)',
          notes: generatedDetails?.[t]?.notes || existing.notes || '',
        };
      });
      return updatedDetails;
    });
    if (selected.length > 0) {
      const latestTooth = selected[selected.length - 1];
      if (shadeByTooth[latestTooth]) {
        setShade(shadeByTooth[latestTooth]);
      }
      if (materialByTooth?.[latestTooth]) {
        setMaterial(materialByTooth[latestTooth]);
      }
    }
  }, [errors.selectedTeeth, shade, material]);

  const renderChartSection = () => (
    <div className="space-y-6">
      <div className={bezelCard}>
        <div className={bezelCardInner}>
          {!needsTeeth && (
            isAlignerType ? (
              <div className="mb-5">
                <Eyebrow>Aligner Series</Eyebrow>
                <p className="mt-2 text-[11.5px] text-ink-muted">
                  Stage counts per arch — entered after the series is produced and packed. Price is
                  computed stages × catalog rate, and can still be adjusted manually.
                </p>
                <div className="mt-3 flex flex-wrap items-end gap-x-6 gap-y-4">
                  {([
                    { key: 'U', label: 'Upper', value: alignerUpper, set: setAlignerUpper },
                    { key: 'L', label: 'Lower', value: alignerLower, set: setAlignerLower },
                  ] as const).map(({ key, label, value, set }) => (
                    <div key={key}>
                      <FieldLabel htmlFor={`case-aligner-${key.toLowerCase()}`}>{label} stages</FieldLabel>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label={`Decrease ${label.toLowerCase()} stages`}
                          onClick={() => set(Math.max(0, value - 1))}
                          className="cdx-choice flex h-9 w-9 items-center justify-center cursor-pointer text-base font-bold leading-none"
                        >
                          −
                        </button>
                        <input
                          id={`case-aligner-${key.toLowerCase()}`}
                          type="number"
                          min={0}
                          max={99}
                          inputMode="numeric"
                          value={value}
                          onChange={(e) => set(Math.max(0, Math.min(99, Number(e.target.value) || 0)))}
                          className={`${inputCls} w-20 text-center tabular-nums`}
                          aria-label={`${label} tray stages`}
                        />
                        <button
                          type="button"
                          aria-label={`Increase ${label.toLowerCase()} stages`}
                          onClick={() => set(Math.min(99, value + 1))}
                          className="cdx-choice flex h-9 w-9 items-center justify-center cursor-pointer text-base font-bold leading-none"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  ))}
                  <div className="text-[12px] font-medium text-slate-600">
                    <p className="font-mono tabular-nums text-slate-700">
                      {alignerStages} stages × {formatPKR(stageRate)}
                    </p>
                    <p className="mt-0.5 text-sm font-bold font-mono tabular-nums text-slate-900">
                      {formatPKR(alignerStages * stageRate)}
                    </p>
                  </div>
                  {attempted && isAlignerType && alignerStages === 0 && (
                    <p className="w-full text-[11px] font-medium text-ink-danger">
                      Enter stages for at least one arch
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="mb-5">
                <Eyebrow>FDI Charting</Eyebrow>
                <p className="cdx-log-row mt-2 px-4 py-3 text-xs leading-relaxed text-ds-body">
                  <span className="font-bold text-ds-ink">Not applicable to this product.</span>{' '}
                  {caseTypes.find((ct) => ct.id === caseTypeId)?.name} is not per-tooth work, so no
                  teeth or shade are recorded, and neither appears on the job slip or invoice.
                </p>
              </div>
            )
          )}
          {needsTeeth && (
            <>
              {/* The count used to appear TWICE: as a heavy black pill out here
                  and again as the chart's own `N Units Active` badge, sitting
                  right beside the teeth it counts. One number, one place. The
                  chart's badge is the one kept - it is adjacent to the teeth and
                  moves with them. */}
              <div className="mb-4">
                <Eyebrow>FDI Charting</Eyebrow>
              </div>
              <Odontogram
                initialSelected={selectedTeeth}
                initialRestorations={odontogramRestorations}
                initialShades={odontogramShades}
                initialMaterials={odontogramMaterials}
                onChange={handleOdontogramChange}
              />
              {errors.selectedTeeth && (
                <p className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-ink-danger">
                  <AlertCircle className="h-3.5 w-3.5" /> {errors.selectedTeeth}
                </p>
              )}
              {attempted && stepError.chart && (
                <p className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-ink-danger">
                  <AlertCircle className="h-3.5 w-3.5" /> {stepError.chart}
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {!isEdit && (
        <div className={bezelCard}>
          <div className={bezelCardInner}>
            <Eyebrow>Scans &amp; photos</Eyebrow>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-brand-600 px-4 py-2 text-xs font-bold text-white transition-all duration-500 hover:bg-brand-700 active:scale-[0.97] ${EASE}`}>
                <Upload className="h-3.5 w-3.5" />
                Add files
                <input
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => handleLocalFileUpload(e.target.files)}
                />
              </label>
              <span className="text-xs text-slate-500">
                {pendingAttachments.length === 0
                  ? 'Optional: STL scans, intraoral photos or prescriptions. They are attached when the case is created.'
                  : `${pendingAttachments.length} file${pendingAttachments.length === 1 ? '' : 's'} ready to attach on create.`}
              </span>
            </div>
            {uploadNotice && (
              <div className="mt-3 flex items-center gap-2 rounded-xl bg-brand-50 px-3 py-2.5 text-xs text-brand-700 ring-1 ring-brand-600/15">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span className="font-semibold">{uploadNotice?.text}</span>
              </div>
            )}
            {pendingAttachments.length > 0 && (
              <ul className="mt-3 divide-y divide-slate-100">
                {pendingAttachments.map((att, i) => (
                  <li key={`${att.filename}-${i}`} className="flex items-center justify-between gap-3 py-2 text-xs">
                    <span className="flex min-w-0 items-center gap-2">
                      <Paperclip className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                      <span className="truncate font-semibold text-slate-800" title={att.filename}>{att.filename}</span>
                      <span className="shrink-0 text-ink-muted">{att.file_size}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setPendingAttachments((prev) => prev.filter((_, idx) => idx !== i))}
                      className="rounded-full p-1 text-ink-muted transition-colors hover:bg-rose-50 hover:text-ink-danger"
                      title="Remove file"
                      aria-label={`Remove ${att.filename} from this case`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );

  const renderScheduleSection = () => (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      <div className="space-y-6 lg:col-span-7">
        <div className={bezelCard}>
          <div className={bezelCardInner}>
            <Eyebrow>Priority &amp; SLA</Eyebrow>
            <div
              className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4"
              role="group"
              aria-label="Priority and SLA"
            >
              {(['low', 'normal', 'high', 'urgent'] as PriorityLevel[]).map((p) => {
                const isActive = priority === p;
                return (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => handlePriorityToggle(p)}
                    className={`cdx-choice group flex flex-col items-start gap-2 p-3.5 text-left ${EASE}`}
                    title={`SLA: ready in ${PRIORITY_SLA_DAYS[p]} day${PRIORITY_SLA_DAYS[p] === 1 ? '' : 's'}`}
                  >
                    <span className="flex items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 rounded-full ${priorityDot[p]} ${p === 'urgent' && isActive ? 'animate-pulse' : ''}`} />
                      <span className="cdx-choice-label text-xs font-bold">
                        {p === 'normal' ? 'Medium' : p.charAt(0).toUpperCase() + p.slice(1)}
                      </span>
                    </span>
                    <span className="cdx-choice-meta font-mono text-[10px] tracking-wider">
                      {PRIORITY_SLA_DAYS[p]}D TURNAROUND
                    </span>
                  </button>
                );
              })}
            </div>
            {priorityFeedback && (
              <div className={`mt-3 inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-3 py-1.5 text-[11px] font-semibold text-brand-700 ring-1 ring-brand-600/20 animate-fadeIn`}>
                <CheckCircle2 className="h-3.5 w-3.5" />
                {priorityFeedback?.text}
              </div>
            )}

            <div className="mt-5">
              <FieldLabel>Received Date</FieldLabel>
              <DatePickerSingle
                label="Received Date"
                value={receivedDate}
                onChange={(value) => {
                  setReceivedDate(value);
                  setReceivedDateDirty(true);
                }}
              />
              <p className="mt-1 text-[11px] font-medium text-ink-muted">
                The day this job reached the lab. Printed on the case slip.
              </p>
            </div>

            <div className="mt-5">
              <FieldLabel required htmlFor="case-delivery-date">Target Delivery Date</FieldLabel>
              <DatePickerSingle
                id="case-delivery-date"
                label="Target Delivery Date"
                value={deliveryDate}
                onChange={setDeliveryDate}
                invalid={!!errors.deliveryDate}
                describedBy={errors.deliveryDate ? 'case-delivery-date-error' : undefined}
              />
              {(errors.deliveryDate || (attempted && stepError.schedule && stepError.schedule.includes('date'))) && (
                <p
                  id="case-delivery-date-error"
                  className="mt-1 text-[11px] font-medium text-ink-danger"
                >
                  {errors.deliveryDate || stepError.schedule}
                </p>
              )}
            </div>
          </div>
        </div>

        <div className={bezelCard}>
          <div className={bezelCardInner}>
            <label
              htmlFor="case-instructions"
              className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-600"
            >
              <FileText className="h-4 w-4 text-brand-700" />
              Technician Special Instructions
            </label>
            <textarea
              id="case-instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              rows={3}
              placeholder="Incisal translucency, pontic design, margin bevel specifications..."
              aria-invalid={!!errors.instructions}
              aria-describedby={errors.instructions ? 'case-instructions-error' : undefined}
              className={`${inputCls} mt-3 resize-none`}
            />
            {errors.instructions && (
              <p id="case-instructions-error" className="mt-1 text-[11px] font-medium text-ink-danger">
                {errors.instructions}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="lg:col-span-5">
        <div className={`${bezelCard} h-full`}>
          <div className={`${bezelCardInner} flex h-full flex-col`}>
            <Eyebrow>Financial · PKR</Eyebrow>
            <div className="mt-4 space-y-4">
              <div>
                <FieldLabel htmlFor="case-price">Base Price</FieldLabel>
                <input
                  id="case-price"
                  type="number"
                  value={price}
                  onChange={(e) => setPrice(Number(e.target.value))}
                  aria-invalid={!!errors.price}
                  aria-describedby={errors.price ? 'case-price-error' : undefined}
                  className={`${inputCls} font-mono font-bold`}
                />
                {errors.price && (
                  <p id="case-price-error" className="mt-1 text-[11px] font-medium text-ink-danger">{errors.price}</p>
                )}
              </div>
              <div>
                <FieldLabel htmlFor="case-discount">Discount</FieldLabel>
                <input
                  id="case-discount"
                  type="number"
                  value={discount}
                  onChange={(e) => setDiscount(Number(e.target.value))}
                  aria-invalid={!!errors.discount}
                  aria-describedby={errors.discount ? 'case-discount-error' : undefined}
                  className={`${inputCls} font-mono font-semibold text-rose-700`}
                />
                {errors.discount && (
                  <p id="case-discount-error" className="mt-1 text-[11px] font-medium text-ink-danger">
                    {errors.discount}
                  </p>
                )}
              </div>
              <div className="rounded-2xl bg-slate-900 p-5">
                <div className="text-[10px] font-semibold uppercase tracking-[0.2em] text-slate-300">Final price — auto-computed</div>
                <div className="mt-1.5 font-mono text-2xl font-bold tracking-tight text-white">
                  {formatPKR(finalComputedPrice)}
                </div>
                {discount > 0 && (
                  /* This plate is permanently dark — `bg-slate-900`, not a themed surface — so it
                   must NOT take a brand token. brand-700 is a dark ink meant for light
                   surfaces and would be invisible here, and the brand tint set is solved
                   against the app's own backgrounds, not an arbitrary dark one. Neutral
                   ink is the only honest choice on a fixed plate. */
                  <div className="mt-1 font-mono text-[11px] text-slate-300">
                    −{formatPKR(discount)} applied
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

    </div>
  );

  /* ================================================================== */
  /*  Modal shell                                                        */
  /* ================================================================== */

  const shellSize = isFullScreen
    ? 'h-full w-full max-w-none rounded-none'
    : isEdit
    ? 'max-h-[96vh] w-full max-w-[1500px]'
    : 'max-h-[94vh] w-full max-w-5xl';

  const stepContent = [
    renderBasicsSection,
    renderChartSection,
    renderScheduleSection,
  ][step];

  /* `absolute`, not `fixed inset-0`. The shell in App.tsx is `flex` with the
     nav rail as one sibling and the content column as the other; that column
     is `relative`. A `fixed` backdrop resolves against the viewport and so
     paints over the rail, which reads to the user as "the sidebar minimised
     itself when I opened a case job" — the rail was never collapsed, it was
     just under an opaque scrim and stopped taking clicks. Confining the layer
     to the content column keeps navigation visible and usable, exactly like the
     full-page viewer in CaseDetailView. Rendered from App.tsx (outside the
     column) it falls back to the initial containing block, i.e. the viewport,
     so those entry points look identical to before. */
  return (
    <div className={`ds-cases cdx-scrim no-print-backdrop absolute inset-0 z-50 flex items-center justify-center overflow-y-auto backdrop-blur-sm ${isFullScreen ? 'p-0' : 'p-2 sm:p-4 md:p-6'}`}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="case-detail-title"
        className={`cdx-pane ds-glass-pane ms-sheet flex flex-col overflow-hidden transition-all duration-500 ${EASE} my-auto ${shellSize}`}
        style={{ borderRadius: isFullScreen ? 0 : '2rem' }}
      >
        {/* ---------------------------- Header ---------------------------- */}
        <div className="cdx-head relative shrink-0 px-6 py-4 border-b border-ds-line bg-transparent">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <Eyebrow className="text-ink-muted">
                {isEdit ? 'Case file' : 'New lab case'}
              </Eyebrow>
              <h2 id="case-detail-title" className="mt-1 truncate text-lg font-bold tracking-tight text-ds-ink">
                {isEdit ? `Case ${initialCase?.case_number}` : 'Create Dental Case'}
              </h2>
              <p className="mt-0.5 truncate text-xs text-ink-muted">
                {isEdit
                  ? 'Workflow, charting, attachments & history'
                  : 'Three steps: procedure, charting, schedule'}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {/* Priority badge (edit mode keeps it prominent) */}
              {isEdit && (
                <div className={`hidden items-center gap-1.5 rounded-full px-3 py-1.5 text-[10px] font-black uppercase tracking-wider sm:flex ${priorityHeaderBadge[priority]}`}>
                  {priority === 'urgent' && (
                    <span className="relative flex h-2 w-2">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-75"></span>
                      <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-400"></span>
                    </span>
                  )}
                  <span>{priority === 'normal' ? 'Medium' : priority.charAt(0).toUpperCase() + priority.slice(1)}</span>
                </div>
              )}
              {isEdit && (
                <button
                  type="button"
                  onClick={() => setShowJobSlipModal(true)}
                  className="cdx-chip"
                  title="Print Job Slip / Workstation Routing Ticket"
                >
                  <Printer className="h-4 w-4" />
                  Job Slip
                </button>
              )}
              {!isEdit && (
                <button
                  type="button"
                  onClick={() => setTemplateModalOpen(true)}
                  className="cdx-chip hidden md:inline-flex"
                  title="Save the current teeth, shade and instructions as a reusable preset"
                >
                  <Bookmark className="h-4 w-4" />
                  Save preset
                </button>
              )}
              <button
                type="button"
                onClick={() => setIsFullScreen(!isFullScreen)}
                className="cdx-chip cdx-chip-icon"
                title={isFullScreen ? 'Restore window size' : 'Expand to full page'}
                aria-label={isFullScreen ? 'Restore window size' : 'Expand to full page'}
              >
                {isFullScreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="cdx-chip cdx-chip-icon"
                aria-label="Close case details"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>
        </div>

        {/* ------------------ Wizard stepper — identical in create & edit ------------------ */}
        {(
          <div className="cdx-stepper shrink-0 border-b border-ds-line bg-transparent px-6 py-4">
            <div className="flex items-center justify-between">
              {/* Desktop rail */}
              <div className="hidden flex-1 items-center gap-1 md:flex">
                {STEPS.map((s, i) => {
                  const done = i < step;
                  const active = i === step;
                  const locked = i > maxVisited;
                  return (
                    <React.Fragment key={s.key}>
                      {i > 0 && (
                        <div className={`mx-1 h-px flex-1 transition-all duration-700 ${EASE} ${i <= step ? 'bg-brand-600/50' : 'bg-ds-line'}`} />
                      )}
                      <button
                        type="button"
                        disabled={locked}
                        onClick={() => goToStep(i)}
                        className={`cdx-step group flex items-center gap-2.5 py-1.5 pl-1.5 pr-3.5 transition-all duration-500 ${EASE} ${
                          locked ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-ds-surface/70'
                        }`}
                      >
                        <span
                          className={`cdx-step-num flex h-9 w-9 items-center justify-center font-mono text-[11px] font-bold transition-all duration-500 ${EASE} ${
                            active
                              ? 'bg-brand-600 text-white shadow-[0_8px_20px_-8px_rgba(79,70,229,0.65)]'
                              : done
                              ? 'bg-brand-600/15 text-ink-brand-strong ring-1 ring-brand-600/30'
                              : 'bg-ds-sunken text-ink-muted ring-1 ring-ds-line'
                          }`}
                        >
                          {done ? <Check className="h-4 w-4" /> : s.numeral}
                        </span>
                        <span className="text-left">
                          <span className={`block text-xs font-bold leading-tight ${active ? 'text-ds-ink' : done ? 'text-ink-brand-strong' : 'text-ink-muted'}`}>
                            {s.label}
                          </span>
                          <span className="hidden text-[10px] leading-tight text-ink-muted lg:block">{s.caption}</span>
                        </span>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>
              {/* Mobile compact */}
              <div className="flex w-full items-center justify-between md:hidden">
                <span className="text-xs font-bold text-ds-ink">
                  Step {step + 1} of {STEPS.length} — {STEPS[step].label}
                </span>
                <div className="flex items-center gap-1.5">
                  {STEPS.map((s, i) => (
                    <span
                      key={s.key}
                      className={`h-1.5 rounded-full transition-all duration-500 ${EASE} ${
                        i === step ? 'w-6 bg-ds-ink' : i < step ? 'w-1.5 bg-brand-600/60' : 'w-1.5 bg-ds-line'
                      }`}
                    />
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ---------------------------- Body ---------------------------- */}
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
            
{/* Padding was `py-8 md:py-10` - 40px of dead air top and bottom on EVERY step.
            On a 768px screen that left the odontogram roughly 450px of usable
            height, which is what sliced the mandibular arch in half behind the
            footer. The chart is the work; the air around it was not. */}
          <div className="cdx-body min-h-0 flex-1 overflow-y-auto px-6 py-5 md:px-8 md:py-6">
              {isEdit ? (
                <div className="space-y-6">
                  {/* Step 3 · live stage control (editing only) */}
                  {step === 2 && (
                  <div className={bezelCard}>
                    <div className={bezelCardInner}>
                      <div className="mb-3 flex items-center justify-between">
                        <Eyebrow>Stage workflow</Eyebrow>
                        <span className="text-[11px] text-ink-muted">Click any stage to update case status</span>
                      </div>
                      <CaseProgressIndicator
                        status={effectiveStatus}
                        onStatusChange={(newStatus) => {
                          setStatus(newStatus);
                          setStatusTouched(true);
                        }}
                        variant="detailed"
                        showLabels={true}
                      />
                      <input
                        type="text"
                        value={statusNote}
                        onChange={(e) => setStatusNote(e.target.value)}
                        placeholder="Status change note (optional)"
                        className={`${inputCls} mt-4`}
                      />
                    </div>
                  </div>
                  )}

                  {step === 0 && renderBasicsSection()}
                  {step === 1 && renderChartSection()}
                  {step === 2 && renderScheduleSection()}

                  {/* Step 2 · internal case notes (editing only) */}
                  {step === 2 && initialCase && (
                    <div className={bezelCard}>
                      <div className={bezelCardInner}>
                        <CaseNotesPanel caseId={initialCase.id} />
                      </div>
                    </div>
                  )}

                  {/* Step 2 · quality control (editing only).
                      The QC domain, its table and its derived state were all
                      shipped and tested with no screen to render them; this is
                      that screen. Editing only, because an inspection is an
                      append-only event on a saved case. */}
                  {step === 2 && initialCase && (
                    <div className={bezelCard}>
                      <div className={bezelCardInner}>
                        <CaseQcPanel
                          caseId={initialCase.id}
                          caseNumber={initialCase.case_number}
                          locked={qcLocked}
                        />
                      </div>
                    </div>
                  )}

                  {/* Step 3 · history timeline (editing only) */}
                  {step === 2 && initialCase && initialCase.history.length > 0 && (
                    <div className={bezelCard}>
                      <div className={bezelCardInner}>
                        <Eyebrow>Status history</Eyebrow>
                        <div className="mt-3 max-h-44 space-y-2 overflow-y-auto pr-1">
                          {initialCase.history.map((h) => (
                            <div key={h.id} className="cdx-log-row flex items-center justify-between px-3 py-2.5 text-xs">
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="cdx-log-chip px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider">
                                  {h.status}
                                </span>
                                <span className="truncate text-slate-600">{h.notes || 'Status updated'}</span>
                              </div>
                              <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                                {h.timestamp} · {h.updated_by}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Step 2 · scans & photos (editing only) */}
                  {step === 1 && initialCase && (
                    <div className={bezelCard}>
                      <div className={bezelCardInner}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Eyebrow>Scans & photos ({attachmentsForCase.length})</Eyebrow>
                          <div className="flex items-center gap-2">
                            <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-brand-600 px-4 py-2 text-xs font-bold text-white transition-all duration-500 hover:bg-brand-700 active:scale-[0.97] ${EASE}`}>
                              <Upload className="h-3.5 w-3.5" />
                              Upload
                              <input
                                type="file"
                                multiple
                                className="hidden"
                                onChange={(e) => handleLocalFileUpload(e.target.files)}
                              />
                            </label>
                          </div>
                        </div>

                        {uploadNotice && (
                          <div className="mt-3 flex items-center gap-2 rounded-xl bg-brand-50 px-3 py-2.5 text-xs text-brand-700 ring-1 ring-brand-600/15">
                            <CheckCircle2 className="h-4 w-4 shrink-0" />
                            <span className="font-semibold">{uploadNotice?.text}</span>
                          </div>
                        )}

                        {attachmentsForCase.length > 0 ? (
                          <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
                            {attachmentsForCase.map((att) => {
                              const cat = getAttachmentCategory(att?.filename, att?.file_type);
                              const isImage = (att?.file_type || '').startsWith('image/');
                              const isMainPhoto = photoUrl === att.file_url;

                              return (
                                <div
                                  key={att.id}
                                  className="cdx-tile flex flex-col justify-between gap-2.5"
                                  data-main={isMainPhoto}
                                >
                                  <div className="flex items-start gap-3">
                                    <div
                                      onClick={() => setPreviewModalAttachment(att)}
                                      className="cdx-thumb flex h-14 w-14 shrink-0 cursor-pointer items-center justify-center overflow-hidden"
                                      title="Click to view full preview & metadata"
                                    >
                                      {isImage ? (
                                        <img src={att.file_url} alt={att.filename} className="h-full w-full object-cover" />
                                      ) : cat.kind === 'cad' ? (
                                        <Box className="h-7 w-7 text-brand-700" />
                                      ) : cat.kind === 'dicom' ? (
                                        <Layers className="h-7 w-7 text-violet-700" />
                                      ) : (
                                        <FileText className="h-7 w-7 text-ink-muted" />
                                      )}
                                    </div>

                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className={`rounded-full px-2 py-0.5 text-[9px] font-bold ${cat.badge}`}>
                                          {cat.category}
                                        </span>
                                        {isMainPhoto && (
                                          <span className="flex items-center gap-1 rounded-full bg-brand-600 px-2 py-0.5 text-[9px] font-bold text-white">
                                            <Check className="h-2.5 w-2.5" /> Main
                                          </span>
                                        )}
                                      </div>
                                      <div className="mt-1 truncate text-xs font-bold text-slate-900" title={att.filename}>
                                        {att.filename}
                                      </div>
                                      <div className="mt-1 grid grid-cols-2 gap-x-2 text-[10px] text-ink-muted">
                                        <div>Size: {att.file_size || 'N/A'}</div>
                                        <div>Type: {att.file_type || 'Unknown'}</div>
                                        <div>By: {att.uploaded_by || 'Lab Staff'}</div>
                                        <div>Date: {att.uploaded_at ? att.uploaded_at.substring(0, 10) : 'Recent'}</div>
                                      </div>
                                    </div>
                                  </div>

                                  <div className="cdx-tile-foot flex items-center justify-between border-t pt-2">
                                    <div className="flex items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={() => openFileInBrowser(att.file_url, att.filename, att.file_type)}
                                        className="rounded-full px-2.5 py-1 text-[11px] font-semibold text-brand-700 transition-colors hover:bg-brand-50"
                                        title="Open file in browser tab"
                                      >
                                        Open
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setPreviewModalAttachment(att)}
                                        className="rounded-full px-2.5 py-1 text-[11px] font-semibold text-slate-600 transition-colors hover:bg-slate-100"
                                        title="Inspect metadata"
                                      >
                                        Preview
                                      </button>
                                      {isImage && !isMainPhoto && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setPhotoUrl(att.file_url);
                                            updateCase(initialCase.id, { photo_url: att.file_url }, 'Updated main case photo');
                                          }}
                                          className="rounded-full px-2.5 py-1 text-[11px] font-semibold text-brand-700 transition-colors hover:bg-brand-50"
                                          title="Set as primary reference photo"
                                        >
                                          Set main
                                        </button>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-1">
                                      <a
                                        href={isSafeFileUrl(att.file_url) ? att.file_url : undefined}
                                        download={att.filename}
                                        className="rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-brand-50 hover:text-brand-700"
                                        title="Download to local computer"
                                      >
                                        <Download className="h-3.5 w-3.5" />
                                      </a>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (confirm(`Delete ${att.filename}?`)) {
                                            deleteCaseAttachment(initialCase.id, att.id);
                                          }
                                        }}
                                        className="rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-rose-50 hover:text-ink-danger"
                                        title="Delete attachment"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="cdx-dropzone mt-4 py-6 text-center">
                            <Paperclip className="mx-auto mb-1.5 h-8 w-8 text-slate-300" />
                            <p className="text-xs font-bold text-slate-900">No scans or photos attached yet.</p>
                            <p className="mt-0.5 text-[11px] text-ink-muted">
                              Upload STL scans, intraoral photos or clinical documents (max 5 MB each).
                            </p>
                            <label className={`mt-3 inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-brand-600 px-4 py-2 text-xs font-bold text-white transition-all duration-500 hover:bg-brand-700 active:scale-[0.97] ${EASE}`}>
                              <Upload className="h-3.5 w-3.5" />
                              Browse local files
                              <input
                                type="file"
                                multiple
                                className="hidden"
                                onChange={(e) => handleLocalFileUpload(e.target.files)}
                              />
                            </label>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div key={step} className="animate-step-in">
                  {stepContent()}
                </div>
              )}
            </div>

            {/* ---------------------------- Footer ---------------------------- */}
            <div className="cdx-foot flex shrink-0 items-center justify-between gap-3 border-t border-ds-line bg-transparent px-6 py-4">
              {isEdit && initialCase && mayDeleteCase ? (
                <button
                  type="button"
                  disabled={!mayVoidLinkedInvoice}
                  title={!mayVoidLinkedInvoice ? 'Void Invoice authority is required to delete a case with a linked invoice' : undefined}
                  onClick={() => setConfirmDeleteOpen(true)}
                  className={`cdx-danger inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-bold active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50 ${EASE}`}
                >
                  <Trash2 className="h-4 w-4" />
                  Delete Case
                </button>
              ) : (
                <span className="hidden text-[11px] font-medium text-ink-muted sm:block md:hidden">
                  Step {step + 1} of {STEPS.length} · {STEPS[step].label}
                </span>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className={`rounded-full px-4 py-2.5 text-xs font-bold text-ds-ink transition-colors hover:bg-ds-surface/70 ${EASE}`}
                >
                  Cancel
                </button>

                {step > 0 && (
                  <button
                    type="button"
                    onClick={goBack}
                    className={`inline-flex items-center gap-2 rounded-full px-4 py-2.5 text-xs font-bold text-ds-ink ring-1 ring-ds-line transition-all duration-500 hover:ring-ds-line/80 hover:bg-ds-surface/70 active:scale-[0.97] ${EASE}`}
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back
                  </button>
                )}
                {step < STEPS.length - 1 ? (
                  <button
                    type="button"
                    id="case-step-continue"
                    onClick={goNext}
                    className={`group inline-flex items-center gap-2 ds-glass-pill py-2.5 pl-5 pr-2.5 text-xs font-bold active:scale-[0.98] ${EASE}`}
                  >
                    <span>Continue</span>
                    <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 transition-transform duration-500 group-hover:translate-x-0.5 group-hover:-translate-y-px">
                      <ArrowRight className="h-4 w-4" />
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={commitCase}
                    className={`group inline-flex items-center gap-2 ds-glass-pill py-2.5 pl-5 pr-2.5 text-xs font-bold active:scale-[0.98] ${EASE}`}
                  >
                    <span>{isEdit ? 'Save Changes' : 'Create Dental Case'}</span>
                    <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/15 transition-transform duration-500 group-hover:translate-x-0.5 group-hover:-translate-y-px">
                      <Check className="h-4 w-4" />
                    </span>
                  </button>
                )}
              </div>
            </div>
        </form>
      </div>

      {/* ---------------------------- Attachment preview modal ---------------------------- */}
      {/* Nested overlay: no second backdrop-blur. The modal backdrop underneath is
          already blurred and this scrim is `slate-950/70` over it, so a second
          GPU filter pass would stack for no visible gain. */}
      {previewModalAttachment && (
        <NestedDialog
          onClose={() => setPreviewModalAttachment(null)}
          label={getAttachmentCategory(previewModalAttachment.filename, previewModalAttachment.file_type).category}
        >
          <div className="cdx-nested-card w-full max-w-2xl">
            <div className="cdx-nested-inner p-5">
              <div className="mb-4 flex items-center justify-between">
                <span className={`rounded-full px-3 py-1 text-[10px] font-bold ${getAttachmentCategory(previewModalAttachment.filename, previewModalAttachment.file_type).badge}`}>
                  {getAttachmentCategory(previewModalAttachment.filename, previewModalAttachment.file_type).category}
                </span>
                <button
                  type="button"
                  onClick={() => setPreviewModalAttachment(null)}
                  className="rounded-full p-1.5 text-ink-muted transition-colors hover:bg-ds-sunken hover:text-ds-ink"
                  aria-label="Close attachment preview"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex min-h-[280px] items-center justify-center rounded-2xl bg-slate-900 p-4">
                {(previewModalAttachment.file_type || '').startsWith('image/') || /\.(jpe?g|png|webp|gif)$/i.test(previewModalAttachment.filename || '') ? (
                  <img
                    src={previewModalAttachment.file_url}
                    alt={previewModalAttachment.filename || 'preview'}
                    className="max-h-[420px] max-w-full rounded-xl object-contain"
                  />
                ) : getAttachmentCategory(previewModalAttachment.filename, previewModalAttachment.file_type).kind === 'cad' ? (
                  <div className="space-y-3 p-6 text-center">
                    <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-white/[0.06] text-slate-300 ring-1 ring-white/15">
                      <Box className="h-8 w-8" />
                    </div>
                    <h4 className="text-sm font-bold text-white">3D CAD / STL Surface Mesh</h4>
                    <p className="mx-auto max-w-xs text-xs leading-relaxed text-ink-muted">
                      Dental CAD scan mesh. Ready for milling, 3D printing, or CAD/CAM fabrication.
                    </p>
                  </div>
                ) : getAttachmentCategory(previewModalAttachment.filename, previewModalAttachment.file_type).kind === 'dicom' ? (
                  <div className="space-y-3 p-6 text-center">
                    <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-white/[0.06] text-violet-300 ring-1 ring-violet-400/20">
                      <Layers className="h-8 w-8" />
                    </div>
                    <h4 className="text-sm font-bold text-white">CBCT / DICOM Volumetric Scan</h4>
                    <p className="mx-auto max-w-xs text-xs leading-relaxed text-ink-muted">
                      High-resolution 3D radiographic tomography slice series.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3 p-6 text-center">
                    <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-white/[0.06] text-slate-300 ring-1 ring-white/15">
                      <FileText className="h-8 w-8" />
                    </div>
                    <h4 className="text-sm font-bold text-white">Clinical Document / Prescription</h4>
                    <p className="mx-auto max-w-xs text-xs leading-relaxed text-ink-muted">
                      Doctor instructions, lab prescription, or patient clinical record.
                    </p>
                  </div>
                )}
              </div>

              <div className="mt-4 grid grid-cols-2 gap-2 text-[11px]">
                {[
                  ['File name', previewModalAttachment.filename || '—'],
                  ['Size', previewModalAttachment.file_size || '—'],
                  ['Type', previewModalAttachment.file_type || '—'],
                  ['Uploaded by', previewModalAttachment.uploaded_by || 'Lab Staff'],
                ].map(([k, v]) => (
                  <div key={k} className="cdx-log-row px-3 py-2">
                    <div className="text-[9px] font-bold uppercase tracking-[0.18em] text-ink-muted">{k}</div>
                    <div className="mt-0.5 truncate font-semibold text-slate-900" title={v}>{v}</div>
                  </div>
                ))}
              </div>

              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => openFileInBrowser(previewModalAttachment.file_url, previewModalAttachment.filename, previewModalAttachment.file_type)}
                  className={`inline-flex items-center gap-1.5 ds-glass-pill px-4 py-2 text-xs font-bold active:scale-[0.97] ${EASE}`}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open in browser
                </button>
              </div>
            </div>
          </div>
        </NestedDialog>
      )}

      {/* ---------------------------- Save as Template modal ---------------------------- */}
      {templateModalOpen && (
        <NestedDialog onClose={() => setTemplateModalOpen(false)} label="Save as Preset Template">
          <div className="cdx-nested-card w-full max-w-md">
            <div className="cdx-nested-inner space-y-4 p-5">
              <div className="flex items-center justify-between">
                <h3 className="flex items-center gap-2 text-sm font-bold text-slate-900">
                  <Bookmark className="h-4 w-4 text-brand-700" /> Save as Preset Template
                </h3>
                <button
                  type="button"
                  onClick={() => setTemplateModalOpen(false)}
                  className="rounded-full p-1.5 text-ink-muted transition-colors hover:bg-ds-sunken hover:text-ds-ink"
                  aria-label="Close preset template dialog"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <p className="text-xs leading-relaxed text-slate-600">
                Save teeth selection, shade, and instructions as a quick preset for future cases.
              </p><div>
                  <FieldLabel htmlFor="template-name">Preset Template Name</FieldLabel>
                  <input
                    id="template-name"
                    type="text"
                  value={templateNameInput}
                  onChange={(e) => setTemplateNameInput(e.target.value)}
                  placeholder="e.g. Anterior Zirconia Shade A2 Standard"
                  className={inputCls}
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setTemplateModalOpen(false)}
                  className={`rounded-full px-4 py-2 text-xs font-bold text-ds-body transition-colors hover:bg-ds-sunken ${EASE}`}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveAsTemplate}
                  className={`inline-flex items-center gap-1.5 ds-glass-pill px-5 py-2 text-xs font-bold active:scale-[0.97] ${EASE}`}
                >
                  <Bookmark className="h-3.5 w-3.5" />
                  Save Preset
                </button>
              </div>
            </div>
          </div>
        </NestedDialog>
      )}

      {/* ---------------------------- Job slip modal (edit mode) ---------------------------- */}
      {showJobSlipModal && initialCase && (
        <CaseJobSlipModal caseData={initialCase} onClose={() => setShowJobSlipModal(false)} />
      )}

      {/* Destructive confirmation: the shared dialog names the invoice and
          ledger consequences and requires a typed token (BILL-20). */}
      {isEdit && initialCase && (
        <ConfirmDialog
          open={confirmDeleteOpen}
          title={`Permanently delete case ${initialCase.case_number}`}
          consequences={[
            `Case ${initialCase.case_number}, its tooth charting, history, notes and attachments are removed forever.`,
            ...(linkedInvoices.length > 0
              ? linkedInvoices.map(
                  (inv) =>
                    `Invoice ${inv.invoice_number} (PKR ${(inv.final_amount || 0).toLocaleString()}) is voided and its issuance journal is reversed. Its number is retired and never re-issued.`,
                )
              : ['No linked invoice is affected.']),
            'This cannot be undone.',
          ]}
          confirmLabel="Delete Forever"
          typedPhrase="DELETE"
          onCancel={() => setConfirmDeleteOpen(false)}
          onConfirm={() => {
            setConfirmDeleteOpen(false);
            deleteCase(initialCase.id);
            onClose();
          }}
        />
      )}
    </div>
  );
};

export const CaseDetailModal = React.memo(CaseDetailModalInner);

