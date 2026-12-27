import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useAppAuth, useAppActions, useAppToast, useAppBilling, useAppCases, useAppLabs, useAppSettings } from '../../context/AppContext';
import { can, canPost } from '../../services/permissions';
import { Invoice, SavedVoucher, DentalLab } from '../../types';
import { DatePickerRange, todayISO } from '../common/DatePickerRange';
import { getTodayStr } from '../../utils/dateUtils';
import { formatDoctorName } from '../../utils/doctorName';
import { EmptyState, DataTable, GlassSelect } from '../common/ui';
import { ReportShell } from '../reports/ReportShell';
import { ClinicFilter } from '../common/ui/ClinicFilter';
import { formatPKR } from '../../services/financeDomain';
import { saveFile } from '../../lib/saveFile';
import { buildMonthlyStatementPdf, downloadPdf } from '../../lib/pdf';
import {
  ALL_TIME_MONTH,
  buildMonthlyStatements,
  filterMonthlyStatements,
  windowMonthlyStatements,
  rangeStatement,
  formatMonthLabel,
  monthlyStatementWorkbook,
  statementColumns,
  type MonthlyClinicRow,
  type StatementColumnKey,
} from '../../services/monthlyStatement';
import {
  BarChart3,
  BookmarkCheck,
  BookOpen,
  FileDown,
  Sheet,
  Printer,
  Trash2,
  Search,
  Building2,
  FileText,
  FileCheck,
  CalendarDays,
  CalendarCheck
} from 'lucide-react';
import { MonthEndCloseModal } from './MonthEndCloseModal';
import { DailyReportView } from './DailyReportView';
import { loadPersons, loadAssignments } from '../../services/persons';
import {
  clinicIdsForPerson,
  isOwnerPersonId,
  OWNER_PERSON_ID,
  OWNER_PERSON_NAME,
} from '../../services/ownership';
import { commissionPreview } from '../../services/commission';

interface BillingReportsViewProps {
  onPrintInvoice: (invoice: Invoice) => void;
  onViewCaseSlip: (caseItem: any) => void;
  /** Trace a saved voucher to its double-entry journal lines. */
  onOpenJournalModal?: (refId: string) => void;
}

/** Last calendar day of a `YYYY-MM` month key, as `YYYY-MM-DD`. */
const monthEndOf = (month: string) => {
  const [year, monthNumber] = month.split('-').map(Number);
  const days = new Date(year, monthNumber, 0).getDate();
  return `${month}-${String(days).padStart(2, '0')}`;
};

/** True when the window is exactly whole months, so the month statement (rather
    than a day-exact period) is what the operator asked for. A window that starts
    mid-month — "7 Nov → today" — is a period, not a month selection. */
const isMonthAligned = (from: string, to: string) => {
  if (!from || !to) return false;
  return from.slice(8, 10) === '01' && to === monthEndOf(to.slice(0, 7));
};

/** Calendar days a window covers, inclusive. 0 when the window is not usable. */
const daysBetween = (from: string, to: string) => {
  if (!from) return 0;
  const start = Date.parse(`${from}T00:00:00`);
  const end = Date.parse(`${to || from}T00:00:00`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.round((end - start) / 86_400_000) + 1;
};

/** The period a set of statement months covers, for the document cover. A
    single month reads as itself rather than "March 2026 — March 2026". */
const statementPeriodLabel = (blocks: { month: string }[]) => {
  if (blocks.length === 0) return 'No activity';
  const oldest = blocks[blocks.length - 1].month;
  const newest = blocks[0].month;
  return oldest === newest
    ? formatMonthLabel(newest)
    : `${formatMonthLabel(oldest)} — ${formatMonthLabel(newest)}`;
};

export const BillingReportsView: React.FC<BillingReportsViewProps> = ({
  onPrintInvoice,
  onViewCaseSlip,
  onOpenJournalModal,
}) => {
  const { user } = useAppAuth();
  const { invoices, savedVouchers, advancePayments, accountAdjustments } = useAppBilling();
const { cases } = useAppCases();
const { labs } = useAppLabs();
const { brandingSettings } = useAppSettings();
  const { deleteSavedVoucher } = useAppActions();
  const { showToast } = useAppToast();

  /* Three surfaces now: the statement, the voucher archive and the daily
     production sheet. Partners and Commission moved to their own module on the
     payments side (Partners & Commission) — they were never readings of the
     statement, and four extra buttons had squeezed this strip. */
  const [activeSubTab, setActiveSubTab] = useState<'monthly' | 'vouchers' | 'daily'>('monthly');
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [voucherSearch, setVoucherSearch] = useState<string>('');
  // Monthly statement: the date window chooses which whole months are on
  // screen. The previous month's closing balance carries forward as this
  // month's opening balance (computed by the service over the full history),
  // so a single month is honest — the running total is not lost, it is just
  // not repeated on screen.
  // Saved-voucher list defaults to TODAY like the other billing tabs; rewind the
  // picker (or clear it for All Time) to audit earlier vouchers.
  const [vFromDate, setVFromDate] = useState<string>(() => todayISO());
  const [vToDate, setVToDate] = useState<string>(() => todayISO());

  /* Month-by-month statement of account. Every figure is dated to the month
     the money moved (see services/monthlyStatement), so "Collected" is what
     actually landed this month — not a lifetime per-invoice total filed under
     the invoice's creation month — and each month carries its opening balance
     forward into a closing balance, with advance credit and the closing
     balance itself (Dr/Cr side of the ledger) shown for every clinic. */
  const monthlyBlocks = useMemo(
    () => buildMonthlyStatements({ invoices, advancePayments, accountAdjustments, labs }),
    [invoices, advancePayments, accountAdjustments, labs]
  );

  /* Which clinics the operator has taken OUT of the statement.
     Excluded rather than included, so a clinic created tomorrow is in scope
     by default instead of being missing from every report until somebody
     remembers to tick it. Empty means "every clinic". */
  const [excludedLabIds, setExcludedLabIds] = useState<string[]>([]);
  const [personFilter, setPersonFilter] = useState<string>('all');
  const [persons] = useState(() => loadPersons());
  const [assignments] = useState(() => loadAssignments());

  /* Every ownership answer in one list — everybody, the practice, then the
     partners — in the app's own dropdown rather than a native select: it
     searches when a lab has many partners, and it is the same control the
     daily sheet and the partner register use. */
  const personOptions = useMemo(
    () => [
      { value: 'all', label: 'All persons' },
      { value: OWNER_PERSON_ID, label: OWNER_PERSON_NAME },
      ...persons.map((person) => ({ value: person.id, label: person.name })),
    ],
    [persons]
  );

  /* The clinics the selected person is linked to, or null for "All persons".
     A person's statement is a statement of THAT person's clinics: the link is
     `lab.person_id` (written by Partners & Commission through
     services/persons), so it is read from the same place the partner module
     writes it. A clinic with no link belongs to nobody and is therefore out of
     every person's statement. */
  const personLabIds = useMemo<Set<string> | null>(
    () =>
      personFilter === 'all'
        ? null
        /* A clinic with no partner belongs to the owner, so "Owner (default)"
           is the unlinked set — not an empty one. */
        : clinicIdsForPerson(labs || [], assignments, personFilter),
    [personFilter, labs, assignments]
  );

  const effectiveExcludedLabIds = useMemo(() => {
    if (!personLabIds) return excludedLabIds;
    // Keep only clinics assigned to the selected person; exclude everything else.
    const excluded = labs
      .map((l) => l.id)
      .filter((id) => !personLabIds.has(id));
    // Union with user-excluded
    return Array.from(new Set([...excluded, ...excludedLabIds]));
  }, [personLabIds, excludedLabIds, labs]);

  const visibleBlocks = useMemo(
    () => filterMonthlyStatements(monthlyBlocks, effectiveExcludedLabIds),
    [monthlyBlocks, effectiveExcludedLabIds]
  );

  // Which months of the statement are on screen. The window is expressed as
  // dates because that is the control every other module uses; the statement
  // itself prints whole months, so a window shows every month it touches.
  // It opens on the newest month with activity, and once the operator has
  // chosen a window (including clearing it back to All Time) it is never
  // snapped back — the window behaves like a filter, not like a carousel.
  const [reportFrom, setReportFrom] = useState<string>('');
  const [reportTo, setReportTo] = useState<string>('');
  const rangeInitialized = useRef(false);
  useEffect(() => {
    if (rangeInitialized.current || visibleBlocks.length === 0) return;
    rangeInitialized.current = true;
    const latest = visibleBlocks[0].month;
    setReportFrom(`${latest}-01`);
    setReportTo(monthEndOf(latest));
  }, [visibleBlocks]);

  /* Every clinic that appears in the statement, whether or not it is still in
     the clinic list — a deleted clinic can still have months of history, and
     an operator has to be able to take it out of the report. The saved clinic
     record wins where there is one, because it carries the doctor and city
     the search looks at. */
  const statementClinics = useMemo<DentalLab[]>(() => {
    const byId = new Map<string, DentalLab>();
    monthlyBlocks.forEach((block) =>
      block.rows.forEach((r) => {
        if (!byId.has(r.lab_id)) {
          byId.set(r.lab_id, {
            id: r.lab_id,
            name: r.lab_name,
            contact_person: '',
            phone: '',
            email: '',
            address: '',
            rating: 0,
            reviews_count: 0,
            created_at: '',
            opening_balance: 0,
            opening_balance_type: 'credit',
          });
        }
      })
    );
    (labs || []).forEach((l) => byId.set(l.id, l));
    return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [labs, monthlyBlocks]);

  /* The roster the statement is ALLOWED to print: the clinics the person
     filter keeps, before the operator's own ticks. The window builder lists
     every clinic it is handed (a month is a position, not a list of
     transactions), so this is the list that decides who may appear at all —
     hand it the full roster while a partner is selected and that partner's
     statement quietly lists every other clinic too, on screen, in the PDF and
     in the workbook, because all three print the same displayed blocks. */
  const scopeClinics = useMemo(
    () => statementClinics.filter((c) => !personLabIds || personLabIds.has(c.id)),
    [statementClinics, personLabIds]
  );

  const inScopeClinics = useMemo(
    () => scopeClinics.filter((c) => !excludedLabIds.includes(c.id)),
    [scopeClinics, excludedLabIds]
  );

  /* The months on screen, with EVERY clinic in scope listed in each of them:
     a month is a position, so a clinic that raised or paid nothing in the
     window still shows the balance it carries into it. The window decides the
     months only — it never rewrites a running balance. */
  /* A window that is not whole months is a PERIOD: the statement then walks the
     exact days the operator picked, so "7 Nov → today" counts the cases raised
     and the money received between those two dates — not the whole of November.
     A month-aligned window keeps the month statement, where each month opens
     where the last one closed. */
  const partialWindow = Boolean(reportFrom || reportTo) && !isMonthAligned(reportFrom, reportTo);

  const displayedBlocks = useMemo(
    () =>
      partialWindow
        ? rangeStatement(
            { invoices, advancePayments, accountAdjustments, labs },
            /* Effective, not raw: the person filter's exclusions live there.
               Passing the raw ticks made the day-exact statement list every
               partner's clinic while the scope chip said "1 of N". */
            { from: reportFrom, to: reportTo, clinics: scopeClinics, exclude: effectiveExcludedLabIds },
          )
        : windowMonthlyStatements(visibleBlocks, {
            from: reportFrom,
            to: reportTo,
            clinics: inScopeClinics,
          }),
    [
      partialWindow,
      invoices,
      advancePayments,
      accountAdjustments,
      labs,
      scopeClinics,
      effectiveExcludedLabIds,
      visibleBlocks,
      reportFrom,
      reportTo,
      inScopeClinics,
    ]
  );

  const allTime = !reportFrom && !reportTo;

  /** Days in a day-exact window, for the scope strip. */
  const windowDays = useMemo(
    () => (partialWindow ? daysBetween(reportFrom, reportTo) : 0),
    [partialWindow, reportFrom, reportTo]
  );

  /** The whole statement in one line, for the scope on screen. The Closing
      Balance figure is NOT summed across months — a closing balance repeats
      every month, so it is the NEWEST month's closing, i.e. exactly what the
      general ledger carries for the clinics in scope right now. */
  const statementTotals = useMemo(() => {
    const sum = (pick: (b: (typeof displayedBlocks)[number]) => number) =>
      displayedBlocks.reduce((acc, b) => acc + pick(b), 0);
    return {
      // All Time is ONE consolidated table covering every month of history,
      // so report the months it spans rather than the number of tables.
      months: allTime ? visibleBlocks.length : displayedBlocks.length,
      clinics: displayedBlocks.length ? displayedBlocks[0].totals.clinics : 0,
      billed: sum((b) => b.totals.billed),
      collected: sum((b) => b.totals.collected),
      closingBalance: displayedBlocks[0]?.totals.closing_balance ?? 0,
    };
  }, [displayedBlocks, allTime, visibleBlocks.length]);

  const selectedLabIds = useMemo(
    () => scopeClinics.map((c) => c.id).filter((id) => !excludedLabIds.includes(id)),
    [scopeClinics, excludedLabIds]
  );

  /**
   * Ticks only rewrite clinics that are in the current scope. Exclusions made
   * outside a person's list are left untouched, so switching persons back to
   * "All persons" restores the selection the operator had before.
   */
  const setSelectedLabIds = (ids: string[]) => {
    const chosen = new Set(ids);
    const inScope = new Set(scopeClinics.map((c) => c.id));
    const outside = excludedLabIds.filter((id) => !inScope.has(id));
    setExcludedLabIds([
      ...outside,
      ...scopeClinics.map((c) => c.id).filter((id) => !chosen.has(id)),
    ]);
  };

  /* One phrasing for the scope, used by the screen chip and both documents, so
     a file can never claim a wider scope than the table it carries. */
  const scopeSummary = useMemo(
    () =>
      selectedLabIds.length === scopeClinics.length
        ? `All ${scopeClinics.length} clinics`
        : `${selectedLabIds.length} of ${scopeClinics.length} clinics`,
    [selectedLabIds.length, scopeClinics.length]
  );

  /**
   * The statement's columns come from the one declaration the PDF and the
   * workbook also read, so a heading can never be spelled one way on the
   * screen and another way in the file. The renderers are per-column
   * because that is where the presentation lives — a zero is worth less
   * than a figure, and the money columns are coloured by what they mean.
   */
  const columnRenderers: Record<
    StatementColumnKey,
    { className: string; render: (r: MonthlyClinicRow) => React.ReactNode }
  > = {
    clinic: {
      className: 'py-2.5 px-3 font-bold text-slate-800 min-w-[190px]',
      render: (r) => (
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <Building2 className="w-3.5 h-3.5 text-ink-muted shrink-0" />
          <span>{r.lab_name}</span>
        </span>
      ),
    },
    cases: {
      className: 'py-2.5 px-3 font-semibold text-slate-600',
      render: (r) => r.cases_billed,
    },
    billed: {
      className: 'py-2.5 px-3 font-bold text-slate-900 whitespace-nowrap',
      render: (r) => formatPKR(r.billed),
    },
    collected: {
      className: 'py-2.5 px-3 font-bold text-ink-success whitespace-nowrap',
      render: (r) => formatPKR(r.collected),
    },
    advanceUsed: {
      className: 'py-2.5 px-3 font-semibold whitespace-nowrap',
      render: (r) => (
        <span className={r.advance_applied > 0 ? 'text-sky-700' : 'text-ink-muted'}>
          {formatPKR(r.advance_applied)}
        </span>
      ),
    },
    credits: {
      className: 'py-2.5 px-3 font-semibold whitespace-nowrap',
      render: (r) => (
        <span className={r.credit_notes > 0 ? 'text-ink-danger' : 'text-ink-muted'}>
          {formatPKR(r.credit_notes)}
        </span>
      ),
    },
    debits: {
      className: 'py-2.5 px-3 font-semibold whitespace-nowrap',
      render: (r) => (
        <span className={r.debit_adjustments > 0 ? 'text-amber-700' : 'text-ink-muted'}>
          {formatPKR(r.debit_adjustments)}
        </span>
      ),
    },
    opening: {
      className: 'py-2.5 px-3 text-slate-500 whitespace-nowrap',
      render: (r) => formatPKR(r.opening_balance),
    },
    closing: {
      className: 'py-2.5 px-3 font-bold whitespace-nowrap',
      render: (r) => (
        <span
          className={
            r.closing_balance < 0
              ? 'text-ink-success'
              : r.closing_balance > 0
                ? 'text-slate-900'
                : 'text-ink-muted'
          }
          title={
            r.closing_balance < 0
              ? 'Clinic is in credit — Cr side of the ledger'
              : r.closing_balance > 0
                ? 'Clinic owes us — Dr side of the ledger'
                : 'Fully settled'
          }
        >
          {formatPKR(r.closing_balance)}
          {r.closing_balance > 0 ? ' Dr' : r.closing_balance < 0 ? ' Cr' : ''}
        </span>
      ),
    },
  };

  const visibleColumns = statementColumns(true);

  /** Dr / Cr ledger side for a closing balance figure, as the ledger tab
      prints it: a debit is money the clinic still owes us, a credit is
      money we are holding for them. */
  const drCr = (v: number) => (v > 0 ? ' Dr' : v < 0 ? ' Cr' : '');

  /** The figure a column holds for a clinic row, formatted once for print. */
  const figureFor = (c: (typeof visibleColumns)[number], r: MonthlyClinicRow): string =>
    c.key === 'cases'
      ? String(c.value(r))
      : c.key === 'closing'
        ? `${formatPKR(c.value(r))}${drCr(c.value(r))}`
        : formatPKR(c.value(r));

  /**
   * The statement as the PDF and the workbook want it: the same columns, the
   * same headings, and the figures formatted ONCE — so the document and the
   * screen can never print different numbers.
   */
  const buildPrintableMonths = () =>
    displayedBlocks.map((b) => {
      const totals = b.totals as unknown as MonthlyClinicRow;
      return {
        month: b.month,
        label: formatMonthLabel(b.month),
        rows: b.rows.map((r) => [
          r.lab_name,
          ...visibleColumns.slice(1).map((c) => figureFor(c, r)),
        ]),
        totals: [
          partialWindow ? 'PERIOD TOTAL' : 'MONTH TOTAL',
          ...visibleColumns.slice(1).map((c) => figureFor(c, totals)),
        ],
        headline: [
          { label: 'Billed', value: formatPKR(b.totals.billed) },
          { label: 'Received', value: formatPKR(b.totals.collected) },
          { label: 'Remaining', value: `${formatPKR(b.totals.closing_balance)}${drCr(b.totals.closing_balance)}` },
        ],
      };
    });

  /**
   * The statement as a document: the same columns, the same headings, and
   * the figures formatted ONCE — so the document and the screen can never
   * print different numbers.
   */
  const buildMonthlyDocument = () => {
    const labName = brandingSettings?.lab_name || brandingSettings?.appName || 'Dental Lab';
    const scopeLabel = scopeSummary;
    const periodLabel = statementPeriodLabel(displayedBlocks);
    const result = buildMonthlyStatementPdf(
      buildPrintableMonths(),
      {
        labName,
        periodLabel,
        generatedOn: getTodayStr(),
        scopeLabel,
        /* No summary strip: the five figures that used to sit above the first
           table are the same ones the month band and its totals already carry,
           so the document opens straight on the statement. */
      },
      visibleColumns.map((c) => ({
        key: c.key,
        label: c.label,
        w: c.width,
        align: c.align,
        strong: c.strong,
      })),
    );
    const stamp = displayedBlocks.length
      ? displayedBlocks[0].month === ALL_TIME_MONTH
        ? 'All_Time'
        : partialWindow
          ? `${reportFrom || 'start'}_to_${reportTo || 'today'}`
          : displayedBlocks[0].month
      : 'none';
    const fileName = `Monthly_Statement_${stamp}.pdf`;
    return { fileName, pdf: result.pdf };
  };

  const handleExportMonthlyPDF = async () => {
    try {
      const { fileName, pdf } = buildMonthlyDocument();
      const outcome = await downloadPdf(fileName, pdf, 'PDF document');
      if (outcome.status === 'error') {
        showToast(`Could not save the PDF: ${outcome.message}`, 'error');
      } else if (outcome.status === 'saved' && outcome.location === 'downloads') {
        showToast(`Saved ${outcome.path} to your browser's downloads folder.`, 'info');
      }
    } catch (e) {
      showToast(
        `Could not export the statement: ${e instanceof Error ? e.message : String(e)}`,
        'error'
      );
    }
  };

  /**
   * The statement as an Excel workbook: a summary sheet and one sheet per
   * month, with the same columns the screen shows and the figures as real
   * numbers, so a cell can be summed, sorted and charted.
   */
  const handleExportMonthlyExcel = async () => {
    try {
      const labName = brandingSettings?.lab_name || brandingSettings?.appName || 'Dental Lab';
      const scopeLabel = scopeSummary;
      const periodLabel = statementPeriodLabel(displayedBlocks);
      const bytes = monthlyStatementWorkbook(
        displayedBlocks,
        { labName, periodLabel, scopeLabel, generatedOn: getTodayStr() },
        true,
      );
      const outcome = await saveFile(`Monthly_Statement_${getTodayStr()}.xlsx`, bytes, {
        extension: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        dialogTitle: 'Save the statement as an Excel workbook',
      });
      if (outcome.status === 'error') {
        showToast(`Could not save the workbook: ${outcome.message}`, 'error');
      } else if (outcome.status === 'saved' && outcome.location === 'downloads') {
        showToast(`Saved ${outcome.path} to your browser's downloads folder.`, 'info');
      }
    } catch (e) {
      showToast(
        `Could not export the statement: ${e instanceof Error ? e.message : String(e)}`,
        'error'
      );
    }
  };

  // Filter saved vouchers
  const filteredVouchers = useMemo(() => {
    const inRange = (v: (typeof savedVouchers)[number]) => {
      const day = (v.created_at || '').slice(0, 10);
      if (vFromDate && (!day || day < vFromDate)) return false;
      if (vToDate && (!day || day > vToDate)) return false;
      return true;
    };
    if (!voucherSearch.trim()) return savedVouchers.filter(inRange);
    const q = voucherSearch.toLowerCase();
    return savedVouchers.filter((v) => {
      if (!inRange(v)) return false;
      return (
        v.voucher_number.toLowerCase().includes(q) ||
        v.case_number.toLowerCase().includes(q) ||
        v.lab_name.toLowerCase().includes(q) ||
        // Matched on the DISPLAY name, so an operator who types "Dr Ahmad"
        // still finds the row now that the column stores the bare name.
        formatDoctorName(v.doctor_name).toLowerCase().includes(q) ||
        (v.saved_by || '').toLowerCase().includes(q)
      );
    });
  }, [savedVouchers, voucherSearch, vFromDate, vToDate]);

  if (!can(user, 'reports:view')) {
    return (
      <div className="p-6 text-center text-slate-500 text-sm">
        <p className="font-semibold text-slate-700 mb-1">Insufficient permission</p>
        <p className="text-xs">This report is available to Super Admin and Audit Checker roles only.</p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      
      {/* Sub-navigation bar. The strip takes the full width and each tab gets an
          equal share of it, so the three surfaces read as one header instead of
          a cluster of buttons pushed into the left corner. The controls sit on
          their own full-width line beneath. */}
      <div className="rep-bar flex flex-col gap-2 bg-white p-2 rounded-xl border border-slate-200 shadow-2xs">
        <div className="grid w-full grid-cols-3 items-center gap-1.5 bg-slate-100 p-1 rounded-xl">
          <button
            onClick={() => setActiveSubTab('monthly')}
            className={`flex w-full items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
              activeSubTab === 'monthly'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5 text-indigo-600" />
            <span>Monthly Statement</span>
            <span className="px-1.5 py-0.2 rounded text-[11px] bg-slate-200 text-slate-700">
              {monthlyBlocks.length} Months
            </span>
          </button>

          <button
            onClick={() => setActiveSubTab('vouchers')}
            className={`flex w-full items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
              activeSubTab === 'vouchers'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <BookmarkCheck className="w-3.5 h-3.5 text-ink-success" />
            <span>Archived Slips & Vouchers</span>
            <span className="px-1.5 py-0.2 rounded text-[11px] bg-slate-200 text-slate-700">
              {savedVouchers.length}
            </span>
          </button>

          <button
            onClick={() => setActiveSubTab('daily')}
            className={`flex w-full items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
              activeSubTab === 'daily'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <CalendarDays className="w-3.5 h-3.5 text-indigo-600" />
            <span>Daily Lab Report</span>
          </button>

        </div>

        {activeSubTab === 'monthly' && (
          <div className="flex w-full flex-wrap items-center gap-2 border-t border-slate-100 px-1 pt-2">
            {/* The window sits next to the export buttons because it decides
                what they produce: a range of days selects the whole months the
                statement shows, and the documents follow the same window. */}
            <DatePickerRange
              from={reportFrom}
              to={reportTo}
              onChange={(from, to) => {
                setReportFrom(from);
                setReportTo(to);
              }}
            />
            {/* How many columns the statement shows.
                Twelve is more than a laptop screen shows at once, so the
                default is the seven a reader needs; FULL is for auditing a
                month. The choice is remembered, and the exported document
                follows it — the file an operator sends is the file they were
                reading. */}
            {/* The picker offers only the clinics in scope: with a person
                selected, the other partners' clinics are not in this statement
                and cannot be ticked back into it. */}
            <ClinicFilter
              clinics={scopeClinics}
              selected={selectedLabIds}
              onChange={setSelectedLabIds}
              tone="indigo"
              className="sm:w-64"
            />
            <GlassSelect
              value={personFilter}
              onChange={setPersonFilter}
              ariaLabel="Filter by person"
              options={personOptions}
              className="px-3 py-1.5 text-xs font-semibold text-slate-700 sm:w-52"
            />
            {/* Month-end closing belongs on the statement itself: this is where
                the operator reads the month, so this is where the close is. */}
            {canPost(user, 'payment:record') && (
              <button
                onClick={() => setCloseModalOpen(true)}
                title="Close the month per clinic — stores the statement of record for each clinic-month"
                aria-label="Open the month-end closing dialog"
                className="ds-glass-pill text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap"
              >
                <CalendarCheck className="w-3.5 h-3.5 text-indigo-600" />
                <span>Month-end closing</span>
              </button>
            )}
            <button
              onClick={handleExportMonthlyExcel}
              title="Export the statement as an Excel workbook (one sheet per month, real numbers)"
              aria-label="Export the monthly statement as an Excel workbook"
              className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-lg shadow-2xs flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap"
            >
              <Sheet className="w-3.5 h-3.5 text-emerald-600" />
              <span>Export to Excel</span>
            </button>
            <button
              onClick={handleExportMonthlyPDF}
              title="Download the statement as a PDF (selectable text, one month per page)"
              aria-label="Download the monthly statement as a PDF"
              className="px-3 py-1.5 ds-glass-pill text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span>Export PDF</span>
            </button>
          </div>
        )}

        {activeSubTab === 'vouchers' && (
          <div className="flex w-full flex-wrap items-center gap-2 border-t border-slate-100 px-1 pt-2">
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-ink-muted" />
              <input
                type="text"
                value={voucherSearch}
                onChange={(e) => setVoucherSearch(e.target.value)}
                placeholder="Search voucher #, case #, clinic..."
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:border-indigo-500 focus:bg-white transition-all"
              />
            </div>
            <DatePickerRange
              from={vFromDate}
              to={vToDate}
              onChange={(f, t) => {
                setVFromDate(f);
                setVToDate(t);
              }}
            />
          </div>
        )}
      </div>

      {/* Sub-Tab 3: Daily Lab Report — the end-of-day production sheet. */}
      {activeSubTab === 'daily' && <DailyReportView />}

      {/* Sub-Tab 1: Monthly Breakdown */}
      {activeSubTab === 'monthly' && (
        <ReportShell
          title="Monthly statement of account"
          description={
            partialWindow
              ? `Every figure dated to the day the money moved, for the exact dates in the window (${formatMonthLabel(displayedBlocks[0]?.month || '')}). The balance brought forward is every posting before the first date.`
              : "Every figure dated to the month the money moved. Each month's closing balance carries into the next month's opening balance."
          }
          scope={[
            { label: 'Period', value: statementPeriodLabel(displayedBlocks) },
            { label: 'Clinics', value: scopeSummary },
            {
              label: partialWindow ? 'Days covered' : 'Months covered',
              value: String(partialWindow ? windowDays : statementTotals.months),
            },
            {
              label: 'Person',
              value:
                personFilter === 'all'
                  ? 'All persons'
                  : isOwnerPersonId(personFilter)
                    ? OWNER_PERSON_NAME
                    : persons.find((p) => p.id === personFilter)?.name ?? 'Selected person',
            },
            { label: 'Billed', value: formatPKR(statementTotals.billed) },
          ]}
        >
        <div className="space-y-4">
            {personFilter !== 'all' && displayedBlocks.length > 0 && (() => {
              const owner = isOwnerPersonId(personFilter);
              const p = owner ? null : persons.find((x) => x.id === personFilter);
              const rows = displayedBlocks.reduce<MonthlyClinicRow[]>(
                (acc, b) => acc.concat(b.rows),
                [],
              );
              const billed = rows.reduce((s, r) => s + (r.billed || 0), 0);
              const collected = rows.reduce((s, r) => s + (r.collected || 0), 0);
              /* The owner earns nothing: it is the practice, not a payee. Its
                 clinics may still carry a per-clinic override from an earlier
                 partner, and reading that as the owner's commission would pay
                 a share to nobody.

                 Commission follows CASH COLLECTED, the basis the payout
                 statement pays on. Multiplying the billed value printed a
                 banner several times the amount a partner would receive
                 (BILL-11) - the same profit-sharing rule, two numbers. */
              const commission =
                owner
                  ? 0
                  : p?.rateScope === 'person'
                    ? commissionPreview([{ collected, rate: p?.commissionRate || 0 }])
                    : commissionPreview(
                        rows.map((r) => ({
                          collected: r.collected || 0,
                          rate: assignments[r.lab_id]?.rateOverride ?? 0,
                        })),
                      );
              return (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 px-5 py-3 flex items-center justify-between">
                  <div className="text-sm font-bold text-indigo-700">
                    {owner
                      ? `${OWNER_PERSON_NAME} — the practice's own clinics (no commission)`
                      : `${p?.name} — commission (${p?.commissionRate}%${p?.rateScope === 'clinic' ? ' per clinic' : ''})`}
                  </div>
                  <div className="text-sm font-bold text-indigo-700">
                    Billed {formatPKR(billed)} · Received {formatPKR(collected)} · Commission {formatPKR(commission)}
                  </div>
                </div>
              );
            })()}
          {displayedBlocks.length === 0 ? (
            <EmptyState
              icon={BarChart3}
              title={
                monthlyBlocks.length === 0
                  ? 'No Billing Records Yet'
                  : 'No Clinics In This Selection'
              }
              description={
                monthlyBlocks.length === 0
                  ? 'Once invoices, payments or advances are recorded for this period, the monthly statement by clinic appears here.'
                  : personFilter !== 'all' && scopeClinics.length === 0
                    ? isOwnerPersonId(personFilter)
                      ? 'Every clinic in this statement is linked to a partner, so the owner has none here. Pick a partner, or switch back to All persons.'
                      : `${persons.find((p) => p.id === personFilter)?.name ?? 'This person'} has no clinics linked yet. Link clinics in Partners & Commission, or switch back to All persons.`
                    : 'Every clinic in the statement is excluded. Tick one in the clinic filter to bring it back.'
              }
            />
          ) : (
            displayedBlocks.map((block) => {
              const t = block.totals;
              return (
                <div key={block.month} className="rep-surface bg-white rounded-xl border border-slate-200 overflow-hidden shadow-2xs">
                <div className="flex items-baseline gap-2 px-5 pt-4 pb-1">
                  <h3 className="text-sm font-bold text-slate-900">
                    {formatMonthLabel(block.month)}
                  </h3>
                  <span className="text-xs text-slate-500">
                    {t.clinics} {t.clinics === 1 ? 'clinic' : 'clinics'}
                  </span>
                </div>

                  {/* Clinics Table. The "Month Total" row used to be why this stayed hand-rolled:
                      DataTable had no <tfoot> slot, and its `footer` prop renders
                      AFTER the closing </table>, so the totals row stopped being a
                      row of the table — which is exactly what
                      billingReportsMonthly.test.tsx asserts against
                      (`within(table).getByText('Month total').closest('tr')`).
                      `tfoot` now renders inside the table, so it can.

                      The columns are the model's, not this file's: the headings,
                      which of them are core, and which are the ones a reader
                      must see are all declared once in services/monthlyStatement,
                      and the PDF and the workbook read the same declaration.
                      That is what lets the Compact view, the printed page and
                      the spreadsheet agree.

                      The totals row is a ruled line, not a second black slab:
                      the month header is already the band's job, and two of
                      them in one card is one too many. */}
                  <DataTable
                    data={block.rows}
                    rowKey={(r) => r.lab_id}
                    stickyFirstColumn
                    tfoot={
                      <tr className="border-t-2 border-slate-300 bg-white font-bold text-[11px] uppercase tracking-wider text-slate-600">
                        <td className="ds-sticky-col py-2.5 px-3">
                          {block.month === ALL_TIME_MONTH
                            ? 'Statement total'
                            : partialWindow
                              ? 'Period total'
                              : 'Month total'}
                        </td>
                        {visibleColumns.slice(1).map((c) => (
                          <td
                            key={c.key}
                            className={`py-2.5 px-3 ${
                              c.align === 'right' ? 'text-right whitespace-nowrap' : ''
                            } ${columnRenderers[c.key].className.replace(/py-2\.5 px-3 ?/, '')}`}
                          >
                            {c.key === 'cases'
                              ? t.cases_billed
                              : figureFor(c, t as unknown as MonthlyClinicRow)}
                          </td>
                        ))}
                      </tr>
                    }
                    columns={visibleColumns.map((c) => ({
                      header: c.label,
                      align: c.align,
                      className: columnRenderers[c.key].className,
                      render: columnRenderers[c.key].render,
                    }))}
                  />
</div>
              );
            })
          )}
        </div>
        </ReportShell>
      )}

      {/* Sub-Tab 2: Saved Vouchers */}
      {activeSubTab === 'vouchers' && (
        <div className="rep-surface bg-white rounded-xl border border-slate-200 overflow-hidden shadow-2xs">
          {/* Shared primitive owns the header row, the row hover, the divide and
              the scroll wrapper; the card above stays here. Its cells already
              used the default padding, so no column carries any. */}
          {filteredVouchers.length === 0 ? (
            <EmptyState
              icon={BookmarkCheck}
              title="No Saved Vouchers"
              description="No vouchers were saved in this date range. Rewind the date picker to see earlier ones."
            />
          ) : (
            <DataTable<SavedVoucher>
              data={filteredVouchers}
              rowKey={(v) => v.id}
              virtualize={{ rowHeight: 56, overscan: 8, maxHeight: '70vh' }}
              columns={[
                {
                  header: 'Voucher #',
                  className: 'font-bold text-slate-900 font-mono whitespace-nowrap',
                  render: (v) => <>{v.voucher_number}</>,
                },
                {
                  header: 'Type',
                  className: 'whitespace-nowrap',
                  render: (v) => {
                    const isInv = v.voucher_type === 'invoice';
                    return (
                      <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase ${
                        isInv ? 'bg-emerald-100 text-emerald-800' : 'bg-indigo-100 text-indigo-800'
                      }`}>
                        {isInv ? <FileText className="w-3 h-3" /> : <FileCheck className="w-3 h-3" />}
                        <span>{isInv ? 'Invoice Voucher' : 'Workstation Slip'}</span>
                      </span>
                    );
                  },
                },
                {
                  header: 'Case #',
                  className: 'font-bold text-indigo-600 font-mono whitespace-nowrap',
                  render: (v) => <>{v.case_number}</>,
                },
                {
                  header: 'Dental Clinic',
                  className: 'text-slate-800',
                  render: (v) => <>{v.lab_name}</>,
                },
                {
                  header: 'Doctor',
                  className: 'text-slate-600',
                  render: (v) => <>{formatDoctorName(v.doctor_name)}</>,
                },
                {
                  header: 'Saved At',
                  className: 'text-slate-500 font-mono text-[11px] whitespace-nowrap',
                  render: (v) => <>{v.created_at}</>,
                },
                {
                  header: 'Recorded By',
                  className: 'text-slate-600',
                  render: (v) => <>{v.saved_by || 'Staff'}</>,
                },
                {
                  header: 'Actions',
                  align: 'right',
                  className: 'whitespace-nowrap',
                  render: (v) => {
                    const isInv = v.voucher_type === 'invoice';
                    return (
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          onClick={() => {
                            if (isInv) {
                              const inv = invoices.find(i => i.invoice_number === v.voucher_number || i.case_id === v.case_id);
                              if (inv) onPrintInvoice(inv);
                            } else {
                              const c = cases.find(cs => cs.case_number === v.case_number || cs.id === v.case_id);
                              if (c) onViewCaseSlip(c);
                            }
                          }}
                          className="px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold text-xs rounded-lg flex items-center gap-1 transition-colors cursor-pointer"
                          title="Re-print or View Voucher" aria-label="Re-print or view voucher"
                        >
                          <Printer className="w-3.5 h-3.5" />
                          <span>Re-Print</span>
                        </button>
                        {onOpenJournalModal && (
                          <button
                            onClick={() => onOpenJournalModal(v.voucher_number)}
                            className="ds-hit px-2.5 py-1 bg-slate-50 hover:bg-slate-100 text-slate-700 font-bold text-xs rounded-lg flex items-center gap-1 transition-colors cursor-pointer"
                            title="Trace to the double-entry journal"
                            aria-label={`Open journal entries for voucher ${v.voucher_number}`}
                          >
                            <BookOpen className="w-3.5 h-3.5" />
                            <span>Journal</span>
                          </button>
                        )}
                        <button
                          onClick={() => deleteSavedVoucher(v.id)}
                          className="p-1.5 text-ink-muted hover:text-ink-danger hover:bg-rose-50 rounded-lg transition-colors cursor-pointer"
                          title="Delete Voucher Log" aria-label="Delete voucher log"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  },
                },
              ]}
            />
          )}
        </div>
      )}

      {/* Month-end closing: per clinic, one click each */}
      <MonthEndCloseModal open={closeModalOpen} onClose={() => setCloseModalOpen(false)} />
    </div>
  );
};

