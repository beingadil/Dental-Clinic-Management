import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAppAuth, useAppToast, useAppLabs, useAppBilling, useAppSettings } from '../../context/AppContext';
import { canPost } from '../../services/permissions';
import { formatPKR } from '../../services/financeDomain';
import { collectAllPayments } from '../../services/ledgerDomain';
import {
  EXPENSE_METHODS,
  MAX_RECEIPT_BYTES,
  collectedByMonth,
  deleteExpense,
  expenseSummaryByMonth,
  groupPaymentVouchers,
  loadExpenseCategories,
  loadExpenses,
  materializeRecurring,
  profitByMonth,
  saveExpense,
  type Expense,
  type ExpenseCategory,
} from '../../services/expenseDomain';
import { expenseCategoriesRepo } from '../../db/repos';
import { buildXlsx, XL, type XlsxCell, type XlsxSheet } from '../../lib/xlsx';
import { buildCashBookPdf, buildExpenseLedgerPdf, buildProfitReportPdf } from '../../lib/reportPdf';
import { downloadPdf } from '../../lib/pdf';
import { saveFile } from '../../lib/saveFile';
import { DataTable, Field, GlassSelect, Modal, ConfirmDialog, PageHeader, StatusChip, TabsNav, type DataTableColumn } from '../common/ui';
import { DatePickerRange } from '../common/DatePickerRange';
import { DatePickerSingle } from '../common/DatePickerSingle';
import { printCurrentDocument } from '../../utils/printDocument';
import { BarChart3, Check, Pencil, Plus, Printer, Receipt, Repeat, Search, Trash2, Wallet, X } from 'lucide-react';

/** The page's two jobs, kept apart: writing the register, and reading it. */
type ExpenseTab = 'entry' | 'reports';
/** The reports are read for different reasons - kept apart too. */
type ReportTab = 'expense' | 'profit' | 'cash';

const todayISO = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

/** `2026-12-08` → `08/12/2026`, the day order a cash book is written in. */
const dayLabel = (iso: string): string => {
  const [y, m, d] = (iso || '').split('-');
  return y && m && d ? `${d}/${m}/${y}` : iso || '';
};

const monthLabel = (key: string): string => {
  const [y, m] = key.split('-').map(Number);
  if (!y || !m) return key;
  return new Date(y, m - 1, 1).toLocaleString('default', { month: 'short', year: 'numeric' });
};

interface ExpenseForm {
  id?: string;
  date: string;
  categoryId: string;
  description: string;
  amount: string;
  paymentMethod: string;
  clinicId: string;
  /** Who received the money (migration 038). */
  paidTo: string;
  notes: string;
  receiptName: string;
  receiptUrl: string;
  recurring: boolean;
}

const blankForm = (): ExpenseForm => ({
  date: todayISO(),
  categoryId: '',
  description: '',
  amount: '',
  paymentMethod: 'cash',
  clinicId: '',
  paidTo: '',
  notes: '',
  receiptName: '',
  receiptUrl: '',
  recurring: false,
});

/**
 * Expenses - the money-out register.
 *
 * One table for every cost: lab-wide (never touches a clinic balance),
 * clinic-tagged (the clinic's ledger carries it) and commission payouts
 * (written by the payout itself and linked, so they cannot be expensed
 * twice). The report below it is the accountant's read: expenses per month by
 * category, and collected − expenses as the profit figure.
 */
export const ExpensesView: React.FC = () => {
  const { user } = useAppAuth();
  const { labs } = useAppLabs();
const { invoices, advancePayments, accountAdjustments } = useAppBilling();
const { brandingSettings } = useAppSettings();
  const { showToast } = useAppToast();
  const canEdit = canPost(user, 'expenses:manage');

  const [tab, setTab] = useState<ExpenseTab>('entry');
  const [reportTab, setReportTab] = useState<ReportTab>('expense');
  /* The report's own search window (dates + text), independent of the
     register's filters above. */
  const [reportFrom, setReportFrom] = useState('');
  const [reportTo, setReportTo] = useState('');
  const [reportSearch, setReportSearch] = useState('');
  const [reportCategory, setReportCategory] = useState('all');
  const [expenses, setExpenses] = useState<Expense[]>(() => loadExpenses());
  const [categories, setCategories] = useState<ExpenseCategory[]>(() => loadExpenseCategories());
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [clinicFilter, setClinicFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<Expense | null>(null);
  const [form, setForm] = useState<ExpenseForm>(blankForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Expense | null>(null);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const [newCategory, setNewCategory] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const reload = () => {
    setExpenses(loadExpenses());
    setCategories(loadExpenseCategories());
  };

  /* Monthly repeats are materialised once per visit. The service is
     idempotent (each generated row points at its origin and a month is only
     filled once), so a reload can never duplicate a rent row. */
  useEffect(() => {
    const created = materializeRecurring(loadExpenses());
    if (created.length) setExpenses(loadExpenses());
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return expenses.filter((e) => {
      const day = (e.date || '').slice(0, 10);
      if (from && day < from) return false;
      if (to && day > to) return false;
      if (categoryFilter !== 'all' && (e.categoryId ?? 'none') !== categoryFilter) return false;
      if (clinicFilter !== 'all' && (e.clinicId ?? 'none') !== clinicFilter) return false;
      if (!q) return true;
      return [e.description, e.categoryName, e.clinicName, e.notes, e.receiptName]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [expenses, from, to, categoryFilter, clinicFilter, search]);

  const filteredTotal = filtered.reduce((sum, e) => sum + e.amount, 0);

  /* The report has its OWN window - a date range and a search - instead of
     following filters hidden on the register tab. It defaults to the whole
     register, so the report is the same document until someone narrows it. */
  const reportExpenses = useMemo(() => {
    const q = reportSearch.trim().toLowerCase();
    return expenses.filter((e) => {
      const day = (e.date || '').slice(0, 10);
      if (reportFrom && day < reportFrom) return false;
      if (reportTo && day > reportTo) return false;
      if (reportCategory !== 'all' && (e.categoryId ?? 'none') !== reportCategory) return false;
      if (!q) return true;
      return [e.description, e.categoryName, e.clinicName, e.notes, e.receiptName, e.paymentMethod]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [expenses, reportFrom, reportTo, reportSearch, reportCategory]);

  /* The General Ledger shape: one row per posting, oldest first, with the
     balance running down the column. It is what makes a ledger readable by
     hand - a total at the bottom that the rows actually add up to. */
  const ledgerRows = useMemo(() => {
    const sorted = [...reportExpenses].sort(
      (a, b) => (a.date || '').localeCompare(b.date || '') || a.id.localeCompare(b.id),
    );
    let running = 0;
    return sorted.map((expense) => {
      running += expense.amount;
      return { expense, running };
    });
  }, [reportExpenses]);
  const reportTotal = ledgerRows.length ? ledgerRows[ledgerRows.length - 1].running : 0;

  /* The Cash Book: both flows in one ledger - money in (payments, advance
     deposits) and money out (expenses, refunds) - with one running net
     balance. This is the honest version of "the General Ledger with expense
     heads": the clinic receivable ledger stays about clinics, and this shows
     what actually moved in and out. */
  /* Every cash-book row, regardless of the window, so each row's balance is the
     true running balance and the window can open on a carried-forward figure -
     the "Previous Balance" line a cash book starts with. */
  /* One pass over the invoices for every reader of the payments list. */
  const payments = useMemo(() => collectAllPayments(invoices), [invoices]);

  const cashLedger = useMemo(() => {
    /* The cash tab is the only reader: don't assemble the book while it is closed. */
    if (reportTab !== 'cash') return [];
    const rows: { id: string; date: string; voucher: string; party: string; narration: string; inAmt: number; outAmt: number }[] = [];
    /* One voucher = one line: the grouping (and its reasoning) lives in
       expenseDomain.groupPaymentVouchers, where it is tested. */
    for (const voucherRow of groupPaymentVouchers(payments)) rows.push(voucherRow);
    for (const a of advancePayments || []) {
      rows.push({
        id: `adv-${a.id}`,
        date: String(a.payment_date || a.created_at || '').slice(0, 10),
        voucher: (a as any).reference_number || 'ADV',
        party: a.lab_name || 'Clinic',
        narration: 'Advance deposit',
        inAmt: a.amount || 0,
        outAmt: 0,
      });
    }
    for (const adj of accountAdjustments || []) {
      if (adj.type !== 'refund') continue;
      rows.push({
        id: `adj-${adj.id}`,
        date: String(adj.date || adj.created_at || '').slice(0, 10),
        voucher: adj.adjustment_number || 'REF',
        party: adj.lab_name || 'Clinic',
        narration: adj.reason ? `Refund | ${adj.reason}` : 'Refund',
        inAmt: 0,
        outAmt: adj.amount || 0,
      });
    }
    for (const e of expenses) {
      rows.push({
        id: `exp-${e.id}`,
        date: (e.date || '').slice(0, 10),
        voucher: `EXP-${e.id.slice(-6).toUpperCase()}`,
        party: e.paidTo || e.categoryName || 'Expense',
        narration: [e.description, e.clinicName, e.notes].filter(Boolean).join(' | '),
        inAmt: 0,
        outAmt: e.amount,
      });
    }
    const sorted = rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    let running = 0;
    return sorted.map((r) => {
      running += r.inAmt - r.outAmt;
      return { ...r, balance: running };
    });
  }, [reportTab, payments, advancePayments, accountAdjustments, expenses]);

  /** Carried in from before the window (0 with no start date). */
  const openingBalance = useMemo(
    () =>
      reportFrom
        ? cashLedger.filter((r) => r.date && r.date < reportFrom).reduce((s, r) => s + r.inAmt - r.outAmt, 0)
        : 0,
    [cashLedger, reportFrom],
  );

  const cashRows = useMemo(() => {
    const q = reportSearch.trim().toLowerCase();
    return cashLedger.filter((r) => {
      if (!r.date) return false;
      if (reportFrom && r.date < reportFrom) return false;
      if (reportTo && r.date > reportTo) return false;
      if (!q) return true;
      return `${r.voucher} ${r.party} ${r.narration}`.toLowerCase().includes(q);
    });
  }, [cashLedger, reportFrom, reportTo, reportSearch]);
  const cashIn = cashRows.reduce((s, r) => s + r.inAmt, 0);
  const cashOut = cashRows.reduce((s, r) => s + r.outAmt, 0);


  const summary = useMemo(() => expenseSummaryByMonth(reportExpenses), [reportExpenses]);

  const collected = useMemo(() => {
    return collectedByMonth({
      payments,
      advances: (advancePayments || []).map((a) => ({ amount: a.amount, payment_date: a.payment_date, created_at: a.created_at })),
      refunds: (accountAdjustments || []).map((a) => ({ type: a.type, amount: a.amount, date: a.date, created_at: a.created_at })),
    });
  }, [payments, advancePayments, accountAdjustments]);

  const profitRows = useMemo(
    () => profitByMonth(reportExpenses, collected).slice(0, 12),
    [reportExpenses, collected],
  );

  const openCreate = () => {
    if (!canEdit) return;
    setEditing(null);
    setForm(blankForm());
    setFormError(null);
    setEditorOpen(true);
  };

  const openEdit = (expense: Expense) => {
    if (!canEdit) return;
    if (expense.commissionPayoutId) {
      showToast('This expense came from a commission payout: edit it from Partners & Commission.', 'error');
      return;
    }
    setEditing(expense);
    setForm({
      id: expense.id,
      date: expense.date,
      categoryId: expense.categoryId ?? '',
      description: expense.description,
      amount: String(expense.amount),
      paymentMethod: expense.paymentMethod ?? 'cash',
      clinicId: expense.clinicId ?? '',
      paidTo: expense.paidTo ?? '',
      notes: expense.notes ?? '',
      receiptName: expense.receiptName ?? '',
      receiptUrl: expense.receiptUrl ?? '',
      recurring: expense.recurring === 'monthly',
    });
    setFormError(null);
    setEditorOpen(true);
  };

  const submit = () => {
    const amount = Number(form.amount);
    const clinic = labs.find((l) => l.id === form.clinicId);
    try {
      saveExpense(
        {
          id: form.id,
          date: form.date,
          categoryId: form.categoryId || null,
          categoryName: categories.find((c) => c.id === form.categoryId)?.name ?? null,
          description: form.description,
          amount,
          paymentMethod: form.paymentMethod,
          clinicId: clinic?.id ?? null,
          clinicName: clinic?.name ?? null,
          paidTo: form.paidTo || null,
          notes: form.notes,
          receiptName: form.receiptName || null,
          receiptUrl: form.receiptUrl || null,
          recurring: form.recurring ? 'monthly' : 'none',
        },
        user?.name || 'System',
      );
      setEditorOpen(false);
      reload();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not save the expense.');
    }
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    try {
      deleteExpense(deleteTarget.id, user?.name || 'System');
      setDeleteTarget(null);
      reload();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not delete the expense.', 'error');
      setDeleteTarget(null);
    }
  };

  const pickReceipt = (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_RECEIPT_BYTES) {
      setFormError('The receipt file is too large (max 1.5 MB).');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setForm((prev) => ({ ...prev, receiptName: file.name, receiptUrl: String(reader.result || '') }));
      setFormError(null);
    };
    reader.readAsDataURL(file);
  };

  const exportExcel = async () => {
    const titleRows: XlsxCell[][] = [
      [{ value: 'Expense register', style: XL.totalLabel }],
      [{ value: `Window: ${from || 'beginning'} → ${to || 'today'}` }],
      [{ value: `Entries: ${filtered.length} · Total ${formatPKR(filteredTotal)}` }],
      [{ value: 'All amounts in PKR' }],
      [{ value: '' }],
    ];
    const header = ['Date', 'Category', 'Expense', 'Clinic', 'Paid to', 'Method', 'Amount', 'Note', 'Receipt'];
    const sheet: XlsxSheet = {
      name: 'Expenses',
      rows: [
        ...titleRows,
        header.map((value) => ({ value, style: XL.header })),
        ...filtered.map((e) => [
          { value: e.date },
          { value: e.categoryName || 'Uncategorised' },
          { value: e.description },
          { value: e.clinicName || 'Lab-wide' },
          { value: e.paidTo || '' },
          { value: e.paymentMethod || '' },
          { value: e.amount, style: XL.money },
          { value: e.notes || '' },
          { value: e.receiptName || '' },
        ]),
        [
          { value: 'TOTAL', style: XL.totalLabel },
          { value: '' }, { value: '' }, { value: '' }, { value: '' }, { value: '' },
          { value: filteredTotal, style: XL.totalMoney },
          { value: '' }, { value: '' },
        ],
      ],
      widths: [12, 16, 40, 24, 22, 10, 14, 30, 20],
      freezeRows: titleRows.length + 1,
    };
    const summarySheet: XlsxSheet = {
      name: 'By month',
      rows: [
        ['Month', 'Category', 'Amount'].map((value) => ({ value, style: XL.header })),
        ...summary.flatMap((m) => [
          ...m.byCategory.map((c) => [
            { value: monthLabel(m.month) },
            { value: c.category },
            { value: c.amount, style: XL.money },
          ]),
          [
            { value: `${monthLabel(m.month)} total`, style: XL.totalLabel },
            { value: '', style: XL.totalLabel },
            { value: m.total, style: XL.totalMoney },
          ],
        ]),
      ],
      widths: [16, 22, 14],
      freezeRows: 1,
    };
    const bytes = buildXlsx([sheet, summarySheet]);
    await saveFile('expenses.xlsx', bytes, {
      extension: 'xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      dialogTitle: 'Save expense register',
    });
  };

  const addCategory = () => {    const name = newCategory.trim();
    if (!name) return;
    try {
      expenseCategoriesRepo.insert({ name });
      setNewCategory('');
      setCategories(loadExpenseCategories());
    } catch {
      showToast('That category already exists.', 'error');
    }
  };

  const renameCategory = () => {
    if (!renaming) return;
    const name = renaming.name.trim();
    if (!name) return;
    try {
      expenseCategoriesRepo.rename(renaming.id, name);
      setRenaming(null);
      reload();
    } catch {
      showToast('That category name is already used.', 'error');
    }
  };

  const removeCategory = (category: ExpenseCategory) => {
    if (category.isSystem) return;
    expenseCategoriesRepo.delete(category.id);
    reload();
  };

  /* Every report writes its PDF with the app's own engine, like the General
     Ledger - a captured page cannot number its pages. */
  const downloadReportPdf = async () => {
    const meta = {
      labName: brandingSettings?.appName || brandingSettings?.lab_name || 'Dental Solutions',
      from: reportFrom ? dayLabel(reportFrom) : '',
      to: reportTo ? dayLabel(reportTo) : '',
      generatedOn: new Date().toLocaleString(),
    };
    const result =
      reportTab === 'cash'
        ? buildCashBookPdf(
            cashRows.map(({ date, voucher, party, narration, inAmt, outAmt, balance }) => ({
              date, voucher, party, narration, inAmt, outAmt, balance,
            })),
            { ...meta, openingBalance },
          )
        : reportTab === 'expense'
          ? buildExpenseLedgerPdf(
              ledgerRows.map(({ expense: e, running }) => ({
                date: e.date,
                voucher: e.id.slice(-6).toUpperCase(),
                head: e.categoryName || 'Uncategorised',
                description: e.paidTo ? `${e.description} (paid to ${e.paidTo})` : e.description,
                method: e.paymentMethod || '',
                amount: e.amount,
                running,
              })),
              meta,
            )
          : buildProfitReportPdf(
              profitRows.map((r) => ({
                month: monthLabel(r.month),
                collected: r.collected,
                expenses: r.expenses,
                profit: r.profit,
              })),
              meta,
            );
    const name = reportTab === 'cash' ? 'Cash-Book' : reportTab === 'expense' ? 'Expense-Report' : 'Profit-Report';
    await downloadPdf(`${name}-${todayISO()}.pdf`, result.pdf, name.replace('-', ' '));
  };

  /* Each report exports ITSELF, not the register: the workbook of the tab the
     operator is reading, with the same window the table and the PDF use.
     The register's own export stays on the Record Entry tab. */
  const exportReportExcel = async () => {
    const name = reportTab === 'cash' ? 'Cash-Book' : reportTab === 'expense' ? 'Expense-Report' : 'Profit-Report';
    const titleRows: XlsxCell[][] = [
      [{ value: name.replace('-', ' '), style: XL.totalLabel }],
      [{ value: `Window: ${reportFrom || 'beginning'} → ${reportTo || 'today'}` }],
      [{ value: 'All amounts in PKR' }],
      [{ value: '' }],
    ];
    let sheet: XlsxSheet;
    if (reportTab === 'cash') {
      sheet = {
        name: 'Cash Book',
        rows: [
          ...titleRows,
          ['Date', 'Voucher ID', 'Party', 'Narration', 'IN', 'OUT', 'Balance'].map((value) => ({ value, style: XL.header })),
          [
            { value: 'Previous Balance', style: XL.totalLabel },
            { value: '' }, { value: '' }, { value: '' }, { value: '' }, { value: '' },
            { value: openingBalance, style: XL.money },
          ],
          ...cashRows.map((r) => [
            { value: dayLabel(r.date) },
            { value: r.voucher },
            { value: r.party },
            { value: r.narration },
            { value: r.inAmt, style: XL.money },
            { value: r.outAmt, style: XL.money },
            { value: r.balance, style: XL.money },
          ]),
          [
            { value: `TOTAL (${cashRows.length})`, style: XL.totalLabel },
            { value: '' }, { value: '' }, { value: '' },
            { value: cashIn, style: XL.totalMoney },
            { value: cashOut, style: XL.totalMoney },
            { value: '' },
          ],
        ],
        widths: [12, 18, 26, 50, 14, 14, 14],
        freezeRows: titleRows.length + 1,
      };
    } else if (reportTab === 'expense') {
      sheet = {
        name: 'Expense Report',
        rows: [
          ...titleRows,
          ['Date', 'Voucher', 'Head', 'Expense', 'Paid to', 'Method', 'Amount', 'Running'].map((value) => ({ value, style: XL.header })),
          ...ledgerRows.map(({ expense: e, running }) => [
            { value: e.date },
            { value: e.id.slice(-6).toUpperCase() },
            { value: e.categoryName || 'Uncategorised' },
            { value: e.description },
            { value: e.paidTo || '' },
            { value: e.paymentMethod || '' },
            { value: e.amount, style: XL.money },
            { value: running, style: XL.money },
          ]),
          [
            { value: `TOTAL (${ledgerRows.length})`, style: XL.totalLabel },
            { value: '' }, { value: '' }, { value: '' }, { value: '' }, { value: '' },
            { value: reportTotal, style: XL.totalMoney },
            { value: reportTotal, style: XL.totalMoney },
          ],
        ],
        widths: [12, 12, 18, 40, 22, 10, 14, 14],
        freezeRows: titleRows.length + 1,
      };
    } else {
      sheet = {
        name: 'Profit Report',
        rows: [
          ...titleRows,
          ['Month', 'Collected', 'Expenses', 'Profit'].map((value) => ({ value, style: XL.header })),
          ...profitRows.map((r) => [
            { value: monthLabel(r.month) },
            { value: r.collected, style: XL.money },
            { value: r.expenses, style: XL.money },
            { value: r.profit, style: XL.money },
          ]),
          [
            { value: 'TOTAL', style: XL.totalLabel },
            { value: profitRows.reduce((s, r) => s + r.collected, 0), style: XL.totalMoney },
            { value: profitRows.reduce((s, r) => s + r.expenses, 0), style: XL.totalMoney },
            { value: profitRows.reduce((s, r) => s + r.profit, 0), style: XL.totalMoney },
          ],
        ],
        widths: [16, 16, 16, 16],
        freezeRows: titleRows.length + 1,
      };
    }
    const bytes = buildXlsx([sheet]);
    await saveFile(`${name}-${todayISO()}.xlsx`, bytes, {
      extension: 'xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      dialogTitle: `Save ${name.replace('-', ' ')}`,
    });
  };

  const columns: DataTableColumn<Expense>[] = [
    {
      header: 'Date',
      className: 'whitespace-nowrap text-ds-muted tabular-nums',
      render: (e) => <>{e.date}</>,
    },
    {
      header: 'Category',
      className: 'whitespace-nowrap',
      render: (e) => (
        <span className="inline-flex items-center gap-1.5">
          <StatusChip tone="neutral">{e.categoryName || 'Uncategorised'}</StatusChip>
          {e.recurring === 'monthly' && (
            <span title="Repeats monthly" className="text-ds-muted">
              <Repeat className="h-3 w-3" aria-hidden />
            </span>
          )}
        </span>
      ),
    },
    {
      header: 'Expense',
      render: (e) => (
        <div className="min-w-0">
          <div className="truncate text-[12px] font-semibold text-ds-ink">{e.description}</div>
          <div className="truncate text-[10.5px] text-ds-muted">
            {e.paidTo ? `Paid to ${e.paidTo}` : e.clinicName ? e.clinicName : 'Lab-wide'}
            {e.paidTo && e.clinicName ? ` · ${e.clinicName}` : ''}
            {e.notes ? ` · ${e.notes}` : ''}
            {e.commissionPayoutId ? ' · from commission payout' : ''}
          </div>
        </div>
      ),
    },
    {
      header: 'Method',
      className: 'whitespace-nowrap text-[11px] text-ds-body capitalize',
      render: (e) => <>{e.paymentMethod || '—'}</>,
    },
    {
      header: 'Amount',
      align: 'right',
      className: 'whitespace-nowrap font-mono font-bold text-ds-ink',
      render: (e) => <>{formatPKR(e.amount)}</>,
    },
    {
      header: 'Receipt',
      render: (e) =>
        e.receiptUrl ? (
          <a
            href={e.receiptUrl}
            target="_blank"
            rel="noreferrer"
            title={e.receiptName || 'Receipt'}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-ds-accent hover:underline"
          >
            <Receipt className="h-3.5 w-3.5" aria-hidden /> View
          </a>
        ) : (
          <span className="text-[11px] text-ds-muted">—</span>
        ),
    },
    {
      header: '',
      align: 'right',
      render: (e) => (
        <div className="flex items-center justify-end gap-1">
          <button
            type="button"
            onClick={() => openEdit(e)}
            disabled={!canEdit}
            aria-label={`Edit expense ${e.description}`}
            className="p-1.5 rounded-lg text-ds-muted hover:bg-ds-sunken hover:text-ds-ink cursor-pointer disabled:opacity-40"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setDeleteTarget(e)}
            disabled={!canEdit}
            aria-label={`Delete expense ${e.description}`}
            className="p-1.5 rounded-lg text-ds-risk-ink hover:bg-ds-risk-soft cursor-pointer disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div className="expenses-module print-page space-y-5">
      <div className="no-print">
      <PageHeader
        title="Expenses"
        subtitle="Every cost of the lab in one register: rent, salaries, materials, courier, commission payouts."
        actions={
          tab === 'entry' ? (
            <>
              <button type="button" onClick={() => setCategoriesOpen(true)} className="ds-glass-pill text-xs">
                Categories
              </button>
              <button type="button" onClick={exportExcel} className="ds-glass-pill text-xs">
                Export to Excel
              </button>
              <button
                type="button"
                onClick={openCreate}
                disabled={!canEdit}
                className="ds-glass-pill text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden /> Record expense
              </button>
            </>
          ) : (
            <button type="button" onClick={() => void exportReportExcel()} className="ds-glass-pill text-xs">
              Export report to Excel
            </button>
          )
        }
      />
      </div>

      {/* Two jobs, two tabs: the register is where entries are written and
          corrected; the report is where the month is read. They were stacked
          on one long page, and the report was quietly filtered by the
          register's date/category/search controls. */}
      <TabsNav<ExpenseTab>
        tabs={[
          { id: 'entry', label: 'Record Entry', icon: Wallet },
          { id: 'reports', label: 'Reports', icon: BarChart3 },
        ]}
        activeTab={tab}
        onChange={setTab}
        variant="contained"
        className="no-print"
      />

      {tab === 'entry' && (
        <>
      <div className="ds-glass-card rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-ds-line px-4 py-3">
          <DatePickerRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
          <GlassSelect
            value={categoryFilter}
            onChange={setCategoryFilter}
            ariaLabel="Filter by category"
            className="h-8 px-3 text-xs font-semibold text-ds-ink"
            options={[
              { value: 'all', label: 'All categories' },
              { value: 'none', label: 'Uncategorised' },
              ...categories.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
          <GlassSelect
            value={clinicFilter}
            onChange={setClinicFilter}
            ariaLabel="Filter by clinic"
            className="h-8 px-3 text-xs font-semibold text-ds-ink"
            options={[
              { value: 'all', label: 'All clinics' },
              { value: 'none', label: 'Lab-wide' },
              ...labs.map((l) => ({ value: l.id, label: l.name })),
            ]}
          />
          <label className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ds-muted" aria-hidden />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search description, category, clinic, note"
              aria-label="Search expenses"
              className="ds-input w-full pl-8 text-xs"
            />
          </label>
        </div>

        <DataTable
          columns={columns}
          data={filtered}
          rowKey={(e) => e.id}
          emptyState={
            <div className="px-6 py-14 text-center">
              <Wallet className="mx-auto mb-2 h-6 w-6 text-ds-muted" aria-hidden />
              <p className="text-sm font-bold text-ds-ink">No expenses in this view</p>
              <p className="mx-auto mt-1 max-w-sm text-xs text-ds-muted">
                Record rent, salaries, materials or any other cost - or widen the dates to see earlier ones.
              </p>
            </div>
          }
        />
      </div>
        </>
      )}

      {/* ── the accountant's read ─────────────────────────────────────── */}
      {tab === 'reports' && (
      /* `print-flow`: the shell's print contract drops every other child of
         .print-page, so this is what marks the report as the document. */
      <div className="space-y-3 print-flow">
        {/* A4 for the Print path: the paper the report is laid out for. Save
            PDF passes the same box to WebView2 itself. */}
        <style>{`@page { size: A4; margin: 12mm; }`}</style>

        {/* The report's own masthead: it is the document, so it prints too. */}
        <div className="flex flex-wrap items-end justify-between gap-2 border-b-2 border-ds-ink pb-2">
          <div>
            <div className="text-base font-bold text-ds-ink">
              {brandingSettings?.appName || brandingSettings?.lab_name || 'Dental Solutions'}
            </div>
            <div className="text-[12px] font-bold uppercase tracking-[0.2em] text-ds-body">
              {reportTab === 'expense' ? 'Expense Report' : reportTab === 'profit' ? 'Profit Report' : 'Cash Book'}
            </div>
          </div>
          <div className="text-right text-[11px] text-ds-muted">
            <div>
              {reportFrom || reportTo
                ? `${reportFrom || 'beginning'} → ${reportTo || 'today'}`
                : 'All recorded expenses'}
              {reportSearch.trim() ? ` · matching "${reportSearch.trim()}"` : ''}
            </div>
            <div>generated {new Date().toLocaleString()}</div>
          </div>
        </div>

        {/* Two reports, one at a time: side by side they were cramped, and
            each answers a different question. */}
        <div className="no-print flex flex-wrap items-center justify-between gap-2">
          <TabsNav<ReportTab>
            tabs={[
              { id: 'expense', label: 'Expense Report', icon: Receipt },
              { id: 'profit', label: 'Profit Report', icon: BarChart3 },
              { id: 'cash', label: 'Cash Book', icon: Wallet },
            ]}
            activeTab={reportTab}
            onChange={setReportTab}
            variant="contained"
          />
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void printCurrentDocument()} className="ds-glass-pill text-xs">
              <Printer className="h-3.5 w-3.5" aria-hidden /> Print
            </button>
            <button type="button" onClick={() => void downloadReportPdf()} className="ds-glass-pill text-xs">
              <Receipt className="h-3.5 w-3.5" aria-hidden /> Download PDF
            </button>
          </div>
        </div>

        {/* The report's window: search any expense, or narrow by date. It
            drives the tables AND the printed/PDF report, so the paper always
            says what it covers (the masthead repeats the window). */}
        <div className="no-print flex flex-wrap items-center gap-2">
          <DatePickerRange
            from={reportFrom}
            to={reportTo}
            onChange={(f, t) => { setReportFrom(f); setReportTo(t); }}
          />
          <GlassSelect
            value={reportCategory}
            onChange={setReportCategory}
            ariaLabel="Filter the report by expense head"
            className="h-8 px-3 text-xs font-semibold text-ds-ink"
            options={[
              { value: 'all', label: 'All heads' },
              { value: 'none', label: 'Uncategorised' },
              ...categories.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
          <label className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ds-muted" aria-hidden />
            <input
              type="search"
              value={reportSearch}
              onChange={(event) => setReportSearch(event.target.value)}
              placeholder="Search any expense - description, category, clinic, note, method"
              aria-label="Search the expense report"
              className="ds-input w-full pl-8 text-xs"
            />
          </label>
          {(reportFrom || reportTo || reportSearch || reportCategory !== 'all') && (
            <button
              type="button"
              onClick={() => { setReportFrom(''); setReportTo(''); setReportSearch(''); setReportCategory('all'); }}
              className="ds-glass-pill text-xs"
            >
              Clear
            </button>
          )}
        </div>

        {reportTab === 'expense' && (
        <div className="ds-glass-card rounded-2xl overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line px-4 py-2.5">
            <div>
              <h3 className="text-[13px] font-bold text-ds-ink">Expense Ledger</h3>
              <p className="text-[11px] text-ds-muted">One row per expense, oldest first, with the balance running down the column.</p>
            </div>
            <span className="text-[11px] font-semibold text-ds-body">
              {ledgerRows.length} {ledgerRows.length === 1 ? 'entry' : 'entries'} · {formatPKR(reportTotal)}
            </span>
          </div>
          {/* No inner scroller: the page scrolls, and on paper a capped box
              would clip the report to its first screenful. */}
          <div>
            <table className="w-full border-collapse text-left text-xs">
              <thead className="ds-th sticky top-0 z-10">
                <tr>
                  <th scope="col" className="px-3 py-2">Date</th>
                  <th scope="col" className="px-3 py-2">Head</th>
                  <th scope="col" className="px-3 py-2">Expense</th>
                  <th scope="col" className="px-3 py-2">Method</th>
                  <th scope="col" className="px-3 py-2 text-right">Amount</th>
                  <th scope="col" className="px-3 py-2 text-right">Running</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line">
                {ledgerRows.map(({ expense: e, running }) => (
                  <tr key={e.id} className="hover:bg-ds-sunken/60">
                    <td className="px-3 py-1.5 whitespace-nowrap text-ds-muted tabular-nums">{e.date}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap">
                      <StatusChip tone="neutral">{e.categoryName || 'Uncategorised'}</StatusChip>
                    </td>
                    <td className="px-3 py-1.5">
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-ds-ink">{e.description}</div>
                        <div className="truncate text-[10.5px] text-ds-muted">
                          {e.paidTo ? `Paid to ${e.paidTo}` : e.clinicName || 'Lab-wide'}
                          {e.paidTo && e.clinicName ? ` · ${e.clinicName}` : ''}
                          {e.notes ? ` · ${e.notes}` : ''}
                          {e.commissionPayoutId ? ' · from commission payout' : ''}
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap capitalize text-ds-body">{e.paymentMethod || '—'}</td>
                    <td className="px-3 py-1.5 text-right font-mono font-semibold tabular-nums text-ds-ink">{formatPKR(e.amount)}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-ds-muted">{formatPKR(running)}</td>
                  </tr>
                ))}
                {ledgerRows.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-8 text-center text-ds-muted">No expenses match this window.</td></tr>
                )}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-ds-line bg-ds-sunken/60 font-bold">
                  <td className="px-3 py-2" colSpan={4}>TOTAL ({ledgerRows.length} {ledgerRows.length === 1 ? 'entry' : 'entries'})</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(reportTotal)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(reportTotal)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
        )}

        {reportTab === 'profit' && (
        <div className="ds-glass-card rounded-2xl overflow-hidden">
          <div className="border-b border-ds-line px-4 py-2.5">
            <h3 className="text-[13px] font-bold text-ds-ink">Profit by month</h3>
            <p className="text-[11px] text-ds-muted">Collected money − expenses. Collected is cash received, the same basis as the commission statement.</p>
          </div>
          {/* No inner scroller: the page scrolls, and on paper a capped box
              would clip the report to its first screenful. */}
          <div>
            <table className="w-full border-collapse text-left text-xs">
              <thead className="ds-th sticky top-0 z-10">
                <tr>
                  <th scope="col" className="px-3 py-2">Month</th>
                  <th scope="col" className="px-3 py-2 text-right">Collected</th>
                  <th scope="col" className="px-3 py-2 text-right">Expenses</th>
                  <th scope="col" className="px-3 py-2 text-right">Profit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line">
                {profitRows.map((row) => (
                  <tr key={row.month} className="hover:bg-ds-sunken/60">
                    <td className="px-3 py-1.5 font-bold text-ds-ink whitespace-nowrap">{monthLabel(row.month)}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums">{formatPKR(row.collected)}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums">{formatPKR(row.expenses)}</td>
                    <td className={`px-3 py-1.5 text-right font-mono font-bold tabular-nums ${row.profit < 0 ? 'text-ds-risk-ink' : 'text-ds-ink'}`}>
                      {formatPKR(row.profit)}
                    </td>
                  </tr>
                ))}
                {profitRows.length === 0 && (
                  <tr><td colSpan={4} className="px-3 py-6 text-center text-ds-muted">No money in or out in this window.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        )}

        {reportTab === 'cash' && (
        <div className="ds-glass-card rounded-2xl overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line px-4 py-2.5">
            <div>
              <h3 className="text-[13px] font-bold text-ds-ink">Cash Book</h3>
              <p className="text-[11px] text-ds-muted">
                Money in (payments, advance deposits) and money out (expenses, refunds), with the net running down the column.
              </p>
            </div>
            <span className="text-[11px] font-semibold text-ds-body">
              Opening {formatPKR(openingBalance)} · In {formatPKR(cashIn)} · Out {formatPKR(cashOut)} · Closing{' '}
              {formatPKR(openingBalance + cashIn - cashOut)}
            </span>
          </div>
          <div>
            <table className="w-full border-collapse text-left text-xs">
              <thead className="ds-th sticky top-0 z-10">
                <tr>
                  <th scope="col" className="px-3 py-2">Date</th>
                  <th scope="col" className="px-3 py-2">Voucher ID</th>
                  <th scope="col" className="px-3 py-2">Party</th>
                  <th scope="col" className="px-3 py-2">Narration</th>
                  <th scope="col" className="px-3 py-2 text-right">IN</th>
                  <th scope="col" className="px-3 py-2 text-right">OUT</th>
                  <th scope="col" className="px-3 py-2 text-right">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line">
                {/* The carried-forward line a cash book opens with. */}
                <tr className="italic text-ds-body">
                  <td className="px-3 py-1.5" />
                  <td className="px-3 py-1.5" />
                  <td className="px-3 py-1.5" colSpan={3}>Previous Balance</td>
                  <td className="px-3 py-1.5" />
                  <td className="px-3 py-1.5 text-right font-mono font-semibold tabular-nums text-ds-ink">
                    {formatPKR(openingBalance)}
                  </td>
                </tr>
                {cashRows.map((r) => (
                  <tr key={r.id} className="hover:bg-ds-sunken/60">
                    <td className="px-3 py-1.5 whitespace-nowrap text-ds-muted tabular-nums">{dayLabel(r.date)}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap font-semibold text-ds-ink">{r.voucher}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap text-ds-body">{r.party}</td>
                    <td className="max-w-[380px] truncate px-3 py-1.5 text-ds-body" title={r.narration}>{r.narration}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-ds-pos-ink">{r.inAmt ? formatPKR(r.inAmt) : '0'}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-ds-risk-ink">{r.outAmt ? formatPKR(r.outAmt) : '0'}</td>
                    <td className={`px-3 py-1.5 text-right font-mono tabular-nums ${r.balance < 0 ? 'text-ds-risk-ink' : 'text-ds-ink'}`}>
                      {formatPKR(r.balance)}
                    </td>
                  </tr>
                ))}
                {cashRows.length === 0 && (
                  <tr><td colSpan={7} className="px-3 py-8 text-center text-ds-muted">No money in or out in this window.</td></tr>
                )}
              </tbody>
              <tfoot>
                {/* Like the book it imitates: IN and OUT totals, no balance cell. */}
                <tr className="border-t-2 border-ds-line bg-ds-sunken/60 font-bold">
                  <td className="px-3 py-2" colSpan={4}>Total ({cashRows.length} {cashRows.length === 1 ? 'entry' : 'entries'})</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(cashIn)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(cashOut)}</td>
                  <td className="px-3 py-2" />
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
        )}
      </div>
      )}

      {/* ── record / edit ─────────────────────────────────────────────── */}
      <Modal open={editorOpen} onClose={() => setEditorOpen(false)} label={editing ? 'Edit expense voucher' : 'Expense voucher'} maxWidth="max-w-xl">
        <div className="space-y-3 p-1">
          {/* Voucher head: the document this form is - what it is, when it is
              dated, and the amount it will post, readable before scrolling. */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ds-line bg-ds-sunken/60 px-3 py-2">
            <div>
              <div className="text-[10px] font-bold uppercase tracking-[0.14em] text-ds-muted">
                Expense Voucher
              </div>
              <div className="text-[11px] font-semibold text-ds-ink">
                {editing
                  ? `Editing ${editing.id.slice(-8).toUpperCase()} · ${form.date}`
                  : `New entry · dated ${form.date} · posted on save`}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[10px] uppercase tracking-wider text-ds-muted">Amount</div>
              <div className="ds-num text-base font-bold text-ds-ink">
                {formatPKR(Number(form.amount) || 0)}
              </div>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Date" required>
              {(control) => (
                <DatePickerSingle id={control.id} label="Date" value={form.date} onChange={(date) => setForm({ ...form, date })} className="w-full" />
              )}
            </Field>
            <Field label="Amount (PKR)" required error={formError ?? undefined}>
              {(control) => (
                <input
                  {...control}
                  type="number"
                  min={0}
                  step="0.01"
                  value={form.amount}
                  onChange={(event) => setForm({ ...form, amount: event.target.value })}
                />
              )}
            </Field>
          </div>
          <Field label="Description" required>
            {(control) => (
              <input
                {...control}
                value={form.description}
                onChange={(event) => setForm({ ...form, description: event.target.value })}
                placeholder="e.g. November rent, zirconia blanks, courier to Iqbal Dental"
              />
            )}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Category">
              {(control) => (
                <GlassSelect
                  triggerId={control.id}
                  value={form.categoryId}
                  onChange={(categoryId) => setForm({ ...form, categoryId })}
                  ariaLabel="Category"
                  className="h-9 w-full px-3 text-xs font-semibold text-ds-ink"
                  options={[{ value: '', label: 'Uncategorised' }, ...categories.map((c) => ({ value: c.id, label: c.name }))]}
                />
              )}
            </Field>
            <Field label="Paid with">
              {(control) => (
                <GlassSelect
                  triggerId={control.id}
                  value={form.paymentMethod}
                  onChange={(paymentMethod) => setForm({ ...form, paymentMethod })}
                  ariaLabel="Paid with"
                  className="h-9 w-full px-3 text-xs font-semibold text-ds-ink"
                  options={EXPENSE_METHODS.map((m) => ({ value: m, label: m.charAt(0).toUpperCase() + m.slice(1) }))}
                />
              )}
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Paid to" hint="Optional. Who received the money: supplier, employee, partner, landlord.">
              {(control) => (
                <input
                  {...control}
                  value={form.paidTo}
                  onChange={(event) => setForm({ ...form, paidTo: event.target.value })}
                  placeholder="e.g. Zirconia Traders, Ali Raza (tech)"
                />
              )}
            </Field>
            <Field label="Clinic" hint="Optional. Tagging a clinic posts the cost to that clinic's ledger; leave it empty for a lab-wide cost.">
              {(control) => (
                <GlassSelect
                  triggerId={control.id}
                  value={form.clinicId}
                  onChange={(clinicId) => setForm({ ...form, clinicId })}
                  ariaLabel="Clinic"
                  searchable
                  className="h-9 w-full px-3 text-xs font-semibold text-ds-ink"
                  options={[{ value: '', label: 'Lab-wide (no clinic)' }, ...labs.map((l) => ({ value: l.id, label: l.name }))]}
                />
              )}
            </Field>
          </div>
          <Field label="Note">
            {(control) => (
              <input
                {...control}
                value={form.notes}
                onChange={(event) => setForm({ ...form, notes: event.target.value })}
                placeholder="Reference, cheque number, what it was for"
              />
            )}
          </Field>
          <div className="flex flex-wrap items-center gap-3">
            <input
              ref={fileRef}
              type="file"
              accept="image/*,application/pdf"
              className="hidden"
              onChange={(event) => pickReceipt(event.target.files?.[0])}
            />
            <button type="button" onClick={() => fileRef.current?.click()} className="ds-glass-pill text-xs">
              <Receipt className="h-3.5 w-3.5" aria-hidden /> {form.receiptName ? 'Replace receipt' : 'Attach receipt'}
            </button>
            {form.receiptName && (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-ds-body">
                {form.receiptName}
                <button
                  type="button"
                  onClick={() => setForm({ ...form, receiptName: '', receiptUrl: '' })}
                  aria-label="Remove receipt"
                  className="text-ds-muted hover:text-ds-risk-ink cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </span>
            )}
            <label className="ml-auto flex items-center gap-1.5 text-[11px] font-semibold text-ds-body cursor-pointer select-none">
              <input
                type="checkbox"
                checked={form.recurring}
                onChange={(event) => setForm({ ...form, recurring: event.target.checked })}
              />
              Repeat monthly
            </label>
          </div>
          {/* Voucher footer: what will post, then the action. */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ds-line pt-3">
            <span className="text-[11px] text-ds-muted">
              {form.paymentMethod.toUpperCase()} · {form.clinicId ? 'posts to the clinic ledger' : 'lab-wide cost'}
            </span>
            <div className="flex gap-2">
              <button type="button" onClick={() => setEditorOpen(false)} className="ds-glass-pill text-xs">Cancel</button>
              <button type="button" onClick={submit} disabled={!canEdit} className="ds-glass-pill text-xs font-bold disabled:opacity-50">
                {editing ? 'Save voucher' : 'Post voucher'}
              </button>
            </div>
          </div>
        </div>
      </Modal>

      {/* ── categories ───────────────────────────────────────────────── */}
      <Modal open={categoriesOpen} onClose={() => setCategoriesOpen(false)} label="Expense categories" maxWidth="max-w-md">
        <div className="space-y-3 p-1">
          <p className="text-[11px] leading-relaxed text-ds-muted">
            Categories are shared by the register and the report. The shipped ones can be renamed but not deleted; your
            own can be removed.
          </p>
          <ul className="divide-y divide-ds-line rounded-xl border border-ds-line">
            {categories.map((c) => (
              <li key={c.id} className="flex items-center gap-2 px-3 py-2">
                {renaming?.id === c.id ? (
                  <>
                    <input
                      value={renaming.name}
                      onChange={(event) => setRenaming({ id: c.id, name: event.target.value })}
                      aria-label={`Rename ${c.name}`}
                      className="ds-input min-w-0 flex-1 text-xs"
                    />
                    <button type="button" onClick={renameCategory} aria-label="Save name" className="p-1 text-ds-pos-ink cursor-pointer">
                      <Check className="h-4 w-4" />
                    </button>
                    <button type="button" onClick={() => setRenaming(null)} aria-label="Cancel rename" className="p-1 text-ds-muted cursor-pointer">
                      <X className="h-4 w-4" />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 text-xs font-semibold text-ds-ink">{c.name}</span>
                    {c.isSystem && <StatusChip tone="neutral">shipped</StatusChip>}
                    <button
                      type="button"
                      onClick={() => setRenaming({ id: c.id, name: c.name })}
                      aria-label={`Rename category ${c.name}`}
                      className="p-1 text-ds-muted hover:text-ds-ink cursor-pointer"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeCategory(c)}
                      disabled={c.isSystem}
                      aria-label={`Delete category ${c.name}`}
                      className="p-1 text-ds-risk-ink disabled:opacity-30 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-2">
            <input
              value={newCategory}
              onChange={(event) => setNewCategory(event.target.value)}
              placeholder="New category name"
              aria-label="New category name"
              className="ds-input min-w-0 flex-1 text-xs"
            />
            <button type="button" onClick={addCategory} className="ds-glass-pill text-xs font-bold">Add</button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete this expense?"
        tone="rose"
        typedPhrase="DELETE"
        confirmLabel="Delete expense"
        consequences={[
          `${deleteTarget ? formatPKR(deleteTarget.amount) : ''} · ${deleteTarget?.description ?? ''}`,
          'The register and the report stop counting it; the audit trail keeps the record of what it was.',
        ]}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />
    </div>
  );
};

export default ExpensesView;
