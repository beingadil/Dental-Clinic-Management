/**
 * Golden fixture for print geometry, one document kind per page load.
 *
 * Renders the REAL pipeline each printout goes through, not a copy of it:
 *   statement        paginateStatementInvoices() -> one PrintDocument per sheet
 *   invoice/receipt  PrintDocument
 *   job_slip         JobSlipCard in its 100 x 95 mm page wrapper
 * with the app CSS and the shared print stylesheets loaded.
 *
 * e2e/print-golden.spec.ts asserts that the number of sheet elements equals
 * the number of PDF pages Chromium produces from this DOM, and that the paper
 * is the size the document declares. That is the invariant that keeps the
 * preview, the browser Print output and the desktop Save PDF output from
 * drifting apart when someone edits the print CSS.
 *
 * Served by the Vite dev server at /e2e/fixtures/print-golden.html?kind=...
 */
import { createRoot } from 'react-dom/client';
import type { CSSProperties } from 'react';
import '../../src/index.css';
/* After index.css, as in src/main.tsx: the print rules win at equal
   specificity only when they come later. */
import '../../src/components/print/printStyles.css';
import '../../src/components/print/jobSlipPrint.css';
import { PrintDocument, DEFAULT_ENABLED } from '../../src/components/print/printRenderer';
import { JobSlipCard } from '../../src/components/print/JobSlipCard';
import {
  paginateStatementInvoices,
  pageMarginPx,
} from '../../src/services/statementPagination';
import type { BrandingSettings, DentalCase, Invoice, PaymentRecord } from '../../src/types';

type Kind = 'statement' | 'invoice' | 'receipt' | 'job_slip';

const kind = (new URLSearchParams(window.location.search).get('kind') || 'statement') as Kind;

const branding: BrandingSettings = {
  appName: 'Golden Dental Lab',
  lab_name: 'Golden Dental Lab',
  tagline: 'Precision prosthetics',
  address: '12 Mall Road, Lahore',
  phone: '042-35000000',
  email: 'hello@goldenlab.pk',
};

const settings = {
  paper: 'a4' as const,
  margin: 'normal' as const,
  fontSize: 'normal' as const,
};

const makeInvoice = (n: number): Invoice => {
  const final = 5000 + n * 250;
  const paid = n % 4 === 0 ? Math.round(final / 2) : 0;
  return {
    id: `golden-inv-${n}`,
    invoice_number: `INV-${String(n).padStart(4, '0')}`,
    case_id: '',
    case_number: `C-${String(n).padStart(4, '0')}`,
    lab_id: 'golden-lab',
    lab_name: 'Golden Dental Lab',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr. Ayesha Khan',
    patient_name: `Patient ${n}`,
    amount: final,
    discount: 0,
    final_amount: final,
    amount_paid: paid,
    payment_status: paid > 0 ? 'partial' : 'unpaid',
    due_date: '2026-12-31',
    created_at: '2026-11-01T10:00:00',
    payments: [],
  };
};

/* A batch big enough to span several sheets at A4/normal (21 rows per full
   sheet), so "one sheet" can never pass by accident. */
const statementInvoices: Invoice[] = Array.from({ length: 43 }, (_, i) => makeInvoice(i + 1));
const oneInvoice = makeInvoice(1);

const oneCase = {
  id: 'golden-case-1',
  case_number: 'DS-0001',
  patient_name: 'Patient One',
  doctor_name: 'Dr. Ayesha Khan',
  lab_id: 'golden-lab',
  lab_name: 'Golden Dental Lab',
  case_type_name: 'Zirconia Crown',
  selected_teeth: [11, 12],
  shade: 'A2',
  material: 'Zirconia',
  instructions: 'Please keep the contacts tight.',
  received_date: '2026-11-01',
  delivery_date: '2026-11-10',
  status: 'received',
  history: [],
} as unknown as DentalCase;

const onePayment = {
  id: 'golden-pay-1',
  invoice_id: oneInvoice.id,
  amount: 2500,
  payment_date: '2026-11-20',
  payment_method: 'cash',
  reference_number: 'PAY-0001',
} as unknown as PaymentRecord;

/* Statement: no account position and no bank block - the plain shape.
   Read by the spec; set before render so it exists as soon as the page loads. */
const statementPages = paginateStatementInvoices(statementInvoices, [], settings, null, false);
(window as unknown as { __goldenPaginatorPages?: number }).__goldenPaginatorPages =
  kind === 'statement' ? statementPages.length : undefined;

function Golden() {
  if (kind === 'job_slip') {
    return (
      <div className="job-slip-mode-single">
        <div className="job-slip-print-root job-slip-page">
          <JobSlipCard caseData={oneCase} labName="Golden Dental Lab" />
        </div>
      </div>
    );
  }

  if (kind === 'invoice' || kind === 'receipt') {
    return (
      <div className="print-preview-page print-doc-page">
        <PrintDocument
          kind={kind}
          sections={DEFAULT_ENABLED[kind]}
          branding={branding}
          printSettings={settings}
          invoice={oneInvoice}
          cases={[oneCase]}
          payment={kind === 'receipt' ? onePayment : undefined}
          labName="Golden Dental Lab"
        />
      </div>
    );
  }

  return (
    <div className="print-invoices-mat">
      <div
        className="print-invoices-stack"
        style={
          {
            '--sheet-zoom': '1',
            '--page-margin': `${pageMarginPx('normal')}px`,
          } as CSSProperties
        }
      >
        {statementPages.map((page) => (
          <div key={page.pageNumber} className="print-preview-page print-doc-page">
            <PrintDocument
              kind="statement"
              sections={DEFAULT_ENABLED.statement}
              branding={branding}
              printSettings={settings}
              invoices={page.rows}
              cases={[]}
              labName="Golden Dental Lab"
              period={{ from: '2026-11-01', to: '2026-12-01' }}
              page={{ page: page.pageNumber, pageCount: statementPages.length }}
              balanceInvoices={statementInvoices}
              showBalance={page.pageNumber === statementPages.length}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Golden />);
