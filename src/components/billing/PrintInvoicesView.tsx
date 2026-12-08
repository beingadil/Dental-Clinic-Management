import { buildStatementAccountPosition } from '../../services/invoiceAccount';
import { printCurrentDocument } from '../../utils/printDocument';
import { printGeneratedPdf } from '../../lib/saveAsPdf';
import { buildBatchStatementPdf } from '../../lib/batchStatementPdf';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { Invoice } from '../../types';
import { DatePickerRange, describeQuickRange, todayISO } from '../common/DatePickerRange';
import { statementFileName } from '../../utils/printFileName';
import { formatDoctorName } from '../../utils/doctorName';
import { findCaseForInvoice } from '../../services/ledgerCaseDetail';
import { compareInvoiceNumbers, invoiceEntryDate } from '../../services/invoiceOrder';
import { paginateStatementInvoices, pageMarginPx, PRINT_MARGIN_MM } from '../../services/statementPagination';
import { PrintDocument, PRINT_SECTIONS, DEFAULT_ENABLED } from '../print/printRenderer';
import { SavePdfButton } from '../print/SavePdfButton';
import { loadPrintSettings, savePrintSettings, saveDocumentSections, loadStatementSectionsAdoptingBank, setStatementBankExcluded, isStatementBankExcluded, setAccountRowExcluded, type PrintSettings } from '../../services/printSettings';
import '../print/printStyles.css';
import { PrintSectionPicker } from '../common/PrintSectionPicker';

import { useTransientFlag } from '../common/useTransient';
import { Check, ChevronDown, FileSpreadsheet, Landmark, Printer, Search, SlidersHorizontal } from 'lucide-react';
import { ClinicPicker } from '../common/ui/ClinicPicker';
import { PageHeader } from '../common/ui';
import {
  formatPKR,
  invoiceBalanceDue,
  invoiceSettlementStatus,
  SETTLEMENT_LABEL,
  type InvoiceSettlementState,
} from '../../services/financeDomain';

/**
 * Paper geometry at 96dpi, matching what `statementPagination` budgets rows
 * against and what `.print-invoices-stack` paints. Kept here so "Fit" can do
 * arithmetic on the same numbers the stylesheet uses.
 */
const SHEET_PX = {
  a4: { w: 794, h: 1123 },
  letter: { w: 816, h: 1056 },
} as const;

/** Zoom stops for the preview. `fit` is the default: whole page, one glance. */
const ZOOM_STOPS = [
  { id: 'fit' as const, label: 'Fit' },
  { id: 0.75 as const, label: '75%' },
  { id: 1 as const, label: '100%' },
];

type ZoomMode = (typeof ZOOM_STOPS)[number]['id'];

const STATUS_META: Record<InvoiceSettlementState, { label: string; chip: string }> = {
  paid: { label: SETTLEMENT_LABEL.paid, chip: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  partial: { label: SETTLEMENT_LABEL.partial, chip: 'bg-amber-50 text-amber-700 border-amber-200' },
  unpaid: { label: SETTLEMENT_LABEL.unpaid, chip: 'bg-rose-50 text-rose-700 border-rose-200' },
};

/* The day the invoice was BOOKED, not the day its case is due.
   `issue_date` is rewritten from the delivery date whenever a case is edited
   (see `invoiceEntryDate`), so a statement filtered by it pulls an invoice
   entered on the 31st into the following month and then prints a delivery
   date beside it. The account block already posts invoices at `created_at`;
   the picker, the sort and the printed row all use that same day now, so the
   period, the rows and the balance cannot disagree. */
const dateOf = (inv: Invoice) => invoiceEntryDate(inv);

/**
 * Print Invoices — batch statement printing for one clinic and one period.
 *
 * A module page, not a dialog: it lives in the main content area with the same
 * `PageHeader` every other view uses, and the sidebar stays put. The screen has
 * exactly two jobs, so it is built as exactly two cards — the invoices you are
 * choosing (screen only) and the paper they will become. That paper is not
 * read-only here: the statement's sections and its bank block are editable in
 * place, writing straight through to the stored lists Settings → Print owns.
 */
export const PrintInvoicesView: React.FC = () => {
  const {
    labs,
    invoices,
    cases,
    brandingSettings,
    saveVoucherToSystem,
    advancePayments,
    accountAdjustments,
    setCurrentView,
    updateBrandingSettings,
  } = useApp();

  const [labId, setLabId] = useState<string>(labs[0]?.id || '');
  // Default the period to today, matching every other billing tab; the range
  // picker is the way out to a month or a custom window.
  const [from, setFrom] = useState<string>(() => todayISO());
  const [to, setTo] = useState<string>(() => todayISO());
  const [excluded, setExcluded] = useState<string[]>([]);
  const [listSearch, setListSearch] = useState('');
  /* Two or more states at once: an operator chasing money wants the PARTLY
     paid and the untouched rows in one batch, and a single-choice tab made
     that take two prints. An empty list is "All"; ticking a state adds it,
     and ticking it again removes it. */
  const [statusFilters, setStatusFilters] = useState<InvoiceSettlementState[]>([]);
  /* The invoice list lives behind a dropdown: picking the clinic and the
     period happens in the band above, and the rows only need to be visible
     while invoices are actually being ticked. It is ALWAYS collapsible — the
     control is shown even with an empty result, so the card never turns into
     a wall the operator cannot fold away. */
  const [listOpen, setListOpen] = useState(true);
  /* The paper preview is reassurance, not the task — closed by default so the
     choose-and-print path fits one screen. */
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewRef = useRef<HTMLElement>(null);
  /* The mat is measured, not guessed: "Fit" has to know how much room the
     preview pane actually got before it can size a page into it. */
  const matRef = useRef<HTMLDivElement>(null);
  const [matBox, setMatBox] = useState({ w: 0, h: 0 });
  const [zoomMode, setZoomMode] = useState<ZoomMode>('fit');

  /* LIVE, not a mount snapshot: the paper and margin controls in the sections
     band edit these, and the preview, the `@page` rule, the paginator and the
     Save PDF page box all read the same values. */
  const [printSettings, setPrintSettings] = useState(() => loadPrintSettings());
  const updatePrintSettings = (patch: Partial<PrintSettings>) => {
    const next = { ...printSettings, ...patch };
    setPrintSettings(next);
    savePrintSettings(next);
  };
  /* Live state, not a mount snapshot: the layout band further down edits the
     same stored list Settings → Print owns (saveDocumentSections), so the
     preview, the printed sheet and the settings tab cannot drift apart.
     Lists saved before the statement had a bank option adopt it here the
     moment a bank name exists, unless it was excluded on purpose. */
  const [statementSections, setStatementSections] = useState<string[]>(() =>
    loadStatementSectionsAdoptingBank(DEFAULT_ENABLED.statement, Boolean(brandingSettings?.bankName))
  );
  const applySections = (next: string[]) => {
    // The marker records deliberate intent, and only a TRANSITION may write
    // it: a list that predates the bank option lacks the id too, so stamping
    // `off` on every bank-less save would have every legacy list exile the
    // block by accident. Excluding counts as deliberate only when the list
    // already carried `bank` (and had it removed); including always is.
    if (statementSections.includes('bank') && !next.includes('bank')) {
      setStatementBankExcluded(true);
    } else if (next.includes('bank')) {
      setStatementBankExcluded(false);
    }
    /* The advance row's own marker, so the adoption loader honours a
       deliberate untick the same way it honours the bank marker. */
    if (statementSections.includes('advanceReceived') && !next.includes('advanceReceived')) {
      setAccountRowExcluded('statement', 'advanceReceived', true);
    } else if (next.includes('advanceReceived')) {
      setAccountRowExcluded('statement', 'advanceReceived', false);
    }
    setStatementSections(next);
    saveDocumentSections('statement', next);
  };

  /* The paper's chrome, edited where the paper is about to be made: the bank
     transfer block reads its lines from the branding record, so removing the
     bank name is how the block disappears from every future sheet. */
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [bankOpen, setBankOpen] = useState(false);
  const [bankDraft, setBankDraft] = useState(() => ({
    bankName: brandingSettings?.bankName || '',
    bankAccountTitle: brandingSettings?.bankAccountTitle || '',
    bankAccountNumber: brandingSettings?.bankAccountNumber || '',
    bankIban: brandingSettings?.bankIban || '',
  }));
  const [bankSaved, flashBankSaved] = useTransientFlag(2400);
  /* Re-read the stored branding each time the editor opens, so it always
     starts from what is actually on file rather than a stale draft. */
  useEffect(() => {
    if (bankOpen) {
      setBankDraft({
        bankName: brandingSettings?.bankName || '',
        bankAccountTitle: brandingSettings?.bankAccountTitle || '',
        bankAccountNumber: brandingSettings?.bankAccountNumber || '',
        bankIban: brandingSettings?.bankIban || '',
      });
      flashBankSaved();
    }
  }, [bankOpen, brandingSettings]);

  const handleBankSave = (e: React.FormEvent) => {
    e.preventDefault();
    updateBrandingSettings({ ...bankDraft });
    // Saving bank details makes the block a default on the statement: if the
    // section is not on yet and was never unticked on purpose, adopt it so
    // the next sheet the operator prints already carries the details.
    const hasBankData = Boolean((bankDraft.bankName || '').trim());
    if (hasBankData && !statementSections.includes('bank') && !isStatementBankExcluded()) {
      const adopted = [...statementSections, 'bank'];
      setStatementSections(adopted);
      saveDocumentSections('statement', adopted);
    }
    flashBankSaved();
  };

  /* Clinics load with the database, so the first one is not there on mount in a
     real session. Adopt it as soon as it arrives rather than leaving the page
     with nothing chosen and a dead Print button. */
  useEffect(() => {
    if (!labId && labs.length > 0) setLabId(labs[0].id);
  }, [labId, labs]);

  /* Every invoice for the chosen clinic inside the chosen period — NOT only the
     unpaid ones. The statement already carries Paid / Balance / Status columns,
     so a settled invoice reads as evidence, not noise; the date range and the
     status tab decide what prints. Oldest first so the stack matches the
     ledger. */
  const periodInvoices = useMemo(() => {
    return invoices
      .filter((inv) => {
        if (inv.lab_id !== labId) return false;
        const d = dateOf(inv);
        if (!d) return true;
        if (from && d < from) return false;
        if (to && d > to) return false;
        return true;
      })
      .sort(
        (a, b) => dateOf(a).localeCompare(dateOf(b)) || compareInvoiceNumbers(a.invoice_number, b.invoice_number)
      );
  }, [invoices, labId, from, to]);

  /* The status tab chooses the BATCH; the search box only narrows the rows.
     An operator who opens Paid is asking for a paid-only statement, so the
     preview, the mask and the paper all follow that tab. `excluded` still
     records every invoice unticked in All, so switching tabs never silently
     brings one back: a tab can only remove invoices from the batch. */
  const selected = useMemo(
    () =>
      periodInvoices.filter(
        (inv) =>
          (statusFilters.length === 0 || statusFilters.includes(invoiceSettlementStatus(inv))) &&
          !excluded.includes(inv.id),
      ),
    [periodInvoices, statusFilters, excluded],
  );

  /* The rows list every invoice in the tab, ticked or not — an unticked row
     has to stay visible or it could never be ticked again. Only search hides
     a row. */
  const visibleInvoices = useMemo(() => {
    const q = listSearch.trim().toLowerCase();
    return periodInvoices.filter((inv) => {
      if (statusFilters.length > 0 && !statusFilters.includes(invoiceSettlementStatus(inv))) return false;
      if (!q) return true;
      return [inv.invoice_number, inv.case_number, inv.patient_name, inv.doctor_name]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [periodInvoices, listSearch, statusFilters]);

  const selectedTotal = selected.reduce((sum, inv) => sum + invoiceBalanceDue(inv), 0);

  const visibleIds = visibleInvoices.map((inv) => inv.id);
  const selectedVisible = visibleInvoices.filter((inv) => !excluded.includes(inv.id)).length;
  const allVisibleSelected = visibleInvoices.length > 0 && selectedVisible === visibleInvoices.length;

  const selectedClinic = labs.find((l) => l.id === labId);

  /* The account block is dated, not a re-derivation of today's balance:
     opening is every posting before `from`, and a deposit banked in the period
     is a receipt on its own line — the old version removed the selected
     invoices from today's net balance and printed the remainder as a credit
     opening. The closing is the block's own arithmetic over the printed
     invoices, so unticking one moves it (see buildStatementAccountPosition). */
  const statementAccountPosition = useMemo(() => {
    if (!selectedClinic || selected.length === 0) return null;
    return buildStatementAccountPosition({
      labId: selectedClinic.id,
      invoices,
      /* The ticked rows — and the status tab that chose them — are the
         statement: its invoices, its receipts and its closing balance all
         cover those rows, so unticking an invoice moves the closing with it.
         Tick the whole period and the sum is the General Ledger's balance for
         that clinic and period. */
      selectedInvoiceIds: selected.map((inv) => inv.id),
      advancePayments: advancePayments || [],
      accountAdjustments: accountAdjustments || [],
      labs,
      period: { from, to },
    });
  }, [selectedClinic, selected, invoices, labs, advancePayments, accountAdjustments, from, to]);

  /* Paginated AFTER the account position, because the totals block the final
     sheet carries is sized from it — an advance deposit or a credit note is a
     line of that block, and the sheet has to reserve exactly what prints. */
  const pages = useMemo(
    () =>
      paginateStatementInvoices(
        selected, cases, printSettings, statementAccountPosition,
        statementSections.includes('bank') && Boolean(brandingSettings?.bankName)
      ),
    [selected, cases, printSettings, statementAccountPosition, statementSections, brandingSettings?.bankName]
  );
  const pageCount = pages.length;

  const toggle = (id: string) =>
    setExcluded((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const toggleVisible = () => {
    setExcluded((prev) => {
      if (allVisibleSelected) return Array.from(new Set([...prev, ...visibleIds]));
      return prev.filter((id) => !visibleIds.includes(id));
    });
  };

  /* Opening the preview should show the preview: it sits below the list, so a
     toggle that changes something off-screen reads as a dead control. */
  useEffect(() => {
    if (!previewOpen) return;
    previewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [previewOpen]);

  /* Measure the preview pane's content box (its 24px vertical and 16px
     horizontal padding taken off). Re-run on open — a hidden node measures 0 —
     and on any resize, since the pane's height follows `100vh`. */
  useEffect(() => {
    const el = matRef.current;
    if (!el) return;
    const measure = () =>
      setMatBox({ w: Math.max(0, el.clientWidth - 32), h: Math.max(0, el.clientHeight - 48) });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [previewOpen]);

  /* The statement PDF is BUILT from these sheets, not painted from the screen
     (the Reports module's Export PDF approach). One page per preview sheet,
     white paper, selectable text, no application chrome in the corners. */
  const buildStatementPdf = () =>
    buildBatchStatementPdf({
      pages,
      invoices: selected,
      cases,
      branding: brandingSettings,
      clinicName: selectedClinic?.name,
      period: { from, to },
      sections: statementSections,
      printSettings,
      accountPosition: statementAccountPosition,
      advanceBalance: statementAccountPosition?.unallocatedAdvance ?? 0,
    }).pdf;

  const handlePrint = async () => {
    if (selected.length === 0) return;
    selected.forEach((inv) => {
      const due = invoiceBalanceDue(inv);
      saveVoucherToSystem({
        voucher_number: inv.invoice_number,
        voucher_type: 'invoice',
        case_id: inv.case_id,
        case_number: inv.case_number,
        lab_name: inv.lab_name,
        doctor_name: inv.doctor_name,
        patient_name: inv.patient_name || 'Clinical Patient',
        case_type_name: inv.case_type_name,
        amount: inv.final_amount,
        notes: `Batch print (${selected.length} invoices) ${from || 'start'} — ${to || 'today'} · Paid: PKR ${(inv.amount_paid || 0).toLocaleString()} | Balance: PKR ${due.toLocaleString()}`,
      });
    });
    /* Print the generated PDF in the system viewer, so the print dialog takes
       its page box from the document itself. The screen-paint path is kept as
       a fallback for any environment where the generated-PDF command is not
       available (e.g. a web preview). */
    const opened = await printGeneratedPdf(buildStatementPdf());
    if (opened) return;
    void printCurrentDocument({
      marginMm: PRINT_MARGIN_MM[printSettings.margin || 'normal'] ?? PRINT_MARGIN_MM.normal,
      paper: printSettings.paper,
    });
  };

  /* The three states are independent toggles, so any pair or all three can
     be shown at once; `All` is the empty selection. `Unpaid/Partial` is the
     money-chasing pair in ONE click, beside the three states — an operator
     chasing money wants the part-paid and the untouched rows together, and
     ticking two tabs one after the other is the same request with an extra
     click (and an empty batch in between). */
  const OPEN_BOTH: InvoiceSettlementState[] = ['unpaid', 'partial'];
  const openBothOn = OPEN_BOTH.every((s) => statusFilters.includes(s));
  const statusFilterLabel = statusFilters.map((s) => STATUS_META[s].label).join(' + ');
  const paperLabel = printSettings.paper === 'letter' ? 'Letter' : 'A4';

  const sheetPx = printSettings.paper === 'letter' ? SHEET_PX.letter : SHEET_PX.a4;
  /* Fit asks for BOTH dimensions: the page has to fit the pane's height, and a
     narrow window must not leave the sheet running off the side. Clamped at
     35% — below that the statement stops being legible and "the whole page is
     visible" stops being useful. */
  const fitScale =
    matBox.w > 0 && matBox.h > 0
      ? Math.max(0.35, Math.min(1, matBox.h / sheetPx.h, matBox.w / sheetPx.w))
      : 0.75;
  const zoomScale = zoomMode === 'fit' ? fitScale : zoomMode;

  return (
    <div className="billing-module print-page space-y-5" data-purpose="print-invoices">
      <PageHeader
        title="Print Invoices"
        subtitle={
          selectedClinic
            ? `${selectedClinic.name} · ${describeQuickRange(from, to)}`
            : 'One statement per clinic for any period — paid, part paid and unpaid.'
        }
        breadcrumbs={[
          { label: 'Financial Hub' },
          { label: 'Billing & Invoices', onClick: () => setCurrentView('billing') },
          { label: 'Print Invoices' },
        ]}
        actions={
          <>
            <SavePdfButton
              suggestedName={statementFileName(selectedClinic?.name, from, to)}
              renderPdf={buildStatementPdf}
              disabled={selected.length === 0}
              /* Same page box as the preview and the printed sheet: the
                 margin here is the one PrintDocument writes into @page. */
              marginMm={PRINT_MARGIN_MM[printSettings.margin || 'normal'] ?? PRINT_MARGIN_MM.normal}
              paper={printSettings.paper}
              className="px-4 py-1.5 ds-glass-pill font-bold text-xs flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <button
              type="button"
              onClick={handlePrint}
              disabled={selected.length === 0}
              title={
                selected.length === 0
                  ? 'Select at least one invoice to print'
                  : `Print ${selected.length} invoice${selected.length === 1 ? '' : 's'} on ${pageCount} sheet${pageCount === 1 ? '' : 's'}`
              }
              className="px-4 py-1.5 ds-glass-pill font-bold text-xs flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Printer className="w-4 h-4 text-indigo-600" />
              <span>
                Print {selected.length > 0 ? `${selected.length} ` : ''}invoice{selected.length === 1 ? '' : 's'}
              </span>
            </button>
          </>
        }
      />

      {/* ── What prints ───────────────────────────────────────────────────── */}
      <div className="no-print ds-glass-card rounded-2xl overflow-hidden">
        {/* Clinic and period decide the batch; both sit on one line. */}
        {/* `items-start`, not `items-end`: the picker is taller than the date
            range, so aligning bottoms pushed the CLINIC label eight pixels
            above PERIOD — two labels on one row that did not sit on one line. */}
        <div className="grid gap-3 border-b border-ds-line p-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-start">
          <div>
            <label
              htmlFor="batch-clinic-picker"
              className="mb-1.5 block text-[11px] font-bold uppercase tracking-wider text-ds-muted"
            >
              Clinic
            </label>
            <ClinicPicker
              id="batch-clinic-picker"
              clinics={labs}
              value={labId || null}
              onChange={(id) => {
                setLabId(id);
                setExcluded([]);
              }}
              tone="indigo"
              emptyLabel={(q) => (labs.length === 0 ? 'No clinics registered' : `No clinic matches "${q}"`)}
            />
          </div>
          <div>
            <span className="mb-1.5 block text-[11px] font-bold uppercase tracking-wider text-ds-muted">
              Period
            </span>
            <DatePickerRange
              from={from}
              to={to}
              fullWidth
              onChange={(f, t) => {
                setFrom(f);
                setTo(t);
              }}
            />
          </div>
        </div>

        {/* The statement prints this same sentence beside the balance block.
            On screen it goes above the rows, where the operator chooses what
            to print — otherwise the invoices look unpaid for no stated reason
            even though the clinic's money is sitting in the advance wallet. */}
        {/* The money block below the table reads the SAME account position the
            paper prints: the block the ticked rows cover, not the clinic's
            whole ledger. So this warning, the block and the statement's
            closing balance move together when a row is unticked. */}
        {statementAccountPosition && statementAccountPosition.unallocatedAdvance > 0 && (
          <p className="border-b border-ds-line bg-amber-50 px-4 py-2 text-[11px] font-semibold text-amber-800">
            {formatPKR(statementAccountPosition.unallocatedAdvance)} is held on account and is not
            applied to these invoices.
          </p>
        )}

        {/* Search narrows the rows; the status tabs choose the batch. Both
            live in one quiet band so the card's headline — "what prints" —
            stays true of the numbers below. */}
        <div className="flex flex-wrap items-center gap-2 border-b border-ds-line px-4 py-2.5">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ds-muted" />
            <input
              type="text"
              value={listSearch}
              onChange={(e) => setListSearch(e.target.value)}
              placeholder="Find patient, invoice #, case # or doctor"
              aria-label="Search invoices in this batch"
              className="w-full rounded-lg border border-ds-line bg-ds-sunken py-1.5 pl-8 pr-3 text-xs text-ds-ink placeholder:text-ds-muted focus:border-ds-accent focus:bg-ds-surface focus:outline-none"
            />
          </div>
          <div
            className="inline-flex items-center gap-0.5 rounded-lg border border-ds-line bg-ds-sunken p-0.5"
            role="group"
            aria-label="Filter by payment status"
          >
            {(['all', 'unpaid', 'partial', 'open_both', 'paid'] as const).map((id) => {
              const active =
                id === 'all'
                  ? statusFilters.length === 0
                  : id === 'open_both'
                  ? openBothOn
                  : statusFilters.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() =>
                    setStatusFilters((prev) => {
                      if (id === 'all') return [];
                      if (id === 'open_both') {
                        const bothOn = OPEN_BOTH.every((s) => prev.includes(s));
                        return bothOn
                          ? prev.filter((s) => !OPEN_BOTH.includes(s))
                          : Array.from(new Set([...prev, ...OPEN_BOTH]));
                      }
                      /* One state at a time, REPLACED: clicking a second tab
                         used to combine with the first, so "Unpaid" then
                         "Paid" printed both and the operator could not tell
                         which reading they were looking at. Pressing the same
                         tab again clears it. */
                      return prev.length === 1 && prev[0] === id ? [] : [id];
                    })
                  }
                  aria-pressed={active}
                  title={
                    id === 'all'
                      ? 'Show every invoice in the period'
                      : id === 'open_both'
                      ? 'Put the partly paid and the untouched invoices in one batch'
                      : `Add or remove ${STATUS_META[id].label} invoices from this batch`
                  }
                  className={`cursor-pointer whitespace-nowrap rounded-[6px] px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    active
                      ? 'bg-ds-surface text-ds-ink shadow-2xs'
                      : 'text-ds-muted hover:text-ds-ink'
                  }`}
                >
                  {id === 'all'
                    ? 'All'
                    : id === 'open_both'
                    ? 'Unpaid/Partial'
                    : STATUS_META[id].label}
                </button>
              );
            })}
          </div>
          {/* Always available: the empty state stays behind the dropdown too,
              so the card never turns into a wall of text or rows. */}
          <button
            type="button"
            onClick={() => setListOpen((v) => !v)}
            aria-expanded={listOpen}
            className="ds-glass-pill ds-glass-pill-sm ml-auto"
            title={listOpen ? 'Hide the invoice list' : 'Show the invoice list'}
          >
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${listOpen ? 'rotate-180' : ''}`} />
            Invoices ·{' '}
            {visibleInvoices.length === periodInvoices.length
              ? periodInvoices.length
              : `${visibleInvoices.length}/${periodInvoices.length}`}
          </button>
        </div>

        {/* The rows — always behind the dropdown, including the empty state. */}
        {listOpen && (
        <div className="max-h-[min(50vh,520px)] overflow-y-auto">
          {periodInvoices.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <FileSpreadsheet className="mx-auto mb-2 h-5 w-5 text-ds-muted" />
              <p className="text-xs font-bold text-ds-ink">
                {selectedClinic ? 'No invoices in this period' : 'Choose a clinic to begin'}
              </p>
              <p className="mx-auto mt-1 max-w-sm text-[11px] leading-relaxed text-ds-body">
                {selectedClinic
                  ? `${selectedClinic.name} has nothing billed between ${from || 'the first record'} and ${to || 'today'}.`
                  : 'Invoices are printed per clinic and period. Pick the clinic, then set the dates.'}
              </p>
              {!selectedClinic && (
                <ClinicPicker
                  clinics={labs}
                  value={labId || null}
                  onChange={(id) => setLabId(id)}
                  placeholder="Select clinic…"
                  className="mx-auto mt-3 max-w-xs text-left"
                />
              )}
              {selectedClinic && (from || to) && (
                <button
                  type="button"
                  onClick={() => {
                    setFrom('');
                    setTo('');
                  }}
                  className="mt-3 cursor-pointer rounded-lg border border-ds-line bg-ds-surface px-3 py-1.5 text-[11px] font-semibold text-ds-ink transition-colors hover:bg-ds-sunken"
                >
                  Show all dates
                </button>
              )}
            </div>
          ) : visibleInvoices.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <p className="text-xs font-bold text-ds-ink">No invoice matches this filter</p>
              <p className="mx-auto mt-1 max-w-sm text-[11px] leading-relaxed text-ds-body">
                {periodInvoices.length} invoice{periodInvoices.length === 1 ? '' : 's'} are in this period; the
                search or status filter is hiding them.
              </p>
              <button
                type="button"
                onClick={() => {
                  setListSearch('');
                  setStatusFilters([]);
                }}
                className="mt-3 cursor-pointer rounded-lg border border-ds-line bg-ds-surface px-3 py-1.5 text-[11px] font-semibold text-ds-ink transition-colors hover:bg-ds-sunken"
              >
                Clear filter
              </button>
            </div>
          ) : (
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="ds-th sticky top-0 z-10">
                  <th scope="col" className="w-10 py-2.5 pl-4">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = selectedVisible > 0 && !allVisibleSelected;
                      }}
                      onChange={toggleVisible}
                      aria-label={allVisibleSelected ? 'Deselect all invoices shown' : 'Select all invoices shown'}
                      className="h-4 w-4 cursor-pointer rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                  </th>
                  <th scope="col" className="py-2.5 px-3 font-bold">Date</th>
                  <th scope="col" className="py-2.5 px-3 font-bold">Invoice</th>
                  <th scope="col" className="py-2.5 px-3 font-bold">Case</th>
                  <th scope="col" className="py-2.5 px-3 font-bold">Doctor</th>
                  <th scope="col" className="py-2.5 pr-4 text-right font-bold">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line text-xs">
                {visibleInvoices.map((inv) => {
                  const due = invoiceBalanceDue(inv);
                  const isOn = !excluded.includes(inv.id);
                  const linkedCase = findCaseForInvoice(inv, cases);
                  const status = STATUS_META[invoiceSettlementStatus(inv)];
                  return (
                    <tr
                      key={inv.id}
                      onClick={() => toggle(inv.id)}
                      className={`cursor-pointer transition-colors ${
                        isOn ? 'bg-indigo-50' : 'bg-transparent hover:bg-ds-sunken'
                      }`}
                    >
                      <td className="py-2.5 pl-4 align-top">
                        <input
                          type="checkbox"
                          checked={isOn}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggle(inv.id)}
                          aria-label={`Include ${inv.invoice_number} in the batch`}
                          className="h-4 w-4 cursor-pointer rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                      </td>
                      <td className="py-2.5 px-3 align-top font-mono tabular-nums text-ds-muted">
                        {dateOf(inv) || '—'}
                      </td>
                      <td className="py-2.5 px-3 align-top font-mono font-bold text-ds-ink">
                        {inv.invoice_number}
                      </td>
                      <td className="py-2.5 px-3 align-top">
                        <span className="font-semibold text-ds-ink">{inv.case_number || '—'}</span>
                        {linkedCase && (
                          <span className="mt-0.5 block text-[11px] leading-tight text-ds-muted">
                            {[linkedCase.patient_name, linkedCase.case_type_name || linkedCase.case_type]
                              .filter(Boolean)
                              .join(' · ') || null}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 align-top text-ds-body">
                        {formatDoctorName(inv.doctor_name)}
                      </td>
                      <td className="py-2.5 pr-4 text-right align-top">
                        <div className="font-mono font-bold tabular-nums text-ds-ink">{formatPKR(due)}</div>
                        <span
                          className={`mt-0.5 inline-flex items-center rounded-full border px-1.5 py-px text-[10px] font-bold ${status.chip}`}
                        >
                          {status.label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        )}

        {/* Selection read-out + the way into the paper */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ds-line bg-ds-sunken/60 px-4 py-2">
          <p className="text-[11px] font-semibold text-ds-body" aria-live="polite">
            <span className="font-mono font-bold text-ds-ink">{selected.length}</span> of{' '}
            {periodInvoices.length} invoice{periodInvoices.length === 1 ? '' : 's'}
            {statusFilters.length > 0 ? ` (${statusFilterLabel})` : ''} ·{' '}
            <span className="font-mono font-bold text-ds-ink">{formatPKR(selectedTotal)}</span> balance due
          </p>
          <button
            type="button"
            onClick={() => setLayoutOpen((o) => !o)}
            aria-expanded={layoutOpen}
            className="ds-glass-pill ds-glass-pill-sm"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Sections · {statementSections.length}
          </button>

          <button
            type="button"
            onClick={() => setPreviewOpen((o) => !o)}
            aria-expanded={previewOpen}
            aria-controls="batch-print-preview"
            className="ds-glass-pill ds-glass-pill-sm"
          >
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${previewOpen ? 'rotate-180' : ''}`} />
            {previewOpen ? 'Hide statement' : 'Preview statement'}
          </button>
        </div>

        {/* Statement chrome, edited where the paper is about to be made: an
            operator sending five statements must not have to leave for
            Settings to turn the bank block or the contact footer on. Sections
            write through to the same stored list Settings → Print owns; the
            bank lines write to the branding record the renderer reads. */}
        {layoutOpen && (
          <div className="no-print space-y-3 border-t border-ds-line bg-ds-sunken/40 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-ds-muted">
                What appears on the printed statement
              </span>
              <span className="text-[11px] font-semibold text-ds-body" aria-live="polite">
                {statementSections.length} of {PRINT_SECTIONS.statement.length} sections · saved automatically
              </span>
            </div>
            <PrintSectionPicker kind="statement" value={statementSections} onChange={applySections} />

            {/* Paper and margin, edited where the paper is made. They used to
                live only in Settings → Print, and this view read them once on
                mount - so an operator who changed the margin there saw nothing
                move here until a reload. Changing either re-paginates, redraws
                the preview, rewrites the @page rule and sets the Save PDF box. */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-ds-line pt-2.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-ds-muted">Paper</span>
              <div
                className="inline-flex items-center gap-0.5 rounded-lg border border-ds-line bg-ds-surface p-0.5"
                role="group"
                aria-label="Paper size"
              >
                {(['a4', 'letter'] as const).map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={printSettings.paper === id}
                    onClick={() => updatePrintSettings({ paper: id })}
                    className={`cursor-pointer rounded-[6px] px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      printSettings.paper === id
                        ? 'bg-ds-sunken text-ds-ink shadow-2xs'
                        : 'text-ds-muted hover:text-ds-ink'
                    }`}
                  >
                    {id === 'a4' ? 'A4' : 'Letter'}
                  </button>
                ))}
              </div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-ds-muted">Margin</span>
              <div
                className="inline-flex items-center gap-0.5 rounded-lg border border-ds-line bg-ds-surface p-0.5"
                role="group"
                aria-label="Page margin"
              >
                {(['narrow', 'normal', 'wide'] as const).map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={printSettings.margin === id}
                    onClick={() => updatePrintSettings({ margin: id })}
                    className={`cursor-pointer rounded-[6px] px-2.5 py-1 text-[11px] font-semibold capitalize transition-colors ${
                      printSettings.margin === id
                        ? 'bg-ds-sunken text-ds-ink shadow-2xs'
                        : 'text-ds-muted hover:text-ds-ink'
                    }`}
                  >
                    {id}
                  </button>
                ))}
              </div>
              <span className="text-[11px] font-semibold text-ds-body" aria-live="polite">
                {PRINT_MARGIN_MM[printSettings.margin] ?? PRINT_MARGIN_MM.normal} mm · saved automatically
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ds-line pt-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setBankOpen((o) => !o)}
                  aria-expanded={bankOpen}
                  className="ds-glass-pill ds-glass-pill-sm"
                >
                  <ChevronDown className={`h-3.5 w-3.5 transition-transform ${bankOpen ? 'rotate-180' : ''}`} />
                  <Landmark className="h-3.5 w-3.5" />
                  Bank details on the paper
                </button>
                {bankSaved && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-px text-[10px] font-bold text-emerald-700">
                    Saved
                  </span>
                )}
              </div>
              <p className="max-w-[26rem] text-[10px] leading-snug text-ds-muted">
                Letterhead and footer come from the branding record (Settings → Branding); type size and logo are in Settings → Print &amp; Documents.
              </p>
            </div>

            {bankOpen && (
              <form onSubmit={handleBankSave} className="grid gap-2.5 rounded-xl border border-ds-line p-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-ds-muted">
                    Bank name
                  </span>
                  <input
                    type="text"
                    value={bankDraft.bankName}
                    onChange={(e) => setBankDraft((p) => ({ ...p, bankName: e.target.value }))}
                    placeholder="e.g. Meezan Bank"
                    className="w-full rounded-lg border border-ds-line bg-ds-sunken px-2.5 py-1.5 text-xs text-ds-ink placeholder:text-ds-muted focus:border-ds-accent focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-ds-muted">
                    Account title
                  </span>
                  <input
                    type="text"
                    value={bankDraft.bankAccountTitle}
                    onChange={(e) => setBankDraft((p) => ({ ...p, bankAccountTitle: e.target.value }))}
                    placeholder="Account holder"
                    className="w-full rounded-lg border border-ds-line bg-ds-sunken px-2.5 py-1.5 text-xs text-ds-ink placeholder:text-ds-muted focus:border-ds-accent focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-ds-muted">
                    Account number
                  </span>
                  <input
                    type="text"
                    value={bankDraft.bankAccountNumber}
                    onChange={(e) => setBankDraft((p) => ({ ...p, bankAccountNumber: e.target.value }))}
                    placeholder="A/C number"
                    className="w-full rounded-lg border border-ds-line bg-ds-sunken px-2.5 py-1.5 text-xs text-ds-ink placeholder:text-ds-muted focus:border-ds-accent focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-ds-muted">
                    IBAN
                  </span>
                  <input
                    type="text"
                    value={bankDraft.bankIban}
                    onChange={(e) => setBankDraft((p) => ({ ...p, bankIban: e.target.value }))}
                    placeholder="IBAN"
                    className="w-full rounded-lg border border-ds-line bg-ds-sunken px-2.5 py-1.5 text-xs text-ds-ink placeholder:text-ds-muted focus:border-ds-accent focus:outline-none"
                  />
                </label>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ds-line pt-2.5 sm:col-span-2">
                  <span className="text-[10px] leading-snug text-ds-muted">
                    The block only prints when a bank name is set — clearing it removes the block from the paper.
                  </span>
                  <button
                    type="submit"
                    className="flex items-center gap-1.5 px-3 py-1.5 ds-glass-pill font-bold text-xs"
                  >
                    <Check className="h-3.5 w-3.5 text-indigo-600" />
                    Save bank details
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>

      {/* ── What prints on paper ──────────────────────────────────────────── */}
      <section
        id="batch-print-preview"
        ref={previewRef}
        className={previewOpen ? 'print-flow' : 'print-flow hidden print:block'}
      >
        {/* overflow-visible on paper: a rounded, clipped wrapper can cut the
            sheet at a page break once the stack runs past one page. */}
        <div className="ds-glass-card rounded-2xl overflow-hidden print:overflow-visible">
          <div className="no-print flex items-center justify-between gap-3 border-b border-ds-line px-4 py-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-ds-muted">
              Statement preview
            </span>
            <div className="flex items-center gap-2.5">
              <span className="font-mono text-[11px] font-semibold tabular-nums text-ds-muted">
                {pageCount} sheet{pageCount === 1 ? '' : 's'} · {paperLabel}
              </span>
              <div
                role="group"
                aria-label="Preview zoom"
                className="inline-flex items-center gap-0.5 rounded-lg border border-ds-line bg-ds-sunken p-0.5"
              >
                {ZOOM_STOPS.map((stop) => {
                  const active = zoomMode === stop.id;
                  return (
                    <button
                      key={stop.label}
                      type="button"
                      onClick={() => setZoomMode(stop.id)}
                      aria-pressed={active}
                      title={
                        stop.id === 'fit'
                          ? `Fit the whole page in the preview (${Math.round(fitScale * 100)}%)`
                          : `Show the page at ${stop.label}`
                      }
                      className={`cursor-pointer rounded-[6px] px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                        active ? 'bg-ds-surface text-ds-ink shadow-2xs' : 'text-ds-muted hover:text-ds-ink'
                      }`}
                    >
                      {stop.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="print-invoices-mat" ref={matRef}>
            <div
              className={`print-invoices-stack${
                printSettings.paper === 'letter' ? ' print-invoices-stack--letter' : ''
              }`}
              style={
                {
                  ['--sheet-zoom' as string]: zoomScale,
                  ['--page-margin' as string]: `${pageMarginPx(printSettings.margin)}px`,
                } as React.CSSProperties
              }
            >
              {selected.length === 0 ? (
                <div className="print-preview-page">
                  <div className="py-20 text-center">
                    <FileSpreadsheet className="mx-auto mb-2 h-6 w-6 text-slate-300" />
                    <p className="text-xs font-semibold text-slate-500">
                      {statusFilters.length === 0
                        ? 'Nothing selected — tick at least one invoice to see the statement.'
                        : `No ${statusFilterLabel} invoice is in this batch — the ${statusFilterLabel} filter picks the statement. Pick All to print the others.`}
                    </p>
                  </div>
                </div>
              ) : (
                pages.map((page) => (
                  <div
                    key={page.pageNumber}
                    className={`print-preview-page print-doc-page${
                      printSettings.paper === 'letter' ? ' paper-letter' : ''
                    }`}
                  >
                    <PrintDocument
                      kind="statement"
                      sections={statementSections}
                      branding={brandingSettings}
                      printSettings={printSettings}
                      invoices={page.rows}
                      cases={cases}
                      labName={selectedClinic?.name}
                      period={{ from, to }}
                      page={{ page: page.pageNumber, pageCount }}
                      balanceInvoices={selected}
                      showBalance={page.pageNumber === pageCount}
                      advanceBalance={statementAccountPosition?.unallocatedAdvance ?? 0}
                      accountPosition={statementAccountPosition}
                    />
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};

export default PrintInvoicesView;
