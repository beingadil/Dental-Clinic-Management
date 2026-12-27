import { formatPKR, invoiceBalanceDue } from '../../services/financeDomain';
import React, { useRef } from 'react';
import { PaymentRecord, Invoice } from '../../types';
import { useAppSettings, useAppBilling } from '../../context/AppContext';
import { X, Printer, CheckCircle2 } from 'lucide-react';
import { SavePdfButton } from '../print/SavePdfButton';
import { Modal } from '../common/ui';
import { printCurrentDocument } from '../../utils/printDocument';

interface PaymentReceiptModalProps {
  payment: PaymentRecord;
  invoice?: Invoice;
  onClose: () => void;
}

export const PaymentReceiptModal: React.FC<PaymentReceiptModalProps> = ({
  payment,
  invoice,
  onClose
}) => {
  const { brandingSettings } = useAppSettings();
const { invoices, advancePayments } = useAppBilling();
  const printRef = useRef<HTMLDivElement>(null);

  /* The advance deposit the SAME receipt kept as unapplied credit. It is a
     separate stored document (ADV-…) but the same piece of paper, so the
     receipt shows it beside the invoices it adjusted. */
  const receiptAdvances = (advancePayments || []).filter(
    (a) => !!payment.receipt_number && a.receipt_number === payment.receipt_number,
  );

  const invoiceFor = (alloc: { invoice_id?: string; invoice_number?: string }) =>
    (invoices || []).find(
      (i) => (!!alloc.invoice_id && i.id === alloc.invoice_id) ||
             (!!alloc.invoice_number && i.invoice_number === alloc.invoice_number)
    );

  const handlePrint = () => {
    void printCurrentDocument();
  };

  return (
    <Modal
      open
      onClose={onClose}
      label="Payment receipt"
      hideClose
      maxWidth="max-w-2xl lg:max-w-3xl"
      backdropClassName="bg-slate-900/70"
      cardClassName="flex flex-col max-h-[95vh] print-area print:max-h-none"
      headerClassName="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50 print:hidden"
      header={
        <>
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-5 h-5 text-ink-success" />
            <h3 className="text-sm font-bold text-slate-900">Official Payment Receipt</h3>
          </div>

          <div className="flex items-center gap-2">
            <SavePdfButton suggestedName={`Receipt_${payment.payment_number || payment.id}.pdf`} />
            <button
              onClick={handlePrint}
              className="px-3.5 py-1.5 text-xs font-semibold ds-glass-pill transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Slip</span>
            </button>
            <button
              onClick={onClose}
              className="p-1.5 text-ink-muted hover:text-slate-700 rounded-lg hover:bg-slate-100 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </>
      }
    >

        {/* Printable Area */}
        <div ref={printRef} className="p-8 overflow-y-auto print:p-0 bg-white text-slate-800">
          
          {/* Header */}
          <div className="flex items-start justify-between border-b-2 border-slate-900 pb-5">
            <div>
              <h1 className="text-xl font-bold text-slate-900 tracking-tight">
                {brandingSettings.appName || 'DENTAL SOLUTIONS'}
              </h1>
              <p className="text-xs text-slate-500 font-medium">{brandingSettings.tagline}</p>
              <p className="text-[11px] text-slate-500 mt-1 max-w-xs">{brandingSettings.address}</p>
              <p className="text-[11px] text-slate-600 font-semibold">Ph: {brandingSettings.phone}</p>
            </div>
            <div className="text-right">
              <span className="inline-block px-2.5 py-1 bg-emerald-100 text-emerald-800 text-[11px] font-bold uppercase rounded-md tracking-wider">
                Payment Receipt
              </span>
              <p className="text-base font-bold text-slate-900 mt-1">
                {payment.payment_number || 'RECEIPT'}
              </p>
              <p className="text-xs text-slate-500">Date: {payment.payment_date}</p>
            </div>
          </div>

          {/* Transaction Metadata Grid */}
          <div className="grid grid-cols-2 gap-4 py-5 border-b border-slate-200 text-xs">
            <div>
              <p className="text-[11px] uppercase font-bold text-slate-500 tracking-wider">Received From / Dental Clinic</p>
              <p className="font-bold text-slate-900 text-sm mt-0.5">{payment.lab_name || invoice?.lab_name}</p>
              {payment.case_number && (
                <p className="text-slate-500 mt-0.5">Case Reference: <span className="font-semibold text-slate-700">{payment.case_number}</span></p>
              )}
            </div>
            <div className="text-right">
              {(payment.allocations?.length ?? 0) === 0 && (
                <>
                  <p className="text-[11px] uppercase font-bold text-slate-500 tracking-wider">Applied To Invoice</p>
                  <p className="font-bold text-slate-900 text-sm mt-0.5">{payment.invoice_number || invoice?.invoice_number}</p>
                </>
              )}
              {(payment.allocations?.length ?? 0) > 0 && (
                <p className="text-[11px] uppercase font-bold text-slate-500 tracking-wider">
                  Applied To {payment.allocations!.length} Invoice{payment.allocations!.length === 1 ? '' : 's'}
                </p>
              )}
              <p className="text-slate-500 mt-0.5">
                Payment Method: <span className="font-bold text-indigo-700 uppercase">{payment.payment_method}</span>
              </p>
              {payment.reference_number && (
                <p className="text-slate-500">Ref #: <span className="font-mono text-slate-700">{payment.reference_number}</span></p>
              )}
            </div>
          </div>

          {/* Amount Box */}
          <div className="my-6 bg-slate-50 border border-slate-200 rounded-xl p-5">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Amount Received</p>
                <p className="text-xs text-ink-muted mt-0.5">Pakistani Rupees (PKR)</p>
              </div>
              <p className="text-2xl font-bold text-ink-success tracking-tight">
                {formatPKR(payment.amount)}
              </p>
            </div>

            {payment.notes && (
              <div className="mt-3 pt-3 border-t border-slate-200/80 text-xs text-slate-600">
                <span className="font-bold text-slate-700">Remarks:</span> {payment.notes}
              </div>
            )}
          </div>

          {/* Adjusted Invoices — what THIS payment was applied to, when the
              allocation trail is on the record. A cashier who typed 25,000
              wants to see the invoices it touched and the amounts each
              absorbed, not the payment's summary number alone. */}
          {(payment.allocations?.length ?? 0) > 0 || receiptAdvances.length > 0 ? (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 mb-6 text-xs">
              <p className="font-bold text-slate-800 mb-2">Adjusted Invoices</p>
              <div className="space-y-1">
                {(payment.allocations || []).map((alloc) => {
                  const inv = invoiceFor(alloc);
                  const detail = [
                    inv?.patient_name ? `Patient: ${inv.patient_name}` : '',
                    inv?.case_type_name || '',
                  ].filter(Boolean).join(' · ');
                  return (
                    <div key={alloc.id} className="flex items-center justify-between gap-3 py-0.5">
                      <div className="min-w-0">
                        <span className="font-mono font-bold text-slate-800">{alloc.invoice_number}</span>
                        {detail && <div className="text-[11px] text-slate-500 font-medium truncate">{detail}</div>}
                      </div>
                      <span className="font-mono tabular-nums text-ink-success">
                        {formatPKR(alloc.amount || 0)}
                      </span>
                    </div>
                  );
                })}
                {receiptAdvances.map((adv) => (
                  <div key={adv.id} className="flex items-center justify-between gap-3 py-0.5 border-t border-slate-200/70 pt-1">
                    <div className="min-w-0">
                      <span className="font-mono font-bold text-slate-800">Advance credit</span>
                      <div className="text-[11px] text-slate-500 font-medium">
                        {adv.payment_number} · held on the clinic wallet
                      </div>
                    </div>
                    <span className="font-mono tabular-nums text-ink-success">
                      {formatPKR(adv.amount || 0)}
                    </span>
                  </div>
                ))}
              </div>
              {payment.unapplied_amount && payment.unapplied_amount > 0 && (
                <p className="mt-2 text-slate-500">
                  Plus {formatPKR(payment.unapplied_amount)} held on the clinic credit wallet.
                </p>
              )}
            </div>
          ) : null}

          {/* Invoice Summary Context if Available */}
          {invoice && (
            <div className="bg-white border border-slate-200 rounded-xl p-4 mb-6 text-xs">
              <p className="font-bold text-slate-800 mb-2">Invoice Settlement Status</p>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="bg-slate-50 p-2 rounded-lg">
                  <p className="text-[11px] text-slate-500 font-bold uppercase">Total Invoiced</p>
                  <p className="font-bold text-slate-800 text-xs mt-0.5">{formatPKR(invoice.final_amount)}</p>
                </div>
                <div className="bg-emerald-50 p-2 rounded-lg">
                  <p className="text-[11px] text-ink-success font-bold uppercase">Total Paid</p>
                  <p className="font-bold text-emerald-700 text-xs mt-0.5">{formatPKR(invoice.amount_paid)}</p>
                </div>
                <div className="bg-rose-50 p-2 rounded-lg">
                  <p className="text-[11px] text-ink-danger font-bold uppercase">Remaining</p>
                  <p className="font-bold text-rose-700 text-xs mt-0.5">
                    PKR {invoiceBalanceDue(invoice).toLocaleString()}
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Signatures & Verification */}
          <div className="pt-8 grid grid-cols-2 gap-8 text-xs text-slate-500">
            <div className="border-t border-slate-300 pt-2">
              <p className="font-bold text-slate-800">Recorded By</p>
              <p className="text-[11px]">{payment.recorded_by || 'Staff Cashier'}</p>
            </div>
            <div className="border-t border-slate-300 pt-2 text-right">
              <p className="font-bold text-slate-800">Authorized Signature & Stamp</p>
              <p className="text-[11px] text-slate-500">{brandingSettings.appName || 'Dental Solutions Laboratory'}</p>
            </div>
          </div>

          <div className="mt-8 text-center text-[11px] text-slate-500 border-t border-slate-100 pt-3">
            This is a computer-generated official receipt • Thank you for your business!
          </div>
        </div>

    </Modal>
  );
};
