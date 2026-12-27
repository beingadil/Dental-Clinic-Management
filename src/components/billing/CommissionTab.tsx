import React, { useMemo, useState } from 'react';
import { useAppAuth, useAppBilling, useAppLabs } from '../../context/AppContext';
import { canPost } from '../../services/permissions';
import { recordCommissionExpense, removeCommissionExpense } from '../../services/expenseDomain';
import { collectAllPayments } from '../../services/ledgerDomain';
import { formatPKR } from '../../services/financeDomain';
import { loadAssignments, loadPersons } from '../../services/persons';
import { clinicOwnershipHistoryRepo } from '../../db/repos';
import {
  buildCommission,
  buildMonthPeriods,
  loadPayouts,
  recordPayout,
  topUpPayout,
  removePayout,
  type CommissionPeriodBlock,
  type CommissionPersonRow,
  type CommissionPayout,
} from '../../services/commission';
import { buildXlsx, XL, type XlsxCell, type XlsxSheet } from '../../lib/xlsx';
import { saveFile } from '../../lib/saveFile';
import { ConfirmDialog, DataTable, Field, GlassSelect, Modal, StatusChip, type DataTableColumn } from '../common/ui';
import { ReportShell } from '../reports/ReportShell';
import { DatePickerSingle } from '../common/DatePickerSingle';
import { MonthPicker } from '../common/MonthPicker';
import {
  closedMonthFor,
  getClosingStartMonth,
  setClosingStartMonth,
} from '../../services/monthClose';
import { CalendarCheck, Download, HandCoins, RotateCcw } from 'lucide-react';

const todayISO = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

interface Props {
  /** Jump to the Partners tab when there is nobody to pay yet. */
  onOpenPartners?: () => void;
}

/**
 * Commission statement.
 *
 * Paid on COLLECTED money, in the period the clinic paid (the rules live in
 * services/commission, where they are tested). Billed value sits beside it
 * because the gap between "billed" and "collected" is the whole conversation
 * with a partner — but the commission column never multiplies billed value.
 *
 * PAYOUTS ARE RECORDS, NOT CHECKBOXES
 * Marking a period paid writes a row with its own snapshot (amount, rate, the
 * billed and collected figures at the time, the date, who recorded it) plus an
 * audit entry. It cannot be edited afterwards: a wrong payout is reopened behind
 * a typed confirmation and recorded again, so the trail shows both movements
 * instead of one rewritten number.
 */
export const CommissionTab: React.FC<Props> = ({ onOpenPartners }) => {
  const { user } = useAppAuth();
  const { invoices, accountAdjustments, advancePayments } = useAppBilling();
const { labs } = useAppLabs();
  /* Recording or reopening a payout moves money out of the practice, so it is
     a billing post, not a report read. reports:view (held by the read-only
     Audit Checker) opens the statement; payment:record decides who can settle it. */
  const canPay = canPost(user, 'payment:record');
  const [persons] = useState(() => loadPersons());
  const [assignments] = useState(() => loadAssignments());
  const [ownershipHistory] = useState(() => {
    try {
      return clinicOwnershipHistoryRepo.all();
    } catch {
      return [];
    }
  });
  /* Statement periods ARE calendar months now, anchored to the one date that
     says where closing work starts — the month after the newest month-end
     close. The old "month ends on day N" cutoff and "show N periods" count
     were doing the same job twice; a month is closed as one position, so the
     statement reads in whole months that line up with the closings. */
  const [closingStart, setClosingStart] = useState<string>(() => getClosingStartMonth());
  const [personFilter, setPersonFilter] = useState('all');
  /* Empty periods are history, not information: a statement that opens on six
     cards of "nothing happened" buries the one period the reader came for. The
     default is the periods with activity; the rest stay one click away. */
  const [showEmpty, setShowEmpty] = useState(false);
  const [payouts, setPayouts] = useState<CommissionPayout[]>(() => loadPayouts());
  const [payTarget, setPayTarget] = useState<{ block: CommissionPeriodBlock; row: CommissionPersonRow; mode: 'new' | 'topup' } | null>(null);
  const [payForm, setPayForm] = useState({ amount: '', paidOn: todayISO(), note: '' });
  const [payError, setPayError] = useState<string | null>(null);
  const [reopenTarget, setReopenTarget] = useState<{ row: CommissionPersonRow; payout: CommissionPayout } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const periods = useMemo(() => buildMonthPeriods(closingStart), [closingStart]);
  /* A legacy payment slice can be missing its clinic; the invoice it sits on
     still knows it. Attribute before summing so old receipts are not dropped. */
  const payments = useMemo(() => {
    const labByInvoice = new Map(invoices.map((inv) => [inv.id, inv.lab_id]));
    return collectAllPayments(invoices).map((payment) => ({
      ...payment,
      lab_id: payment.lab_id || labByInvoice.get(payment.invoice_id || '') || '',
    }));
  }, [invoices]);

  const blocks = useMemo(
    () =>
      buildCommission({
        invoices,
        payments,
        advances: advancePayments,
        refunds: accountAdjustments,
        labs,
        persons,
        assignments,
        ownershipHistory,
        payouts,
        periods,
        personFilter,
      }),
    [invoices, payments, advancePayments, accountAdjustments, labs, persons, assignments, ownershipHistory, payouts, periods, personFilter],
  );

  const activeBlocks = useMemo(() => blocks.filter((block) => block.rows.length > 0), [blocks]);
  const emptyPeriodCount = blocks.length - activeBlocks.length;
  const shownBlocks = showEmpty ? blocks : activeBlocks;

  const totals = blocks.reduce(
    (acc, block) => ({
      billed: acc.billed + block.totals.billed,
      collected: acc.collected + block.totals.collected,
      commission: acc.commission + block.totals.commission,
      paid: acc.paid + block.totals.paid,
      outstanding: acc.outstanding + block.totals.outstanding,
    }),
    { billed: 0, collected: 0, commission: 0, paid: 0, outstanding: 0 },
  );

  /** The closing start is shared with the month-end closing dialog. */
  const changeClosingStart = (value: string) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return;
    setClosingStart(value);
    setClosingStartMonth(value);
  };

  const openPayout = (block: CommissionPeriodBlock, row: CommissionPersonRow, mode: 'new' | 'topup' = 'new') => {
    setPayTarget({ block, row, mode });
    setPayForm({
      amount: String(Math.max(0, Math.round(row.outstanding || row.commission))),
      paidOn: todayISO(),
      note: '',
    });
    setPayError(null);
  };

  /** The blended rate actually paid: total commission over collected money.
   *  The old snapshot stored the FIRST clinic's rate, which misstates a
   *  per-clinic partner with several clinics. */
  const paidRateFor = (row: CommissionPersonRow): number => {
    if (row.collected > 0) return Math.round((row.commission / row.collected) * 10000) / 100;
    return persons.find((p) => p.id === row.personId)?.commissionRate ?? 0;
  };

  const submitPayout = () => {
    const personId = payTarget?.row.personId ?? null;
    if (!payTarget || !personId || !canPay) return;
    const { block, row, mode } = payTarget;
    try {
      const amount = Number(payForm.amount);
      let payout;
      if (mode === 'topup' && row.payout) {
        payout = topUpPayout({
          payout: row.payout,
          additional: amount,
          paidOn: payForm.paidOn,
          note: payForm.note,
          actor: user?.name || 'System',
          earned: row.commission,
        });
      } else {
        payout = recordPayout({
          personId,
          personName: row.personName,
          period: block.period,
          rate: paidRateFor(row),
          billed: row.billed,
          collected: row.collected,
          commission: row.commission,
          amount,
          paidOn: payForm.paidOn,
          note: payForm.note,
          actor: user?.name || 'System',
        });
      }
      /* The payout is money out: it lands in the expense register in the same
         action, linked 1:1 so it cannot be expensed twice. */
      recordCommissionExpense({
        payoutId: payout.id,
        amount: payout.amount,
        date: payForm.paidOn,
        partnerName: row.personName,
        periodLabel: block.period.label,
        actor: user?.name || 'System',
      });
      setPayouts(loadPayouts());
      setPayTarget(null);
    } catch (error) {
      setPayError(error instanceof Error ? error.message : 'Could not record the payout.');
    }
  };

  const confirmReopen = () => {
    if (!reopenTarget) return;
    try {
      removePayout({
        id: reopenTarget.payout.id,
        actor: user?.name || 'System',
        reason: 'payout_reopened_from_statement',
      });
      /* The linked expense goes with the payout - it recorded the same money.
         The audit trail keeps both removals. */
      removeCommissionExpense(reopenTarget.payout.id, user?.name || 'System');
    } catch {
      // A failed removal leaves the row paid on screen, which is the truth.
    }
    setPayouts(loadPayouts());
    setReopenTarget(null);
  };

  const exportExcel = async () => {
    setExportError(null);
    const titleRows: XlsxCell[][] = [
      [{ value: 'Commission statement', style: XL.totalLabel }],
      [{ value: 'Basis: collected money · calendar months (month-end closing)' }],
      [
        {
          value: `Periods: ${periods.length}${
            periods.length ? ` (${periods[0].start} → ${periods[periods.length - 1].end})` : ''
          }`,
        },
      ],
      [
        {
          value: `Partner: ${
            personFilter === 'all'
              ? 'All partners'
              : persons.find((p) => p.id === personFilter)?.name ?? 'Selected'
          }`,
        },
      ],
      [{ value: 'All amounts in PKR' }],
      [{ value: '' }],
    ];
    const header = ['Period', 'Partner', 'Clinics', 'Cases', 'Billed', 'Collected', 'Rate', 'Commission', 'Status'];
    const sheets: XlsxSheet[] = [
      {
        name: 'Commission',
        rows: [
          ...titleRows,
          header.map((value) => ({ value, style: XL.header })),
          ...blocks.flatMap((block) =>
            block.rows.map((row) => [
              { value: `${block.period.label} (${block.period.start} → ${block.period.end})` },
              { value: row.personName },
              { value: row.clinics.map((clinic) => clinic.labName).join(', ') || '—' },
              { value: row.cases, style: XL.count },
              { value: Math.round(row.billed), style: XL.money },
              { value: Math.round(row.collected), style: XL.money },
              { value: row.rateLabel },
              { value: Math.round(row.commission), style: XL.money },
              { value: row.payout ? `Paid ${row.payout.paidOn}` : 'Due' },
            ]),
          ),
          [
            { value: 'TOTAL', style: XL.totalLabel },
            { value: '' },
            { value: '' },
            { value: blocks.reduce((sum, block) => sum + block.totals.cases, 0), style: XL.totalCount },
            { value: Math.round(totals.billed), style: XL.totalMoney },
            { value: Math.round(totals.collected), style: XL.totalMoney },
            { value: '' },
            { value: Math.round(totals.commission), style: XL.totalMoney },
            { value: `Paid ${formatPKR(totals.paid)}` },
          ],
        ],
        widths: [30, 18, 30, 8, 14, 14, 12, 14, 16],
        freezeRows: titleRows.length + 2,
      },
    ];
    try {
      const bytes = buildXlsx(sheets);
      await saveFile('commission-statement.xlsx', bytes, {
        extension: 'xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        dialogTitle: 'Save commission statement',
      });
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Could not build the workbook.');
    }
  };

  const columns: DataTableColumn<CommissionPersonRow>[] = [
    {
      header: 'Partner',
      render: (row) => (
        <div className="min-w-0">
          <div className={`truncate text-[12px] font-semibold ${row.personId ? 'text-ds-ink' : 'text-ds-muted'}`}>
            {row.personName}
          </div>
          <div className="truncate text-[10.5px] text-ds-muted">
            {row.clinics.length} clinic{row.clinics.length === 1 ? '' : 's'} · {row.rateLabel}
          </div>
        </div>
      ),
    },
    {
      header: 'Clinics this period',
      render: (row) => (
        <span className="text-[11px] text-ds-body" title={row.clinics.map((clinic) => clinic.labName).join(', ')}>
          {row.clinics.slice(0, 2).map((clinic) => clinic.labName).join(', ') || '—'}
          {row.clinics.length > 2 && <span className="text-ds-muted"> +{row.clinics.length - 2}</span>}
        </span>
      ),
    },
    { header: 'Cases', align: 'right', render: (row) => <span className="ds-num">{row.cases}</span> },
    {
      header: 'Billed',
      align: 'right',
      render: (row) => <span className="ds-num text-ds-muted">{formatPKR(row.billed)}</span>,
    },
    {
      header: 'Collected',
      align: 'right',
      render: (row) => <span className="ds-num">{formatPKR(row.collected)}</span>,
    },
    {
      header: 'Commission',
      align: 'right',
      render: (row) => (
        <span className={`ds-num font-bold ${row.commission < 0 ? 'text-ds-risk' : 'text-ds-ink'}`}>
          {formatPKR(row.commission)}
        </span>
      ),
    },
    {
      header: 'Payout',
      render: (row) => {
        if (!row.personId) return <span className="text-[11px] text-ds-muted">Not payable</span>;
        if (row.payout) {
          const overpaid = row.outstanding < 0;
          return (
            <div className="flex flex-col gap-1">
              <StatusChip tone={overpaid ? 'due' : 'settled'} dot>
                {overpaid ? `Overpaid ${formatPKR(-row.outstanding)}` : `Paid ${formatPKR(row.payout.amount)}`}
              </StatusChip>
              <span className="text-[10px] text-ds-muted">on {row.payout.paidOn}</span>
              <div className="flex flex-wrap items-center gap-2">
                {canPay && row.outstanding > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const block = blocks.find((candidate) => candidate.period.key === row.periodKey);
                      if (block) openPayout(block, row, 'topup');
                    }}
                    className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-ds-accent hover:underline cursor-pointer"
                  >
                    <HandCoins className="h-3 w-3" aria-hidden />
                    Pay balance {formatPKR(row.outstanding)}
                  </button>
                )}
                {canPay && (
                  <button
                    type="button"
                    onClick={() => setReopenTarget({ row, payout: row.payout! })}
                    className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-ds-muted hover:text-ds-ink cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden />
                    Reopen
                  </button>
                )}
              </div>
            </div>
          );
        }
        return (
          <button
            type="button"
            onClick={() => {
              const block = blocks.find((candidate) => candidate.period.key === row.periodKey);
              if (block) openPayout(block, row);
            }}
            disabled={row.commission <= 0 || !canPay}
            className="ds-glass-pill text-[11px] disabled:opacity-50 disabled:cursor-not-allowed"
            title={
              !canPay
                ? 'Your role cannot record payouts'
                : row.commission <= 0
                ? 'Nothing collected, so nothing to pay'
                : undefined
            }
          >
            <HandCoins className="h-3.5 w-3.5" aria-hidden />
            Mark paid
          </button>
        );
      },
    },
  ];

  const first = periods[0];
  const last = periods[periods.length - 1];

  return (
    <div className="space-y-4">
      <ReportShell
        title="Commission statement"
        description="Partners earn a share of money their clinics actually pay. Billed value is shown beside it for context — it is never the basis for commission."
        scope={[
          { label: 'Basis', value: 'Collected' },
          { label: 'Period', value: first && last ? `${first.start} → ${last.end}` : '—' },
          { label: 'Closings start', value: closingStart },
          { label: 'Months', value: String(periods.length) },
          {
            label: 'Partner',
            value:
              personFilter === 'all'
                ? 'All partners'
                : persons.find((person) => person.id === personFilter)?.name ?? 'Selected',
          },
        ]}
        actions={
          <button type="button" onClick={exportExcel} className="ds-glass-pill text-xs">
            <Download className="h-3.5 w-3.5" aria-hidden />
            Export to Excel
          </button>
        }
      >
        <div className="flex flex-wrap items-end gap-3">
          {/* One date, one meaning: from this month forward the statement has
              a period, and this is the same start the closing dialog uses. */}
          <div className="flex flex-col gap-1 text-[10px] font-bold uppercase tracking-wider text-ds-muted">
            <span>Closings from</span>
            {/* A month grid rather than the browser's own month spinner: the
                statement is built from calendar months, and the picker has to
                reach a year back without a spinner arrow. */}
            <MonthPicker
              label="Closings from"
              value={closingStart}
              onChange={changeClosingStart}
              className="w-[9.5rem]"
            />
          </div>
          <div className="flex flex-col gap-1 text-[10px] font-bold uppercase tracking-wider text-ds-muted">
            <span>Partner</span>
            {/* Same control as the reports: one dropdown language across the
                billing screens, and a search box once a lab has many partners. */}
            <GlassSelect
              value={personFilter}
              onChange={setPersonFilter}
              ariaLabel="Filter commission by partner"
              className="h-8 px-3 text-xs font-semibold normal-case tracking-normal text-ds-ink"
              options={[
                { value: 'all', label: 'All partners' },
                ...persons.map((person) => ({ value: person.id, label: person.name })),
              ]}
            />
          </div>
          <p className="ml-auto flex items-center gap-1.5 text-[11px] text-ds-muted">
            <CalendarCheck className="h-3.5 w-3.5" aria-hidden />
            Calendar months · paid on collected money — advance credit is not counted twice
          </p>
        </div>

        {exportError && (
          <p className="rounded-lg border border-ds-risk/40 bg-ds-risk-soft px-3 py-2 text-[11px] text-ds-risk-ink">
            {exportError}
          </p>
        )}

        {emptyPeriodCount > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-ds-muted">
              Showing {activeBlocks.length} period{activeBlocks.length === 1 ? '' : 's'} with activity
              {showEmpty ? ` of ${blocks.length}` : ''} · {emptyPeriodCount} with none
            </p>
            <button
              type="button"
              onClick={() => setShowEmpty((value) => !value)}
              className="ds-glass-pill text-[11px]"
            >
              {showEmpty ? 'Hide empty periods' : `Show ${emptyPeriodCount} empty`}
            </button>
          </div>
        )}

        <dl className="ds-daystrip grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
          <div className="ds-daystrip-cell">
            <dt>Billed</dt>
            <dd className="ds-num">{formatPKR(totals.billed)}</dd>
          </div>
          <div className="ds-daystrip-cell">
            <dt>Collected</dt>
            <dd className="ds-num">{formatPKR(totals.collected)}</dd>
          </div>
          <div className="ds-daystrip-cell">
            <dt>Commission earned</dt>
            <dd className="ds-num font-bold">{formatPKR(totals.commission)}</dd>
          </div>
          <div className="ds-daystrip-cell">
            <dt>Paid out</dt>
            <dd className="ds-num">{formatPKR(totals.paid)}</dd>
          </div>
          <div className="ds-daystrip-cell">
            <dt>Outstanding</dt>
            <dd className={`ds-num font-bold ${totals.outstanding > 0 ? 'text-ds-late' : ''}`}>
              {formatPKR(totals.outstanding)}
            </dd>
          </div>
        </dl>

        {persons.length === 0 ? (
          <div className="px-2 py-8 text-center">
            <p className="text-sm font-semibold text-ds-ink">Nobody owns a clinic yet</p>
            <p className="mx-auto mt-1 max-w-[52ch] text-xs text-ds-muted">
              Commission is paid to partners, so add a partner and assign them their clinics first. Until then this
              statement can still show billing totals, but there is nobody to pay.
            </p>
            {onOpenPartners && (
              <button type="button" onClick={onOpenPartners} className="ds-glass-pill mt-3 text-xs font-bold">
                Open Partners
              </button>
            )}
          </div>
        ) : shownBlocks.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-ds-muted">
            No partner clinic was billed or paid in these {blocks.length} periods. Widen the period count above to
            look further back.
          </p>
        ) : (
          shownBlocks.map((block) => {
            /* Rows exist even when no clinic is owned: an unassigned clinic's
               billing still belongs on the statement — it just has nobody to
               pay — so the table renders whenever there is anything at all. */
            const hasRows = block.rows.length > 0;
            /* How much of this month is actually closed. The statement shows
               the closing position beside the period, because a month that
               has not been closed is still provisional. */
            const closed = closedMonthFor(block.period.key);
            const clinicsInBlock = Array.from(
              new Set(block.rows.flatMap((row) => row.clinics.map((clinic) => clinic.labId))),
            );
            const closedCount = clinicsInBlock.filter((labId) => closed.has(labId)).length;
            return (
              <div key={block.period.key} className="ds-plane overflow-hidden">
                <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pb-2 pt-3">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <h3 className="text-[13px] font-bold text-ds-ink">{block.period.label}</h3>
                    <span className="text-[11px] text-ds-muted">
                      {block.period.start} → {block.period.end}
                    </span>
                    {clinicsInBlock.length > 0 &&
                      (closedCount === clinicsInBlock.length ? (
                        <StatusChip tone="settled">Month closed</StatusChip>
                      ) : closedCount > 0 ? (
                        <StatusChip tone="due">
                          {closedCount}/{clinicsInBlock.length} closed
                        </StatusChip>
                      ) : (
                        <StatusChip tone="neutral">Month open</StatusChip>
                      ))}
                  </div>
                  <div className="flex items-center gap-2">
                    {block.totals.paid > 0 && <StatusChip tone="settled">Paid {formatPKR(block.totals.paid)}</StatusChip>}
                    {block.totals.outstanding !== 0 && (
                      <span
                        className={`text-[11px] font-semibold ${
                          block.totals.outstanding > 0 ? 'text-ds-late' : 'text-ds-muted'
                        }`}
                      >
                        {formatPKR(block.totals.outstanding)} outstanding
                      </span>
                    )}
                  </div>
                </div>

                {!hasRows ? (
                  <p className="px-4 pb-4 text-xs text-ds-muted">
                    No clinic was billed or paid in this period.
                  </p>
                ) : (
                  <DataTable
                    columns={columns}
                    data={block.rows}
                    rowKey={(row) => `${block.period.key}:${row.personId ?? 'unassigned'}`}
                    rowClassName={(row) => (row.personId ? '' : 'opacity-70')}
                    tfoot={
                      <tr className="border-t border-ds-line bg-ds-sunken font-bold">
                        <td className="px-3 py-2 text-[11px] text-ds-ink" colSpan={2}>
                          Period total
                        </td>
                        <td className="px-3 py-2 text-right ds-num text-[11px]">{block.totals.cases}</td>
                        <td className="px-3 py-2 text-right ds-num text-[11px]">{formatPKR(block.totals.billed)}</td>
                        <td className="px-3 py-2 text-right ds-num text-[11px]">{formatPKR(block.totals.collected)}</td>
                        <td className="px-3 py-2 text-right ds-num text-[11px]">{formatPKR(block.totals.commission)}</td>
                        <td className="px-3 py-2 text-[11px] text-ds-muted">
                          {block.totals.outstanding > 0 ? `${formatPKR(block.totals.outstanding)} due` : '—'}
                        </td>
                      </tr>
                    }
                  />
                )}
              </div>
            );
          })
        )}
      </ReportShell>

      {/* ── record a payout ───────────────────────────────────────────── */}
      <Modal
        open={!!payTarget}
        onClose={() => setPayTarget(null)}
        label={payTarget?.mode === 'topup' ? 'Pay the commission balance' : 'Record commission payout'}
        maxWidth="max-w-lg"
      >
        {payTarget && (() => {
          const isTopUp = payTarget.mode === 'topup';
          const alreadyPaid = payTarget.row.payout?.amount ?? 0;
          const outstanding = Math.max(0, payTarget.row.outstanding);
          const closed = closedMonthFor(payTarget.block.period.key);
          const clinicsInRow = payTarget.row.clinics.map((c) => c.labId);
          const closedCount = clinicsInRow.filter((id) => closed.has(id)).length;
          const monthOpen = clinicsInRow.length > 0 && closedCount < clinicsInRow.length;
          return (
          <div className="space-y-3 p-1">
            <div className="rounded-xl border border-ds-line bg-ds-sunken px-3 py-2 text-xs">
              <div className="font-bold text-ds-ink">
                {payTarget.row.personName} · {payTarget.block.period.label}
              </div>
              <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 text-[11px] text-ds-muted">
                <span>Collected on their clinics</span>
                <span className="ds-num text-right text-ds-ink">{formatPKR(payTarget.row.collected)}</span>
                <span>Commission earned</span>
                <span className="ds-num text-right text-ds-ink">{formatPKR(payTarget.row.commission)}</span>
                <span>Already paid</span>
                <span className="ds-num text-right text-ds-ink">{formatPKR(alreadyPaid)}</span>
                <span>Balance due</span>
                <span className="ds-num text-right font-bold text-ds-ink">{formatPKR(outstanding)}</span>
              </div>
            </div>

            {monthOpen && (
              <p className="rounded-lg border border-ds-line bg-ds-warn-soft px-3 py-2 text-[11px] leading-relaxed text-ds-warn-ink">
                {payTarget.block.period.label} is not closed for {clinicsInRow.length - closedCount} of{' '}
                {clinicsInRow.length} clinics. A payout on an open month can be short if more money arrives later.
              </p>
            )}

            <Field label={isTopUp ? 'Additional amount (PKR)' : 'Amount paid (PKR)'} required error={payError ?? undefined}>
              {(control) => (
                <input
                  {...control}
                  type="number"
                  min={1}
                  max={outstanding}
                  step={1}
                  value={payForm.amount}
                  onChange={(event) => setPayForm({ ...payForm, amount: event.target.value })}
                />
              )}
            </Field>
            <Field label="Paid on" required hint="The day the money left — not the period it covers.">
              {(control) => (
                <DatePickerSingle
                  id={control.id}
                  label="Paid on"
                  value={payForm.paidOn}
                  onChange={(paidOn) => setPayForm({ ...payForm, paidOn })}
                  className="w-full"
                />
              )}
            </Field>
            <Field label="Note" hint="Optional: the method, a reference, or what was agreed.">
              {(control) => (
                <input
                  {...control}
                  value={payForm.note}
                  onChange={(event) => setPayForm({ ...payForm, note: event.target.value })}
                  placeholder="e.g. cash, 5% on collected"
                />
              )}
            </Field>

            <p className="rounded-lg border border-ds-line bg-ds-warn-soft px-3 py-2 text-[11px] leading-relaxed text-ds-warn-ink">
              This records {isTopUp ? 'an additional' : 'a'} payout of {formatPKR(Number(payForm.amount) || 0)} for{' '}
              {payTarget.block.period.label} and is written to the audit trail. It cannot be edited afterwards — only
              reopened.
            </p>

            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setPayTarget(null)} className="ds-glass-pill text-xs">
                Cancel
              </button>
              <button type="button" onClick={submitPayout} className="ds-glass-pill text-xs font-bold">
                {isTopUp ? 'Record balance' : 'Record payout'}
              </button>
            </div>
          </div>
          );
        })()}
      </Modal>

      <ConfirmDialog
        open={!!reopenTarget}
        title="Reopen this payout?"
        tone="rose"
        typedPhrase="UNDO"
        confirmLabel="Reopen payout"
        consequences={[
          `${reopenTarget?.row.personName ?? 'The partner'} · ${formatPKR(
            reopenTarget?.payout.amount ?? 0,
          )} recorded on ${reopenTarget?.payout.paidOn ?? '—'}.`,
          'The payout record is deleted and the period shows as due again.',
          'The removal is written to the audit trail with the original amount.',
        ]}
        onCancel={() => setReopenTarget(null)}
        onConfirm={confirmReopen}
      />
    </div>
  );
};
