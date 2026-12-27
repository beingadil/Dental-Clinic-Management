import { formatPKR } from '../../services/financeDomain';
import { invoiceBalanceDue, invoiceSettlementStatus, hasLivePayment } from '../../services/financeDomain';
import React, { useState, useMemo } from 'react';
import {
  useAppAuth, useAppBilling, useAppCases, useAppLabs,
  useAppActions, useAppToast,
} from '../../context/AppContext';
import { Invoice, PaymentRecord, AccountAdjustment, AdvancePayment } from '../../types';
import { downloadCSV } from '../../services/csvExport';
import { can, canPost, deniedTooltip } from '../../services/permissions';
import { ConfirmDialog } from '../common/ui';
import { InvoiceStatementModal } from './InvoiceStatementModal';
import { CaseJobSlipModal } from '../cases/CaseJobSlipModal';
import { PaymentProofModal } from './PaymentProofModal';
import { PaymentReceiptModal } from './PaymentReceiptModal';
import { invoiceMatchesSearch } from '../../services/invoiceSearch';
import { attributeAdjustmentsToInvoices } from '../../services/adjustmentAttribution';
import {
  buildUnifiedTransactions,
  filterUnifiedTransactions,
  transactionCsvRows,
  type UnifiedTransaction,
} from '../../services/transactionRegister';
import { receiptNumberOf, planLegacyAdjustmentRenumbering } from '../../services/ledgerDomain';
import { buildReceiptIndex, type ReceiptLine } from '../../services/receiptVouchers';
import { VoucherLineList } from './VoucherLineList';
import { RecordTransactionModal } from './RecordTransactionModal';
import { JournalEntryModal } from './JournalEntryModal';
import { InvoiceDetailDrawer } from './InvoiceDetailDrawer';
import EditPaymentModal from './EditPaymentModal';
import { EditAdjustmentModal } from './EditAdjustmentModal';
import { ClinicStatementModal } from './ClinicStatementModal';
import { PageHeader, EmptyState, DataTable, FilterBar, TabsNav, usePagination } from '../common/ui';
import { BILLING_TABS, labelOf, type BillingTab } from '../common/financeTabs';
import { getTodayStr } from '../../utils/dateUtils';
import { formatDoctorName } from '../../utils/doctorName';
import { findCaseForInvoice } from '../../services/ledgerCaseDetail';
import { Wallet, Download, Trash2, Pencil, FileSpreadsheet, ArrowDownLeft, RefreshCw, ChevronRight, ChevronDown, Receipt } from 'lucide-react';


/** One payment voucher = one receipt, even when it adjusted several invoices
    and kept the unapplied remainder as an advance deposit. */
interface BillingVoucher {
  id: string;
  number: string;
  receiptNumber?: string;
  date: string;
  clinic: string;
  labId: string;
  method: string;
  /** Net cash received: invoice slices plus the advance deposit of the receipt. */
  amount: number;
  invoices: { number: string; amount: number }[];
  slices: PaymentRecord[];
  advances: AdvancePayment[];
  lines: ReceiptLine[];
}

export const BillingView: React.FC = () => {
  const { user } = useAppAuth();
  const { invoices, allPayments, advancePayments, accountAdjustments, getLabFinancialSummary } = useAppBilling();
  const { cases } = useAppCases();
  const { labs } = useAppLabs();
  const { deleteInvoice, deletePaymentV2, updatePaymentV2, deleteAccountAdjustment, updateAccountAdjustment, renumberLegacyAdjustmentNumbers, updateLab } = useAppActions();
  const { showToast } = useAppToast();

  // Core navigation. Clinic accounts, the double-entry ledger, the audit
  // trail and the monthly report/statement archives are the read-only side of
  // the money — they live in Analytics & Reports. This module is money in.


  // Invoices tab filter states
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [clinicFilter, setClinicFilter] = useState<string>('all');
  // Invoice history window: the date picker sits on TODAY by default (it is the
  // range every cashier means when they open this screen). Yesterday's and older
  // invoices are reached by rewinding the picker; selecting All Time lists them
  // oldest first, like a ledger page.
  const [invFromDate, setInvFromDate] = useState<string>(getTodayStr());
  const [invToDate, setInvToDate] = useState<string>(getTodayStr());
  /* Two surfaces of the same money-in module: the payment vouchers, and the
     clinic-level credit/debit/opening documents that have no invoice row. */
  const [activeTab, setActiveTab] = useState<BillingTab>('invoices');

  // Finance 2.0 Unified & Inspection Modals
  const [selectedDrawerInvoice, setSelectedDrawerInvoice] = useState<Invoice | null>(null);
  const [journalModalRef, setJournalModalRef] = useState<string | null>(null);
  /* A payment entry queued for deletion. Deleting money needs the same room to
     explain itself that voiding an invoice gets — the invoice balance and the
     ledger both move. */
  const [paymentToDelete, setPaymentToDelete] = useState<PaymentRecord | null>(null);
  const [paymentGroupToDelete, setPaymentGroupToDelete] = useState<PaymentRecord[] | null>(null);
  /* The voucher being corrected. Reading one opens the receipt modal, which is a
     different intent from changing it. */
  const [voucherToEdit, setVoucherToEdit] = useState<PaymentRecord | null>(null);
  /* Adjustments live in the register below the invoice table: credit notes are
     clinic-level (FIFO across invoices), so a single row cannot own them. */
  const [adjustmentToEdit, setAdjustmentToEdit] = useState<AccountAdjustment | null>(null);
  const [adjustmentToDelete, setAdjustmentToDelete] = useState<AccountAdjustment | null>(null);
  /* Legacy-shaped voucher numbers (`CR-0001`) sitting beside year-formatted
     ones. Planned, never applied, until the preview is confirmed. */
  const [renumberPreviewOpen, setRenumberPreviewOpen] = useState(false);
  /* Clearing an opening balance removes a voucher from the ledger, so it goes
     through the same confirmation as any other money-document deletion. */
  const [openingToClear, setOpeningToClear] = useState<{
    labId: string;
    labName: string;
    voucher: string;
    amount: number;
  } | null>(null);

  /* One set of permission checks for the ledger-entry actions, used by both the
     new register and the invoice drawer. */
  const canEditAdjustments =
    canPost(user, 'credit:issue') || canPost(user, 'debit:issue') || canPost(user, 'refund:issue');
  const canDeleteAdjustments = canPost(user, 'payment:edit');
  const canEditClinic = can(user, 'clinic:edit');
  /* A voucher is a receipt: correcting or deleting one is a payment edit, and
     the row's controls must say so instead of accepting a click the command
     will silently deny (BILL-18). */
  const canEditVouchers = canPost(user, 'payment:edit');
  const renumberPlan = useMemo(() => {
    /* Preview exactly what the context command is allowed to change: the
       per-type issue permission that governs correcting that document. */
    const { changes } = planLegacyAdjustmentRenumbering(accountAdjustments || []);
    return {
      changes: changes.filter((c) =>
        c.type === 'debit_adjustment'
          ? canPost(user, 'debit:issue')
          : c.type === 'refund'
          ? canPost(user, 'refund:issue')
          : canPost(user, 'credit:issue'),
      ),
    };
  }, [accountAdjustments, user]);
  const [isUnifiedRecordModalOpen, setIsUnifiedRecordModalOpen] = useState<boolean>(false);
  /* Two things only: money against an invoice, or money held on account.
     Credit notes and refunds were removed from the recorder — see
     RecordTransactionModal.tsx for why — so the union narrows with them. */
  const [unifiedModalMode, setUnifiedModalMode] = useState<'payment' | 'advance_deposit'>('payment');
  const [unifiedModalLabId, setUnifiedModalLabId] = useState<string | undefined>(undefined);
  const [unifiedModalInvoiceId, setUnifiedModalInvoiceId] = useState<string | undefined>(undefined);
  const [clinicStatementModalId, setClinicStatementModalId] = useState<string | null>(null);



  const [printModalInvoice, setPrintModalInvoice] = useState<Invoice | null>(null);
  const [viewSlipCase, setViewSlipCase] = useState<any>(null);
  const [selectedProofPayment, setSelectedProofPayment] = useState<PaymentRecord | null>(null);
  const [selectedReceiptPayment, setSelectedReceiptPayment] = useState<{ payment: PaymentRecord; invoice?: Invoice } | null>(null);

  // Helper to determine if an invoice is overdue


  // Selected clinic financial summary and info
  const selectedLabSummary = useMemo(() => {
    if (clinicFilter === 'all') return null;
    return getLabFinancialSummary(clinicFilter);
  }, [clinicFilter, getLabFinancialSummary]);

  /* Which adjustments belong on each invoice row.
   *
   * Credit notes are clinic-level documents applied FIFO across open invoices,
   * so they are replayed here against the same clinic invoices to give each one
   * a home row. Debit adjustments and refunds carry no invoice effect; they are
   * parked on the clinic's oldest invoice so they can still be read, corrected
   * and deleted from the invoice module. Old rows need no migration — they are
   * attributed the moment they load. */
  const adjustmentsByInvoice = useMemo(
    () => attributeAdjustmentsToInvoices(invoices, accountAdjustments || []),
    [invoices, accountAdjustments],
  );

  // Filtered Invoices
  //
  // ONLY invoices that have been paid against appear here. An invoice becomes a
  // Billing row the moment a payment lands on it, which is what makes this
  // screen a record of vouchers rather than a wall of bills. Nothing is lost by
  // it: an invoice with no payment is something the operator goes to look for
  // while taking money, in Receive Payment → Invoice Allocations, which is
  // where a payment can actually be applied to it.
  //
  // A reversed payment does not count. It was undone, so the invoice is unpaid
  // again and belongs back in the allocation list, not on a screen of records.
  const filteredInvoices = useMemo(() => {
    return invoices.filter((inv) => {
      // A credit note is money against the invoice too, so an invoice settled
      // only by credit stays visible on the one screen that can correct it.
      // The same goes for an invoice whose only money document is a
      // clinic-level adjustment landed on it.
      if (
        !hasLivePayment(inv) &&
        !(inv.credit_notes_total || 0) &&
        !adjustmentsByInvoice.has(inv.id)
      ) {
        return false;
      }

      // Date range on the billing day (created_at is 'YYYY-MM-DD HH:mm')
      const day = (inv.created_at || '').slice(0, 10);
      if (invFromDate && (!day || day < invFromDate)) return false;
      if (invToDate && (!day || day > invToDate)) return false;

      // Clinic filter
      if (clinicFilter !== 'all' && inv.lab_id !== clinicFilter) {
        return false;
      }

      // Search — every field of the invoice, not just its numbers and names.
      if (!invoiceMatchesSearch(inv, searchTerm)) return false;

      return true;
    });
  }, [invoices, clinicFilter, searchTerm, invFromDate, invToDate, adjustmentsByInvoice]);

  /* All Time is read like a ledger page: oldest first, newest last. Any picked
     window (today, this month…) keeps the store's natural order. The sort runs
     on the fresh filter array, never on the store itself. */
  const sortedFilteredInvoices = useMemo(() => {
    if (invFromDate || invToDate) return filteredInvoices;
    return [...filteredInvoices].sort((a, b) =>
      String(a.created_at || '').localeCompare(String(b.created_at || '')),
    );
  }, [filteredInvoices, invFromDate, invToDate]);

  /* One row per payment voucher, not per invoice. A 150,000 payment that
     adjusted two invoices is ONE voucher of 150,000; clicking it opens the
     receipt listing the invoices it adjusted. The invoice slices are grouped
     back by their shared receipt (PAY-YYYY-NNNN-1, -2, … and the ADV-… deposit
     the same receipt kept as unapplied credit). */
  const receiptIndex = useMemo(
    () => buildReceiptIndex({ invoices, advancePayments }),
    [invoices, advancePayments],
  );

  const allVouchers = useMemo<BillingVoucher[]>(() => {
    return receiptIndex.vouchers.map((v) => {
      const primary = v.slices[0];
      return {
        id: v.key,
        number: v.voucherNumber,
        receiptNumber: v.receiptNumber,
        date: v.date,
        clinic: v.labName,
        labId: v.labId,
        method: primary?.payment_method || v.advances[0]?.payment_method || '',
        amount: v.netReceived,
        invoices: v.slices.map((p) => ({ number: p.invoice_number || '', amount: p.amount || 0 })),
        slices: v.slices,
        advances: v.advances,
        lines: v.lines,
      };
    });
  }, [receiptIndex]);

  /* A receipt's postings stay folded into its one voucher row until the
     operator opens them: which invoice took how much, and how much went to
     advance credit. */
  const [expandedVouchers, setExpandedVouchers] = useState<string[]>([]);
  const toggleVoucher = (id: string) =>
    setExpandedVouchers((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const filteredVouchers = useMemo(() => {
    return allVouchers.filter((v) => {
      const day = (v.date || '').slice(0, 10);
      if (invFromDate && (!day || day < invFromDate)) return false;
      if (invToDate && (!day || day > invToDate)) return false;
      if (clinicFilter !== 'all' && v.labId !== clinicFilter) return false;
      if (searchTerm.trim()) {
        const hay = [v.number, v.clinic, ...v.invoices.map((i) => i.number), ...v.advances.map((a) => a.payment_number)].join(' ').toLowerCase();
        if (!hay.includes(searchTerm.trim().toLowerCase())) return false;
      }
      return true;
    }).sort((a, b) =>
      invFromDate || invToDate
        ? String(b.date).localeCompare(String(a.date))
        : String(a.date).localeCompare(String(b.date)),
    );
  }, [allVouchers, invFromDate, invToDate, clinicFilter, searchTerm]);

  /* Paged, not incrementally grown. Mounting 1000+ heavy rows froze scroll and
     search on volume datasets; the old render cap bounded the first paint but
     then kept stacking already-mounted rows into the same DOM. Paging swaps a
     page at a time, so the node count stays flat no matter the dataset size. */
  /* Vouchers are paged the same way — one row per receipt, not per invoice. */
  const {
    pageItems: visibleVouchers,
    pagination: vouchersPagination,
  } = usePagination(filteredVouchers, {
    initialPageSize: 50,
    resetKey: `${clinicFilter}|${searchTerm}|${invFromDate}|${invToDate}`,
  });

  /*
   * The voucher export's rows, built from every stored money document and
   * filtered by the SAME controls the invoice table uses.
   *
   * Two filter bands once sat on this page — one per table — and they disagreed
   * the moment either changed: filtering to one clinic left the register listing
   * every other clinic's receipts. One band, one query, one export.
   */
  // Build the full register only when the money collections change. Filtering
  // by the search box / date range / clinic is a separate, cheap pass, so a
  // keystroke no longer rebuilds every receipt, invoice and opening balance.
  const allRegisterTransactions = useMemo<UnifiedTransaction[]>(
    () => buildUnifiedTransactions({ allPayments, advancePayments, accountAdjustments, invoices, labs }),
    [allPayments, advancePayments, accountAdjustments, invoices, labs],
  );

  const registerTransactions = useMemo<UnifiedTransaction[]>(() => {
    return filterUnifiedTransactions(
      allRegisterTransactions,
      { search: searchTerm, fromDate: invFromDate, toDate: invToDate, clinicId: clinicFilter },
    );
  }, [allRegisterTransactions, searchTerm, invFromDate, invToDate, clinicFilter]);

  /* Payments have their own voucher table above. These are the other money
     documents — credit notes, debit adjustments, refunds and opening balances —
     which are clinic-level and so had no row here at all: a mistyped credit note
     could not be corrected or deleted from this module. They are NOT a second
     payments surface; no payment appears in this list. */
  const ledgerEntryRows = useMemo<UnifiedTransaction[]>(() => {
    return registerTransactions.filter(
      (txn) => txn.sourceType === 'adjustment' || txn.sourceType === 'opening',
    );
  }, [registerTransactions]);

  const {
    pageItems: visibleLedgerEntries,
    pagination: ledgerEntriesPagination,
  } = usePagination(ledgerEntryRows, {
    initialPageSize: 25,
    resetKey: `${clinicFilter}|${searchTerm}|${invFromDate}|${invToDate}`,
  });

  // B4/B10: both native confirm()s replaced by ConfirmDialog — a
  // ledger-reversing action needs room to explain consequences, and void
  // requires a typed phrase + the invoice:void permission (B3).
  const [voidTarget, setVoidTarget] = useState<Invoice | null>(null);
  // Export Invoices to CSV (B9: RFC-4180 quoting — clinics with commas/quotes
  // used to break rows under the old hand-rolled joiner)
  const handleExportInvoicesCSV = () => {
    const headers = ['Invoice #', 'Case #', 'Dental Clinic', 'Doctor', 'Material / Type', 'Final Amount (PKR)', 'Amount Paid (PKR)', 'Remaining (PKR)', 'Status', 'Due Date'];
    const rows = sortedFilteredInvoices.map(inv => [
      inv.invoice_number,
      inv.case_number,
      inv.lab_name,
      formatDoctorName(inv.doctor_name, ''),
      inv.case_type_name,
      inv.final_amount,
      inv.amount_paid || 0,
      invoiceBalanceDue(inv),
      invoiceSettlementStatus(inv).toUpperCase(),
      inv.due_date
    ]);
    void downloadCSV(`Dental_Solutions_Invoices_${getTodayStr()}`, [headers, ...rows]).then((outcome) => {
      if (outcome.status === 'error') showToast(`Could not save the CSV: ${outcome.message}`, 'error');
    });
  };

  /* Exports exactly what the register is showing — the same rows the operator
     can see, under the same filters. */
  const handleExportTransactionsCSV = () => {
    void downloadCSV(
      `Dental_Solutions_Transactions_${getTodayStr()}`,
      transactionCsvRows(registerTransactions),
    ).then((outcome) => {
      if (outcome.status === 'error') showToast(`Could not save the CSV: ${outcome.message}`, 'error');
    });
  };

  /* Open one voucher's official receipt. DB-loaded slices are stored without
     the canonical payment's allocations, but each slice knows its invoice +
     amount, so the trail is reconstructed from them. */
  const openReceipt = (v: BillingVoucher) => {
    const allocations = v.slices.map((s) => ({
      id: s.id,
      source_type: 'payment',
      source_id: s.id,
      source_ref: v.number,
      invoice_id: s.invoice_id || '',
      invoice_number: s.invoice_number || 'INV',
      amount: s.amount || 0,
      allocated_at: s.created_at || '',
      allocated_by: s.recorded_by || '',
    }));
    const canonical = {
      ...(v.slices[0] || v.advances[0]),
      payment_number: v.number,
      receipt_number: v.receiptNumber,
      amount: v.amount,
      allocations,
    } as PaymentRecord;
    setSelectedReceiptPayment({ payment: canonical });
  };

  return (
    <div className="ds-billing space-y-6 billing-module no-scrollbar">
      
      {/* Module Title and Unified Action Buttons Header */}
      <PageHeader
        title="Billing, Invoicing & Receivables"subtitle="Clinic invoices & payments register • Clinic accounts, ledger, audit trail and statement archives live under Analytics & Reports"
        breadcrumbs={[
          { label: 'Financial Hub' },
          {
            label: labelOf(BILLING_TABS, activeTab)
          }
        ]}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {/* The "Pay / Refund Clinic" button that used to open the recorder in
                refund mode is gone. Refund was money OUT and the operator removed
                it; a clinic holding advance credit now has it drawn down by later
                invoices (Clinic Credit Wallet) rather than paid back. */}
              <button
                type="button"
                onClick={() => {
                  setUnifiedModalInvoiceId(undefined);
                  setUnifiedModalLabId(clinicFilter !== 'all' ? clinicFilter : undefined);
                  setUnifiedModalMode('payment');
                  setIsUnifiedRecordModalOpen(true);
                }}
                className="px-4 py-2 ds-glass-pill active:scale-[0.98] font-semibold text-xs flex items-center gap-2 transition-all cursor-pointer"
              >
                <ArrowDownLeft className="w-4 h-4 shrink-0" />
                <span>
                  {selectedLabSummary && (selectedLabSummary.outstanding_balance || 0) > 0
                    ? `Receive Payment (${formatPKR(selectedLabSummary.outstanding_balance || 0)})`
                    : 'Receive Payment'}
                </span>
              </button>

            {/* Batch printing has its own module page under Billing & Invoices
                (sidebar → Print Invoices), so the duplicate entry point that
                used to sit in this header is gone. */}

            {clinicFilter !== 'all' && can(user, 'ledger:view') && (
              <button
                type="button"
                onClick={() => setClinicStatementModalId(clinicFilter)}
                className="ds-glass-pill active:scale-[0.98] font-semibold text-xs flex items-center gap-2 transition-all cursor-pointer"
                title="Open the official statement of account for the selected clinic"
              >
                <FileSpreadsheet className="w-4 h-4 text-indigo-600 shrink-0" />
                <span>Clinic Statement</span>
              </button>
            )}

            {/* The "Credit Note / Adjustment" button is gone. Issuing a credit note
                is a write-off decision, not a collection, and the operator removed
                it from the recorder. Credit notes already issued still show on the
                invoice drawer and still net off the balance. */}

          </div>
        }
      />

      <div className="space-y-5">

          {/* The two surfaces of the module. Both read the same filter band
              below, so one search/date/clinic query answers both tabs. */}
          <TabsNav
            tabs={[...BILLING_TABS]}
            activeTab={activeTab}
            onChange={setActiveTab}
            variant="contained"
          />

          {/* Search, Clinic Dropdown & Filter Controls */}
          <FilterBar
            search={{
              value: searchTerm,
              onChange: setSearchTerm,
              placeholder: 'Search patient, invoice #, case #, doctor, clinic, amount, receipt ref...',
            }}
            dateRange={{
              from: invFromDate,
              to: invToDate,
              onChange: (f, t) => {
                setInvFromDate(f);
                setInvToDate(t);
              },
            }}
            actions={
              <>
                {/* Invoices only exist on the first tab, so its export does not
                    sit beside a table of adjustments. The vouchers CSV is the
                    whole money-document feed and stays on both. */}
                {activeTab === 'invoices' && (
                  <button
                    onClick={handleExportInvoicesCSV}
                    className="px-3 py-1.5 ds-glass-pill text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-slate-500" />
                    <span>Export Invoices CSV</span>
                  </button>
                )}
                <button
                  onClick={handleExportTransactionsCSV}
                  className="px-3 py-1.5 ds-glass-pill text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-slate-500" />
                  {/* Named for what it now exports. It was "Transactions" because
                      the register below listed every money document; with the
                      register gone, the file is the vouchers. */}
                  <span>Export Vouchers CSV</span>
                </button>
              </>
            }
          />

          {/* Invoices Table */}
          {/* DataTable renders a BARE table — it no longer draws its own card,
              because every other table in the app already sits inside a card its
              view owns and adopting it card-in-card doubled the hairline, the shadow
              and fought the radius. The card stays here, where it always was. */}
          {activeTab === 'invoices' && (
          <div className="bill-plate ds-glass-card overflow-hidden">
          <DataTable<BillingVoucher>
            data={visibleVouchers}
            rowKey={(v) => v.id}
            onRowClick={(v) => {
              /* One receipt row: a click unfolds its postings (invoice lines +
                 advance credit). The receipt itself stays one click away in the
                 Actions cell. */
              if (v.lines.length > 1) toggleVoucher(v.id);
              else openReceipt(v);
            }}
            emptyState={
              <div className="p-6">
                <EmptyState
                  icon={Wallet}
                  title="No payment vouchers match the active filters"
                  description="Each row is one payment receipt. Widen the date range or clear the search to see more vouchers."
                  actionLabel="Reset Filters & Show All Dates"
                  onAction={() => {
                    setSearchTerm('');
                    setClinicFilter('all');
                    setInvFromDate('');
                    setInvToDate('');
                  }}
                />
              </div>
            }
            footer={vouchersPagination ?? undefined}
            columns={[
              {
                header: 'Voucher #',
                className: 'font-mono font-bold text-slate-900 whitespace-nowrap',
                render: (v: BillingVoucher) => (
                  <span className="inline-flex items-center gap-1 text-indigo-700" title="Click the row to unfold this voucher's postings">
                    {v.lines.length > 1 ? (
                      expandedVouchers.includes(v.id) ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                    ) : null}
                    {v.number}
                  </span>
                ),
              },
              {
                header: 'Dental Clinic',
                className: 'font-semibold text-slate-900 whitespace-nowrap',
                render: (v: BillingVoucher) => v.clinic || '-',
              },
              {
                header: 'Date',
                className: 'whitespace-nowrap tabular-nums',
                render: (v: BillingVoucher) => v.date || '-',
              },
              {
                header: 'Method',
                className: 'uppercase text-[11px] text-slate-600 whitespace-nowrap',
                render: (v: BillingVoucher) => v.method || '-',
              },
              {
                header: 'Adjusted Invoices',
                render: (v: BillingVoucher) => (
                  <div>
                    <div className="flex flex-wrap gap-1">
                      {v.invoices.map((i) => (
                        <span key={i.number} className="text-[11px] font-mono bg-slate-100 text-slate-700 px-1.5 py-0.5 rounded">
                          {i.number} · {formatPKR(i.amount)}
                        </span>
                      ))}
                    </div>
                    {expandedVouchers.includes(v.id) && v.lines.length > 1 && (
                      <VoucherLineList
                        lines={v.lines.map((line) => ({
                          id: line.id,
                          label: line.label,
                          detail: line.detail,
                          amount: line.amount,
                          direction: line.direction,
                        }))}
                      />
                    )}
                  </div>
                ),
              },
              {
                header: 'Amount',
                align: 'right',
                className: 'font-mono font-bold text-emerald-700 whitespace-nowrap tabular-nums',
                render: (v: BillingVoucher) => formatPKR(v.amount),
              },
              {
                header: 'Actions',
                align: 'right',
                className: 'whitespace-nowrap',
                render: (v: BillingVoucher) => (
                  <div className="flex items-center justify-end gap-1">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); openReceipt(v); }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-emerald-600 hover:bg-slate-100 active:scale-[0.96] transition-colors cursor-pointer"
                      title={`View receipt ${v.number}`}
                      aria-label={`View receipt ${v.number}`}
                    >
                      <Receipt className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!canEditVouchers) return;
                        const primary = v.slices[0];
                        setVoucherToEdit({
                          ...primary,
                          payment_number: v.number,
                          amount: v.amount,
                          allocations: v.slices.map((s) => ({
                            id: s.id,
                            source_type: 'payment',
                            source_id: s.id,
                            source_ref: v.number,
                            invoice_id: s.invoice_id || '',
                            invoice_number: s.invoice_number || 'INV',
                            amount: s.amount || 0,
                            allocated_at: s.created_at || '',
                            allocated_by: s.recorded_by || '',
                          })),
                        } as PaymentRecord);
                      }}
                      disabled={!canEditVouchers}
                      title={canEditVouchers ? `Edit voucher ${v.number}` : deniedTooltip}
                      aria-label={`Edit voucher ${v.number}`}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-slate-100 active:scale-[0.96] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-400"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!canEditVouchers) return;
                        setPaymentGroupToDelete(v.slices);
                      }}
                      disabled={!canEditVouchers}
                      title={canEditVouchers ? `Delete voucher ${v.number}` : deniedTooltip}
                      aria-label={`Delete voucher ${v.number}`}
                      className="p-1.5 rounded-lg text-rose-600 hover:text-rose-700 hover:bg-rose-50 active:scale-[0.96] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ),
              },
            ]}
          />
          </div>
          )}

          {/* Credit, debit, refund and opening-balance entries.

              These are clinic-level documents, so they never belonged to an
              invoice row: a credit note applied FIFO across invoices and an
              opening balance has no invoice at all. Without a list of their own
              they were invisible in this module and could not be deleted. The
              table is deliberately NOT a second payments surface — payments stay
              in the voucher table above; this one only carries the other money
              documents, with the same voucher the General Ledger prints. */}
          {activeTab === 'credit_debit' && (
          <div className="bill-plate ds-glass-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
              <p className="text-[11px] text-slate-500">
                Same search, clinic and date range as Invoices &amp; Receivables — pick All Time to reach older entries.
              </p>
              <div className="flex items-center gap-2">
                {canEditAdjustments && renumberPlan.changes.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setRenumberPreviewOpen(true)}
                    className="ds-glass-pill flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:text-indigo-800 cursor-pointer"
                    title="Preview legacy voucher numbers that would be renumbered to the year format"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Fix {renumberPlan.changes.length} legacy voucher number
                    {renumberPlan.changes.length === 1 ? '' : 's'}
                  </button>
                )}
                <span className="ds-glass-pill px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                  {ledgerEntryRows.length} entr{ledgerEntryRows.length === 1 ? 'y' : 'ies'}
                </span>
              </div>
            </div>
            <DataTable<UnifiedTransaction>
              data={visibleLedgerEntries}
              rowKey={(txn) => `${txn.sourceType}-${txn.id}`}
              emptyState={
                <div className="px-6 py-10 text-center">
                  <p className="text-xs font-bold text-slate-700">No credit, debit or opening entries in this view</p>
                  <p className="mx-auto mt-1 max-w-sm text-[11px] leading-relaxed text-slate-500">
                    Credit notes, debit adjustments, refunds and opening balances appear here so they can be corrected or deleted. Widen the date range to All Time to include older entries.
                  </p>
                </div>
              }
              footer={ledgerEntriesPagination ?? undefined}
              columns={[
                {
                  header: 'Voucher #',
                  className: 'font-mono font-bold text-slate-900 whitespace-nowrap',
                  render: (txn: UnifiedTransaction) => (
                    <span className="text-indigo-700">{txn.txnNumber || '—'}</span>
                  ),
                },
                {
                  header: 'Dental Clinic',
                  className: 'font-semibold text-slate-900 whitespace-nowrap',
                  render: (txn: UnifiedTransaction) => txn.labName || '-',
                },
                {
                  header: 'Date',
                  className: 'whitespace-nowrap tabular-nums',
                  render: (txn: UnifiedTransaction) => txn.date || '-',
                },
                {
                  header: 'Type',
                  className: 'whitespace-nowrap text-[11px] text-slate-600',
                  render: (txn: UnifiedTransaction) => txn.category,
                },
                {
                  header: 'Reference',
                  className: 'font-mono text-[11px] text-slate-600 whitespace-nowrap',
                  render: (txn: UnifiedTransaction) => txn.referenceNumber || '—',
                },
                {
                  header: 'Amount',
                  align: 'right',
                  className: 'font-mono font-bold text-slate-700 whitespace-nowrap tabular-nums',
                  render: (txn: UnifiedTransaction) => (
                    <span>
                      {txn.direction === 'debit' ? '+' : '−'}
                      {formatPKR(txn.amount)}
                    </span>
                  ),
                },
                {
                  header: 'Actions',
                  align: 'right',
                  className: 'whitespace-nowrap',
                  render: (txn: UnifiedTransaction) => {
                    if (txn.rawAdjustment) {
                      if (!canEditAdjustments && !canDeleteAdjustments) {
                        return <span className="text-[11px] text-slate-400">Read only</span>;
                      }
                      return (
                        <div className="flex items-center justify-end gap-1">
                          {canEditAdjustments && (
                            <button
                              type="button"
                              onClick={() => setAdjustmentToEdit(txn.rawAdjustment || null)}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-slate-100 active:scale-[0.96] transition-colors cursor-pointer"
                              title={`Edit ${txn.txnNumber}`}
                              aria-label={`Edit ${txn.txnNumber}`}
                            >
                              <Pencil className="w-4 h-4" />
                            </button>
                          )}
                          {canDeleteAdjustments && (
                            <button
                              type="button"
                              onClick={() => setAdjustmentToDelete(txn.rawAdjustment || null)}
                              className="p-1.5 rounded-lg text-rose-600 hover:text-rose-700 hover:bg-rose-50 active:scale-[0.96] transition-colors cursor-pointer"
                              title={`Delete ${txn.txnNumber}`}
                              aria-label={`Delete ${txn.txnNumber}`}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      );
                    }
                    if (txn.sourceType === 'opening') {
                      if (!canEditClinic) return <span className="text-[11px] text-slate-400">Read only</span>;
                      return (
                        <button
                          type="button"
                          onClick={() =>
                            setOpeningToClear({
                              labId: txn.labId,
                              labName: txn.labName,
                              voucher: txn.txnNumber,
                              amount: txn.amount,
                            })
                          }
                          className="p-1.5 rounded-lg text-rose-600 hover:text-rose-700 hover:bg-rose-50 active:scale-[0.96] transition-colors cursor-pointer"
                          title={`Clear opening balance ${txn.txnNumber}`}
                          aria-label={`Clear opening balance ${txn.txnNumber}`}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      );
                    }
                    return null;
                  },
                },
              ]}
            />
          </div>
          )}

        </div>

      {/* Payments get one surface: the voucher table above. This register lists
          only the other money documents, with the same voucher numbers the
          General Ledger prints, so a mistyped entry has exactly one place to fix
          it. `registerTransactions` also feeds the vouchers CSV. */}

      {/* Unified Transaction Recording Modal (Finance 2.0 Engine) */}
      {isUnifiedRecordModalOpen && (
        <RecordTransactionModal
          isOpen={isUnifiedRecordModalOpen}
          onClose={() => {
            setIsUnifiedRecordModalOpen(false);
            setUnifiedModalLabId(undefined);
            setUnifiedModalInvoiceId(undefined);
          }}
          initialMode={unifiedModalMode}
          initialLabId={unifiedModalLabId}
          initialInvoiceId={unifiedModalInvoiceId}
          /* The user adds money and wants to SEE the complete payment: open
             the official receipt immediately, which names every invoice the
             payment was adjusted against and its amount. */
          onSuccess={(result) => {
            if (result.payment) setSelectedReceiptPayment({ payment: result.payment });
          }}
        />
      )}

      {/* Double-Entry Journal Entry Inspector Modal */}
      <JournalEntryModal
        isOpen={!!journalModalRef}
        onClose={() => setJournalModalRef(null)}
        referenceId={journalModalRef || ''}
      />

      {/* Invoice Details & Settlement Lifecycle Drawer */}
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
          setUnifiedModalMode('payment');
          setIsUnifiedRecordModalOpen(true);
        }}
        onOpenJournalModal={(refId) => setJournalModalRef(refId)}
        onPrintInvoice={(inv) => setPrintModalInvoice(inv)}
        onViewReceipt={(pay) => setSelectedReceiptPayment({ payment: pay })}
        onDeletePayment={(pay) => setPaymentToDelete(pay)}
        onDeletePaymentGroup={(pays) => setPaymentGroupToDelete(pays)}
        onEditAdjustment={(adj) => setAdjustmentToEdit(adj)}
        onDeleteAdjustment={(adj) => setAdjustmentToDelete(adj)}
        onVoidInvoice={(inv) => setVoidTarget(inv)}
        canVoid={canPost(user, 'invoice:void')}
        canEditAdjustments={canEditAdjustments}
        canDeleteAdjustments={canDeleteAdjustments}
        canRecordPayment={canPost(user, 'payment:record')}
        canEditPayments={canPost(user, 'payment:edit')}
      />

      {/* Correcting a voucher: amount, method, date and reference. Saving
          rebuilds the receipt's journal, so the register, the general ledger
          and the printed invoice all move together. */}
      <EditPaymentModal
        isOpen={!!voucherToEdit}
        payment={voucherToEdit}
        invoices={invoices}
        labId={voucherToEdit?.lab_id}
        onSave={(id, patch) => updatePaymentV2(id, patch)}
        onDelete={(pay) => setPaymentToDelete(pay)}
        onClose={() => setVoucherToEdit(null)}
      />

      {/* Correcting an adjustment: amount, date, reason and reference. Credit
          notes reverse their old invoice credit and re-apply the corrected one
          before the register, invoice rows and ledger refresh. */}
      {adjustmentToEdit && (
        <EditAdjustmentModal
          adjustment={adjustmentToEdit}
          onSave={(id, patch) => updateAccountAdjustment(id, patch)}
          onClose={() => setAdjustmentToEdit(null)}
        />
      )}

      {/* Official Clinic Statement of Account Modal */}
      {clinicStatementModalId && (
        <ClinicStatementModal
          isOpen={!!clinicStatementModalId}
          onClose={() => setClinicStatementModalId(null)}
          clinicId={clinicStatementModalId}
        />
      )}

      {/* Payment Proof Viewing Modal */}
      {selectedProofPayment && (
        <PaymentProofModal
          payment={selectedProofPayment}
          onClose={() => setSelectedProofPayment(null)}
        />
      )}

      {/* Payment Receipt Printable Modal */}
      {selectedReceiptPayment && (
        <PaymentReceiptModal
          payment={selectedReceiptPayment.payment}
          invoice={selectedReceiptPayment.invoice}
          onClose={() => setSelectedReceiptPayment(null)}
        />
      )}

      {/* Invoice Statement Printable Modal */}
      {printModalInvoice && (
        <InvoiceStatementModal
          invoice={printModalInvoice}
          caseData={findCaseForInvoice(printModalInvoice, cases)}
          cases={cases}
          onClose={() => setPrintModalInvoice(null)}
        />
      )}

      {/* Case Job Slip Modal */}
      {viewSlipCase && (
        <CaseJobSlipModal
          caseData={viewSlipCase}
          onClose={() => setViewSlipCase(null)}
        />
      )}

      {/* void = typed-phrase confirmation (invoice retired for good, number kept) */}
      <ConfirmDialog
        open={!!voidTarget}
        title={`Void invoice ${voidTarget?.invoice_number || ''}`}
        consequences={[
          `${voidTarget?.lab_name || 'The clinic'} will owe ${voidTarget ? invoiceBalanceDue(voidTarget) : 0} PKR again once the issuance journal is reversed.`,
          `Invoice ${voidTarget?.invoice_number || ''} leaves the register; its number is retired and never re-issued.`,
          'An INVOICE_VOIDED audit entry records who voided it and why.',
        ]}
        confirmLabel="Void Invoice"
        typedPhrase="VOID"
        onCancel={() => setVoidTarget(null)}
        onConfirm={() => {
          if (voidTarget) deleteInvoice(voidTarget.id);
          setVoidTarget(null);
        }}
      />

      {/* Delete a payment entry. Never the invoice: voiding one stays on the
          invoice table, where its issuance journal and retired number are the
          things being explained. */}
      <ConfirmDialog
        open={!!paymentToDelete}
        title={`Delete payment ${paymentToDelete?.payment_number || ''}`}
        consequences={[
          `${paymentToDelete?.lab_name || 'The clinic'}'s balance goes back up by ${(paymentToDelete?.amount || 0).toLocaleString()} PKR on the invoice it paid.`,
          'The receipt, its journal entry and any bank reconciliation item raised for it are removed.',
          'A PAYMENT_DELETED audit entry records who deleted it.',
        ]}
        confirmLabel="Delete Payment"
        onCancel={() => setPaymentToDelete(null)}
        onConfirm={() => {
          if (paymentToDelete) deletePaymentV2(paymentToDelete.id);
          setPaymentToDelete(null);
        }}
      />

      {/* Deleting a grouped (multi-invoice) payment removes every slice of it. */}
      <ConfirmDialog
        open={!!paymentGroupToDelete}
        title={`Delete payment ${receiptNumberOf(paymentGroupToDelete?.[0]?.payment_number) || ''}`}
        consequences={[
          `The receipt, its journal entry and all bank-reconciliation items raised for it are removed; ${(paymentGroupToDelete?.length || 1)} invoice slice(s) revert.`,
          'A PAYMENT_DELETED audit entry records who deleted it.',
        ]}
        confirmLabel="Delete Payment"
        onCancel={() => setPaymentGroupToDelete(null)}
        onConfirm={() => {
          if (paymentGroupToDelete) {
            for (const p of paymentGroupToDelete) deletePaymentV2(p.id);
          }
          setPaymentGroupToDelete(null);
        }}
      />

      {/* Clearing an opening balance is deleting a ledger voucher, so it gets
          the same room to explain itself as any other money-document deletion.
          The figure lives on the clinic, not in a row; clearing it zeroes the
          field, and the derived opening entry disappears with it. */}
      <ConfirmDialog
        open={!!openingToClear}
        title={`Clear opening balance ${openingToClear?.voucher || ''}`}
        consequences={[
          `${openingToClear?.labName || 'The clinic'}'s opening voucher ${openingToClear?.voucher || ''} (${formatPKR(openingToClear?.amount || 0)}) leaves the general ledger and the payments report.`,
          'The opening balance saved on the clinic becomes 0 PKR. Invoices, payments and adjustments are untouched.',
          'If the figure was wrong rather than absent, enter the corrected opening balance in the clinic record instead.',
        ]}
        confirmLabel="Clear Opening Balance"
        onCancel={() => setOpeningToClear(null)}
        onConfirm={() => {
          if (openingToClear) updateLab(openingToClear.labId, { opening_balance: 0 });
          setOpeningToClear(null);
        }}
      />

      {/* Legacy voucher numbers get a preview, not an immediate write: every
          old → new pair is listed before the amber confirmation, and only
          numbers still on the CR-0001 shape are in it. Nothing here changes an
          amount, an application or the posted journal. */}
      <ConfirmDialog
        open={renumberPreviewOpen}
        title={`Renumber ${renumberPlan.changes.length} legacy voucher number${renumberPlan.changes.length === 1 ? '' : 's'}`}
        consequences={[
          'Only vouchers still on the old CR-0001 / DR-0001 / REF-0001 shape are changed; numbers already in the year format, and their amounts and applications, are untouched.',
          'Each new number continues above the highest sequence in use for its type, so no existing voucher is displaced or duplicated.',
          'An adjustment.renumbered audit entry records every old → new pair.',
        ]}
        confirmLabel="Renumber Vouchers"
        tone="indigo"
        onCancel={() => setRenumberPreviewOpen(false)}
        onConfirm={() => {
          renumberLegacyAdjustmentNumbers();
          setRenumberPreviewOpen(false);
        }}
      >
        <div className="max-h-56 overflow-auto rounded-lg border border-slate-200">
          <table className="w-full text-[11px]">
            <thead className="sticky top-0 bg-slate-50 text-left text-slate-500">
              <tr>
                <th className="px-2 py-1.5 font-semibold">Voucher</th>
                <th className="px-2 py-1.5 font-semibold">Clinic</th>
                <th className="px-2 py-1.5 font-semibold">Type</th>
                <th className="px-2 py-1.5 font-semibold">Date</th>
              </tr>
            </thead>
            <tbody>
              {renumberPlan.changes.map((change) => (
                <tr key={change.id} className="border-t border-slate-100 align-top">
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    <span className="text-slate-400 line-through">{change.from}</span>
                    <span className="mx-1 text-slate-400">→</span>
                    <span className="font-bold text-indigo-700">{change.to}</span>
                  </td>
                  <td className="px-2 py-1.5 text-slate-700">{change.lab_name || '—'}</td>
                  <td className="px-2 py-1.5 text-slate-600">
                    {String(change.type || '').replace(/_/g, ' ')}
                  </td>
                  <td className="px-2 py-1.5 tabular-nums text-slate-600">{change.date || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-[11px] text-slate-500">
          Nothing is written until you confirm. If a genuine old voucher appears in this list, cancel and keep its historical number.
        </p>
      </ConfirmDialog>

      {/* Deleting an adjustment moves money. The ledger row is the whole
          effect — adjustments never settle invoices — so the consequences name
          the direction the clinic's balance moves. */}
      <ConfirmDialog
        open={!!adjustmentToDelete}
        title={`Delete adjustment ${adjustmentToDelete?.adjustment_number || ''}`}
        consequences={[
          adjustmentToDelete?.type === 'credit_note'
            ? `The credit leaves ${adjustmentToDelete?.lab_name || 'the clinic'}'s ledger, so the clinic's balance rises by ${(adjustmentToDelete?.amount || 0).toLocaleString()} PKR.`
            : adjustmentToDelete?.type === 'debit_adjustment'
            ? `${adjustmentToDelete?.lab_name || 'The clinic'}'s balance falls by ${(adjustmentToDelete?.amount || 0).toLocaleString()} PKR.`
            : `The ${adjustmentToDelete?.type?.replace('_', ' ') || 'adjustment'} leaves the invoice list and the ledger.`,
          'The entry disappears from the invoice list, the ledger and the reports.',
          'Any journal posting and attachments recorded with it are removed as well.',
        ]}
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
