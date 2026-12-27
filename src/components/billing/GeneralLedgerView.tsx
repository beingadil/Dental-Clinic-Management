import React, { useState, useMemo } from 'react';
import {
  ACCOUNT_CODES,
  formatPKR,
  SETTLEMENT_LABEL,
  paymentReferenceLabel,
  settlementPill,
  type SettlementPill,
} from '../../services/financeDomain';
import {
  useAppAuth, useAppBilling, useAppCases, useAppLabs,
  useAppSettings, useAppActions,
} from '../../context/AppContext';
import { can, canPost, deniedTooltip } from '../../services/permissions';
import { DatePickerRange, todayISO } from '../common/DatePickerRange';
import { formatDoctorName } from '../../utils/doctorName';
import { formatDate } from '../../utils/dateUtils';
import { ClinicPicker } from '../common/ui/ClinicPicker';
import { 
  Eye, 
  AlertCircle,
  X,
  FileDown,
  FileSpreadsheet,
  Building2,
  Scale,
  Paperclip,
  ChevronRight,
  ChevronDown,
} from 'lucide-react';
import { downloadPdf } from '../../lib/pdf';
import { buildLedgerReportPdfAsync } from '../../lib/ledgerPdfAsync';
import { attributeAdjustmentsToInvoices } from '../../services/adjustmentAttribution';
import { buildLedgerReport, type LedgerReportRow } from '../../services/ledgerReport';
import { buildLedgerCsvRows } from '../../services/ledgerCsv';
import { saveCSV } from '../../services/csvExport';
import { buildLedgerXlsx, saveLedgerXlsx } from '../../services/ledgerXlsx';
import { settlementOf } from '../../services/ledgerSettlement';
import { CaseDetailModal } from '../cases/CaseDetailModal';
import { InvoiceDetailDrawer } from './InvoiceDetailDrawer';
import { receiptNumberOf } from '../../services/ledgerDomain';
import { buildReceiptIndex } from '../../services/receiptVouchers';
import { VoucherLineList, type VoucherLineView } from './VoucherLineList';
import { ledgerCaseCapsule } from '../../services/ledgerCaseDetail';
import { InvoiceStatementModal } from './InvoiceStatementModal';
import { EditAdjustmentModal } from './EditAdjustmentModal';
import { RecordTransactionModal } from './RecordTransactionModal';
import EditPaymentModal from './EditPaymentModal';
import { PaymentReceiptModal } from './PaymentReceiptModal';
import { CreditReconciliationWizard } from './CreditReconciliationWizard';
import { collectUnlinkedCredits } from '../../services/creditReconciliation';
import { ConfirmDialog, DataTable } from '../common/ui';
import { ScopeBar } from '../reports/ReportShell';
import { DentalCase, PaymentRecord, Invoice, AccountAdjustment } from '../../types';

interface GeneralLedgerViewProps {
  /**
   * Pin the ledger to ONE clinic and hide the picker.
   *
   * Set when the ledger is embedded in the clinic detail modal, where the clinic
   * is already the subject — offering a picker there would let the operator read
   * a different clinic's statement inside one clinic's page, which is the kind
   * of confusion that turns into a wrong statement being sent to a clinic.
   *
   * Omitted on the Analytics & Reports tab, where picking a clinic is the job.
   */
  lockedClinicId?: string;
}

/* What went wrong, when something did. There is deliberately NO 'saved' state:
   the file chooser is its own confirmation — the operator picked the location,
   so telling them afterwards that it saved is noise sitting on top of the thing
   they just acknowledged. Errors and the missing-clinic prompt stay, because
   those are the cases where the operator would otherwise be left guessing. */
type ExportNotice = { kind: 'error' | 'warn'; text: string };

/**
 * A ledger row as the table shows it. A receipt that stored several postings
 * (an invoice slice, an advance deposit, a 0/0 application memo) is ONE row
 * carrying them in `voucherGroup`; every other row is unchanged.
 */
type LedgerVoucherRow = LedgerReportRow & {
  voucherGroup?: {
    key: string;
    rows: LedgerReportRow[];
    /** Posted credit minus debit across the receipt's postings. */
    net: number;
    debit: number;
    credit: number;
  };
};

/* One wording for both buttons, so "nothing happened" is never ambiguous. */
const NEEDS_CLINIC: ExportNotice = {
  kind: 'warn',
  text: 'Choose a clinic first — the ledger statement is prepared per clinic.',
};


export const GeneralLedgerView: React.FC<GeneralLedgerViewProps> = ({ lockedClinicId }) => {
  const { user } = useAppAuth();
  const { getLedgerEntries, invoices, accountAdjustments, advancePayments } = useAppBilling();
  const { cases } = useAppCases();
  const { labs } = useAppLabs();
  const { brandingSettings } = useAppSettings();
  const { updatePaymentV2, deletePaymentV2, deleteInvoice, updateAccountAdjustment, deleteAccountAdjustment } = useAppActions();

  // Case drill-down state: which case's record is open from a ledger row.
  const [selectedCaseForModal, setSelectedCaseForModalLocal] = useState<DentalCase | null>(null);
  /* The voucher this row carries, when it is one. Every payment in the books
     is reachable from its row: an operator reconciling a clinic can read,
     correct or delete the payment in place instead of going hunting for the
     invoice it was posted against. */
  const [voucherToEdit, setVoucherToEdit] = useState<{ payment: PaymentRecord; invoice?: Invoice } | null>(null);
  const [voucherToDelete, setVoucherToDelete] = useState<PaymentRecord | null>(null);
  /* Clicking a payment row opens its receipt — the adjusted invoices behind the
     one voucher, same as the billing register. The voucher chip stays the
     edit affordance, so reading and correcting stay separate intents. */
  const [receiptPayment, setReceiptPayment] = useState<PaymentRecord | null>(null);
  /* Receipts whose postings are unfolded in the preview table. */
  const [expandedVouchers, setExpandedVouchers] = useState<string[]>([]);

  /* Invoice drill-down from a ledger row: opening the invoice document lets
     the operator void it (delete) or correct its payments/adjustments. */
  const [selectedDrawerInvoice, setSelectedDrawerInvoice] = useState<Invoice | null>(null);
  const [printModalInvoice, setPrintModalInvoice] = useState<Invoice | null>(null);
  const [voidTarget, setVoidTarget] = useState<Invoice | null>(null);
  const [adjustmentToEdit, setAdjustmentToEdit] = useState<AccountAdjustment | null>(null);
  const [adjustmentToDelete, setAdjustmentToDelete] = useState<AccountAdjustment | null>(null);
  /* Credit the invoice module cannot see: unapplied advances and credit-note
     surplus. The wizard behind this flag lists the documents and applies or
     re-dates them; the button carries the count so the gap is visible before
     anyone opens a statement. */
  const [isReconcileOpen, setIsReconcileOpen] = useState<boolean>(false);
  const [isUnifiedRecordModalOpen, setIsUnifiedRecordModalOpen] = useState<boolean>(false);
  const [unifiedModalInvoiceId, setUnifiedModalInvoiceId] = useState<string | undefined>(undefined);
  const [unifiedModalLabId, setUnifiedModalLabId] = useState<string | undefined>(undefined);

  /* Every payment slice in register order, indexed by payment id AND receipt
     base, so a voucher row resolves without re-walking every invoice. `ord`
     keeps a lookup's slices in the order the old scan produced, which is what
     decides the voucher's primary slice. */
  const paymentSlices = useMemo(() => {
    const byKey = new Map<string, { payment: PaymentRecord; invoice: Invoice; ord: number }[]>();
    let ord = 0;
    for (const inv of invoices || []) {
      for (const p of inv.payments || []) {
        const slice = { payment: p, invoice: inv, ord: ord++ };
        const pBase = receiptNumberOf(p.payment_number || '');
        for (const key of pBase ? [p.id, pBase] : [p.id]) {
          const list = byKey.get(key);
          if (list) list.push(slice);
          else byKey.set(key, [slice]);
        }
      }
    }
    return byKey;
  }, [invoices]);

  /* Receipt identity shared by the payment slices and the advance deposit the
     same receipt kept: `receipt_number` (REC-…) is the one field both stored
     documents carry. Standalone advances are absent from these maps, so they
     keep their own single row. */
  const receiptIndex = useMemo(
    () => buildReceiptIndex({ invoices: invoices || [], advancePayments: advancePayments || [] }),
    [invoices, advancePayments],
  );

  /* The row's payment voucher, when the row is one. Regular payments and the
     0/0 memos that apply advance credit are both editable vouchers; the
     reference_id on the ledger entry is the embedded payment's id. */
  const findVoucher = (entry: LedgerReportRow): { payment: PaymentRecord; invoice?: Invoice } | null => {
    if (entry.type !== 'payment' && entry.type !== 'advance_allocation') return null;
    const base = receiptNumberOf(entry.voucherNumber || '');
    // A merged multi-invoice entry points at one slice. Gather EVERY slice of
    // the same voucher so the receipt shows the whole payment, not a fragment.
    const matched = new Map<number, { payment: PaymentRecord; invoice: Invoice; ord: number }>();
    for (const s of (entry.referenceId !== undefined ? paymentSlices.get(entry.referenceId) : undefined) || []) {
      matched.set(s.ord, s);
    }
    if (base) {
      for (const s of paymentSlices.get(base) || []) matched.set(s.ord, s);
    }
    const slices = [...matched.values()].sort((a, b) => a.ord - b.ord);
    if (!slices.length) return null;
    const primary =
      slices.find((s) => (s.payment.allocations?.length ?? 0) > 0) || slices[0];
    if (slices.length === 1) return primary;

    // Build a voucher-level payment: total received + every invoice it paid.
    const total = slices.reduce((sum, s) => sum + (s.payment.amount || 0), 0);
    const allocations = slices.map((s) => ({
      id: `alloc-${s.payment.id}`,
      source_type: 'payment' as const,
      source_id: primary.payment.id,
      source_ref: base,
      invoice_id: s.invoice?.id || s.payment.invoice_id || '',
      invoice_number: s.invoice?.invoice_number || s.payment.invoice_number || '',
      amount: s.payment.amount || 0,
      allocated_at: s.payment.created_at || s.payment.payment_date || '',
      allocated_by: s.payment.recorded_by || '',
    }));
    const payment: PaymentRecord = {
      ...primary.payment,
      payment_number: base,
      receipt_number: primary.payment.receipt_number || base,
      invoice_number: allocations.length > 1 ? 'Multi-Invoice' : primary.payment.invoice_number,
      amount: total,
      allocations,
    };
    return { payment, invoice: primary.invoice };
  };

  /* The voucher a row carries — one row per posting now, so a payment row maps
     straight to its payment record (Edit / Delete act on the whole voucher). */
  const voucherForRow = (entry: LedgerReportRow): { payment: PaymentRecord; invoice?: Invoice } | null =>
    findVoucher(entry);

  /* O(1) invoice lookup keyed by BOTH the invoice id and its number. Each key
     keeps its earliest register entry, and a lookup that hits both returns the
     earlier one, so it answers exactly what the linear find did. */
  const invoiceIndex = useMemo(() => {
    const byId = new Map<string, { invoice: Invoice; ord: number }>();
    const byNumber = new Map<string, { invoice: Invoice; ord: number }>();
    (invoices || []).forEach((inv, ord) => {
      if (!byId.has(inv.id)) byId.set(inv.id, { invoice: inv, ord });
      if (inv.invoice_number && !byNumber.has(inv.invoice_number)) byNumber.set(inv.invoice_number, { invoice: inv, ord });
    });
    return { byId, byNumber };
  }, [invoices]);

  const lookupInvoice = (id?: string, number?: string): Invoice | undefined => {
    const byId = id !== undefined ? invoiceIndex.byId.get(id) : undefined;
    const byNumber = number ? invoiceIndex.byNumber.get(number) : undefined;
    if (byId && byNumber) return byId.ord <= byNumber.ord ? byId.invoice : byNumber.invoice;
    return (byId || byNumber)?.invoice;
  };

  /** The invoice a posting belongs to: the row itself for an invoice, or the
      invoice a receipt/adjustment relates to. */
  const invoiceForRow = (entry: LedgerReportRow): Invoice | undefined => {
    const byNumber = entry.relatedInvoiceNumber || (entry.type === 'invoice' ? entry.voucherNumber : '');
    return lookupInvoice(entry.referenceId, byNumber);
  };

  /** Debit adjustments, credit notes and refunds are their own vouchers and
      open the adjustment editor from the ledger, exactly like an invoice or a
      receipt opens its own document. */
  const adjustmentForRow = (entry: LedgerReportRow): AccountAdjustment | undefined => {
    if (!['credit_note', 'debit_adjustment', 'refund'].includes(entry.type)) return undefined;
    return (accountAdjustments || []).find(
      (a) => a.id === entry.referenceId || a.adjustment_number === entry.voucherNumber,
    );
  };

  // Clinic selection: starts empty - the user must actively pick a clinic;
  // there is no consolidated "all clinics" mode. When embedded in the clinic
  // detail modal the clinic is already known, so it starts locked to that one.
  const [pickedClinicId, setPickedClinicId] = useState<string>('');
  const selectedClinicId = lockedClinicId ?? pickedClinicId;

  // Case/Job filter — searches case numbers, invoice numbers, patient names.
  const [caseFilter] = useState<string>('');

  // Date filters
  // Ledger window defaults to TODAY (like the other billing tabs): older
  // entries are reached with the date picker or the 'All Time' preset.
  const [startDate, setStartDate] = useState<string>(() => todayISO());
  const [endDate, setEndDate] = useState<string>(() => todayISO());

  // Preview state: hidden until the user clicks Preview.
  const [isPreviewActive, setIsPreviewActive] = useState<boolean>(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [isExportingCsv, setIsExportingCsv] = useState(false);
  const [isExportingXlsx, setIsExportingXlsx] = useState(false);

  /* Outcome of the last Export/Print press, shown on the page. */
  const [exportNotice, setExportNotice] = useState<ExportNotice | null>(null);

/* Adjustments attributed to invoices, so the invoice drawer can show them. */
  const adjustmentsByInvoice = useMemo(
    () => (typeof attributeAdjustmentsToInvoices === 'function' ? attributeAdjustmentsToInvoices(invoices || [], accountAdjustments || []) : new Map()),
    [invoices, accountAdjustments],
  );

// Selected clinic object
  const selectedClinic = useMemo(() => {
    if (selectedClinicId === 'all') return null;
    return labs.find((l) => l.id === selectedClinicId) || null;
  }, [labs, selectedClinicId]);

  /** How many receipts/credits for the chosen clinic no invoice is claiming. */
  const unlinkedCreditCount = useMemo(() => {
    if (!selectedClinicId) return 0;
    return collectUnlinkedCredits({
      labId: selectedClinicId,
      advancePayments,
      accountAdjustments,
      invoices,
    }).length;
  }, [selectedClinicId, advancePayments, accountAdjustments, invoices]);

  /* Payment voucher → its per-invoice allocations, so one receipt covering
     several cases shows each case with only its allocated amount (never the
     full voucher duplicated). Built from the invoices' own allocation records. */
  const paymentAllocations = useMemo(() => {
    const map = new Map<string, { invoiceNumber?: string; caseNumber?: string; amount: number }[]>();
    (invoices || []).forEach((inv) => {
      (inv.payments || []).forEach((p) => {
        if (!(p.allocations || []).length) return;
        const base = receiptNumberOf(p.payment_number || '');
        const cur = map.get(base) || [];
        for (const a of p.allocations || []) {
          const target = lookupInvoice(a.invoice_id, a.invoice_number);
          const key = `${a.invoice_number || ''}|${a.amount}`;
          if (cur.some((x) => `${x.invoiceNumber || ''}|${x.amount}` === key)) continue;
          cur.push({ invoiceNumber: a.invoice_number, caseNumber: target?.case_number, amount: a.amount });
        }
        map.set(base, cur);
      });
    });
    return map;
  }, [invoices, invoiceIndex]);

  const caseLookup = useMemo(() =>
    (cases || []).map((c) => ({
      case_number: c.case_number,
      case_id: c.id,
      patient_name: c.patient_name,
      doctor_name: c.doctor_name,
      case_type_name: c.case_type_name,
      selected_teeth: (c.selected_teeth || []).map(String),
      shade: c.shade,
      quantity: c.units_count,
      created_at: c.created_at,
      received_at: c.received_date ?? undefined,
      delivery_date: c.delivery_date,
    })), [cases]);

  // Fetch all ledger records for the selected clinic or all clinics
  const rawLedgerEntries = useMemo(() => {
    try {
      if (!getLedgerEntries || !selectedClinicId) return [];
      return getLedgerEntries(selectedClinicId) || [];
    } catch (err) {
      console.error('Error fetching ledger entries:', err);
      return [];
    }
  }, [getLedgerEntries, selectedClinicId]);

  /* Single source of truth for preview AND PDF: the normalized report engine.
     Opening balance = Σ(debit − credit) before the period; running balance =
     previous + debit − credit; closing = opening + debits − credits. All from
     actual postings — nothing re-derived from invoice totals. */
  const { rows: reportRows, summary } = useMemo(() => {
    if (!rawLedgerEntries.length) {
      return {
        rows: [] as LedgerReportRow[],
        summary: { openingBalance: 0, totalDebits: 0, totalCredits: 0, closingBalance: 0, transactionCount: 0 },
      };
    }
    return buildLedgerReport({
      entries: rawLedgerEntries,
      cases: caseLookup,
      invoices: (invoices || []).map((i) => ({
        id: i.id,
        invoice_number: i.invoice_number,
        case_number: i.case_number,
        case_id: i.case_id,
        patient_name: i.patient_name,
        case_type_name: i.case_type_name,
      })),
      paymentAllocations,
      periodStart: startDate || undefined,
      periodEnd: endDate || undefined,
      clinicId: selectedClinicId || undefined,
      caseNumber: caseFilter.trim() || undefined,
    });
  }, [rawLedgerEntries, caseLookup, invoices, paymentAllocations, startDate, endDate, selectedClinicId, caseFilter]);

  /* Which receipt a report row belongs to, when one is known. Grouping is tied
     to the explicit receipt identity (`REC-…`) shared by the payment slices and
     the deposit, never to a voucher number's prefix: PAY-2026-0007 and
     PAY-2026-0007-1 are one identity, but independently entered receipts must
     never collapse. */
  const receiptKeyOfRow = (entry: LedgerReportRow): string | undefined => {
    if (entry.type === 'payment' || entry.type === 'advance_allocation') {
      const keys = new Set<string>();
      const base = receiptNumberOf(entry.voucherNumber || '');
      const slices = [
        ...((entry.referenceId !== undefined ? paymentSlices.get(entry.referenceId) : undefined) || []),
        ...(base ? paymentSlices.get(base) || [] : []),
      ];
      for (const slice of slices) {
        if (slice.payment.receipt_number) keys.add(slice.payment.receipt_number);
      }
      return keys.size === 1 ? [...keys][0] : undefined;
    }
    if (entry.type === 'advance_payment') {
      return (
        (entry.referenceId ? receiptIndex.keyByAdvanceId.get(entry.referenceId) : undefined) ||
        receiptIndex.keyByAdvanceId.get(entry.voucherNumber)
      );
    }
    return undefined;
  };

  /* ONE row per receipt in the preview, without touching a single posting.
     The group's debit/credit are the sums of its rows and its balance is the
     last row's running balance, so the table still adds up to the same period
     totals and closing balance as the ungrouped statement. The detail is kept
     on the row and unfolded on click. */
  const voucherRows = useMemo<LedgerVoucherRow[]>(() => {
    const groups = new Map<string, LedgerReportRow[]>();
    for (const row of reportRows) {
      const key = receiptKeyOfRow(row);
      if (!key) continue;
      const list = groups.get(key);
      if (list) list.push(row);
      else groups.set(key, [row]);
    }
    for (const key of [...groups.keys()]) {
      if ((groups.get(key)?.length || 0) < 2) groups.delete(key);
    }
    if (!groups.size) return reportRows;

    const lastRowId = new Map<string, string>();
    for (const [key, rows] of groups) lastRowId.set(key, rows[rows.length - 1].id);

    const out: LedgerVoucherRow[] = [];
    const emitted = new Set<string>();
    for (const row of reportRows) {
      const key = receiptKeyOfRow(row);
      const group = key ? groups.get(key) : undefined;
      if (!key || !group) {
        out.push(row);
        continue;
      }
      if (lastRowId.get(key) !== row.id || emitted.has(key)) continue;
      emitted.add(key);
      const primary =
        group.find((r) => r.type === 'payment') ||
        group.find((r) => r.type === 'advance_allocation') ||
        group[0];
      const debit = group.reduce((sum, r) => sum + r.debit, 0);
      const credit = group.reduce((sum, r) => sum + r.credit, 0);
      out.push({
        ...primary,
        debit,
        credit,
        balance: row.balance,
        voucherGroup: { key, rows: group, net: credit - debit, debit, credit },
      });
    }
    return out;
  }, [reportRows, paymentSlices, receiptIndex]);

  /* One line of a receipt's unfolded detail, in the same wording as the
     voucher list: the invoice it adjusted, or the advance credit it kept. */
  const ledgerVoucherLine = (entry: LedgerReportRow): VoucherLineView => {
    const isDebit = entry.debit > 0;
    const amount = isDebit ? entry.debit : entry.credit;
    const direction = isDebit ? 'debit' : entry.credit > 0 ? 'credit' : 'memo';
    let label =
      entry.relatedInvoiceNumber || entry.allocations?.[0]?.invoiceNumber || '';
    if (entry.type === 'advance_payment') {
      label = 'Advance credit';
    } else if (entry.type === 'advance_allocation') {
      label = label ? `Advance applied · ${label}` : 'Advance applied';
    } else if (!label) {
      label = entry.type === 'payment' ? 'Payment received' : entry.typeLabel || 'Posting';
    }
    return {
      id: entry.id,
      label,
      detail: entry.type === 'advance_payment' ? entry.voucherNumber : undefined,
      amount,
      direction,
    };
  };

  /* Long ledgers stay fully available (so totals and exports never truncate),
     while `ledger-row-virtual` lets the browser skip layout/paint for rows
     outside the viewport. This is the browser-native form of row virtualization
     and keeps the real <table> semantics screen readers rely on. */

  // Helper to format narration and determine entry category
  /**
   * A Paid / Partial / Unpaid badge for an invoice ledger row, or null for
   * every other entry type.
   *
   * The badge is the invoice's settlement NOW, from the money on file — the
   * same reading the invoice table and the printed invoice use. It must not be
   * replayed to the row's own date: a ledger row is dated the day the invoice
   * was RAISED, so an as-of-a-week-ago reading labels every settled invoice
   * "Unpaid" with its full value outstanding. The stored `payment_status` is
   * still ignored, because it drifts after a credit note or a corrected
   * payment while the balance does not.
   *
   * Nothing renders for payment rows: a payment IS the act of settling, so
   * labelling it "Paid" would be circular.
   */
  const settlementBadge = (entry: LedgerReportRow) => {
    if (entry.type !== 'invoice') return null;
    const inv = invoiceForRow(entry);
    if (!inv) return null;

    const settlement = settlementOf(inv);
    const balance = settlement.balance;
    const label = SETTLEMENT_LABEL[settlement.status];
    const tone =
      balance <= 0
        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
        : settlement.status === 'partial'
          ? 'bg-amber-50 text-amber-700 border-amber-200'
          : 'bg-rose-50 text-rose-700 border-rose-200';
    const title =
      balance <= 0
        ? `Settled in full${settlement.credited > 0 ? ' (net of credit notes)' : ''}`
        : `Outstanding ${formatPKR(balance)}`;

    const paidOn = balance <= 0 ? settlement.paidOn : undefined;

    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span
          className={`inline-flex items-center text-[11px] font-bold uppercase tracking-wider px-2 py-0.5 rounded border ${tone}`}
          title={title}
        >
          {label}
        </span>
        {paidOn && (
          <span className="text-[10px] font-semibold text-emerald-700 whitespace-nowrap">
            Paid on {formatDate(paidOn)}
          </span>
        )}
      </span>
    );
  };

  /** Case facts shown in the compact detail box under an invoice row. */
  /* Oldest receipt first, the order the capsule lists them in. */
  const receiptOrder = (a: PaymentRecord, b: PaymentRecord) =>
    String(a.payment_date || '').localeCompare(String(b.payment_date || '')) ||
    String(a.payment_number || '').localeCompare(String(b.payment_number || ''));

  /* Each invoice's receipts, sorted ONCE per register change instead of on
     every row: "Paid as" reads the last one and the receipt list reads all. */
  const paymentsByInvoice = useMemo(() => {
    const map = new Map<string, PaymentRecord[]>();
    for (const inv of invoices || []) {
      map.set(inv.id, [...(inv.payments || [])].sort(receiptOrder));
    }
    return map;
  }, [invoices]);

  const receiptsForInvoice = (inv: Invoice): PaymentRecord[] =>
    paymentsByInvoice.get(inv.id) ?? [...(inv.payments || [])].sort(receiptOrder);

  /* The receipt that settled (or last paid) the invoice, for the "Paid as"
     fact in its box: method and the reference typed on that receipt. */
  const latestPaymentFor = (inv: Invoice) => {
    const receipts = receiptsForInvoice(inv);
    return receipts[receipts.length - 1];
  };

  /**
   * HOW the invoice was paid: the receipt's method and the reference typed on
   * it — nothing else.
   *
   * The status and any money belong to the pill under the box. Printing them
   * here too made the row say "Unpaid" twice and carried a running "PKR …
   * outstanding" figure that the money columns already answer.
   */
  const methodLabel = (raw?: string): string =>
    raw ? (raw === 'advance' ? 'Advance credit' : raw[0].toUpperCase() + raw.slice(1)) : '';

  const paidAsFor = (entry: LedgerReportRow): string | undefined => {
    if (entry.type !== 'invoice') return undefined;
    const inv = invoiceForRow(entry);
    if (!inv) return undefined;
    const receipt = latestPaymentFor(inv);
    return [methodLabel(receipt?.payment_method), paymentReferenceLabel(receipt?.reference_number)]
      .filter(Boolean)
      .join(' · ') || undefined;
  };

  /**
   * EVERY receipt against the invoice, oldest first, as `date · method · ref ·
   * amount` — or undefined when there is at most one.
   *
   * A part-paid invoice was described by its LATEST receipt only, so an invoice
   * settled by three receipts named one and the other two vanished from the
   * statement an auditor reads. Only multi-receipt invoices need the list: one
   * receipt is fully described by the capsule's "Paid as" row.
   */
  const receiptsFor = (entry: LedgerReportRow): string[] | undefined => {
    if (entry.type !== 'invoice') return undefined;
    const inv = invoiceForRow(entry);
    if (!inv) return undefined;
    const receipts = receiptsForInvoice(inv);
    if (receipts.length < 2) return undefined;
    return receipts.map((receipt) =>
      [
        receipt.payment_date ? formatDate(receipt.payment_date) : '',
        methodLabel(receipt.payment_method),
        paymentReferenceLabel(receipt.reference_number),
        formatPKR(receipt.amount || 0),
      ]
        .filter(Boolean)
        .join(' · '),
    );
  };

  /* The capsule rows come from the shared builder so the screen and the
     exported PDF print the same block, in the same order, with the same
     labels — the operator asked for the paper to match the preview. */
  const caseDetailsFor = (entry: LedgerReportRow): { label: string; value: string }[] => {
    if (entry.type !== 'invoice') return [];
    return ledgerCaseCapsule(entry, paidAsFor(entry), receiptsFor(entry));
  };

  /**
   * The pill the row shows under its capsule — the same word on screen and on
   * paper, plus the paid date only when the invoice is settled in full.
   */
  const settlementPillFor = (entry: LedgerReportRow): SettlementPill | undefined => {
    if (entry.type !== 'invoice') return undefined;
    const inv = invoiceForRow(entry);
    if (!inv) return undefined;
    const settlement = settlementOf(inv);
    return settlementPill(
      settlement.status,
      settlement.paidOn ? formatDate(settlement.paidOn) : undefined,
    );
  };

  /**
   * The report rows PLUS the facts only the register holds — the receipt's
   * method and reference, its full receipt list, the settlement pill.
   *
   * Built once and handed to the screen and all three exports, so the paper,
   * the sheet and the preview are the same statement rather than three
   * reconstructions that can disagree. The CSV and the workbook used to read
   * the raw rows and silently dropped every one of these facts.
   */
  const statementRows = useMemo(
    () =>
      reportRows.map((row) => ({
        ...row,
        paidAs: paidAsFor(row),
        receipts: receiptsFor(row),
        settlement: settlementPillFor(row),
      })),
    // The decorated facts are derived from the invoices the report was built
    // from, so a change in either side has to rebuild the row set.
    [reportRows, invoices],
  );

  const statementMeta = () => {
    const clinicLabel = selectedClinic!.name;
    const periodLabel = startDate || endDate
      ? `${startDate || 'Beginning'} → ${endDate || 'Present'}`
      : 'All Time';
    return {
      clinicLabel,
      periodLabel,
      labName: brandingSettings?.lab_name || brandingSettings?.appName || 'Dental Lab',
      caseFilterLabel: caseFilter.trim() || undefined,
      accountName: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.name,
      accountCode: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE.code,
      generatedOn: todayISO(),
    };
  };

  const ledgerFileBase = (clinicLabel: string) =>
    `Ledger_${clinicLabel.replace(/\s+/g, '_')}${caseFilter.trim() ? `_${caseFilter.trim().replace(/\s+/g, '_')}` : ''}_${todayISO()}`;

  const buildStatement = async () => {
    const meta = statementMeta();
    /* The capsule's "Paid as" and the settlement badge are facts only the
       register holds (payment rows, the case record), so they travel WITH the
       rows instead of being guessed by the PDF builder. */
    const result = await buildLedgerReportPdfAsync(statementRows, summary, meta);
    return { fileName: `${ledgerFileBase(meta.clinicLabel)}.pdf`, pdf: result.pdf };
  };

  const canExport = can(user, 'reports:export');
  /* The export control stays clickable: a disabled button cannot explain
     itself. Clicking without the permission says why and exports nothing. */
  const requireExport = (): boolean => {
    if (canExport) return true;
    setExportNotice({ kind: 'error', text: deniedTooltip });
    return false;
  };

  /* Renders the statement and puts it wherever the operator chooses.
     `label` only shapes the file-type description in the chooser, so the
     window reads correctly. */
  const saveStatement = async (label: string) => {
    if (!requireExport()) return;
    /* Used to be a bare `return`. With the button also `disabled`, pressing
       Export PDF with no clinic chosen produced no file, no message and no
       visible change at all — indistinguishable from a broken export. */
    if (!selectedClinic) {
      setExportNotice(NEEDS_CLINIC);
      return;
    }
    if (isExportingPdf) return;
    setExportNotice(null);
    setIsExportingPdf(true);
    try {
      const { fileName, pdf } = await buildStatement();
      const outcome = await downloadPdf(fileName, pdf, label);

      /* Only the unhappy paths are announced. A successful save is confirmed by
         the chooser the operator just dismissed — a banner repeating it was
         clutter the operator asked to lose. Cancelling says nothing, which is
         right: they chose that. */
      if (outcome.status === 'error') {
        setExportNotice({
          kind: 'error',
          text: `Could not save the PDF: ${outcome.message}`,
        });
      }
    } catch (e) {
      console.error('Error building the ledger PDF:', e);
      setExportNotice({
        kind: 'error',
        text: `Could not export the ledger: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleExportPDF = () => saveStatement('PDF document');

  const settlementLabels = () => {
    const settlementByRow: Record<string, string> = {};
    for (const row of reportRows) {
      if (row.type !== 'invoice') continue;
      const inv = invoiceForRow(row);
      if (!inv) continue;
      const settlement = settlementOf(inv);
      settlementByRow[row.id] = settlement.status === 'paid'
        ? `${SETTLEMENT_LABEL.paid}${settlement.paidOn ? ` on ${settlement.paidOn}` : ''}`
        : `${SETTLEMENT_LABEL[settlement.status]} - ${formatPKR(settlement.balance)} outstanding`;
    }
    return settlementByRow;
  };

  const exportMeta = () => {
    const meta = statementMeta();
    return {
      clinicLabel: meta.clinicLabel,
      periodLabel: meta.periodLabel,
      accountLabel: `${meta.accountCode} · ${meta.accountName}`,
      generatedOn: meta.generatedOn,
    };
  };

  const handleExportCSV = async () => {
    if (!requireExport()) return;
    if (!selectedClinic) {
      setExportNotice(NEEDS_CLINIC);
      return;
    }
    if (isExportingCsv) return;
    setExportNotice(null);
    setIsExportingCsv(true);
    try {
      const meta = exportMeta();
      const rows = buildLedgerCsvRows(statementRows, summary, { ...meta, settlementByRow: settlementLabels() });
      const outcome = await saveCSV(`${ledgerFileBase(meta.clinicLabel)}.csv`, rows);
      if (outcome.status === 'error') {
        setExportNotice({ kind: 'error', text: `Could not save the CSV: ${outcome.message}` });
      }
    } catch (e) {
      console.error('Error building the ledger CSV:', e);
      setExportNotice({
        kind: 'error',
        text: `Could not export the ledger CSV: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setIsExportingCsv(false);
    }
  };

  const handleExportXlsx = async () => {
    if (!requireExport()) return;
    if (!selectedClinic) {
      setExportNotice(NEEDS_CLINIC);
      return;
    }
    if (isExportingXlsx) return;
    setExportNotice(null);
    setIsExportingXlsx(true);
    try {
      const meta = exportMeta();
      const bytes = buildLedgerXlsx(statementRows, summary, { ...meta, settlementByRow: settlementLabels() });
      const outcome = await saveLedgerXlsx(`${ledgerFileBase(meta.clinicLabel)}.xlsx`, bytes);
      if (outcome.status === 'error') {
        setExportNotice({ kind: 'error', text: `Could not save the Excel workbook: ${outcome.message}` });
      }
    } catch (e) {
      console.error('Error building the ledger workbook:', e);
      setExportNotice({
        kind: 'error',
        text: `Could not export the ledger workbook: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setIsExportingXlsx(false);
    }
  };

  if (!can(user, 'ledger:view')) {
    return (
      <div className="p-6 text-center text-slate-500 text-sm">
        <p className="font-semibold text-slate-700 mb-1">Insufficient permission</p>
        <p className="text-xs">The general ledger is available to Super Admin and Audit Checker roles only.</p>
      </div>
    );
  }

  /* Quick ranges. Each one sets BOTH ends of the window, so a preset cannot
     leave a stale half behind — the bug the old single-date controls invited. */
  const today = todayISO();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const thisMonthStart = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`;
  const prevMonth = new Date(now.getFullYear(), now.getMonth(), 0);
  const lastMonthStart = `${prevMonth.getFullYear()}-${pad2(prevMonth.getMonth() + 1)}-01`;
  const lastMonthEnd = `${prevMonth.getFullYear()}-${pad2(prevMonth.getMonth() + 1)}-${pad2(prevMonth.getDate())}`;
  const ALL_TIME_START = '2000-01-01';

  return (
    <div className="ds-ledger space-y-6 print-page">
      {/* SCOPE BAR — what the rows below actually are.

          The filters scroll away on a long ledger, and then row 200 has no
          visible answer to "which clinic, which period". This pins it, and the
          presets set both ends of the window at once. */}
      <ScopeBar
        chips={[
          {
            label: 'Clinic',
            value: lockedClinicId
              ? (labs.find((l) => l.id === lockedClinicId)?.name ?? 'This clinic')
              /* There is no consolidated mode: with no clinic the ledger is
                 empty and the preview asks for one. "All clinics" promised a
                 total the screen cannot show. */
              : selectedClinic?.name ?? 'No clinic',
          },
          { label: 'Period', value: startDate === endDate ? startDate : `${startDate} → ${endDate}` },
          { label: 'Entries', value: String(reportRows.length) },
        ]}
      >
        <button
          type="button"
          className="ds-scope-preset"
          aria-pressed={startDate === thisMonthStart && endDate === today}
          onClick={() => {
            setStartDate(thisMonthStart);
            setEndDate(today);
          }}
        >
          This month
        </button>
        <button
          type="button"
          className="ds-scope-preset"
          aria-pressed={startDate === lastMonthStart && endDate === lastMonthEnd}
          onClick={() => {
            setStartDate(lastMonthStart);
            setEndDate(lastMonthEnd);
          }}
        >
          Last month
        </button>
        <button
          type="button"
          className="ds-scope-preset"
          aria-pressed={startDate === ALL_TIME_START}
          onClick={() => {
            setStartDate(ALL_TIME_START);
            setEndDate(today);
          }}
        >
          All time
        </button>
      </ScopeBar>

      {/* SEARCH-FIRST FILTER ROW: clinic picker → date picker → preview */}
      <div className="ledger-card p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center gap-3">
{/* Clinic picker — the shared searchable dropdown. It replaced a local copy
              that had drifted from the batch print dialog's; one component now
              serves both, so the two cannot disagree on how a clinic is found.
              Hidden when the ledger is embedded in a clinic's own page. */}
          {!lockedClinicId && (
            <ClinicPicker
              clinics={labs}
              value={selectedClinicId || null}
              onChange={setPickedClinicId}
              tone="blue"
              compact
              className="flex-1 min-w-[220px]"
            />
          )}

          {/* The Case / Job / Invoice # box is gone.

              It was a second, narrower search sitting beside the date picker,
              and it had become the thing an operator reached for expecting the
              main search bar — which is the wide one above, already covering
              case number, invoice number, doctor, patient, clinic, amounts and
              receipts. Two search boxes with different reach on one screen is a
              coin toss every time.

              `caseFilter` remains in state and still scopes the query; with no
              input it is simply always empty, i.e. the ledger shows every case
              for the chosen clinic and period. Left wired rather than ripped
              out because it participates in the export's `caseFilterLabel`. */}

          {/* Shared date picker */}
          <div className="shrink-0">
            <DatePickerRange
              from={startDate}
              to={endDate}
              onChange={(f, t) => {
                setStartDate(f);
                setEndDate(t);
                  }}
            />
          </div>

          {/* PDF Export Button — real vector document, not a screenshot

              NOT disabled without a clinic. It was, and a disabled control
              cannot be clicked and cannot explain itself: the operator pressed
              Export PDF, nothing happened, and the only clue was a tooltip they
              have to already be hovering to see. It now always responds, and
              says what it needs. */}
          <button
            type="button"
            onClick={handleExportPDF}
            title={canExport ? 'Download ledger statement as PDF (selectable text, real pages)' : deniedTooltip}
            aria-label="Download ledger statement as PDF"
            aria-busy={isExportingPdf}
            className="shrink-0 py-2.5 px-4 ds-glass-pill font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer"
          >
            <FileDown className="w-4 h-4" />
            <span>{isExportingPdf ? 'Building PDF…' : 'Export PDF'}</span>
          </button>

          <button
            type="button"
            onClick={handleExportCSV}
            title={canExport ? 'Download the same ledger rows as an Excel-ready CSV' : deniedTooltip}
            aria-label="Download ledger as CSV for Excel"
            aria-busy={isExportingCsv}
            className="shrink-0 py-2.5 px-4 ds-glass-pill font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>{isExportingCsv ? 'Building CSV…' : 'Export CSV'}</span>
          </button>

          <button
            type="button"
            onClick={handleExportXlsx}
            title={canExport ? 'Download a formatted Excel workbook with Ledger and Summary sheets' : deniedTooltip}
            aria-label="Download ledger as an Excel workbook"
            aria-busy={isExportingXlsx}
            className="shrink-0 py-2.5 px-4 ds-glass-pill font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>{isExportingXlsx ? 'Building Excel…' : 'Export Excel'}</span>
          </button>

          {/* The Print button was removed here at the operator's request. The
              preview opened below is the document, and the browser's own print
              (Ctrl+P) prints it; a second button that opened the same dialog was
              one more way to reach the same place. */}

          {/* Failures only.

              There was a green "saved" banner naming the file. It was added
              because, before the chooser existed, a save happened invisibly and
              the operator had no way to know where it went. Now the OS chooser
              IS that confirmation — they pick the location and dismiss the
              window. Repeating it on the page afterwards is noise on top of the
              thing they just acknowledged, and it was removed on request.
              Errors and the missing-clinic prompt stay: those are the cases
              where the operator would otherwise be left guessing. */}
          {exportNotice && (
            <div
              role="status"
              className={`lg:col-span-12 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                exportNotice.kind === 'error'
                  ? 'bg-rose-50 border-rose-200 text-ink-danger'
                  : 'bg-amber-50 border-amber-200 text-amber-800'
              }`}
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="min-w-0 break-words">{exportNotice.text}</span>
              <button
                type="button"
                onClick={() => setExportNotice(null)}
                className="ml-auto shrink-0 opacity-60 hover:opacity-100 cursor-pointer"
                aria-label="Dismiss export message"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Credit reconciliation — opens the wizard listing every receipt or
              credit the invoice module is not claiming. Always responds: with
              no clinic picked it says so, like the export buttons, rather than
              sitting disabled and unexplained. */}
          <button
            type="button"
            onClick={() => {
              if (!selectedClinic) {
                setExportNotice(NEEDS_CLINIC);
                return;
              }
              setIsReconcileOpen(true);
            }}
            title="List receipts and credits not tied to an invoice, then allocate or re-date them"
            aria-label="Open credit reconciliation wizard"
            className="shrink-0 py-2.5 px-4 ds-glass-pill font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer"
          >
            <Scale className="w-4 h-4" />
            <span>Reconcile credit</span>
            {unlinkedCreditCount > 0 && (
              <span className="rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
                {unlinkedCreditCount}
              </span>
            )}
          </button>

          {/* Preview Button */}
          <button
            type="button"
            onClick={() => setIsPreviewActive(true)}
            className="shrink-0 py-2.5 px-4 ds-glass-pill font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer"
          >
            <Eye className="w-4 h-4" />
            <span>Preview</span>
          </button>
        </div>

      </div>

      {/* PREVIEW CONTAINER — hidden until Preview clicked; shows an
          empty-state until a clinic is picked (no consolidated mode). */}
      {isPreviewActive && (
        <div className="space-y-4 print-flow">
          {!selectedClinic ? (
            <div className="ledger-empty p-12 text-center">
              <Building2 className="mx-auto mb-2 w-8 h-8 text-slate-300" />
              <p className="text-sm font-bold text-slate-600">Select a clinic to view its ledger</p>
              <p className="text-xs text-ink-muted mt-1">Pick a clinic above to load its transactions.</p>
            </div>
          ) : (
        <>
          {/* Selected Clinic Banner if specific clinic chosen */}
          {/* Selected Clinic Banner if specific clinic chosen */}
          {selectedClinic && (
            <div className="ledger-strip ds-glass-card p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 font-bold flex items-center justify-center text-xs">
                  {String(selectedClinic.name || 'CL').slice(0, 2).toUpperCase()}
                </div>
                <div>
                  <span className="font-bold text-slate-900 text-sm">{selectedClinic.name}</span>
                  <div className="text-[11px] text-slate-500 flex items-center gap-2">
                    {selectedClinic.doctor_name && <span>Doctor: {formatDoctorName(selectedClinic.doctor_name)}</span>}
                    {selectedClinic.phone && <span>• Tel: {selectedClinic.phone}</span>}
                    {selectedClinic.address && <span>• {selectedClinic.address}</span>}
                  </div>
                </div>
              </div>
              <div className="text-right">
                <span className="text-[11px] font-bold text-slate-500 uppercase block">Statement Period</span>
                <span className="font-semibold text-slate-800">
                  {startDate || 'Beginning'} &rarr; {endDate || 'Present'}
                </span>
              </div>
            </div>
          )}

          {/* THE GENERAL LEDGER PREVIEW TABLE */}
          <div className="ledger-card overflow-hidden">
            <div className="ledger-inset p-4 border-b border-ds-line flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  Ledger Transactions Preview
                </h3>
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                  {reportRows.length} entries
                </span>
              </div>
              <div className="text-[11px] text-slate-500">
                Oldest first · ordered by posting time, closing balance on the last line
              </div>
            </div>

            {/* DataTable owns the <thead>, the ds-th header row and the scroll
                wrapper; the card above stays put. The <tfoot> totals stay inside
                the real table so their cells line up with the columns above. */}
            <DataTable<LedgerVoucherRow>
              data={voucherRows}
              virtualize={{ rowHeight: 96, overscan: 6, maxHeight: '70vh' }}
              rowKey={(row) => row.id}
              onRowClick={(row) => {
                /* A receipt row unfolds into its postings; everything else
                   keeps its existing drill-down. */
                if (row.voucherGroup) {
                  const key = row.voucherGroup.key;
                  setExpandedVouchers((prev) =>
                    prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
                  );
                  return;
                }
                const adjustment = adjustmentForRow(row);
                if (adjustment) {
                  setAdjustmentToEdit(adjustment);
                  return;
                }
                /* One voucher row → its receipt, listing every invoice it
                   adjusted. Chips inside the row stop propagation, so reading
                   and editing stay separate clicks. */
                const voucher = voucherForRow(row);
                if (voucher) setReceiptPayment(voucher.payment);
              }}
              emptyState={
                <div className="py-12 text-center text-slate-500">
                  <div className="w-12 h-12 mx-auto rounded-full bg-slate-100 text-ink-body flex items-center justify-center mb-3">
                    <FileSpreadsheet className="w-6 h-6" />
                  </div>
                  <p className="text-sm font-bold text-slate-800">No ledger entries found</p>
                  <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
                    There are no recorded case invoices or payments for the selected clinic and date filter. Try selecting 'All Time' or choosing another clinic.
                  </p>
                </div>
              }
              tfoot={
                /* Period activity totals only — the closing balance is the
                    final line of the statement, below everything else.

                    This was passed through `footer` wrapped in its own
                    one-row `<table>`, because `footer` renders AFTER `</table>`
                    and a bare `<tfoot>` out there is invalid markup. That
                    second table laid its columns out independently of the
                    columns above, so the totals drifted out of alignment. The
                    `tfoot` prop puts it back inside the real table. */
                reportRows.length > 0 ? (
                  <tr className="bg-slate-100/90 border-t-2 border-slate-300 font-bold text-xs text-slate-900">
                    <td colSpan={3} className="py-3.5 px-4 text-right uppercase tracking-wider font-bold">
                      Total Period Activity:
                    </td>
                    <td className="py-3.5 px-3 text-right font-bold font-mono text-blue-900 whitespace-nowrap">
                      {formatPKR(summary.totalDebits)}
                    </td>
                    <td className="py-3.5 px-3 text-right font-bold font-mono text-emerald-700 whitespace-nowrap">
                      {formatPKR(summary.totalCredits)}
                    </td>
                    <td className="py-3.5 px-4 text-right text-ink-muted whitespace-nowrap">—</td>
                  </tr>
                ) : null
              }
              columns={[
                {
                  header: 'Date',
                  className: 'w-[82px] py-2.5 px-2 align-top font-mono text-[10.5px] text-slate-700 whitespace-nowrap font-medium',
                  render: (row) => <span>{row.dateLabel || row.date || '-'}</span>,
                },
                {
                  header: 'Voucher / Case',
                  className: 'w-[150px] py-2.5 px-2 align-top',
                  render: (row) => {
                    const voucher = voucherForRow(row);
                    const inv = invoiceForRow(row);
                    const adj = adjustmentForRow(row);
                    const c = row.caseNumber
                      ? cases.find((x) => x.id === row.caseId) || cases.find((x) => x.case_number === row.caseNumber)
                      : undefined;
                    let voucherEl: React.ReactNode;
                    if (voucher) {
                      voucherEl = (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setVoucherToEdit(voucher); }}
                          title="Open this payment voucher — amount, method, date, reference — edit or delete it"
                          aria-label={'Open ' + (voucher.payment.payment_number || 'payment') + ' voucher'}
                          className="inline-block max-w-full font-mono text-[10px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-1.5 py-0.5 whitespace-nowrap hover:bg-emerald-100 transition-colors cursor-pointer"
                        >
                          {voucher.payment.payment_number || row.voucherNumber}
                        </button>
                      );
                    } else if (adj) {
                      voucherEl = (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setAdjustmentToEdit(adj); }}
                          title="Open this adjustment — reason, amount, date — edit or delete it"
                          aria-label={'Open adjustment ' + (adj.adjustment_number || row.voucherNumber)}
                          className="inline-block max-w-full font-mono text-[10px] font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5 whitespace-nowrap hover:bg-amber-100 transition-colors cursor-pointer"
                        >
                          {adj.adjustment_number || row.voucherNumber}
                        </button>
                      );
                    } else if (inv) {
                      voucherEl = (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setSelectedDrawerInvoice(inv); }}
                          title="Open invoice — view, edit payments/adjustments, or void it"
                          aria-label={'Open invoice ' + inv.invoice_number}
                          className="inline-block max-w-full font-mono text-[10px] font-bold text-indigo-800 bg-indigo-50 border border-indigo-200 rounded px-1.5 py-0.5 whitespace-nowrap hover:bg-indigo-100 transition-colors cursor-pointer"
                        >
                          {inv.invoice_number}
                        </button>
                      );
                    } else {
                      voucherEl = <span className="font-mono text-[10px] font-bold text-slate-700 break-words">{row.voucherNumber || '—'}</span>;
                    }
                    return (
                      <div className="flex flex-col items-start gap-1">
                        {voucherEl}
                        {row.voucherGroup && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-slate-500">
                            {expandedVouchers.includes(row.voucherGroup.key) ? (
                              <ChevronDown className="w-3 h-3 shrink-0" />
                            ) : (
                              <ChevronRight className="w-3 h-3 shrink-0" />
                            )}
                            {row.voucherGroup.rows.length} postings
                          </span>
                        )}
                        {row.voucherGroup && row.clinicName && (
                          <span className="text-[10px] text-slate-500">{row.clinicName}</span>
                        )}
                        {row.caseNumber ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (c) setSelectedCaseForModalLocal(c);
                            }}
                            disabled={!c}
                            title={c ? 'Open case' : 'Case record not found'}
                            className="inline-block font-mono text-[10px] font-bold text-slate-700 bg-slate-100 border border-slate-200 rounded px-1.5 py-0.5 whitespace-nowrap hover:bg-slate-200 transition-colors cursor-pointer disabled:cursor-default disabled:hover:bg-slate-100"
                          >
                            {row.caseNumber}
                          </button>
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                      </div>
                    );
                  },
                },
                {
                  header: 'Narration',
                  className: 'w-[230px] py-2.5 px-2 align-top',
                  render: (row) => {
                    const details = caseDetailsFor(row);
                    const group = row.voucherGroup;
                    const isExpanded = group ? expandedVouchers.includes(group.key) : false;
                    return (
                    <div className="space-y-1.5">
                      {group ? (
                        <div>
                          <p className="whitespace-normal break-words text-[11.5px] leading-5 text-slate-700">
                            Receipt · {group.rows.length} postings · Net received{' '}
                            <span className="font-semibold">{formatPKR(group.net)}</span>
                          </p>
                          {isExpanded && <VoucherLineList lines={group.rows.map(ledgerVoucherLine)} />}
                        </div>
                      ) : row.type !== 'invoice' && (
                        <p className="whitespace-normal break-words text-[11.5px] leading-5 text-slate-700">
                          {row.bodyNarration || row.narration || row.notes || '—'}
                        </p>
                      )}
                      {details.length > 0 && (
                        <dl className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-md border border-slate-200 bg-slate-50/70 px-2 py-1 text-[10.5px] leading-4">
                          {details.map((d) => (
                            <div key={d.label} className="flex items-baseline gap-1 min-w-0">
                              <dt className="shrink-0 text-[9.5px] font-bold uppercase tracking-wide text-ink-muted after:content-[':']">
                                {d.label}
                              </dt>
                              <dd className="min-w-0 break-words text-[10.5px] text-slate-700">
                                {d.value}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5">
                        {row.clinicalMismatch && (
                          <span
                            className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-800"
                            title={'Invoice says ' + row.procedure + '; case record says ' + row.caseProcedure}
                          >
                            Check procedure
                          </span>
                        )}
                        {settlementBadge(row)}
                        {row.attachmentsCount ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const voucher = voucherForRow(row);
                              if (voucher) setReceiptPayment(voucher.payment);
                            }}
                            title={'Receipt ' + (voucherForRow(row)?.payment.payment_number || row.voucherNumber) + ' carries ' + row.attachmentsCount + ' attached slip(s); open the receipt to view them'}
                            aria-label={row.attachmentsCount + ' attachments on file'}
                            className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-bold text-slate-600 hover:bg-slate-50 cursor-pointer"
                          >
                            <Paperclip className="w-3 h-3" />
                            {row.attachmentsCount} attachment{row.attachmentsCount === 1 ? '' : 's'}
                          </button>
                        ) : null}
                        {row.paymentMethod && (
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            {row.paymentMethod}
                          </span>
                        )}
                      </div>
                    </div>
                    );
                  },
                },
                {
                  header: 'Debit (PKR)',
                  align: 'right',
                  className: 'w-[94px] py-2.5 px-2 align-top',
                  render: (row) =>
                    row.debit > 0 ? (
                      <span className="font-bold text-blue-900 font-mono whitespace-nowrap">{formatPKR(row.debit)}</span>
                    ) : (
                      <span className="text-ink-muted font-mono">-</span>
                    ),
                },
                {
                  header: 'Credit (PKR)',
                  align: 'right',
                  className: 'w-[94px] py-2.5 px-2 align-top',
                  render: (row) =>
                    row.credit > 0 ? (
                      <span className="font-bold text-emerald-700 font-mono whitespace-nowrap">{formatPKR(row.credit)}</span>
                    ) : (
                      <span className="text-ink-muted font-mono">-</span>
                    ),
                },
                {
                  header: 'Balance (PKR)',
                  align: 'right',
                  className: 'w-[108px] py-2.5 px-2 align-top whitespace-nowrap font-mono font-bold',
                  render: (row) => (
                    <span className={row.balance > 0 ? 'text-slate-900' : row.balance < 0 ? 'text-emerald-700' : 'text-slate-500'}>
                      {formatPKR(row.balance)}
                    </span>
                  ),
                },
              ]}            />

            {/* Final line of the statement: the closing balance, after the last
                chronologically ordered entry. */}
            <div className="ledger-foot flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div>
                <span className="block text-[11px] font-bold uppercase tracking-[0.18em] text-slate-500">
                  Closing Balance{startDate || endDate ? ` · ${startDate || 'Beginning'} → ${endDate || 'Present'}` : ''}
                </span>
                <span className="text-[11px] text-slate-500">
                  {summary.closingBalance > 0
                    ? 'Receivable from clinic'
                    : summary.closingBalance < 0
                    ? 'Advance credit held for clinic'
                    : 'Fully settled'}
                  {' · '}Opening {formatPKR(summary.openingBalance)} · Debits {formatPKR(summary.totalDebits)} · Credits {formatPKR(summary.totalCredits)}
                </span>
              </div>
              <span className="font-mono text-lg font-bold tracking-tight text-slate-900">
                {/* Magnitude + suffix, never "PKR -5,000 Cr". */}
                {formatPKR(Math.abs(summary.closingBalance))}{' '}
                {summary.closingBalance > 0 ? 'Dr' : summary.closingBalance < 0 ? 'Cr' : ''}
              </span>
            </div>
          </div>
        </>
          )}
        </div>
      )}

      {/* Reconciliation wizard: credit held outside any invoice, with the two
          honest corrections — allocate it, or move it to its real date. */}
      {isReconcileOpen && selectedClinic && (
        <CreditReconciliationWizard
          labId={selectedClinic.id}
          clinicName={selectedClinic.name}
          onClose={() => setIsReconcileOpen(false)}
        />
      )}

      {/* Case drill-down: ledger badge → real case record (same pattern as LabDetailModal) */}
      {selectedCaseForModal && (
        <CaseDetailModal
          initialCase={selectedCaseForModal}
          onClose={() => setSelectedCaseForModalLocal(null)}
        />
      )}

      {/* Reading a voucher is a click on its row; this is that receipt. It
          lists every invoice the one payment adjusted. */}
      {receiptPayment && (
        <PaymentReceiptModal
          payment={receiptPayment}
          onClose={() => setReceiptPayment(null)}
        />
      )}

      {/* The voucher a payment row carries: read, correct or delete it in place.
          Saving rebuilds the receipt's journal so the register, the general
          ledger and the printed invoice all move together. */}
      {voucherToEdit && (
        <EditPaymentModal
          isOpen={!!voucherToEdit}
          payment={voucherToEdit.payment}
          invoices={invoices}
          labId={voucherToEdit.payment.lab_id}
          onSave={(id, patch) => updatePaymentV2(id, patch)}
          onDelete={(payment) => setVoucherToDelete(payment)}
          onClose={() => setVoucherToEdit(null)}
        />
      )}

      {/* Delete a payment entry. Never the invoice: voiding one stays on the
          invoice table, where its issuance journal and retired number are the
          things being explained. */}
      <ConfirmDialog
        open={!!voucherToDelete}
        title={`Delete payment ${voucherToDelete?.payment_number || ''}`}
        consequences={[
          `${voucherToDelete?.lab_name || 'The clinic'}'s balance goes back up by ${(voucherToDelete?.amount || 0).toLocaleString()} PKR on the invoice it paid.`,
          'The receipt, its journal entry and any bank reconciliation item raised for it are removed.',
          'A PAYMENT_DELETED audit entry records who deleted it.',
        ]}
        confirmLabel="Delete Payment"
        onCancel={() => setVoucherToDelete(null)}
        onConfirm={() => {
          if (voucherToDelete) deletePaymentV2(voucherToDelete.id);
          setVoucherToDelete(null);
        }}
      />

      {/* Invoice drill-down: view, void, or correct its payments/adjustments. */}
      <InvoiceDetailDrawer
        isOpen={!!selectedDrawerInvoice}
        onClose={() => setSelectedDrawerInvoice(null)}
        invoice={selectedDrawerInvoice}
        attributedAdjustments={
          selectedDrawerInvoice
            ? adjustmentsByInvoice.get(selectedDrawerInvoice.id)
            : undefined
        }
        onOpenPaymentModal={(inv) => {
          setSelectedDrawerInvoice(null);
          setUnifiedModalLabId(inv.lab_id);
          setUnifiedModalInvoiceId(inv.id);
          setIsUnifiedRecordModalOpen(true);
        }}
        onOpenJournalModal={() => {}}
        onPrintInvoice={(inv) => setPrintModalInvoice(inv)}
        onViewReceipt={() => {}}
        onDeletePayment={(pay) => setVoucherToDelete(pay)}
        onEditAdjustment={(adj) => setAdjustmentToEdit(adj)}
        onDeleteAdjustment={(adj) => setAdjustmentToDelete(adj)}
        onVoidInvoice={(inv) => setVoidTarget(inv)}
        canVoid={canPost(user, 'invoice:void')}
        canEditAdjustments={canPost(user, 'credit:issue') || canPost(user, 'debit:issue') || canPost(user, 'refund:issue')}
        canDeleteAdjustments={canPost(user, 'payment:edit')}
      />

      {printModalInvoice && (
        <InvoiceStatementModal
          invoice={printModalInvoice}
          caseData={cases.find((c) => c.id === printModalInvoice.case_id) || null}
          cases={cases}
          onClose={() => setPrintModalInvoice(null)}
        />
      )}

      {isUnifiedRecordModalOpen && (
        <RecordTransactionModal
          isOpen={isUnifiedRecordModalOpen}
          onClose={() => {
            setIsUnifiedRecordModalOpen(false);
            setUnifiedModalLabId(undefined);
            setUnifiedModalInvoiceId(undefined);
          }}
          initialMode="payment"
          initialLabId={unifiedModalLabId}
          initialInvoiceId={unifiedModalInvoiceId}
        />
      )}

      {adjustmentToEdit && (
        <EditAdjustmentModal
          adjustment={adjustmentToEdit}
          onSave={(id, patch) => updateAccountAdjustment(id, patch)}
          onClose={() => setAdjustmentToEdit(null)}
        />
      )}

      <ConfirmDialog
        open={!!voidTarget}
        title={`Void invoice ${voidTarget?.invoice_number || ''}`}
        consequences={[
          `${voidTarget?.lab_name || 'The clinic'} will owe ${voidTarget ? (voidTarget.final_amount - (voidTarget.amount_paid || 0) - (voidTarget.credit_notes_total || 0)) : 0} PKR again.`,
          `Invoice ${voidTarget?.invoice_number || ''} leaves the register; its number is retired.`,
        ]}
        confirmLabel="Void Invoice"
        typedPhrase="VOID"
        onCancel={() => setVoidTarget(null)}
        onConfirm={() => {
          if (voidTarget) deleteInvoice(voidTarget.id);
          setVoidTarget(null);
          setSelectedDrawerInvoice(null);
        }}
      />

      <ConfirmDialog
        open={!!adjustmentToDelete}
        title={`Delete adjustment ${adjustmentToDelete?.adjustment_number || ''}`}
        consequences={['The adjustment is removed and its invoice effect reversed.']}
        confirmLabel="Delete Adjustment"
        onCancel={() => setAdjustmentToDelete(null)}
        onConfirm={() => {
          if (adjustmentToDelete) deleteAccountAdjustment(adjustmentToDelete.id);
          setAdjustmentToDelete(null);
        }}
      />
    </div>
  );
};
