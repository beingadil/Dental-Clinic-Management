// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, within } from '@testing-library/react';



/* A batch of unpaid invoices used to print as ONE sheet, whatever its length.
   Past a dozen rows the table ran off the bottom of the paper and the browser
   sliced it mid-row, so the clinic got a statement with an orphaned line and
   no totals. These tests pin the shipped behaviour: the selection is split
   across as many sheets as it needs, every invoice appears exactly once, and
   the balance block lands on the final sheet only — otherwise adding up the
   printed pages double-counts the run. */

const { LAB, COUNT, TODAY } = vi.hoisted(() => {
  const now = new Date();
  // The modal opens on the Today period and filters the batch by the booking
  // day (`created_at`), so the fixture invoices have to be dated today.
  // Hard-coding a date here made
  // this file pass for exactly one day and go red the next, with every sheet
  // empty because the period excluded all 40 rows.
  const TODAY = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate(),
  ).padStart(2, '0')}`;
  return {
    // Enough for several sheets: each row carries a case detail block, so it
    // weighs 3 units against a 26-unit a4 budget.
    COUNT: 40,
    TODAY,
    LAB: { id: 'lab-1', name: 'Cases Clinic', doctor_name: 'Tariq Mahmood' },
  };
});

vi.mock('../../src/services/printSettings', () => ({
  loadPrintSettings: () => ({
    paper: 'a4',
    margin: 'normal',
    fontSize: 'normal',
    showLogo: true,
    logoPosition: 'left',
    jobSlipStyle: 'full',
  }),
  loadStatementSectionsAdoptingBank: (fallback: string[]) => [...fallback],
}));

vi.mock('../../src/context/AppContext', () => {
  // One detail-carrying case per invoice: 3 detail lines each.
  const cases = Array.from({ length: COUNT }, (_, i) => ({
    id: `case-${i}`,
    case_number: `DS-${1000 + i}`,
    patient_name: `Patient ${i}`,
    lab_id: 'lab-1',
    lab_name: 'Cases Clinic',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Tariq Mahmood',
    selected_teeth: [21],
    shade: 'A2',
    material: 'Zirconia',
    received_date: '2026-10-01',
    delivery_date: '2026-11-01',
    status: 'received',
    history: [],
  }));
  const invoices = cases.map((c, i) => ({
    id: `inv-${i}`,
    invoice_number: `INV-${2000 + i}`,
    case_id: c.id,
    case_number: c.case_number,
    lab_id: 'lab-1',
    lab_name: 'Cases Clinic',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Tariq Mahmood',
    patient_name: c.patient_name,
    amount: 10000,
    discount: 0,
    final_amount: 10000,
    amount_paid: 0,
    payment_status: 'unpaid',
    issue_date: TODAY,
    due_date: '2026-11-10',
    created_at: TODAY,
    payments: [],
  }));
  const value = {
      labs: [LAB],
      invoices,
      cases,
      brandingSettings: {
        appName: 'DENTAL SOLUTIONS',
        tagline: '',
        phone: '',
        email: '',
        address: '',
      },
      saveVoucherToSystem: () => {},
  };
  return {
    useApp: () => value,
    useAppData: () => value,
    useAppCases: () => value,

    useAppBilling: () => value,

    useAppLabs: () => value,

    useAppNotifications: () => value,

    useAppAudit: () => value,

    useAppCascade: () => value,

    useAppSettings: () => value,

    useAppAuth: () => value,
    useAppActions: () => value,
    useAppUi: () => value,
    useAppToast: () => value,
  };
});

import { BatchInvoicePrintModal } from '../../src/components/billing/BatchInvoicePrintModal';
import {
  rowsPerPage,
  closingRowsPerPage,
  balanceBlockPx,
} from '../../src/services/statementPagination';

afterEach(cleanup);

const renderModal = () => render(<BatchInvoicePrintModal onClose={() => {}} />);



/*
 * Every cell of every printed row, in document order.
 *
 * Found by CONTENT, not by column index: the statement leads with Date, so
 * `td:first-child` is the date. Column order is a presentation choice the
 * operator makes, and a paging test that breaks when a column moves is
 * testing layout rather than paging.
 */
const rowCells = (root: ParentNode) =>
  Array.from(root.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.querySelectorAll('td')).map((c) => c.textContent!.trim()),
  );

/** The printed sheets, excluding the operator's on-screen selection table. */
const sheets = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('.print-doc-page')) as HTMLElement[];

describe('BatchInvoicePrintModal sheet splitting', () => {
  it('spreads a long batch over sheets that each stay inside the row limit', () => {
    const { container } = renderModal();
    const pages = sheets(container);

    expect(pages.length).toBeGreaterThan(1);

    // The invariant, not a magic count: every full sheet holds at most the
    // rows-per-page limit, and the closing sheet (which also pays for the
    // totals block) holds at most its smaller limit. The row-count model is
    // what makes this deterministic: no sheet is drained to feed the next.
    //
    // The closing sheet MAY be empty: with 40 invoices, greedy fill leaves 19
    // on sheet two, which is more than the totals block can share a page
    // with, so the block prints alone. No other sheet may be empty.
    const settings = { paper: 'a4' as const, fontSize: 'normal' as const };
    const perPage = rowsPerPage(settings);
    // The mocked clinic has no advance or notes, so the totals block is the
    // base shape - the same figure the modal's paginator charges.
    const closing = closingRowsPerPage(settings, { balancePx: balanceBlockPx(null) });
    pages.forEach((p, i) => {
      const printed = rowCells(p).flat().filter((t) => /^INV-/.test(t));
      const isClosing = i === pages.length - 1;
      expect(printed.length).toBeLessThanOrEqual(isClosing ? closing : perPage);
      if (!isClosing) expect(printed.length).toBeGreaterThan(0);
    });
    // Greedy fill: the first sheet is full, and the closing-only sheet only
    // exists because the second sheet could not share with the totals.
    expect(rowCells(pages[0]).flat().filter((t) => /^INV-/.test(t))).toHaveLength(perPage);
    // The closing-only sheet hides the invoice table (it keeps the balance table).
    expect(pages[pages.length - 1].querySelector('thead')).toBeNull();
  });

  it('prints every selected invoice exactly once, in order, across the sheets', () => {
    const { container } = renderModal();
    // Scoped to invoice-number cells: the balance block below the table is
    // laid out with `td`s too, and would otherwise be counted as rows.
    const printed = sheets(container).flatMap(rowCells).flat().filter((t) => /^INV-/.test(t));

    expect(printed).toEqual(Array.from({ length: COUNT }, (_, i) => `INV-${2000 + i}`));
  });

  it('keeps the balance block on the final sheet only', () => {
    const { container } = renderModal();
    const pages = sheets(container);
    const withTotals = pages.filter((p) => within(p as HTMLElement).queryByText('Invoices this period'));

    expect(withTotals).toHaveLength(1);
    expect(withTotals[0]).toBe(pages[pages.length - 1]);
  });

  it('states the totals for the whole run, not just the last sheet', () => {
    const { container } = renderModal();
    const last = sheets(container).slice(-1)[0];

    // 40 invoices x PKR 10,000, none paid. The figure appears on the cases
    // amount, the closing balance, the net-movement row (no receipts, so
    // movement == billed) and in the screen-reader caption, so all four must
    // agree.
    const totals = within(last as HTMLElement).getAllByText(/400,000/);
    expect(totals.length).toBe(4);
    expect(within(last as HTMLElement).getByText(/Closing Balance/)).toBeTruthy();
  });

  it('numbers the sheets so a spilled batch stays auditable', () => {
    const { container } = renderModal();
    const pages = sheets(container);

    pages.forEach((p, i) => {
      expect(p.textContent).toContain(`Page ${i + 1} of ${pages.length}`);
    });
  });
});