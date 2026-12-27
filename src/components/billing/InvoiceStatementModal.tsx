import { useTransientFlag } from '../common/useTransient';
import { printCurrentDocument } from '../../utils/printDocument';
import { invoiceBalanceDue, invoiceSettlementStatus } from '../../services/financeDomain';
import { buildInvoiceAccountPosition } from '../../services/invoiceAccount';
import React, { useMemo, useState } from 'react';
import { Invoice, DentalCase } from '../../types';
import { useAppActions, useAppSettings, useAppBilling, useAppLabs } from '../../context/AppContext';
import { Printer, X, CheckCircle2, FileText } from 'lucide-react';
import {
  DocumentKind,
  PRINT_SECTIONS,
  DEFAULT_ENABLED,
  PrintDocument,
} from '../print/printRenderer';
import { pageMarginPx, PRINT_MARGIN_MM } from '../../services/statementPagination';
import { loadPrintSettings,
  loadInvoiceSectionsAdoptingSummary,
  saveDocumentSections,
  setAccountRowExcluded,
  setInvoiceSummaryExcluded,
  isAccountBalanceRow,
} from '../../services/printSettings';
import { PrintSectionPicker } from '../common/PrintSectionPicker';
import { Modal } from '../common/ui';
import { SavePdfButton } from '../print/SavePdfButton';
import '../print/printStyles.css';

interface InvoiceStatementModalProps {
  invoice: Invoice;
  caseData?: DentalCase | null;
  /**
   * Every case, so the sheet can resolve the job behind the invoice with the
   * shared `findCaseForInvoice` and print the same case block the batch
   * statement prints. `caseData` alone is a pre-resolved guess by the caller and
   * cannot be checked for a stale id.
   */
  cases?: DentalCase[] | null;
  onClose: () => void;
}

const KIND: DocumentKind = 'invoice';

export const InvoiceStatementModal: React.FC<InvoiceStatementModalProps> = ({
  invoice,
  caseData,
  cases,
  onClose,
}) => {
  const { brandingSettings, userPreferences } = useAppSettings();
const { getLabFinancialSummary, invoices, advancePayments, accountAdjustments } = useAppBilling();
const { labs } = useAppLabs();
  const { saveVoucherToSystem } = useAppActions();
  const [savedSuccess, flashSavedSuccess] = useTransientFlag(4000);
  const [printSettings] = useState(() => loadPrintSettings());
  const [showSections, setShowSections] = useState(false);
  /* The invoice content list is a stored setting, not dialog-local state: the
     same list is used by batch printing and by Settings → Print. */
  const [enabled, setEnabled] = useState<string[]>(() =>
    loadInvoiceSectionsAdoptingSummary(DEFAULT_ENABLED[KIND])
  );

  const remainingBalance = invoiceBalanceDue(invoice);

  /* The printed sheet has to reconcile with the clinic's account, not just
     this invoice: an advance deposit already held (or earlier unpaid invoices)
     belongs in the opening balance, and the advance must not be subtracted a
     second time when it was applied to this invoice. Built from the same
     documents the ledger posts so the two cannot drift. */
  const accountPosition = useMemo(
    () =>
      buildInvoiceAccountPosition({
        invoice,
        invoices,
        advancePayments,
        accountAdjustments,
        labs,
      }),
    [invoice, invoices, advancePayments, accountAdjustments, labs],
  );

  const applySections = (next: string[]) => {
    /* The summary's marker records a DELIBERATE exclusion, so the adoption
       loader cannot resurrect the rows the operator just unticked. */
    const had = enabled.some(isAccountBalanceRow);
    const has = next.some(isAccountBalanceRow);
    if (had && !has) {
      setInvoiceSummaryExcluded(true);
    } else if (has) {
      setInvoiceSummaryExcluded(false);
    }
    /* The advance row's own marker, so the adoption loader honours a
       deliberate untick the same way it honours the summary marker. */
    if (enabled.includes('advanceReceived') && !next.includes('advanceReceived')) {
      setAccountRowExcluded(KIND, 'advanceReceived', true);
    } else if (next.includes('advanceReceived')) {
      setAccountRowExcluded(KIND, 'advanceReceived', false);
    }
    setEnabled(next);
    saveDocumentSections(KIND, next);
  };

  const handleSaveAndPrint = () => {
    /* Log voucher in system database (audit of every printed billing document).

       `auto_print_job_slips` (Settings → Preferences, "Auto-log to voucher
       registry on print") was a live checkbox that controlled nothing: this call
       was hard-wired, so an operator who turned it OFF kept getting vouchers
       logged anyway and could not make the audit trail match their intent.

       Defaults to TRUE, which is the behaviour that shipped before the flag was
       added — a lab upgrading must not silently lose its voucher audit trail
       just because the preference is undefined. */
    const autoLog = userPreferences?.auto_print_job_slips !== false;

    if (autoLog) {
      saveVoucherToSystem({
        voucher_number: invoice.invoice_number,
        voucher_type: 'invoice',
        case_id: invoice.case_id,
        case_number: invoice.case_number,
        lab_name: invoice.lab_name,
        doctor_name: invoice.doctor_name,
        patient_name: caseData?.patient_name || 'Clinical Patient',
        case_type_name: invoice.case_type_name,
        amount: invoice.final_amount,
        notes: `Printed invoice — Paid: PKR ${invoice.amount_paid.toLocaleString()} | Balance: PKR ${remainingBalance.toLocaleString()} | Status: ${invoiceSettlementStatus(invoice)}`
      });
    }

    flashSavedSuccess();
    /* Same page box as the preview: on desktop this prints the A4 PDF
       instead of handing the sheet to the printer's default paper. */
    void printCurrentDocument({
      marginMm: PRINT_MARGIN_MM[printSettings.margin || 'normal'] ?? PRINT_MARGIN_MM.normal,
      paper: printSettings.paper,
    });
  };

  /* The note under the printed statement has to describe the balance printed
     above it, so it follows the money rather than the stored status. */
  const settlementStatus = invoiceSettlementStatus(invoice);
  const headerNote = useMemo(() => {
    if (settlementStatus === 'paid') return 'Settled in full — thank you.';
    if (settlementStatus === 'partial') return 'Partially settled — balance is due per terms.';
    return 'Payment is due per the agreed terms.';
  }, [settlementStatus]);

  return (
    // The CARD is the print area (same pattern as the job slip and receipt
    // modals): the printable sheet must never sit inside a `.no-print` or
    // `overflow-hidden` wrapper, or paper output comes out blank/clipped. The
    // shared Modal keeps that contract — it puts no wrapper around the card.
    <Modal
      open
      onClose={onClose}
      label="Invoice statement"
      hideClose
      maxWidth="max-w-5xl"
      backdropClassName="bg-slate-900/70 no-print-backdrop"
      cardClassName="print-area printable-area relative"
      headerClassName="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-4 border-b border-slate-200 no-print"
      header={
        <>
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-slate-100 text-slate-700 rounded-lg">
              <FileText className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-bold text-slate-900 text-sm">Print Invoice — {invoice.invoice_number}</h3>
                {savedSuccess && (
                  <span className="px-2 py-0.5 bg-emerald-50 text-emerald-700 text-[11px] font-bold uppercase rounded-full flex items-center gap-1 border border-emerald-200">
                    <CheckCircle2 className="w-3 h-3" /> Saved
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500">{headerNote}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowSections((v) => !v)}
              className={`px-3 py-1.5 border font-semibold text-xs rounded-lg transition-colors cursor-pointer ${
                showSections
                  ? 'bg-brand-600 text-white border-brand-600'
                  : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-700'
              }`}
              title="Choose what appears on the printed invoice — remembered for next time"
            >
              Invoice content ({enabled.length}/{PRINT_SECTIONS[KIND].length})
            </button>
            <button
              type="button"
              onClick={() => applySections(DEFAULT_ENABLED[KIND])}
              className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-semibold text-xs rounded-lg transition-colors cursor-pointer"
              title="Restore every invoice section"
            >
              Reset sections
            </button>
            <SavePdfButton
              suggestedName={`Invoice_${invoice.invoice_number || 'statement'}.pdf`}
              /* Same page box as the preview and the printed sheet: the
                 margin here is the one PrintDocument writes into @page. */
              marginMm={PRINT_MARGIN_MM[printSettings.margin || 'normal'] ?? PRINT_MARGIN_MM.normal}
              paper={printSettings.paper}
              className="px-4 py-1.5 ds-glass-pill font-bold text-xs flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <button
              type="button"
              onClick={handleSaveAndPrint}
              className="px-4 py-1.5 ds-glass-pill font-bold text-xs flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Printer className="w-4 h-4" /> Save &amp; Print
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-ink-muted hover:text-slate-700 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
              aria-label="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </>
      }
    >

        {/* Invoice content setting (screen only) — saved to the database, so
            the next invoice, and batch printing, use the same list. */}
        {showSections && (
          <div className="border-b border-slate-100 bg-slate-50/60 px-6 py-4 no-print">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600">
                What appears on the printed invoice
              </span>
              <span className="text-[11px] font-semibold text-slate-500">
                {enabled.length} of {PRINT_SECTIONS[KIND].length} sections · saved automatically
              </span>
            </div>
            <PrintSectionPicker kind={KIND} value={enabled} onChange={applySections} />
          </div>
        )}

        {/* Live preview — this IS the paper output (the card above carries
            print-area). Deliberately NOT `.no-print`: that class is
            `display:none` on paper and used to print a blank invoice.
            Uses the SAME fixed A4/Letter geometry as the statement preview
            in PrintInvoicesView so the two documents cannot drift apart. */}
        <div className="print-invoices-mat">
          <div
            className={`print-invoices-stack${printSettings?.paper === 'letter' ? ' print-invoices-stack--letter' : ''}`}
            style={
              {
                ['--sheet-zoom' as string]: 1,
                ['--page-margin' as string]: `${pageMarginPx(printSettings?.margin)}px`,
              } as React.CSSProperties
            }
          >
            <div className={`print-preview-page print-doc-page${printSettings?.paper === 'letter' ? ' paper-letter' : ''}`}>
              <PrintDocument
                kind={KIND}
                sections={enabled}
                branding={brandingSettings}
                printSettings={printSettings}
                caseData={caseData}
                cases={cases}
                invoice={invoice}
                labName={invoice.lab_name}
                advanceBalance={getLabFinancialSummary?.(invoice.lab_id)?.advance_balance ?? 0}
                accountPosition={accountPosition}
              />
            </div>
          </div>
        </div>

        {/* Screen footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 border-t border-slate-100 no-print">
          <span className="text-xs text-slate-500">
            Voucher is logged to billing history. The invoice content list is stored in Settings → Print.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-lg transition-colors cursor-pointer"
          >
            Close
          </button>
        </div>
    </Modal>
  );
};
