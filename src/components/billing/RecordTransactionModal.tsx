import { formatPKR, invoiceBalanceDue } from '../../services/financeDomain';
import { compareInvoiceEntryOrder, invoiceEntryDate } from '../../services/invoiceOrder';
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useApp } from '../../context/AppContext';
import { PaymentAttachment, PaymentRecord } from '../../types';
import { validateFile } from '../../services/fileValidation';
import { canPost } from '../../services/permissions';
import { useJarvisForm } from '../../services/jarvisForms';
import {
  CheckCircle2,
  AlertCircle,
  Upload,
  Scale,
  Split,
  ChevronDown,
  ShieldCheck,
  Search,
  X,
  Paperclip
} from 'lucide-react';
import { Modal, Field, MoneyInput } from '../common/ui';
import { GlassSelect } from '../common/ui/GlassSelect';
import { DatePickerSingle } from '../common/DatePickerSingle';
import ClinicPicker from '../common/ui/ClinicPicker';
import { getTodayStr, getNowStamp } from '../../utils/dateUtils';

interface RecordTransactionModalProps {
  isOpen: boolean;
  onClose: () => void;
  /**
   * `payment`  - money against one or more open invoices.
   * `advance`  - money held on account, later drawn down against invoices.
   *
   * Credit notes and refunds are gone. A credit note reduces what a clinic
   * owes; issuing one is a write-off decision, not a collection, and the
   * operator removed it from this form deliberately. One that has already been
   * issued still shows on the invoice drawer and still nets off the balance.
   */
  initialMode?: 'payment' | 'advance' | 'advance_deposit';
  initialClinicId?: string;
  initialLabId?: string;
  initialInvoiceId?: string;
  onSuccess?: (result: { receiptNumber?: string; payment?: PaymentRecord }) => void;
}

export const RecordTransactionModal: React.FC<RecordTransactionModalProps> = ({
  isOpen,
  onClose,
  initialMode = 'payment',
  initialClinicId,
  initialLabId,
  initialInvoiceId,
  onSuccess
}) => {
  const effectiveClinicId = initialClinicId || initialLabId;
  const {
    labs,
    invoices,
    advancePayments,
    recordTransactionV2,
    recordAdvanceDepositV2,
    user
  } = useApp();

  /* One of two things, never switched mid-form: `advance_deposit` is the name
     the callers use for a button labelled "Advance Deposit", and `advance` is
     what it means. Normalised once, here, so no caller has to know both.
     Derived rather than held in state because a state copy could disagree with
     the prop after the form is reopened in a different mode. */
  const mode: 'payment' | 'advance' =
    initialMode === 'advance' || initialMode === 'advance_deposit' ? 'advance' : 'payment';
  const [clinicId, setClinicId] = useState<string>(effectiveClinicId || (labs[0]?.id || ''));
  const [amount, setAmount] = useState<number>(0);
  const [method, setMethod] = useState<'cash' | 'bank' | 'cheque' | 'advance'>('cash');
  // Local calendar day, not toISOString(): between 00:00 and 05:00 PKT the UTC
  // day is still yesterday, and a payment stamped with it fell outside the
  // default Today filter on the Payments tab.
  const [date, setDate] = useState<string>(getTodayStr);
  const [referenceNumber, setReferenceNumber] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  /* Opt-IN: cash left unallocated only becomes clinic credit when the cashier
     says so. Default OFF — a partial payment must never silently become an
     advance deposit (this was the "rest of the invoice shows as advance" bug). */
  const [saveRemainingAsAdvance, setSaveRemainingAsAdvance] = useState<boolean>(false);
  const [proofUrl, setProofUrl] = useState<string>('');
  const [proofName, setProofName] = useState<string>('');
  const [proofSize, setProofSize] = useState<string>('');
  const [proofType, setProofType] = useState<string>('');
  const [isVerified, setIsVerified] = useState<boolean>(true);
  /* The file input itself, so removing an attachment also clears the native
     value — otherwise re-picking the same file fires no change event. */
  const proofInputRef = useRef<HTMLInputElement>(null);

  /* Synchronous double-submit latch. React state updates are async, so two
     rapid submits (double click / Enter) would both read the same stale
     invoices + advances, mint the same payment number twice and only surface
     as a UNIQUE failure once the SQLite sync runs. */
  const submitLatchRef = useRef(false);

  /* Pre-set when the form is opened from a specific invoice row, and settable
     by clicking a row in the allocation list. */
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string>(initialInvoiceId || '');

  // Split allocations for multi-invoice payment
  const [allocations, setAllocations] = useState<{ [invoiceId: string]: number }>({});
  /* The allocation list is folded away until asked for — see the block below. */
  const [showAllocations, setShowAllocations] = useState(false);
  /* Narrows the open-invoice list while the operator is paying. Reset whenever
     the list is folded away so a stale query does not greet them next time. */
  const [allocationQuery, setAllocationQuery] = useState('');

  /* Jarvis fill_form: voice pre-fills amount/method/date/reference — the
     operator reviews on screen and presses submit (the write still goes
     through this form). */
  useJarvisForm('record-transaction-modal', isOpen, {
    amount: (v) => setAmount(Number(v) || 0),
    method: (v) => {
      const m = String(v || '').toLowerCase();
      setMethod(m === 'cash' || m === 'bank' || m === 'cheque' ? (m as 'cash' | 'bank' | 'cheque') : 'cash');
    },
    date: (v) => setDate(String(v || '')),
    referenceNumber: (v) => setReferenceNumber(String(v || '')),
  });
  /* Inline validation/POST errors (B6): alert() was blocking, non-aria and
     inconsistent with the rest of the module's inline-error voice. One error
     slot, cleared on the next submit attempt, tied to the footer banner. The
     two field-level slots below carry the errors that point at ONE field, so
     the message appears where the fix is, not only at the bottom. */
  const [formError, setFormError] = useState<string>('');
  const [amountError, setAmountError] = useState<string>('');
  const [allocationError, setAllocationError] = useState<string>('');

  // Reset when opening
  useEffect(() => {
    if (isOpen) {
      submitLatchRef.current = false;
      setFormError('');
      setAmountError('');
      setAllocationError('');
      /* `effectiveClinicId`, not `initialClinicId`.
       *
       * BillingView opens this modal with `initialLabId`; only a caller that
       * passes `initialClinicId` would drive the reset from that prop. Because
       * `if (!isOpen) return null` keeps the component mounted, the `useState`
       * initialiser never re-ran — so reopening the modal from a different
       * clinic silently kept the PREVIOUS clinic selected. The cashier saw one
       * clinic's name on a form posting against another's invoices. */
      setClinicId(effectiveClinicId || (labs[0]?.id || ''));
      if (initialInvoiceId) setSelectedInvoiceId(initialInvoiceId);
    }
  }, [isOpen, effectiveClinicId, initialInvoiceId, labs]);

  // Outstanding invoices for the selected clinic, in ENTRY ORDER — oldest
  // recorded first.
  //
  // The auto-allocation below walks this list and takes from each invoice until
  // the cash runs out, so the order here is the order money is applied: the
  // invoice that has been on the books longest is settled first. Sorting by
  // `issue_date` (the old rule) looked right but was not: editing a case's
  // delivery date rewrites the invoice's issue date, so a later booking could
  // jump ahead of an earlier one. The booking day is `created_at`; same-day
  // invoices fall back to the invoice number, minted in booking order.
  const clinicInvoices = useMemo(() => {
    return invoices
      .filter((inv) => {
        if (inv.lab_id !== clinicId) return false;
        const due = invoiceBalanceDue(inv);
        return due > 0;
      })
      .sort(compareInvoiceEntryOrder);
  }, [invoices, clinicId]);

  /* The open invoices narrowed by whatever the operator typed. Searchable on the
     patient id, the invoice number and the case number, because those are the
     three things said out loud at a counter. An allocation made against an
     invoice hidden by the filter is still kept — filtering is a way of finding
     a row, never a way of dropping one the cashier already chose. */
  const visibleAllocations = useMemo(() => {
    const q = allocationQuery.trim().toLowerCase();
    if (!q) return clinicInvoices;
    return clinicInvoices.filter((inv) => {
      const patientId = (inv as unknown as { patient_id?: string }).patient_id || inv.patient_name;
      return [inv.invoice_number, inv.case_number, patientId, inv.case_type_name]
        .filter((v): v is string => !!v)
        .some((v) => v.toLowerCase().includes(q));
    });
  }, [clinicInvoices, allocationQuery]);

  /* A clinic change starts a different set of invoices, so a query carried over
     from the last clinic would show an empty list for no visible reason. */
  useEffect(() => {
    setAllocationQuery('');
  }, [clinicId]);

  // Selected clinic available advance wallet balance
  const clinicAdvanceWallet = useMemo(() => {
    return advancePayments
      .filter((a) => a.lab_id === clinicId && a.remaining_amount > 0)
      .reduce((sum, a) => sum + a.remaining_amount, 0);
  }, [advancePayments, clinicId]);

  // Total outstanding receivables for the clinic
  const clinicTotalDue = useMemo(() => {
    return clinicInvoices.reduce((sum, inv) => {
      const due = invoiceBalanceDue(inv);
      return sum + Math.max(0, due);
    }, 0);
  }, [clinicInvoices]);

  /* Keep the cash amount and the allocation table as ONE consistent state: the
     amount is what the cashier actually collected, the allocations split it.
     The table rebalances on every amount change (target invoice first, then
     oldest-first) so the two can never drift apart. */
  useEffect(() => {
    if (mode !== 'payment') return;

    const target = selectedInvoiceId
      ? clinicInvoices.find((i) => i.id === selectedInvoiceId) || null
      : null;

    if (amount === 0) {
      // Nothing typed yet: opening from an invoice pre-fills its full balance.
      if (target) {
        const due = invoiceBalanceDue(target);
        setAmount(due);
        setAllocations({ [target.id]: due });
      }
      return;
    }

    let remaining = amount;
    const next: { [id: string]: number } = {};
    const ordered = target ? [target, ...clinicInvoices.filter((i) => i.id !== target.id)] : clinicInvoices;

    for (const inv of ordered) {
      if (remaining <= 0) break;
      const due = invoiceBalanceDue(inv);
      const take = Math.min(due, remaining);
      if (take > 0) {
        next[inv.id] = take;
        remaining -= take;
      }
    }
    setAllocations(next);
  }, [mode, clinicId, selectedInvoiceId, amount, clinicInvoices]);

  const totalAllocated = useMemo(() => {
    return Object.values(allocations).reduce((sum: number, v: number) => sum + (v || 0), 0);
  }, [allocations]);

  const unappliedRemainder = Math.max(0, amount - totalAllocated);

  if (!isOpen) return null;

  /* Summary figures. Everything here is a projection of state the form already
     holds: what is being received, what of it lands on invoices, and what the
     clinic's position becomes if this is posted. Nothing is written. */
  const selectedClinic = labs.find((l) => l.id === clinicId) || null;
  const detailCount = (notes.trim() ? 1 : 0) + (proofName ? 1 : 0);
  const projectedOutstanding = Math.max(0, clinicTotalDue - totalAllocated);
  const projectedAdvance = clinicAdvanceWallet + (mode === 'advance' ? amount : 0);
  /* The journal the engine will build is balanced once nothing is allocated
     beyond the cash received; the unapplied part is credited to advances. */
  const ledgerBalanced = mode === 'advance' || totalAllocated <= amount + 0.001;

  /* An allocation can never exceed the invoice balance nor the cash received. */
  const handleAllocationChange = (invId: string, val: number) => {
    const inv = clinicInvoices.find((i) => i.id === invId);
    const due = inv
      ? invoiceBalanceDue(inv)
      : 0;
    const cap = Math.min(due, amount);
    setAllocations((prev) => ({
      ...prev,
      [invId]: Math.max(0, Math.min(val || 0, cap))
    }));
    if (allocationError) setAllocationError('');
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      // B5: a multi-MB proof becomes base64 inside the synced row and every
      // .dentalbackup — validate before it reaches the engine.
      const check = validateFile(file, { maxMB: 2, mimeAllow: ['image/', 'application/pdf'] });
      if (!check.ok) {
        setFormError(check.error || 'File not accepted.');
        e.target.value = '';
        return;
      }
      setFormError('');
      setProofName(file.name);
      const reader = new FileReader();
      reader.onloadend = () => {
        setProofUrl(reader.result as string);
      };
      reader.readAsDataURL(file);
      // Honest metadata: record the real size and type, not placeholders.
      const sizeKb = file.size / 1024;
      setProofSize(sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(sizeKb))} KB`);
      setProofType(file.type);
    }
  };

  const removeProof = () => {
    setProofUrl('');
    setProofName('');
    setProofSize('');
    setProofType('');
    if (proofInputRef.current) proofInputRef.current.value = '';
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLatchRef.current) return;
    setFormError('');
    setAmountError('');
    setAllocationError('');
    // B3 enforcement at the action layer — hiding the buttons is not enough.
    const postingAction = mode === 'payment' ? 'payment:record' : 'advance:deposit';
    if (!canPost(user, postingAction)) {
      setFormError(`Your role (${user?.role || 'signed out'}) is not permitted to post this transaction type.`);
      return;
    }
    if (amount <= 0) {
      setAmountError('Please enter a valid amount greater than 0.');
      document.getElementById('payment-amount')?.focus();
      return;
    }

    if (mode === 'payment') {
      if (totalAllocated > amount + 0.001) {
        setAllocationError(
          `Allocated ${formatPKR(totalAllocated)} is more than the ${formatPKR(amount)} received. Reduce the allocations first.`
        );
        setShowAllocations(true);
        /* The error lives with the allocation list, which may be above the
           footer the operator just pressed. Bring it back into view. */
        document.getElementById('payment-allocations')?.scrollIntoView({ block: 'center' });
        return;
      }
      if (unappliedRemainder > 0 && !saveRemainingAsAdvance) {
        setAllocationError(
          `${formatPKR(unappliedRemainder)} is not applied to any invoice. ` +
            'Allocate it to an invoice, or tick "Save to Wallet" to keep it as a clinic advance deposit.'
        );
        setShowAllocations(true);
        document.getElementById('payment-allocations')?.scrollIntoView({ block: 'center' });
        return;
      }
    }

    // Every validation passed — latch before the first write.
    submitLatchRef.current = true;

    const attachments: PaymentAttachment[] = proofUrl ? [{
      id: `att-${Date.now()}`,
      payment_id: '',
      file_name: proofName || 'payment_proof.png',
      file_url: proofUrl,
      file_type: proofType || 'image/png',
      file_size: proofSize || '—',
      uploaded_at: getNowStamp(),
      uploaded_by: user?.name || 'Staff'
    }] : [];

    try {
      if (mode === 'payment') {
        const allocationList = Object.entries(allocations)
          .filter(([_, amt]) => (amt as number) > 0)
          .map(([invoiceId, amt]) => ({ invoiceId, amount: amt as number }));

        const result = recordTransactionV2({
          clinicId,
          amount,
          method,
          date,
          referenceNumber,
          notes,
          attachments,
          allocations: allocationList,
          saveRemainingAsAdvance,
          isVerified
        });

        onClose();
        if (onSuccess) onSuccess({ receiptNumber: result.receiptNumber, payment: result.payment });
      } else if (mode === 'advance') {
        const result = recordAdvanceDepositV2({
          clinicId,
          amount,
          method: method === 'advance' ? 'bank' : method,
          date,
          referenceNumber,
          notes,
          attachments,
          isVerified
        });

        onClose();
        if (onSuccess) onSuccess({ receiptNumber: result.receiptNumber });
      }
    } catch (err) {
      // A thrown command must not leave the latch armed (audit F12): the
      // cashier sees the reason and can retry without reopening the modal.
      submitLatchRef.current = false;
      setFormError(err instanceof Error ? err.message : 'Could not post the transaction. Please try again.');
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      label={mode === 'advance' ? 'Record advance deposit' : 'Receive payment'}
      /* The recorder is a workspace, not a peek: max-w-full + the viewport
         box is the app's established page-modal pattern (see DailyReportView). */
      maxWidth="max-w-full"
      cardClassName="bill-surface ms-sheet h-[calc(100dvh-1.5rem)] md:h-[calc(100dvh-3rem)] flex flex-col"
      bodyClassName="flex-1 min-h-0 flex flex-col"
      headerClassName="px-5 py-4 md:px-8"
      header={
        <div className="min-w-0 flex-1">
          <div className="mx-auto w-full max-w-7xl">
            <div className="text-[10px] font-bold uppercase tracking-wider text-ink-muted">
              Billing · {mode === 'advance' ? 'Advance deposit' : 'Payment'}
            </div>
            <h3 className="text-lg font-bold tracking-tight text-slate-900">
              {mode === 'advance' ? 'Advance Deposit' : 'Receive Payment'}
            </h3>
            <p className="text-xs text-slate-500">
              {mode === 'advance'
                ? 'Money held on account for this clinic, drawn down against later invoices.'
                : 'Money received against one or more open invoices.'}
            </p>
          </div>
        </div>
      }
    >

        {/* No mode selector. What this form records — a payment against an
            invoice, or money held on account — is decided by which button
            opened it and shown in the title. A tab strip over two options, one
            of which used to be Credit Note, spent a third of the form's height
            choosing something the caller had already chosen. */}
        <form
          onSubmit={handleSubmit}
          noValidate
          /* Every control in this form is a touch target. The v3 default is the
             36px comfortable density; 44px is the floor for a finger. Setting it
             through the token grows ds-input / ds-money together instead of
             overriding each control by hand. */
          style={{ '--ds-control-h': '44px' } as React.CSSProperties}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-7xl px-5 py-5 md:px-8 md:py-6">

              {/* ── 1 · THE FOUR FACTS ─────────────────────────────────────
                  Amount, clinic, channel and date are one row: together they
                  are the whole payment before any allocation or note is
                  touched, so they lead the page. Everything else is below
                  the divider. */}
              <section aria-labelledby="payment-facts">
                <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                  <h4 id="payment-facts" className="text-xs font-bold text-slate-800">
                    Payment details
                  </h4>
                  <span className="text-[11px] text-slate-500">
                    Amount, clinic, channel and date.
                  </span>
                </div>

                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-12">
                  {/* v3 money field: digits in, grouped at rest, right-aligned in
                      tabular figures so the column of amounts lines up with the
                      allocation rows further down. */}
                  <Field
                    id="payment-amount"
                    label="Amount received"
                    hint="Whole rupees"
                    error={amountError}
                    required
                    className="lg:col-span-3"
                  >
                    {(control) => (
                      <MoneyInput
                        {...control}
                        value={amount || null}
                        onValueChange={(v) => {
                          setAmount(v);
                          if (amountError) setAmountError('');
                          if (allocationError) setAllocationError('');
                        }}
                        min={1}
                        required
                        /* The amount is the loudest element on the page: the
                           field keeps its 44px box, the digits are set large. */
                        className="[&_.ds-money-input]:text-2xl"
                      />
                    )}
                  </Field>

                  <div className="min-w-0 lg:col-span-3">
                    <label htmlFor="payment-clinic-picker" className="ds-field-label mb-1.5 block">
                      Received from
                      <span className="ds-field-req" aria-hidden="true">*</span>
                    </label>
                    {/* A <select> listed every clinic as an <option>, which is fine at
                        five and unusable at fifty — and the front desk usually knows
                        the clinic by doctor or city, not the stored name. */}
                    <ClinicPicker
                      id="payment-clinic-picker"
                      clinics={labs}
                      value={clinicId || null}
                      onChange={(id) => {
                        setClinicId(id);
                        setSelectedInvoiceId('');
                      }}
                      tone="indigo"
                      placeholder="Select clinic…"
                      /* ClinicPicker is shared by three surfaces, so its trigger
                         keeps its own height. This instance raises it to the
                         form's 44px floor from the outside. */
                      className="[&_[role=combobox]]:min-h-11"
                    />
                  </div>

                  <div className="lg:col-span-3">
                    <label htmlFor="payment-method" className="ds-field-label mb-1.5 block">
                      Payment channel
                      <span className="ds-field-req" aria-hidden="true">*</span>
                    </label>
                    <GlassSelect
                      triggerId="payment-method"
                      value={method}
                      onChange={(v) => setMethod(v as any)}
                      ariaLabel="Payment channel"
                      className="w-full min-h-11 px-3.5 text-sm"
                      options={[
                        { value: 'cash', label: 'Cash in Hand' },
                        { value: 'bank', label: 'Bank Transfer / Online / IBFT' },
                        { value: 'cheque', label: 'Cheque / Demand Draft' },
                        ...(mode === 'payment' ? [{ value: 'advance', label: `Clinic Credit Wallet (${formatPKR(clinicAdvanceWallet)})` }] : []),
                      ]}
                    />
                  </div>

                  <div className="lg:col-span-3">
                    <label htmlFor="payment-date" className="ds-field-label mb-1.5 block">
                      Transaction date
                      <span className="ds-field-req" aria-hidden="true">*</span>
                    </label>
                    <DatePickerSingle
                      id="payment-date"
                      label="Transaction date"
                      value={date}
                      onChange={setDate}
                      /* The picker's trigger is its first direct button; its
                         calendar controls are nested deeper and keep their own
                         sizes. */
                      className="w-full [&>button:first-of-type]:min-h-11"
                    />
                  </div>
                </div>
              </section>

              <div className="my-6 border-t border-slate-200/70" aria-hidden="true" />

              <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">

                {/* ── 2 · LEFT · WHAT ELSE THE RECEIPT CARRIES ──────────── */}
                <div className="min-w-0 space-y-6">
                  {/* Reference was the third field on the form and sat behind a
                      collapsed <details> labelled "Optional", so a cheque or
                      transfer number had to be hunted for. It sits with the
                      payment facts, not with the notes. */}
                  <Field label="Reference / cheque # / deposit slip ID">
                    {(control) => (
                      <input
                        {...control}
                        type="text"
                        value={referenceNumber}
                        onChange={(e) => setReferenceNumber(e.target.value)}
                        placeholder="e.g. TR-998234 or CHQ-0021"
                        autoComplete="off"
                      />
                    )}
                  </Field>

                  {/* ── OPTIONAL DETAIL ─────────────────────────────────── */}
                  {/* Everything here is genuinely optional, so it stays folded. */}
                  <details className="group">
                    <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 py-2 text-xs font-bold text-slate-700">
                      <span className="flex items-center gap-2">
                        <Paperclip className="w-4 h-4 text-slate-500" aria-hidden />
                        Notes, proof &amp; reconciliation
                      </span>
                      <span className="flex items-center gap-2 text-[11px] font-semibold text-slate-500">
                        {detailCount > 0 ? (
                          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-700">{detailCount} added</span>
                        ) : (
                          <span>Optional</span>
                        )}
                        <ChevronDown className="w-4 h-4 transition-transform group-open:rotate-180" aria-hidden />
                      </span>
                    </summary>

                    <div className="grid gap-4 pb-2 pt-2 sm:grid-cols-2">
                      <Field label="Transaction notes / narration" className="sm:col-span-2">
                        {(control) => (
                          <textarea
                            {...control}
                            rows={2}
                            value={notes}
                            onChange={(e) => setNotes(e.target.value)}
                            placeholder="Add optional notes for the clinic statement or accountant…"
                          />
                        )}
                      </Field>

                      <div>
                        <span className="ds-field-label mb-1.5 block">
                          Deposit slip / cheque image
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg bg-slate-100 px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-200 focus-within:ring-2 focus-within:ring-indigo-500">
                            <Upload className="w-3.5 h-3.5 text-slate-500" aria-hidden />
                            <span>{proofName ? 'Change slip' : 'Upload transfer slip'}</span>
                            <input
                              ref={proofInputRef}
                              type="file"
                              accept="image/*,.pdf"
                              onChange={handleFileUpload}
                              className="sr-only"
                            />
                          </label>
                          {proofName && (
                            <span className="flex min-w-0 items-center gap-1 text-xs text-ink-success font-medium">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden />
                              <span className="truncate max-w-[14rem]">{proofName}</span>
                              <button
                                type="button"
                                onClick={removeProof}
                                aria-label="Remove attachment"
                                className="ml-1 h-11 w-11 shrink-0 flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                              >
                                <X className="w-4 h-4" aria-hidden />
                              </button>
                            </span>
                          )}
                        </div>
                      </div>

                      <div>
                        <span className="ds-field-label mb-1.5 block">Reconciliation</span>
                        <label className="flex min-h-11 cursor-pointer items-start gap-3 text-xs text-slate-700">
                          <input
                            type="checkbox"
                            checked={isVerified}
                            onChange={(e) => setIsVerified(e.target.checked)}
                            className="mt-0.5 w-5 h-5 text-indigo-600 rounded border-slate-300 focus:ring-2 focus:ring-indigo-500"
                          />
                          <span>
                            Mark as verified / settled immediately
                            <span className="mt-0.5 block text-[11px] font-normal text-slate-500">
                              Bank and cheque payments still reach reconciliation when this is off.
                            </span>
                          </span>
                        </label>
                      </div>
                    </div>
                  </details>
                </div>

                {/* ── 3 · RIGHT · ALLOCATION AND PREVIEW ────────────────── */}
                <aside className="min-w-0 space-y-6">
                  {mode === 'payment' && (
                    <section aria-labelledby="payment-allocations" className="space-y-3">
                      {/* Collapsed by default. The common case is a deposit against
                          a clinic with a long tail of open invoices, and the
                          operator had to scroll past every one of them to reach the
                          save button. The header carries the whole story — how many
                          are open, how much is allocated, what is unapplied — so the
                          list only has to open when there is genuinely something to
                          allocate. */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setShowAllocations((v) => !v)}
                          aria-expanded={showAllocations}
                          aria-controls="payment-allocation-list"
                          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg text-left cursor-pointer"
                        >
                          <Split className="w-4 h-4 text-indigo-600 shrink-0" aria-hidden />
                          <span id="payment-allocations" className="text-xs font-bold text-slate-800">
                            Invoice Allocations ({clinicInvoices.length} Open Invoices)
                          </span>
                          <ChevronDown
                            className={`w-4 h-4 text-slate-500 transition-transform shrink-0 ${showAllocations ? 'rotate-180' : ''}`}
                            aria-hidden
                          />
                        </button>

                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="text-slate-500">
                            Allocated: <strong className="text-indigo-700 font-mono">{formatPKR(totalAllocated)}</strong>
                          </span>
                          {unappliedRemainder > 0 && (
                            <span className="text-ds-warn-ink font-medium bg-ds-warn-soft px-2 py-1 rounded-lg">
                              Unapplied Remainder: <strong className="font-mono">{formatPKR(unappliedRemainder)}</strong>
                            </span>
                          )}
                        </div>
                      </div>

                      {allocationError && (
                        <p role="alert" className="flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">
                          <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" aria-hidden />
                          <span>{allocationError}</span>
                        </p>
                      )}

                      {!showAllocations && unappliedRemainder > 0 && (
                        <p className="text-[11px] text-slate-500">
                          This deposit is not applied to any invoice yet. Open the list to
                          choose which invoice it settles.
                        </p>
                      )}

                      <div id="payment-allocation-list">
                        {showAllocations && (
                          clinicInvoices.length === 0 ? (
                            <p className="rounded-lg bg-slate-50 px-3 py-3 text-xs text-slate-600">
                              This clinic has <strong>0 open unpaid invoices</strong>. Any collected payment will be credited to their advance wallet as unapplied deposit.
                            </p>
                          ) : (
                            <div className="space-y-2">
                              {/* Search the open invoices. A patient at the counter is
                                  identified by their patient id or their case number far
                                  more often than by an invoice number nobody has read aloud,
                                  so both are searchable here alongside the clinic's own
                                  numbers. */}
                              <div className="relative">
                                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden />
                                <input
                                  type="text"
                                  value={allocationQuery}
                                  onChange={(e) => setAllocationQuery(e.target.value)}
                                  placeholder="Search by patient id, invoice #, case #…"
                                  aria-label="Search open invoices to pay"
                                  className="ds-input pl-9 pr-12"
                                />
                                {allocationQuery && (
                                  <button
                                    type="button"
                                    onClick={() => setAllocationQuery('')}
                                    className="absolute right-0 top-0 h-11 w-11 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 cursor-pointer"
                                    aria-label="Clear invoice search"
                                  >
                                    <X className="w-4 h-4" aria-hidden />
                                  </button>
                                )}
                              </div>

                              {visibleAllocations.length === 0 ? (
                                <p className="px-3 py-3 text-center text-xs text-slate-500">
                                  No open invoice matches <strong>{allocationQuery}</strong>.
                                  {clinicInvoices.length > 0 && ' Clear the search to see all of them.'}
                                </p>
                              ) : (
                                /* Rows are separated by one hairline, not one outline
                                   each: the list is a list, and the only thing that
                                   needs a fill is the row currently targeted. */
                                <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                                  {visibleAllocations.map((inv) => {
                                    const due = invoiceBalanceDue(inv);
                                    const currentAlloc = allocations[inv.id] || 0;
                                    const isTarget = selectedInvoiceId === inv.id;
                                    const patientId = (inv as unknown as { patient_id?: string }).patient_id || inv.patient_name;
                                    return (
                                      <div
                                        key={inv.id}
                                        className={`flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 transition-colors sm:flex-nowrap ${
                                          isTarget ? 'bg-indigo-50/70' : ''
                                        }`}
                                      >
                                        {/* The row body is the target selector. The amount
                                            controls are siblings, not children, so a click
                                            on "Pay Full" or the input never has to be
                                            stopped from selecting the invoice underneath. */}
                                        <button
                                          type="button"
                                          onClick={() => setSelectedInvoiceId(inv.id)}
                                          aria-pressed={isTarget}
                                          title="Click to make this the target invoice"
                                          className="min-h-11 min-w-0 flex-1 rounded-lg px-1 text-left cursor-pointer"
                                        >
                                          <div className="flex items-center gap-2 flex-wrap">
                                            <span className="font-mono font-bold text-slate-900">{inv.invoice_number}</span>
                                            {isTarget && (
                                              <span className="text-[10px] font-bold uppercase tracking-wide bg-indigo-600 text-white px-1.5 py-0.5 rounded">
                                                Target
                                              </span>
                                            )}
                                            {/* The patient id is what the counter searches on,
                                                so it is shown rather than buried in the row. */}
                                            {patientId && (
                                              <span className="font-mono text-[11px] font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 px-1.5 py-0.5 rounded">
                                                Pt {String(patientId)}
                                              </span>
                                            )}
                                            {/* Both dates, so the list's entry order is
                                                legible: the row is sorted by the day it was
                                                recorded, not by its due date. */}
                                            <span className="text-[11px] text-slate-500">
                                              Recorded: {invoiceEntryDate(inv) || '—'}
                                            </span>
                                            <span className="text-[11px] text-slate-500">Due: {inv.due_date || '—'}</span>
                                          </div>
                                          <div className="text-[11px] text-slate-500 mt-0.5">
                                            Total: {formatPKR(inv.final_amount)} | Balance Due: <strong className="text-slate-800 font-mono">{formatPKR(due)}</strong>
                                          </div>
                                        </button>

                                        <div className="flex items-center gap-2 shrink-0">
                                          <button
                                            type="button"
                                            onClick={() => handleAllocationChange(inv.id, due)}
                                            className="min-h-11 px-3 text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg transition-colors cursor-pointer"
                                          >
                                            Pay Full
                                          </button>
                                          <input
                                            type="number"
                                            min="0"
                                            max={due}
                                            value={currentAlloc || ''}
                                            onChange={(e) => handleAllocationChange(inv.id, parseFloat(e.target.value) || 0)}
                                            placeholder="0"
                                            aria-label={`Allocation for invoice ${inv.invoice_number}`}
                                            className="w-28 h-11 text-xs font-mono font-semibold px-2 text-right border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white"
                                          />
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )
                        )}
                      </div>

                      {unappliedRemainder > 0 && (
                        /* One tonal row, not a nested card: this is a decision about
                           the remainder, and the checkbox is the whole row's target. */
                        <label className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-2 rounded-lg bg-ds-warn-soft px-3 py-2 text-xs">
                          <span className="text-ds-warn-ink">
                            Unapplied cash (<strong className="ds-num">{formatPKR(unappliedRemainder)}</strong>) — keep it as a clinic advance deposit?
                          </span>
                          <span className="flex items-center gap-2 font-medium text-ds-warn-ink">
                            <input
                              type="checkbox"
                              checked={saveRemainingAsAdvance}
                              onChange={(e) => {
                                setSaveRemainingAsAdvance(e.target.checked);
                                if (allocationError) setAllocationError('');
                              }}
                              className="w-5 h-5 text-indigo-600 rounded border-slate-300 focus:ring-2 focus:ring-indigo-500"
                            />
                            <span>Yes, Save to Wallet</span>
                          </span>
                        </label>
                      )}
                    </section>
                  )}

                  {/* ── POSITION & LEDGER ─────────────────────────────────
                      The clinic's standing before the entry and the journal
                      the engine will build from it. The AFTER figures live in
                      the sticky footer, with the action that commits them, so
                      this column never repeats the summary. */}
                  <section aria-labelledby="payment-preview" className="space-y-3">
                    <h4 id="payment-preview" className="text-xs font-bold text-slate-800">
                      Position &amp; ledger
                    </h4>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                      <div className="min-w-0">
                        <dt className="text-[11px] text-slate-500">Net outstanding</dt>
                        <dd className="ds-num truncate text-sm font-semibold text-slate-800">
                          {formatPKR(clinicTotalDue)}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-[11px] text-slate-500">Advance credit</dt>
                        <dd className="ds-num truncate text-sm font-semibold text-ds-pos-ink">
                          {formatPKR(clinicAdvanceWallet)}
                        </dd>
                      </div>
                    </dl>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-500">
                      <Scale className="w-3.5 h-3.5 text-slate-400" aria-hidden />
                      <span className="font-semibold text-slate-600">Ledger impact</span>
                      <span>
                        Debit Cash/Bank{' '}
                        <strong className="font-mono text-slate-700">{formatPKR(amount)}</strong>
                      </span>
                      <span aria-hidden>·</span>
                      {mode === 'payment' ? (
                        <>
                          <span>
                            Credit A/R{' '}
                            <strong className="font-mono text-slate-700">{formatPKR(totalAllocated)}</strong>
                          </span>
                          {unappliedRemainder > 0 && (
                            <>
                              <span aria-hidden>·</span>
                              <span>
                                Credit Advances{' '}
                                <strong className="font-mono text-slate-700">{formatPKR(unappliedRemainder)}</strong>
                              </span>
                            </>
                          )}
                        </>
                      ) : (
                        <span>
                          Credit Advance Liability{' '}
                          <strong className="font-mono text-slate-700">{formatPKR(amount)}</strong>
                        </span>
                      )}
                      <span
                        className={`ml-auto inline-flex items-center gap-1 font-semibold ${
                          ledgerBalanced ? 'text-ink-success' : 'text-amber-700'
                        }`}
                      >
                        <ShieldCheck className="w-3.5 h-3.5" aria-hidden />
                        {ledgerBalanced ? 'Balanced' : 'Check allocation'}
                      </span>
                    </div>
                  </section>
                </aside>
              </div>
            </div>
          </div>

          {/* ── FOOTER · one summary, one primary action ────────────────
              Pinned to the bottom of the form so the amount, the resulting
              balance and the submit are all visible without scrolling. */}
          <div className="shrink-0 border-t border-slate-200/70 bg-[var(--ms-sheet)] px-5 py-4 md:px-8">
            <div className="mx-auto w-full max-w-7xl space-y-3">
              {/* Inline form/post error (B6) — announced to screen readers, never alert() */}
              {formError && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                  <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" aria-hidden />
                  <span>{formError}</span>
                </div>
              )}

              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 text-xs">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-slate-500">{mode === 'advance' ? 'Depositing' : 'Receiving'}</span>
                    <span className="ds-num text-lg font-bold text-slate-900">{formatPKR(amount)}</span>
                    {selectedClinic && (
                      <span className="min-w-0 truncate text-slate-500">
                        from <span className="font-semibold text-slate-700">{selectedClinic.name}</span>
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500">
                    {mode === 'advance' ? (
                      <span>
                        Advance credit after:{' '}
                        <strong className="ds-num text-slate-700">{formatPKR(projectedAdvance)}</strong>
                      </span>
                    ) : (
                      <>
                        <span>
                          Outstanding after:{' '}
                          <strong className="ds-num text-slate-700">{formatPKR(projectedOutstanding)}</strong>
                        </span>
                        {unappliedRemainder > 0 && (
                          <span className={saveRemainingAsAdvance ? 'text-ds-pos-ink' : 'text-ds-warn-ink'}>
                            · {formatPKR(unappliedRemainder)} {saveRemainingAsAdvance ? 'to advance credit' : 'unapplied'}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* The submit is the only filled control on the form; cancel
                    is a text button, so the two can never read as peers. On a
                    narrow screen they stack full-width rather than shrink the
                    primary label. */}
                <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
                  <button
                    type="button"
                    onClick={onClose}
                    className="min-h-11 w-full px-4 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer sm:w-auto"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-xs font-semibold text-white hover:bg-slate-800 transition-colors cursor-pointer sm:w-auto"
                  >
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" aria-hidden />
                    {mode === 'advance' ? 'Post Deposit & Issue Receipt' : 'Post Payment & Issue Receipt'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </form>
    </Modal>
  );
};
