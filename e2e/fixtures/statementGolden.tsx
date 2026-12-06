/**
 * Golden fixture for the statement print geometry.
 *
 * Renders the REAL pipeline a printout goes through, not a copy of it:
 *   paginateStatementInvoices()  ->  one PrintDocument per sheet
 * with the app CSS and the shared print stylesheet loaded, wrapped in the
 * same `.print-invoices-stack` sheet box PrintInvoicesView draws.
 *
 * e2e/statement-pdf-geometry.spec.ts asserts that the paginator's page count,
 * the number of rendered sheets and the page count of the PDF Chromium
 * produces from this DOM are the same number. That is the invariant that keeps
 * the preview, the browser Print output and the desktop Save PDF output from
 * drifting apart.
 *
 * Served by the Vite dev server at /e2e/fixtures/statement.html.
 */
import { createRoot } from 'react-dom/client';
import type { CSSProperties } from 'react';
import '../../src/index.css';
/* After index.css, as in src/main.tsx: the print rules win at equal
   specificity only when they come later. */
import '../../src/components/print/printStyles.css';
import { PrintDocument, DEFAULT_ENABLED } from '../../src/components/print/printRenderer';
import {
  paginateStatementInvoices,
  pageMarginPx,
} from '../../src/services/statementPagination';
import type { BrandingSettings, Invoice } from '../../src/types';

/* A batch big enough to span several sheets at A4/normal (21 rows per full
   sheet), so "one sheet" can never pass by accident. */
const COUNT = 43;

const invoices: Invoice[] = Array.from({ length: COUNT }, (_, i) => {
  const n = i + 1;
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
    created_at: `2026-11-${String((n % 28) + 1).padStart(2, '0')}T10:00:00`,
    payments: [],
  };
});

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

/* No account position and no bank block: the plain statement shape. */
const pages = paginateStatementInvoices(invoices, [], settings, null, false);

/* Read by the spec. Set before render so it is available as soon as the page
   loads; the spec also waits for the sheets themselves. */
(window as unknown as { __goldenPaginatorPages: number }).__goldenPaginatorPages =
  pages.length;

function GoldenStatement() {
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
        {pages.map((page) => (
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
              page={{ page: page.pageNumber, pageCount: pages.length }}
              balanceInvoices={invoices}
              showBalance={page.pageNumber === pages.length}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<GoldenStatement />);
