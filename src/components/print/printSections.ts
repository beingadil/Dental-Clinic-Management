/**
 * Print section catalog, kept FREE of the print renderer and the odontogram.
 *
 * `voiceRegistry` needs the section ids to answer "what can this document
 * print?", but importing them from `printRenderer` pulled the whole renderer
 * and the tooth chart into the app shell chunk. The catalog is pure data, so
 * it lives here; `printRenderer` re-exports it for every existing importer.
 */
import { applyAccountDetail } from '../../services/printSections';

export type DocumentKind = 'job_slip' | 'invoice' | 'receipt' | 'statement';

export interface PrintSectionDef {
  id: string;
  label: string;
  hint: string;
}

export const PRINT_SECTIONS: Record<DocumentKind, PrintSectionDef[]> = {
  job_slip: [
    { id: 'brand', label: 'Lab letterhead', hint: 'Name, tagline, contact details' },
    { id: 'docTitle', label: 'Document title', hint: 'DENTAL LAB JOB SLIP' },
    { id: 'clinicDoctor', label: 'Clinic & doctor block', hint: 'Referred by' },
    { id: 'patient', label: 'Patient details', hint: 'Name / ID' },
    { id: 'caseMeta', label: 'Case meta', hint: 'Case #, priority, delivery date' },
    { id: 'teeth', label: 'FDI teeth & prep table', hint: 'Per-unit charting' },
    { id: 'odontogram', label: 'Printable odontogram', hint: 'Arch chart with case units marked' },
    { id: 'shade', label: 'Shade & material summary', hint: 'Global shade / material' },
    { id: 'instructions', label: 'Doctor instructions', hint: 'Special notes' },
    { id: 'signature', label: 'Signature lines', hint: 'Technician & QC' },
    { id: 'footer', label: 'Page footer', hint: 'Contact line' },
  ],
  invoice: [
    { id: 'brand', label: 'Lab letterhead', hint: 'Name, tagline, contact details' },
    { id: 'docTitle', label: 'Document title', hint: 'INVOICE' },
    { id: 'billTo', label: 'Bill-to block', hint: 'Clinic, doctor, patient' },
    { id: 'invoiceMeta', label: 'Invoice meta', hint: 'Invoice #, issue & due date' },
    { id: 'lineItems', label: 'Line items', hint: 'Case units & pricing' },
    { id: 'totals', label: 'Totals & balance', hint: 'Amount, paid, balance' },
    { id: 'openingBalance', label: 'Opening balance', hint: 'Brought forward incl. advance held (b/f)' },
    { id: 'invoiceAmount', label: 'This invoice amount', hint: 'Amount billed on this invoice' },
    { id: 'cashPaid', label: 'Paid (cash / bank)', hint: 'Cash, bank & cheque received' },
    { id: 'advanceReceived', label: 'Advance received', hint: 'Advance deposits banked in the period' },
    { id: 'adjustments', label: 'Adjustments', hint: 'Credit notes minus debit notes' },
    { id: 'netMovement', label: 'Net movement', hint: 'The period movement, before closing' },
    { id: 'closingBalance', label: 'Closing balance', hint: 'Carried forward (c/f)' },
    { id: 'paymentHistory', label: 'Payment history', hint: 'Recorded payments (hidden when none)' },
    { id: 'bank', label: 'Bank payment details', hint: 'From Settings > Branding' },
    { id: 'terms', label: 'Payment terms note', hint: 'Due-on-receipt note' },
    { id: 'signature', label: 'Authorized signature', hint: 'Signatory line' },
    { id: 'footer', label: 'Page footer', hint: 'Contact line' },
  ],
  receipt: [
    { id: 'brand', label: 'Lab letterhead', hint: 'Name, tagline, contact details' },
    { id: 'docTitle', label: 'Document title', hint: 'PAYMENT RECEIPT' },
    { id: 'receivedFrom', label: 'Received-from block', hint: 'Clinic, doctor, patient' },
    { id: 'paymentDetails', label: 'Payment details', hint: 'Amount, method, reference' },
    { id: 'appliesTo', label: 'Applies-to summary', hint: 'Invoice & case, balance after' },
    { id: 'signature', label: 'Received-by signature', hint: 'Signatory line' },
    { id: 'footer', label: 'Page footer', hint: 'Contact line' },
  ],
  statement: [
    { id: 'brand', label: 'Lab letterhead', hint: 'Name, tagline, contact details' },
    { id: 'docTitle', label: 'Document title', hint: 'ACCOUNT STATEMENT' },
    { id: 'statementFor', label: 'Statement-for block', hint: 'Clinic identity' },
    { id: 'period', label: 'Statement period', hint: 'Date range' },
    { id: 'invoiceTable', label: 'Invoice ledger table', hint: 'Invoices + the case each bills' },
    { id: 'openingBalance', label: 'Opening balance', hint: 'Brought forward incl. advance held (b/f)' },
    { id: 'invoiceAmount', label: 'This period’s invoices', hint: 'Invoices raised in the period' },
    { id: 'cashPaid', label: 'Paid (cash / bank)', hint: 'Cash, bank & cheque received in the period' },
    { id: 'advanceReceived', label: 'Advance received', hint: 'Advance deposits banked in the period' },
    { id: 'adjustments', label: 'Adjustments', hint: 'Credit notes minus debit notes' },
    { id: 'netMovement', label: 'Net movement', hint: 'The period movement, before closing' },
    { id: 'closingBalance', label: 'Closing balance', hint: 'Carried forward (c/f)' },
    { id: 'bank', label: 'Bank payment details', hint: 'Closing page · edited on the print screen' },
    { id: 'footer', label: 'Page footer', hint: 'Contact line' },
  ],
};

export const DEFAULT_ENABLED: Record<DocumentKind, string[]> = {
  job_slip: PRINT_SECTIONS.job_slip.map((s) => s.id),
  /* An invoice is a BILL: what this job cost, what was paid, what is left,
     plus the balance brought forward. The full account block belongs to the
     statement, which keeps every row. */
  invoice: applyAccountDetail(PRINT_SECTIONS.invoice.map((s) => s.id), 'standard'),
  receipt: PRINT_SECTIONS.receipt.map((s) => s.id),
  statement: PRINT_SECTIONS.statement.map((s) => s.id),
};
