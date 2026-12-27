import React, { useMemo, useState } from 'react';
import { useAppAuth, useAppToast, useAppLabs, useAppBilling, useAppCases, useAppSettings } from '../../context/AppContext';
import { collectAllPayments, openingBalanceVouchers } from '../../services/ledgerDomain';
import { DatePickerRange } from '../common/DatePickerRange';
import { ClinicPicker } from '../common/ui/ClinicPicker';
import { formatPKR } from '../../services/financeDomain';
import { formatDate } from '../../utils/dateUtils';
import { DataTable, type DataTableColumn } from '../common/ui/DataTable';
import { ReportShell } from './ReportShell';
import { usePagination } from '../common/ui/Pagination';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import {
  Banknote,
  ArrowUpRight,
  ArrowDownLeft,
  Search,
  X,
  HandCoins,
  Receipt,
  Building2,
  FileDown,
  Sheet,
} from 'lucide-react';
import { can, deniedTooltip } from '../../services/permissions';
import { isAdvanceAllocation } from '../../services/transactionDomain';
import { buildClinicPaymentsPdf, downloadPdf, type ClinicPaymentPdfRow } from '../../lib/pdf';
import { buildXlsx, XL, type XlsxCell, type XlsxSheet } from '../../lib/xlsx';
import { saveFile } from '../../lib/saveFile';
import { getTodayStr } from '../../utils/dateUtils';

/**
 * CLINIC PAYMENTS — the one place every money-shaped entry the lab posted
 * is listed, whatever kind it is.
 *
 * The point of this tab is completeness, not aggregation: cash, bank transfer
 * and cheque payments against invoices, advance deposits sitting with us,
 * advance credit applied to invoices (a 0/0 memo, NOT new money), refunds
 * we paid out, and the accounting adjustments that move a clinic's balance
 * without touching cash — credit notes, debit adjustments and write-offs.
 * Per-payment detail — voucher number, method, reference number, who recorded
 * it, notes — is printed on the row instead of hidden behind a drill-down,
 * because "proper details" is what the operator asked for.
 *
 * Invoices themselves are not payments and are deliberately absent.
 */

type PaymentKind = 'direct' | 'advance_deposit' | 'advance_applied' | 'refund' | 'adjustment' | 'opening';

interface PaymentRow {
  id: string;
  /** ISO date, used for filtering, sorting and printing. */
  date: string;
  typeLabel: string;
  kind: PaymentKind;
  voucher: string;
  clinicId: string;
  clinicName: string;
  /** The clinic's job reference, when one exists. */
  caseNumber: string;
  invoiceNumber: string;
  method: string;
  reference: string;
  amount: number;
  direction: 'in' | 'out' | 'memo';
  /**
   * The one signed money effect of this row, computed where the row is built:
   * + cash in, − cash out, the signed account movement for adjustments and
   * opening balances, and 0 for an advance application (a 0/0 memo).
   *
   * Everything downstream reads this: the screen string, the PDF, the
   * workbook and the column total. It used to be re-derived per surface, and
   * the advance memo came out positive on screen and negative in Excel.
   */
  effect: number;
  recordedBy: string;
  notes: string;
}

/** Stable row key — the memoized DataTable compares these by identity. */
const paymentRowKey = (row: PaymentRow) => row.id;

const METHOD_LABEL: Record<string, string> = {
  cash: 'Cash',
  bank: 'Bank transfer',
  cheque: 'Cheque',
  advance: 'Advance',
};

const KIND_META: Record<PaymentKind, { label: string; chip: string }> = {
  direct: { label: 'Payment', chip: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  advance_deposit: { label: 'Advance deposit', chip: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  advance_applied: { label: 'Advance applied', chip: 'bg-slate-100 text-slate-600 border-slate-200' },
  refund: { label: 'Refund', chip: 'bg-rose-50 text-rose-700 border-rose-200' },
  adjustment: { label: 'Adjustment', chip: 'bg-amber-50 text-amber-800 border-amber-200' },
  opening: { label: 'Opening balance', chip: 'bg-sky-50 text-sky-700 border-sky-200' },
};

const ADJUSTMENT_LABEL: Record<string, string> = {
  credit_note: 'Credit note',
  debit_adjustment: 'Debit adjustment',
  write_off: 'Write-off',
};

/** Day clamp: '' dates sort last instead of crashing the comparator. */
const dayOf = (value?: string): string => String(value || '').slice(0, 10);

export const ClinicPaymentsView: React.FC = () => {
  const { user } = useAppAuth();
  const { labs } = useAppLabs();
const { invoices, advancePayments, accountAdjustments } = useAppBilling();
const { cases } = useAppCases();
const { brandingSettings } = useAppSettings();
  const { showToast } = useAppToast();

  const [clinicId, setClinicId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'all' | PaymentKind>('all');
  const [sortDesc, setSortDesc] = useState(true);
  /* The input is painted instantly, the filter settles 200 ms later, so a
     10k-row register does not recompute on every keystroke. */
  const deferredQuery = useDebouncedValue(query, 200);

  const caseById = useMemo(() => {
    const map = new Map<string, string>();
    (cases || []).forEach((c) => map.set(c.id, c.case_number));
    return map;
  }, [cases]);

  const rows = useMemo<PaymentRow[]>(() => {
    const out: PaymentRow[] = [];

    /* Invoice-linked payments: direct cash/bank/cheque receipts and the 0/0
       memos that apply advance credit instead of new money. Only receipts from
       the clinic count as payments; an advance allocation posts nothing. */
    (collectAllPayments(invoices || [])).forEach((p) => {
      const applied = isAdvanceAllocation(p);
      const invoice = (invoices || []).find((inv) => inv.id === p.invoice_id);
      out.push({
        id: `pay-${p.id}`,
        date: dayOf(p.payment_date),
        typeLabel: applied ? KIND_META.advance_applied.label : KIND_META.direct.label,
        kind: applied ? 'advance_applied' : 'direct',
        voucher: p.payment_number || p.receipt_number || '—',
        clinicId: p.lab_id || invoice?.lab_id || '',
        clinicName: p.lab_name || invoice?.lab_name || 'Clinic',
        caseNumber: p.case_number || (invoice ? invoice.case_number : '') || caseById.get(invoice?.case_id || '') || '',
        invoiceNumber: p.invoice_number || invoice?.invoice_number || '',
        method: METHOD_LABEL[String(p.payment_method || 'bank')] || String(p.payment_method || 'bank'),
        reference: p.reference_number || '',
        amount: p.amount || 0,
        direction: applied ? 'memo' : 'in',
        effect: applied ? 0 : p.amount || 0,
        recordedBy: p.recorded_by || '',
        notes: p.notes || '',
      });
    });

    /* Advance deposits: money in, held as credit until applied. */
    (advancePayments || []).forEach((adv) => {
      out.push({
        id: `adv-${adv.id}`,
        date: dayOf(adv.payment_date || adv.created_at),
        typeLabel: KIND_META.advance_deposit.label,
        kind: 'advance_deposit',
        voucher: adv.payment_number || adv.receipt_number || '—',
        clinicId: adv.lab_id,
        clinicName: adv.lab_name || 'Clinic',
        caseNumber: '',
        invoiceNumber: '',
        method: METHOD_LABEL[String(adv.payment_method || 'cash')] || String(adv.payment_method || 'cash'),
        reference: adv.reference_number || '',
        amount: adv.amount || 0,
        direction: 'in',
        effect: adv.amount || 0,
        recordedBy: adv.recorded_by || '',
        notes: adv.notes || '',
      });
    });

    /* Adjustments: money-shaped ledger documents. Refunds are cash back to
       the clinic (direction out). Credit notes, debit adjustments and
       write-offs are non-cash entries on the clinic's account — they ride
       the memo direction and carry a sign instead. */
    const invoiceById = new Map<string, string>();
    (invoices || []).forEach((inv) => invoiceById.set(inv.id, inv.invoice_number || ''));
    (accountAdjustments || []).forEach((adj) => {
      if (adj.type === 'refund') {
        out.push({
          id: `ref-${adj.id}`,
          date: dayOf(adj.date || adj.created_at),
          typeLabel: KIND_META.refund.label,
          kind: 'refund',
          voucher: adj.adjustment_number || '—',
          clinicId: adj.lab_id,
          clinicName: adj.lab_name || 'Clinic',
          caseNumber: adj.case_number || '',
          invoiceNumber: adj.invoice_number || invoiceById.get(adj.invoice_id || '') || '',
          method: 'Refund',
          reference: adj.reference_number || '',
          amount: adj.amount || 0,
          direction: 'out',
          effect: -(adj.amount || 0),
          recordedBy: adj.recorded_by || '',
          notes: adj.reason || adj.notes || '',
        });
        return;
      }
      const isDebit = adj.type === 'debit_adjustment';
      out.push({
        id: `adj-${adj.id}`,
        date: dayOf(adj.date || adj.created_at),
        typeLabel: ADJUSTMENT_LABEL[adj.type] || 'Adjustment',
        kind: 'adjustment',
        voucher: adj.adjustment_number || '—',
        clinicId: adj.lab_id,
        clinicName: adj.lab_name || 'Clinic',
        caseNumber: adj.case_number || '',
        invoiceNumber: adj.invoice_number || invoiceById.get(adj.invoice_id || '') || '',
        method: 'Adjustment',
        reference: adj.reference_number || '',
        amount: adj.amount || 0,
        direction: 'memo',
        effect: isDebit ? adj.amount || 0 : -(adj.amount || 0),
        recordedBy: adj.recorded_by || '',
        notes: adj.reason || adj.notes || '',
      });
    });

    /* Opening balances: the brought-forward figure the ledger prints. No cash
       moved, but it is a money-shaped account entry with its own OB voucher, so
       it is shown exactly like the other non-cash entries — same columns, same
       voucher, same sign convention. */
    const openingVouchers = openingBalanceVouchers(labs || []);
    (labs || []).forEach((lab) => {
      const amount = lab.opening_balance || 0;
      if (amount <= 0) return;
      const isCredit = lab.opening_balance_type === 'credit';
      out.push({
        id: `open-${lab.id}`,
        date: dayOf(lab.created_at),
        typeLabel: KIND_META.opening.label,
        kind: 'opening',
        voucher: openingVouchers.get(lab.id) || 'OB-0001',
        clinicId: lab.id,
        clinicName: lab.name || 'Clinic',
        caseNumber: '',
        invoiceNumber: '',
        method: 'Opening',
        reference: '',
        amount,
        direction: 'memo',
        effect: isCredit ? -amount : amount,
        recordedBy: 'System',
        notes: isCredit ? 'Opening credit balance brought forward' : 'Opening balance brought forward',
      });
    });

    return out;
  }, [invoices, advancePayments, accountAdjustments, caseById, labs]);

  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    const list = rows.filter((row) => {
      if (clinicId && row.clinicId !== clinicId) return false;
      if (from && row.date < from) return false;
      if (to && row.date > to) return false;
      if (kind !== 'all' && row.kind !== kind) return false;
      if (q) {
        const haystack = [
          row.clinicName, row.voucher, row.invoiceNumber, row.caseNumber,
          row.reference, row.notes, row.recordedBy, row.method, row.typeLabel,
        ].join(' ').toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    return sortDesc ? list.sort((a, b) => (a.date === b.date ? 0 : a.date > b.date ? -1 : 1)) : list.sort((a, b) => (a.date === b.date ? 0 : a.date > b.date ? 1 : -1));
  }, [rows, clinicId, from, to, kind, deferredQuery, sortDesc]);

  /* The register is the one uncapped table in the app — mount a page, not the
     whole backlog. Same pattern as the invoice table. */
  const { pageItems, pagination } = usePagination(filtered, {
    initialPageSize: 50,
    resetKey: `${clinicId}|${from}|${to}|${kind}|${deferredQuery}|${sortDesc}`,
  });

  const totals = useMemo(() => {
    let received = 0;
    let refunds = 0;
    let deposits = 0;
    let creditNotes = 0;
    let debitAdjustments = 0;
    let opening = 0;
    let advanceApplied = 0;
    let total = 0;
    filtered.forEach((row) => {
      total += row.effect;
      if (row.kind === 'advance_applied') {
        // Held credit moved between accounts: no cash, no column effect.
        advanceApplied += row.amount;
      } else if (row.direction === 'in') {
        received += row.amount;
        if (row.kind === 'advance_deposit') deposits += row.amount;
      } else if (row.direction === 'out') {
        refunds += row.amount;
      } else if (row.kind === 'opening') {
        opening += row.effect;
      } else if (row.kind === 'adjustment') {
        if (row.effect > 0) debitAdjustments += row.amount;
        else creditNotes += row.amount;
      }
    });
    /* `total` is the Amount column's own sum, so the printed footing can
       never disagree with the rows above it. `cashNet` is the narrower
       receipts-minus-refunds figure, labelled as such. */
    return { received, refunds, deposits, creditNotes, debitAdjustments, opening, advanceApplied, total, cashNet: received - refunds };
  }, [filtered]);

  const KIND_FILTERS: { id: 'all' | PaymentKind; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'direct', label: 'Payments' },
    { id: 'advance_deposit', label: 'Advance deposits' },
    { id: 'advance_applied', label: 'Advance applied' },
    { id: 'refund', label: 'Refunds' },
    { id: 'adjustment', label: 'Adjustments' },
    { id: 'opening', label: 'Opening balances' },
  ];

  /* ---- the printed documents ----------------------------------------------
   * Same window, same filters and same footings as the register on screen: the
   * file an operator sends a clinic is the sheet they were reading.
   */
  /** The one money string per row: screen, PDF and workbook all read this. */
  const amountLabel = (row: PaymentRow): string =>
    row.effect === 0
      ? `memo ${formatPKR(row.amount)}`
      : `${row.effect < 0 ? '−' : row.direction === 'memo' ? '+' : ''}${formatPKR(row.amount)}`;

  const canExport = can(user, 'reports:export');

  const scopeLabel = clinicId
    ? labs.find((lab) => lab.id === clinicId)?.name ?? 'Selected clinic'
    : `All clinics (${labs.length})`;
  const periodLabel = from || to ? `${from || 'earliest'} → ${to || 'latest'}` : 'All time';
  const typeLabel = kind === 'all' ? 'All types' : KIND_FILTERS.find((f) => f.id === kind)?.label ?? 'Selected type';
  const labName = brandingSettings?.lab_name || brandingSettings?.appName || 'Dental Lab';

  const handleExportPDF = async () => {
    if (!canExport) return;
    const rows_: ClinicPaymentPdfRow[] = filtered.map((row) => ({
      date: formatDate(row.date) || '—',
      type: row.typeLabel,
      voucher: row.voucher,
      clinic: row.clinicName,
      job: row.caseNumber || '',
      method: row.method,
      reference: row.reference || '',
      recordedBy: row.recordedBy || '',
      amount: amountLabel(row),
      amountValue: row.effect,
    }));
    const result = buildClinicPaymentsPdf(rows_, {
      labName,
      scopeLabel,
      periodLabel,
      typeLabel,
      receivedLabel: formatPKR(totals.received),
      refundsLabel: formatPKR(totals.refunds),
      netLabel: formatPKR(totals.total),
      operator: user?.name || '—',
      generatedOn: getTodayStr(),
    });
    const fileName = `Clinic_Payments_${from || 'Beginning'}_${to || 'Present'}.pdf`.replace(
      /[^A-Za-z0-9_.-]+/g,
      '_'
    );
    try {
      const outcome = await downloadPdf(fileName, result.pdf, 'PDF document');
      if (outcome.status === 'error') {
        showToast(`Could not save the PDF: ${outcome.message}`, 'error');
      } else if (outcome.status === 'saved' && outcome.location === 'downloads') {
        showToast('The register was saved to your Downloads folder.', 'success');
      }
    } catch (error: unknown) {
      showToast(error instanceof Error ? error.message : 'Could not build the PDF.', 'error');
    }
  };

  const handleExportExcel = async () => {
    if (!canExport) return;
    const titleRows: XlsxCell[][] = [
      [{ value: 'Clinic payments', style: XL.totalLabel }],
      [{ value: `Clinic: ${scopeLabel}` }],
      [{ value: `Period: ${periodLabel}` }],
      [{ value: `Type: ${typeLabel}` }],
      [{ value: 'All amounts in PKR' }],
      [{ value: '' }],
    ];
    const header = ['Date', 'Type', 'Voucher', 'Clinic', 'Job', 'Method', 'Reference', 'Recorded by', 'Amount'];
    const sheets: XlsxSheet[] = [
      {
        name: 'Clinic payments',
        rows: [
          ...titleRows,
          header.map((value) => ({ value, style: XL.header })),
          ...filtered.map((row) => [
            { value: row.date },
            { value: row.typeLabel },
            { value: row.voucher },
            { value: row.clinicName },
            { value: row.caseNumber },
            { value: row.method },
            { value: row.reference },
            { value: row.recordedBy },
            row.effect === 0
              ? { value: amountLabel(row) }
              : { value: row.effect, style: XL.money },
          ]),
          [
            { value: 'TOTAL', style: XL.totalLabel },
            { value: `${filtered.length} entr${filtered.length === 1 ? 'y' : 'ies'}` },
            { value: '' },
            { value: '' },
            { value: '' },
            { value: '' },
            { value: '' },
            {
              value:
                `Received ${formatPKR(totals.received)} · Refunds ${formatPKR(totals.refunds)}` +
                (totals.creditNotes > 0 ? ` · Credit notes −${formatPKR(totals.creditNotes)}` : '') +
                (totals.debitAdjustments > 0 ? ` · Debit notes +${formatPKR(totals.debitAdjustments)}` : '') +
                (totals.opening !== 0 ? ` · Opening ${formatPKR(totals.opening)}` : '') +
                (totals.advanceApplied > 0 ? ` · Advance applied (memo) ${formatPKR(totals.advanceApplied)}` : ''),
            },
            { value: totals.total, style: XL.totalMoney },
          ],
        ],
        widths: [12, 18, 14, 28, 12, 14, 16, 14, 14],
        freezeRows: titleRows.length + 2,
      },
    ];
    try {
      const bytes = buildXlsx(sheets);
      const outcome = await saveFile('clinic-payments.xlsx', bytes, {
        extension: 'xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        dialogTitle: 'Save clinic payments',
      });
      /* saveFile reports a failed write as a RESULT (locked file, helper
         missing, short write), not a throw. Dropping it made a failed export
         look successful - the PDF path beside it already checks. */
      if (outcome.status === 'error') {
        showToast(`Could not save the workbook: ${outcome.message}`, 'error');
      }
    } catch (error: unknown) {
      showToast(error instanceof Error ? error.message : 'Could not build the workbook.', 'error');
    }
  };

  const columns = useMemo<DataTableColumn<PaymentRow>[]>(() => [
    {
      header: (
        <button type="button" onClick={() => setSortDesc((v) => !v)} className="cursor-pointer hover:text-slate-800">
          Date {sortDesc ? '↓' : '↑'}
        </button>
      ),
      render: (row) => <span className="whitespace-nowrap tabular-nums">{formatDate(row.date) || '—'}</span>,
    },
    {
      header: 'Type',
      render: (row) => (
        <span className={`inline-flex items-center rounded-full border px-1.5 py-px text-[10px] font-bold whitespace-nowrap ${KIND_META[row.kind].chip}`}>
          {row.typeLabel}
        </span>
      ),
    },
    {
      header: 'Voucher',
      render: (row) => (
        <div className="leading-tight">
          <span className="whitespace-nowrap font-mono font-bold text-slate-800">{row.voucher}</span>
          {row.invoiceNumber && <span className="block whitespace-nowrap text-[10px] text-slate-500">for {row.invoiceNumber}</span>}
        </div>
      ),
    },
    {
      header: 'Clinic',
      render: (row) => <span className="font-semibold text-slate-800">{row.clinicName}</span>,
    },
    {
      header: 'Job',
      render: (row) => <span className="font-mono text-slate-700">{row.caseNumber || '—'}</span>,
    },
    {
      header: 'Method',
      render: (row) => <span className="whitespace-nowrap text-slate-700">{row.method}</span>,
    },
    {
      header: 'Reference',
      render: (row) => <span className="font-mono text-[11px] text-slate-600">{row.reference || '—'}</span>,
    },
    {
      header: 'Amount',
      align: 'right',
      render: (row) => (
        <span className={`font-mono font-bold tabular-nums whitespace-nowrap ${
          row.direction === 'out' ? 'text-ink-danger' : row.direction === 'memo' ? 'text-slate-500' : 'text-ink-success'
        }`}>
          {amountLabel(row)}
        </span>
      ),
    },
    {
      header: 'Recorded by',
      render: (row) => <span className="whitespace-nowrap text-slate-600">{row.recordedBy || '—'}</span>,
    },
    {
      header: 'Notes',
      render: (row) => <span className="block max-w-64 truncate text-slate-600" title={row.notes}>{row.notes || '—'}</span>,
    },
  ], [sortDesc]);

  const emptyState = useMemo(() => rows.length === 0 ? (
    <div className="rounded-2xl border border-dashed border-slate-200 px-6 py-12 text-center">
      <HandCoins className="mx-auto mb-2 h-6 w-6 text-slate-300" />
      <p className="text-xs font-bold text-slate-700">No payments recorded yet</p>
      <p className="mx-auto mt-1 max-w-sm text-[11px] leading-relaxed text-slate-500">
        Cash, bank and cheque receipts, advance deposits, refunds and adjustments — credit notes, debit adjustments and write-offs — all appear here once they are recorded in the system.
      </p>
    </div>
  ) : (
    <div className="rounded-2xl border border-dashed border-slate-200 px-6 py-12 text-center">
      <Search className="mx-auto mb-2 h-6 w-6 text-slate-300" />
      <p className="text-xs font-bold text-slate-700">No payment matches this filter</p>
      <p className="mx-auto mt-1 max-w-sm text-[11px] leading-relaxed text-slate-500">
        {rows.length} payment{rows.length === 1 ? ' is' : 's are'} on record; the clinic, date range, type or search is hiding them.
      </p>
      <button
        type="button"
        onClick={() => { setClinicId(''); setFrom(''); setTo(''); setKind('all'); setQuery(''); }}
        className="mt-3 cursor-pointer rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-700 transition-colors hover:bg-slate-50"
      >
        Clear filters
      </button>
    </div>
  ), [rows.length]);

  const tfoot = useMemo(
    () => (
      <tr className="border-t-2 border-slate-900 bg-slate-50 text-xs font-bold text-slate-800">
        <td className="ds-sticky-col bg-slate-50 px-3 py-2 whitespace-nowrap">Totals ({filtered.length})</td>
        <td className="px-3 py-2" colSpan={6}>
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            Received {formatPKR(totals.received)} · Refunds {formatPKR(totals.refunds)}
            {(totals.creditNotes > 0 || totals.debitAdjustments > 0) && (
              <> · Credit notes −{formatPKR(totals.creditNotes)} · Debit notes +{formatPKR(totals.debitAdjustments)}</>
            )}
            {totals.opening !== 0 && <> · Opening {formatPKR(totals.opening)}</>}
            {totals.advanceApplied > 0 && <> · Advance applied (memo) {formatPKR(totals.advanceApplied)}</>}
          </span>
        </td>
        <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">{formatPKR(totals.total)}</td>
        <td className="px-3 py-2" colSpan={2} />
      </tr>
    ),
    [filtered.length, totals.received, totals.refunds, totals.creditNotes, totals.debitAdjustments, totals.opening, totals.advanceApplied, totals.total],
  );

  /* The guard sits BELOW every hook. Above the tfoot useMemo, a permission
     change while the view was mounted made React see a different hook count
     and throw "Rendered fewer hooks than expected". */
  if (!can(user, 'reports:view')) {
    return (
      <div className="p-6 text-center text-slate-500 text-sm">
        <p className="font-semibold text-slate-700 mb-1">Insufficient permission</p>
        <p className="text-xs">The Clinic Payments register is available to Super Admin and Audit Checker roles.</p>
      </div>
    );
  }

  return (
    <ReportShell
      title="Clinic payments"
      description="Every receipt, refund, deposit and note against a clinic account. Read-only — money is recorded in Payment Receive."
      scope={[
        {
          label: 'Clinic',
          value: clinicId ? (labs.find((l) => l.id === clinicId)?.name ?? 'Selected clinic') : 'All clinics',
        },
        { label: 'Period', value: from || to ? `${from || 'earliest'} → ${to || 'latest'}` : 'All time' },
        { label: 'Rows', value: String(filtered.length) },
        { label: 'Total', value: formatPKR(totals.total) },
      ]}
      actions={
        <>
          {/* Same two exports as the statement and the daily sheet: the document
              an operator sends a clinic, and the workbook for a spreadsheet. */}
          <button
            type="button"
            onClick={handleExportExcel}
            disabled={!canExport}
            title={canExport ? 'Export the register as an Excel workbook' : deniedTooltip}
            aria-label="Export clinic payments as an Excel workbook"
            className="ds-glass-pill text-xs font-semibold"
          >
            <Sheet className="h-3.5 w-3.5 text-emerald-600" aria-hidden />
            Export to Excel
          </button>
          <button
            type="button"
            onClick={handleExportPDF}
            disabled={!canExport}
            title={canExport ? 'Download the register as an A4 PDF (selectable text, one page per sheet of entries)' : deniedTooltip}
            aria-label="Download clinic payments as a PDF"
            className="ds-glass-pill text-xs font-bold"
          >
            <FileDown className="h-3.5 w-3.5" aria-hidden />
            Export PDF
          </button>
        </>
      }
    >
    <section className="space-y-4">
      {/* Search & filter bar */}
      <div className="rep-bar rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Building2 className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
          <div className="min-w-48 flex-1">
            <ClinicPicker
              clinics={labs}
              value={clinicId || null}
              onChange={(id) => setClinicId(id)}
              placeholder="Search any clinic…"
              emptyLabel={(q) => `No saved clinic matching "${q}"`}
              compact
              className="w-full"
            />
          </div>
          {clinicId && (
            <button
              type="button"
              onClick={() => setClinicId('')}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-semibold text-slate-600 transition-colors hover:bg-slate-50"
              title="Show every clinic"
            >
              <X className="h-3.5 w-3.5" /> All clinics
            </button>
          )}
          <DatePickerRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} fullWidth={false} className="shrink-0" />
          <div className="relative flex-1 min-w-48">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Voucher, invoice, case, reference, notes…"
              aria-label="Search payments"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-8 pr-8 text-xs font-medium text-slate-900 focus:border-indigo-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} className="absolute right-2 top-2 cursor-pointer text-slate-400 hover:text-slate-700" aria-label="Clear search">
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {/* Type filter + totals strip */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Payment type">
            {KIND_FILTERS.map((f) => {
              const active = kind === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setKind(f.id)}
                  aria-pressed={active}
                  className={`cursor-pointer rounded-full border px-2.5 py-1 text-[10px] font-bold transition-colors ${
                    active
                      ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                      : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:text-slate-800'
                  }`}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-semibold text-slate-600">
            <span className="inline-flex items-center gap-1.5"><ArrowDownLeft className="h-3.5 w-3.5 text-ink-success" />Received <strong className="font-mono text-slate-900">{formatPKR(totals.received)}</strong></span>
            <span className="inline-flex items-center gap-1.5"><HandCoins className="h-3.5 w-3.5 text-indigo-500" />Deposits <strong className="font-mono text-slate-900">{formatPKR(totals.deposits)}</strong></span>
            <span className="inline-flex items-center gap-1.5"><ArrowUpRight className="h-3.5 w-3.5 text-ink-danger" />Refunds <strong className="font-mono text-slate-900">{formatPKR(totals.refunds)}</strong></span>
            {totals.creditNotes > 0 && (
              <span className="inline-flex items-center gap-1.5" title="Credit notes and write-offs on the clinics' accounts — non-cash, reduce the balance">
                Credit notes <strong className="font-mono text-slate-900">−{formatPKR(totals.creditNotes)}</strong>
              </span>
            )}
            {totals.debitAdjustments > 0 && (
              <span className="inline-flex items-center gap-1.5" title="Debit adjustments added to the clinics' accounts — non-cash, raise the balance">
                Debit notes <strong className="font-mono text-slate-900">+{formatPKR(totals.debitAdjustments)}</strong>
              </span>
            )}
            <span className="inline-flex items-center gap-1.5"><Banknote className="h-3.5 w-3.5 text-slate-500" />Cash net <strong className="font-mono text-slate-900">{formatPKR(totals.cashNet)}</strong></span>
            <span className="text-slate-400">· {filtered.length} row{filtered.length === 1 ? '' : 's'}</span>
          </div>
        </div>
      </div>

      {/* Table */}
      <div className="rep-surface overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
          <h3 className="flex items-center gap-2 text-xs font-bold text-slate-700">
            <Receipt className="h-4 w-4 text-slate-400" />
            {clinicId ? 'Payments for this clinic' : 'All clinic payments'}
            <span className="font-mono text-[11px] font-semibold text-slate-400">{filtered.length}</span>
          </h3>
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Read-only</span>
        </div>
        <DataTable<PaymentRow>
          columns={columns}
          data={pageItems}
          rowKey={paymentRowKey}
          stickyFirstColumn
          emptyState={emptyState}
          tfoot={tfoot}
          footer={pagination}
        />
      </div>
    </section>
    </ReportShell>
  );
};
