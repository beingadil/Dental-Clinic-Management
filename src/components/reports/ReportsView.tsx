import React, { Suspense, lazy, useState } from 'react';
import { useAppData } from '../../context/AppContext';
import { Invoice } from '../../types';
import { PageHeader } from '../common/ui';
import { ViewLoadingFallback } from '../common/ViewFallbacks';
import { REPORTS_TABS, labelOf, type ReportsTab } from '../common/financeTabs';

// Each reports tab is its own chunk. Opening the ledger no longer downloads
// every other tab (and the charts, and the statement printers) first.
const GeneralLedgerView = lazy(() =>
  import('../billing/GeneralLedgerView').then((m) => ({ default: m.GeneralLedgerView })),
);
const InsightsView = lazy(() =>
  import('../insights/InsightsView').then((m) => ({ default: m.InsightsView })),
);
const BillingReportsView = lazy(() =>
  import('../billing/BillingReportsView').then((m) => ({ default: m.BillingReportsView })),
);
const ClinicPaymentsView = lazy(() =>
  import('./ClinicPaymentsView').then((m) => ({ default: m.ClinicPaymentsView })),
);
const PartnersCommissionView = lazy(() =>
  import('../partners/PartnersCommissionView').then((m) => ({ default: m.PartnersCommissionView })),
);
const JournalEntryModal = lazy(() =>
  import('../billing/JournalEntryModal').then((m) => ({ default: m.JournalEntryModal })),
);
const InvoiceStatementModal = lazy(() =>
  import('../billing/InvoiceStatementModal').then((m) => ({ default: m.InvoiceStatementModal })),
);
const CaseJobSlipModal = lazy(() =>
  import('../cases/CaseJobSlipModal').then((m) => ({ default: m.CaseJobSlipModal })),
);

export interface ReportsViewProps {
  /**
   * Which surface to show. Supplied by the shell from `currentView`, because
   * Analytics & Reports is a nav GROUP (General Ledger | Reports & Statements)
   * rather than one page holding a tab strip — the same shape Billing &
   * Invoices has with Payment Receive and Print Invoices.
   *
   * It is named `activeTab` (and NOT destructured into some other local) on
   * purpose: tests/components/financeTabOwnership.test.ts sweeps this file for
   * equality branches on it, to prove every declared tab has a body and no body
   * exists for a tab that is not declared.
   */
  activeTab: ReportsTab;
}

/**
 * Read-only side of the money: business intelligence, clinic balances, the
 * double-entry ledger, the immutable audit trail and the monthly statement
 * archives. Billing keeps the operational tabs (invoices, payments) — money in.
 * This view is money out, looked back on.
 */
export const ReportsView: React.FC<ReportsViewProps> = ({ activeTab }) => {
  const { cases } = useAppData();

  const [journalRefId, setJournalRefId] = useState<string | null>(null);
  const [printInvoice, setPrintInvoice] = useState<Invoice | null>(null);
  const [viewSlipCase, setViewSlipCase] = useState<any>(null);

  return (
    <div className="ds-reports space-y-6 billing-module no-scrollbar">
      {/* Insight carries its own header band — period, controls and board — so
          the module title above it would print a second page title and strand
          the board under two competing headings. The other tabs keep it. */}
      {/* The two migrated registers and the Insight board now carry their own
          titles (the shared ReportShell), so the module header above them was a
          second heading saying a shorter version of the same thing. The ledger
          keeps it: it has no shell title of its own. */}
      {!['insights', 'payments', 'statements', 'partner_commission'].includes(activeTab) && (
        <PageHeader
          title="Analytics & Reports"
          subtitle="Business intelligence, clinic balances, payments register, audit trail & monthly statement archives"
          breadcrumbs={[{ label: 'Financial Hub' }, { label: labelOf(REPORTS_TABS, activeTab) }]}
        />
      )}

      <Suspense fallback={<ViewLoadingFallback />}>
        {activeTab === 'general_ledger' && (
          <GeneralLedgerView />
        )}

        {activeTab === 'insights' && <InsightsView />}

        {activeTab === 'payments' && <ClinicPaymentsView />}

        {activeTab === 'partner_commission' && <PartnersCommissionView />}

        {activeTab === 'statements' && (
          <BillingReportsView
            onPrintInvoice={(inv) => setPrintInvoice(inv)}
            onViewCaseSlip={(caseItem) => setViewSlipCase(caseItem)}
            /* `journalRefId` was initialised to null and rendered into a modal
               gated on it, but NOTHING ever called `setJournalRefId` — so the
               Double-Entry Journal Inspector on this page could never open, even
               though the identical inspector works from Billing. The statements
               tab is the only tab that lists saved vouchers, which is exactly
               where an auditor wants to trace one to its journal lines, so this
               is wired rather than deleted. */
            onOpenJournalModal={(refId) => setJournalRefId(refId)}
          />
        )}
      </Suspense>




      {/* Double-Entry Journal Entry Inspector Modal */}
      <Suspense fallback={null}>
        <JournalEntryModal
          isOpen={!!journalRefId}
          onClose={() => setJournalRefId(null)}
          referenceId={journalRefId || ''}
        />

        {/* The Clinic Statement modal that used to live here was opened only by
            the Clinic Accounts table's "Statement" button. That table is gone, so
            this modal could never open from this page. The statement itself is
            still reachable from Billing & Invoices. */}

        {/* Invoice Statement Printable Modal */}
        {printInvoice && (
          <InvoiceStatementModal
            invoice={printInvoice}
            caseData={cases.find((c) => c.id === printInvoice.case_id || c.case_number === printInvoice.case_number)}
            onClose={() => setPrintInvoice(null)}
          />
        )}

        {/* Case Job Slip Modal */}
        {viewSlipCase && (
          <CaseJobSlipModal caseData={viewSlipCase} onClose={() => setViewSlipCase(null)} />
        )}
      </Suspense>
    </div>
  );
};