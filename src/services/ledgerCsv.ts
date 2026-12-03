import type { LedgerReportRow, LedgerReportSummary } from './ledgerReport';
import { toCSV } from './csvExport';

export interface LedgerCsvMeta {
  clinicLabel: string;
  periodLabel: string;
  accountLabel: string;
  generatedOn: string;
  /** Settlement wording as of each row's date, keyed by row id. */
  settlementByRow?: Record<string, string>;
}

/**
 * THE spreadsheet column plan, and the PDF's facts.
 *
 * The PDF prints a case capsule (patient, procedure, teeth, shade, dates), the
 * receipt's "Paid as", its receipt list, the settlement pill and the clinic
 * each row belongs to. The spreadsheet used to print none of the first four, so
 * two exports of the SAME period disagreed about the same invoice — the sheet
 * could not answer "who paid, how, on what". Every fact the paper carries is a
 * column here now, from the same `LedgerReportRow` fields, so the two cannot
 * drift again.
 *
 * Clinic is unconditional here rather than the PDF's only-when-multi rule: a
 * sheet is filtered and pivoted, and a row that cannot name its clinic is a row
 * that cannot be grouped.
 */
export const LEDGER_EXPORT_HEADERS = [
  'Date',
  'Clinic',
  'Voucher',
  'Case',
  'Type',
  'Description',
  'Debit (PKR)',
  'Credit (PKR)',
  'Balance (PKR)',
  'Settlement',
  'Paid as',
  'Receipts',
  'Attachments',
  'Procedure',
  'Patient',
  'Teeth',
  'Shade',
  'Received',
  'Delivery',
  'Payment method',
  'Allocations',
];

/** Column index by header, so a total row never has to count commas. */
const col = (header: string): number => {
  const index = LEDGER_EXPORT_HEADERS.indexOf(header);
  if (index < 0) throw new Error(`Unknown ledger export column: ${header}`);
  return index;
};

const DATE_COL = col('Date');
const CLINIC_COL = col('Clinic');
const VOUCHER_COL = col('Voucher');
const CASE_COL = col('Case');
const TYPE_COL = col('Type');
const DESCRIPTION_COL = col('Description');
const DEBIT_COL = col('Debit (PKR)');
const CREDIT_COL = col('Credit (PKR)');
const BALANCE_COL = col('Balance (PKR)');
const SETTLEMENT_COL = col('Settlement');
const PAID_AS_COL = col('Paid as');
const RECEIPTS_COL = col('Receipts');
const ATTACHMENTS_COL = col('Attachments');
const PROCEDURE_COL = col('Procedure');
const PATIENT_COL = col('Patient');
const TEETH_COL = col('Teeth');
const SHADE_COL = col('Shade');
const RECEIVED_COL = col('Received');
const DELIVERY_COL = col('Delivery');
const METHOD_COL = col('Payment method');
const ALLOCATIONS_COL = col('Allocations');

const csvCell = (value: string | number | null | undefined): string | number =>
  value === null || value === undefined ? '' : value;

/** A blank row the width of the table, so every column keeps its place. */
const blankRow = (): (string | number)[] => LEDGER_EXPORT_HEADERS.map(() => '');

/** A totals row with only the named cells filled. */
export const ledgerTotalsRow = (
  label: string,
  amounts: { debit?: number; credit?: number; balance?: number; count?: number },
): (string | number)[] => {
  const row = blankRow();
  row[0] = label;
  if (amounts.debit !== undefined) row[DEBIT_COL] = amounts.debit;
  if (amounts.credit !== undefined) row[CREDIT_COL] = amounts.credit;
  if (amounts.balance !== undefined) row[BALANCE_COL] = amounts.balance;
  if (amounts.count !== undefined) row[CLINIC_COL] = amounts.count;
  return row;
};

export function ledgerExportRows(
  rows: LedgerReportRow[],
  settlementByRow: Record<string, string> = {},
): (string | number)[][] {
  return rows.map((row) => {
    const cells = blankRow();
    cells[DATE_COL] = row.dateLabel || row.date;
    cells[CLINIC_COL] = row.clinicName || '';
    cells[VOUCHER_COL] = row.voucherNumber;
    cells[CASE_COL] = row.caseNumber || '';
    cells[TYPE_COL] = row.typeLabel;
    cells[DESCRIPTION_COL] = row.bodyNarration || row.narration || '';
    cells[DEBIT_COL] = row.debit;
    cells[CREDIT_COL] = row.credit;
    cells[BALANCE_COL] = row.balance;
    cells[SETTLEMENT_COL] = settlementByRow[row.id] || '';
    cells[PAID_AS_COL] = row.paidAs || '';
    cells[RECEIPTS_COL] = (row.receipts || []).join(' | ');
    cells[ATTACHMENTS_COL] = row.attachmentsCount ? row.attachmentsCount : '';
    cells[PROCEDURE_COL] = row.procedure || '';
    cells[PATIENT_COL] = row.patientName || '';
    cells[TEETH_COL] = row.teeth || '';
    cells[SHADE_COL] = row.shade || '';
    cells[RECEIVED_COL] = row.receivedDate || '';
    cells[DELIVERY_COL] = row.deliveryDate || '';
    cells[METHOD_COL] = row.paymentMethod || '';
    cells[ALLOCATIONS_COL] = (row.allocations || [])
      .map((allocation) => `${allocation.invoiceNumber || ''} ${allocation.amount}`.trim())
      .join(' | ');
    return cells.map(csvCell);
  });
}

/**
 * One spreadsheet-ready table. Money stays numeric (not formatted with a
 * currency prefix) so Excel can sum the debit/credit columns immediately.
 * Metadata sits above the header block, leaving the transaction table intact
 * for filtering and pivoting.
 */
export function buildLedgerCsvRows(
  rows: LedgerReportRow[],
  summary: LedgerReportSummary,
  meta: LedgerCsvMeta,
): (string | number)[][] {
  const body = ledgerExportRows(rows, meta.settlementByRow);

  return [
    ['General Ledger', meta.clinicLabel],
    ['Period', meta.periodLabel],
    ['Account', meta.accountLabel],
    ['Generated', meta.generatedOn],
    [],
    LEDGER_EXPORT_HEADERS,
    ...body,
    [],
    ledgerTotalsRow('TOTAL PERIOD ACTIVITY', {
      debit: summary.totalDebits,
      credit: summary.totalCredits,
      balance: summary.closingBalance,
    }),
    ledgerTotalsRow('TRANSACTIONS', { count: summary.transactionCount }),
    ledgerTotalsRow('OPENING BALANCE', { balance: summary.openingBalance }),
    ledgerTotalsRow('CLOSING BALANCE', { balance: summary.closingBalance }),
  ].map((row) => row.map(csvCell));
}

export function buildLedgerCsv(
  rows: LedgerReportRow[],
  summary: LedgerReportSummary,
  meta: LedgerCsvMeta,
): string {
  return toCSV(buildLedgerCsvRows(rows, summary, meta));
}
