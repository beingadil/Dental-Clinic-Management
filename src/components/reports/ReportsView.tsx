import React, { useState } from 'react';
import { useAppCases } from '../../context/AppContext';
import { Invoice } from '../../types';
import { PageHeader } from '../common/ui';
import { REPORTS_TABS, labelOf, type ReportsTab } from '../common/financeTabs';
/* Static reports tabs and modals: on a local desktop app a lazy chunk only
   adds a visible stall on each tab switch (measured ~516 ms with two chunk
   fetches) with no network latency to hide. */
import { GeneralLedgerView } from '../billing/GeneralLedgerView';
import { InsightsView } from '../insights/InsightsView';
import { BillingReportsView } from '../billing/BillingReportsView';
import { ClinicPaymentsView } from './ClinicPaymentsView';
import { PartnersCommissionView } from '../partners/PartnersCommissionView';
import { JournalEntryModal } from '../billing/JournalEntryModal';
import { InvoiceStatementModal } from '../billing/InvoiceStatementModal';
import { CaseJobSlipModal } from '../cases/CaseJobSlipModal';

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
  const { cases } = useAppCases();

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




      {/* Double-Entry Journal Entry Inspector Modal */}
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
    </div>
  );
};