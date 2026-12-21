import { describe, it, expect } from 'vitest';
import {
  buildDailyLabReport,
  caseReceivedDate,
  invoiceIssuedDate,
  paymentDate,
} from '../../src/services/dailyLabReport';
import { buildDailyReportPdf } from '../../src/lib/pdf';
import type { DentalCase, Invoice } from '../../src/types';

const mkCase = (over: Partial<DentalCase> = {}): DentalCase =>
  ({
    id: 'c1',
    case_number: 'DS-0001',
    patient_name: 'Hadia',
    lab_id: 'lab-1',
    lab_name: 'Rahat Dental',
    case_type_id: 'ct-1',
    case_type_name: 'PFM Crown',
    doctor_name: 'Dr Haroon',
    selected_teeth: [26, 27],
    shade: 'A2',
    delivery_date: '2026-10-20',
    received_date: '2026-10-17',
    priority: 'normal',
    price: 30000,
    discount: 0,
    final_price: 28000,
    status: 'in_progress',
    created_at: '2026-10-17T09:00:00.000Z',
    updated_at: '2026-10-17T09:00:00.000Z',
    history: [],
    ...over,
  }) as DentalCase;

const mkInvoice = (over: Partial<Invoice> = {}): Invoice =>
  ({
    id: 'i1',
    invoice_number: 'INV-0001',
    case_id: 'c1',
    case_number: 'DS-0001',
    lab_id: 'lab-1',
    lab_name: 'Rahat Dental',
    case_type_name: 'PFM Crown',
    doctor_name: 'Dr Haroon',
    amount: 30000,
    discount: 2000,
    final_amount: 28000,
    amount_paid: 12000,
    payment_status: 'partial',
    issue_date: '2026-10-17',
    due_date: '2026-10-24',
    created_at: '2026-10-17T10:00:00.000Z',
    payments: [],
    ...over,
  }) as unknown as Invoice;

const mkPayment = (over: Record<string, unknown> = {}) =>
  ({
    id: 'p1',
    payment_number: 'PAY-0001',
    receipt_number: 'REC-0001',
    amount: 12000,
    payment_method: 'cash',
    payment_date: '2026-10-17',
    recorded_by: 'Tester',
    created_at: '2026-10-17T11:00:00.000Z',
    ...over,
  }) as any;

describe('the daily lab report counts the day', () => {
  it('lists the cases received in the window', () => {
    const report = buildDailyLabReport({
      cases: [
        mkCase({ id: 'c1', case_number: 'DS-0001', received_date: '2026-10-17' }),
        mkCase({ id: 'c2', case_number: 'DS-0002', received_date: '2026-10-16' }),
      ],
      invoices: [],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.received).toBe(1);
    expect(report.production).toHaveLength(1);
    expect(report.production[0].caseNumber).toBe('DS-0001');
  });

  it('carries the fields the operator reads the sheet for', () => {
    const report = buildDailyLabReport({
      cases: [mkCase()],
      invoices: [],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    const row = report.production[0];
    expect(row.receivedDate).toBe('2026-10-17');
    expect(row.deliveryDate).toBe('2026-10-20');
    expect(row.caseType).toBe('PFM Crown');
    expect(row.doctor).toBe('Dr Haroon');
    expect(row.patient).toBe('Hadia');
    expect(row.clinic).toBe('Rahat Dental');
    expect(row.teeth).toBe('#26 #27');
  });

  it('falls back to created_at when no received date was recorded', () => {
    /* A case with no received date still arrived — it just was not recorded.
       Hiding it from the production sheet would understate the day's work. */
    const c = mkCase({ received_date: null, created_at: '2026-10-17T08:00:00.000Z' });
    expect(caseReceivedDate(c)).toBe('2026-10-17');
    const report = buildDailyLabReport({
      cases: [c],
      invoices: [],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.received).toBe(1);
  });

  it('excludes archived cases unless asked for them', () => {
    const archived = mkCase({ id: 'c9', case_number: 'DS-0009', archived_at: '2026-10-18T00:00:00.000Z' });
    const base = { invoices: [], advancePayments: [], from: '2026-10-17', to: '2026-10-17' };
    expect(buildDailyLabReport({ ...base, cases: [archived] }).received).toBe(0);
    expect(buildDailyLabReport({ ...base, cases: [archived], includeArchived: true }).received).toBe(1);
  });

  it('sorts newest first', () => {
    const report = buildDailyLabReport({
      cases: [
        mkCase({ id: 'c1', case_number: 'DS-0001', received_date: '2026-10-16' }),
        mkCase({ id: 'c2', case_number: 'DS-0002', received_date: '2026-10-18' }),
        mkCase({ id: 'c3', case_number: 'DS-0003', received_date: '2026-10-17' }),
      ],
      invoices: [],
      advancePayments: [],
      from: '2026-10-15',
      to: '2026-10-20',
    });
    expect(report.production.map((r) => r.caseNumber)).toEqual(['DS-0002', 'DS-0003', 'DS-0001']);
  });
});

describe('the daily lab report counts the money', () => {
  it('totals invoices raised in the window', () => {
    const report = buildDailyLabReport({
      cases: [],
      invoices: [
        mkInvoice({ id: 'i1', final_amount: 28000, created_at: '2026-10-17T10:00:00.000Z' }),
        mkInvoice({ id: 'i2', final_amount: 5000, created_at: '2026-10-10T10:00:00.000Z' }),
      ],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.invoicesRaised).toBe(1);
    expect(report.invoicedValue).toBe(28000);
  });

  it('totals payments received in the window', () => {
    const report = buildDailyLabReport({
      cases: [],
      invoices: [
        mkInvoice({ id: 'i1', payments: [mkPayment({ id: 'p1', amount: 12000, payment_date: '2026-10-17' })] }),
        mkInvoice({ id: 'i2', payments: [mkPayment({ id: 'p2', amount: 3000, payment_date: '2026-10-09' })] }),
      ],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.paymentsReceived).toBe(1);
    expect(report.paidValue).toBe(12000);
  });

  it('reports outstanding across the WHOLE lab, not just the window', () => {
    /* A day with no invoices does not mean the money stopped being owed. */
    const report = buildDailyLabReport({
      cases: [],
      invoices: [mkInvoice({ id: 'i1', final_amount: 28000, amount_paid: 12000, created_at: '2026-10-01T10:00:00.000Z' })],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.invoicesRaised).toBe(0);
    expect(report.totalOutstanding).toBe(16000);
  });

  it('never reports a negative outstanding balance', () => {
    const report = buildDailyLabReport({
      cases: [],
      invoices: [mkInvoice({ id: 'i1', final_amount: 1000, amount_paid: 5000 })],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.totalOutstanding).toBe(0);
  });

  it('counts credit notes in outstanding', () => {
    const report = buildDailyLabReport({
      cases: [],
      invoices: [mkInvoice({ id: 'i1', final_amount: 1000, amount_paid: 0, credit_notes_total: 1000 })],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.totalOutstanding).toBe(0);
  });

  it('clamps each invoice instead of the aggregate', () => {
    const report = buildDailyLabReport({
      cases: [],
      invoices: [
        mkInvoice({ id: 'i1', final_amount: 1000, amount_paid: 0 }),
        mkInvoice({ id: 'i2', final_amount: 1000, amount_paid: 2000 }),
      ],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.totalOutstanding).toBe(1000);
  });

  it('counts a deposit once, not again when its credit is applied', () => {
    /* The deposit was the cash; applying it is a 0/0 memo. Summing the memo
       as a payment reported 20,000 received for one 10,000 deposit. */
    const allocation = mkPayment({
      id: 'p-alloc',
      amount: 10000,
      payment_date: '2026-10-18',
      payment_method: 'advance',
      payment_type: 'advance_allocation',
    });
    const deposit = {
      id: 'adv-1',
      lab_id: 'lab-1',
      lab_name: 'Rahat Dental',
      amount: 10000,
      allocated_amount: 10000,
      remaining_amount: 0,
      payment_method: 'bank',
      payment_date: '2026-10-16',
      payment_number: 'ADV-0001',
      created_at: '2026-10-16 09:00',
    } as any;
    const report = buildDailyLabReport({
      cases: [],
      invoices: [mkInvoice({ id: 'i1', payments: [allocation] })],
      advancePayments: [deposit],
      from: '2026-10-01',
      to: '2026-10-31',
    });
    expect(report.paymentsReceived).toBe(0);
    expect(report.paidValue).toBe(0);
    expect(report.advanceValue).toBe(10000);
    expect(report.paidValue + report.advanceValue).toBe(10000);
    expect(report.clinics[0]?.paidValue ?? 0).toBe(0);
  });
});

describe('the daily lab report breaks down by clinic', () => {
  it('separates cases, invoices and payments per clinic', () => {
    const report = buildDailyLabReport({
      cases: [
        mkCase({ id: 'c1', lab_id: 'lab-1', lab_name: 'Rahat Dental', doctor_name: 'Dr Haroon' }),
        mkCase({ id: 'c2', lab_id: 'lab-2', lab_name: 'Asif Dental', doctor_name: 'Dr Asif' }),
      ],
      invoices: [
        mkInvoice({ id: 'i1', lab_id: 'lab-1', lab_name: 'Rahat Dental', final_amount: 28000 }),
        mkInvoice({ id: 'i2', lab_id: 'lab-2', lab_name: 'Asif Dental', final_amount: 5000, amount_paid: 0 }),
      ],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.clinics).toHaveLength(2);
    const rahat = report.clinics.find((c) => c.labName === 'Rahat Dental')!;
    const asif = report.clinics.find((c) => c.labName === 'Asif Dental')!;
    expect(rahat.casesReceived).toBe(1);
    expect(rahat.invoicedValue).toBe(28000);
    expect(rahat.doctor).toBe('Dr Haroon');
    expect(asif.casesReceived).toBe(1);
    expect(asif.outstanding).toBe(5000);
  });

  it('omits clinics with nothing in the window and no balance', () => {
    const report = buildDailyLabReport({
      cases: [mkCase({ id: 'c1', lab_id: 'lab-1', lab_name: 'Rahat Dental' })],
      invoices: [],
      advancePayments: [],
      from: '2026-10-17',
      to: '2026-10-17',
    });
    expect(report.clinics.map((c) => c.labName)).toEqual(['Rahat Dental']);
  });
});

describe('overdue is measured against the window, not against receipt', () => {
  it('flags a case whose delivery date has passed and is not delivered', () => {
    const report = buildDailyLabReport({
      cases: [mkCase({ received_date: '2026-10-10', delivery_date: '2026-10-15', status: 'in_progress' })],
      invoices: [],
      advancePayments: [],
      from: '2026-10-01',
      to: '2026-10-20',
    });
    // Five days of lead time were given, and the 15th has passed by the 20th.
    expect(report.production[0].daysToDelivery).toBe(5);
    expect(report.production[0].daysRemaining).toBe(-5);
    expect(report.production[0].isOverdue).toBe(true);
    expect(report.overdue).toBe(1);
  });

  it('does not flag a case that is still within its lead time', () => {
    /* Received on the 18th, due on the 20th, report run on the 18th: two days
       of lead time remain. It is NOT late on the day it arrived. */
    const report = buildDailyLabReport({
      cases: [mkCase({ received_date: '2026-10-18', delivery_date: '2026-10-20', status: 'in_progress' })],
      invoices: [],
      advancePayments: [],
      from: '2026-10-18',
      to: '2026-10-18',
    });
    expect(report.production[0].daysToDelivery).toBe(2);
    expect(report.production[0].daysRemaining).toBe(2);
    expect(report.production[0].isOverdue).toBe(false);
    expect(report.overdue).toBe(0);
  });

  it('does not flag a delivered case', () => {
    const report = buildDailyLabReport({
      cases: [mkCase({ received_date: '2026-10-10', delivery_date: '2026-10-15', status: 'delivered' })],
      invoices: [],
      advancePayments: [],
      from: '2026-10-01',
      to: '2026-10-20',
    });
    expect(report.production[0].isOverdue).toBe(false);
    expect(report.overdue).toBe(0);
  });
});

describe('the PDF export', () => {
  /** The report's rows, shaped the way the PDF builder wants them. */
  const pdfRows = () => [
    {
      caseNumber: 'DS-0001',
      receivedDate: '2026-10-17',
      caseType: 'PFM Crown',
      patient: 'Hadia',
      doctor: 'Dr Haroon',
      clinic: 'Rahat Dental',
      deliveryDate: '2026-10-20',
      daysLate: 0,
      fee: 28000,
    },
  ];

  const meta = {
    labName: 'Dental Lab',
    periodLabel: '2026-10-17 → 2026-10-17',
    generatedOn: '2026-10-20',
    invoicesRaised: 1,
    invoicedValue: 28000,
    paymentsReceived: 0,
    paidValue: 0,
    totalOutstanding: 28000,
    production: {
      casesReceived: 1,
      unitsReceived: 3,
      casesDue: 1,
      openCases: 0,
      overdueCases: 0,
      clinics: 1,
    },
  };

  it('writes a real PDF, not a picture of one', () => {
    const { pdf, pageCount } = buildDailyReportPdf(pdfRows(), [], meta);
    // A PDF starts with a header and ends with the trailer. A screenshot
    // would be neither.
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pageCount).toBeGreaterThan(0);
  });

  it('carries the report as selectable text, not as pixels', () => {
    const { pdf } = buildDailyReportPdf(pdfRows(), [], meta);
    // The strings live in the content stream as literal text operators.
    expect(pdf).toContain('DAILY LAB REPORT');
    expect(pdf).toContain('PRODUCTION SUMMARY');
    expect(pdf).toContain('PRODUCTION SHEET');
    expect(pdf).toContain('Cases received');
    expect(pdf).toContain('DS-0001');
    expect(pdf).toContain('PFM Crown');
    expect(pdf).toContain('PKR 28,000');
  });

  it('has no financial summary and no card tiles above the sheet', () => {
    const { pdf } = buildDailyReportPdf(pdfRows(), [], meta);
    // The daily report is a production document: the money figures belong to
    // the ledger and statement, not to a block above every daily sheet.
    expect(pdf).not.toContain('FINANCIAL SUMMARY');
    expect(pdf).not.toContain('Invoices raised');
    expect(pdf).not.toContain('Payments received');
    expect(pdf).not.toContain('Across the whole lab');
    expect(pdf).not.toContain('1 invoice');
    expect(pdf).not.toContain('0 payments');
  });

  it('gives the clinic breakdown a page of its own', () => {
    const one = buildDailyReportPdf(pdfRows(), [], meta).pageCount;
    const two = buildDailyReportPdf(
      pdfRows(),
      [
        {
          clinicName: 'Rahat Dental',
          doctor: 'Dr Haroon',
          casesReceived: 1,
          casesDue: 1,
          invoicedValue: 28000,
          paidValue: 0,
          outstanding: 28000,
        },
      ],
      meta
    ).pageCount;
    expect(two).toBe(one + 1);
  });

  it('marks a case that went past its delivery date', () => {
    const { pdf } = buildDailyReportPdf(
      [{ ...pdfRows()[0], deliveryDate: '2026-10-14', daysLate: 3 }],
      [],
      meta
    );
    expect(pdf).toContain('3d late');
  });
});

describe('a report scoped to one case type', () => {
  const base = {
    invoices: [],
    advancePayments: [],
    from: '2026-10-01',
    to: '2026-10-31',
  };

  const rahatZirconia = mkCase({
    id: 'c1',
    case_number: 'DS-0001',
    lab_id: 'lab-1',
    lab_name: 'Rahat Dental',
    case_type_name: 'Zirconia',
    final_price: 20000,
    received_date: '2026-10-02',
  });
  const rahatPfm = mkCase({
    id: 'c2',
    case_number: 'DS-0002',
    lab_id: 'lab-1',
    lab_name: 'Rahat Dental',
    case_type_name: 'PFM Crown',
    final_price: 9000,
    received_date: '2026-10-03',
  });
  const cityZirconia = mkCase({
    id: 'c3',
    case_number: 'DS-0003',
    lab_id: 'lab-2',
    lab_name: 'City Dental',
    case_type_name: 'Zirconia',
    final_price: 30000,
    received_date: '2026-10-04',
    units_count: 3,
  });

  it('keeps only the requested type in the sheet and the totals', () => {
    const report = buildDailyLabReport({
      ...base,
      cases: [rahatZirconia, rahatPfm, cityZirconia],
      caseType: 'Zirconia',
    });
    expect(report.production.map((r) => r.caseNumber)).toEqual(['DS-0003', 'DS-0001']);
    expect(report.received).toBe(2);
    expect(report.caseType).toBe('Zirconia');
  });

  it('matches the type narrowly, not by substring', () => {
    /* "Crown" must not pull in "Zirconia Crown" or "PFM Crown": the operator
       asked for one treatment, and a substring match silently widens it. */
    const report = buildDailyLabReport({
      ...base,
      cases: [
        mkCase({ id: 'a', case_type_name: 'Crown', final_price: 100 }),
        mkCase({ id: 'b', case_type_name: 'PFM Crown', final_price: 200 }),
      ],
      caseType: 'Crown',
    });
    expect(report.production).toHaveLength(1);
    expect(report.production[0].price).toBe(100);
  });

  it('folds case and surrounding whitespace, because the data is typed by hand', () => {
    const report = buildDailyLabReport({
      ...base,
      cases: [mkCase({ case_type_name: ' zirconia ' })],
      caseType: 'ZIRCONIA',
    });
    expect(report.production).toHaveLength(1);
  });

  it('groups the work per clinic, biggest value first', () => {
    const report = buildDailyLabReport({
      ...base,
      cases: [rahatZirconia, rahatPfm, cityZirconia],
      caseType: 'Zirconia',
    });
    expect(report.byClinic).toHaveLength(2);
    expect(report.byClinic[0]).toMatchObject({
      labName: 'City Dental',
      cases: 1,
      units: 3,
      value: 30000,
    });
    expect(report.byClinic[1]).toMatchObject({
      labName: 'Rahat Dental',
      cases: 1,
      value: 20000,
    });
    // The drill-down is the same rows the sheet shows, not a second derivation.
    expect(report.byClinic[1].rows[0].caseNumber).toBe('DS-0001');
  });

  it('counts every type when the filter is the "all" sentinel', () => {
    const all = buildDailyLabReport({
      ...base,
      cases: [rahatZirconia, rahatPfm, cityZirconia],
      caseType: 'all',
    });
    expect(all.received).toBe(3);
    expect(all.caseType).toBe('');
    // Ranked by value: City's single 30,000 case outranks Rahat's 29,000 pair.
    expect(all.byClinic[0]).toMatchObject({ labName: 'City Dental', cases: 1, value: 30000 });
    const rahat = all.byClinic.find((r) => r.labName === 'Rahat Dental');
    expect(rahat).toMatchObject({ cases: 2, value: 29000 });
    expect(rahat?.rows).toHaveLength(2);
  });

  it('still names the type when nothing matched it', () => {
    /* An empty sheet is a real answer ("no zirconia in September"), and it has
       to say which question it answered. */
    const report = buildDailyLabReport({
      ...base,
      cases: [rahatPfm],
      caseType: 'Aligners',
    });
    expect(report.received).toBe(0);
    expect(report.byClinic).toHaveLength(0);
    expect(report.caseType).toBe('Aligners');
  });

  it('applies the type filter to invoice and payment money, not only the sheet', () => {
    /* The filter is a SCOPE, so the money sections must read the same list the
       sheet does. Before the fix they summed every invoice in the window. */
    const zirconiaInvoice = mkInvoice({
      id: 'inv-z',
      case_id: 'c1',
      lab_id: 'lab-1',
      lab_name: 'Rahat Dental',
      final_amount: 20000,
      amount_paid: 5000,
      issue_date: '2026-10-02',
      payments: [mkPayment({ id: 'p-z', amount: 5000, payment_date: '2026-10-03' })],
    });
    const pfmInvoice = mkInvoice({
      id: 'inv-p',
      case_id: 'c2',
      lab_id: 'lab-1',
      lab_name: 'Rahat Dental',
      final_amount: 9000,
      amount_paid: 3000,
      issue_date: '2026-10-04',
      payments: [mkPayment({ id: 'p-p', amount: 3000, payment_date: '2026-10-05' })],
    });
    const report = buildDailyLabReport({
      ...base,
      cases: [rahatZirconia, rahatPfm],
      invoices: [zirconiaInvoice, pfmInvoice],
      caseType: 'Zirconia',
    });
    expect(report.invoicedValue).toBe(20000);
    expect(report.paidValue).toBe(5000);
    expect(report.paymentsReceived).toBe(1);
    expect(report.clinics).toHaveLength(1);
    expect(report.clinics[0].outstanding).toBe(15000);
  });

  it('drops invoices with no case while a type filter is active', () => {
    /* An invoice that cannot be tied to a typed case cannot be shown to match
       the filter, so it is left out instead of silently widening it. */
    const report = buildDailyLabReport({
      ...base,
      cases: [rahatZirconia],
      invoices: [mkInvoice({ id: 'inv-none', case_id: undefined, final_amount: 4000 })],
      caseType: 'Zirconia',
    });
    expect(report.invoicedValue).toBe(0);
  });
});

describe('a report scoped to several case types', () => {
  const cases = [
    mkCase({ id: 'z', case_number: 'DS-0001', case_type_name: 'Zirconia', received_date: '2026-10-02', final_price: 20000 }),
    mkCase({ id: 'e', case_number: 'DS-0002', case_type_name: 'E.max', received_date: '2026-10-03', final_price: 15000 }),
    mkCase({ id: 'p', case_number: 'DS-0003', case_type_name: 'PFM Crown', received_date: '2026-10-04', final_price: 9000 }),
  ];

  const build = (caseTypes: string[] | undefined) =>
    buildDailyLabReport({
      cases,
      invoices: [],
      advancePayments: [],
      from: '2026-10-01',
      to: '2026-10-31',
      caseTypes,
    });

  it('keeps every ticked type and drops the rest', () => {
    /* "Zirconia and E.max this month" is ONE question, so it must be one
       report: the sheet, the received count and the clinic roll-up all read
       the same scoped list. */
    const report = build(['Zirconia', 'E.max']);
    expect(report.production.map((r) => r.caseNumber)).toEqual(['DS-0002', 'DS-0001']);
    expect(report.received).toBe(2);
    expect(report.caseType).toBe('Zirconia + E.max');
  });

  it('treats no ticks as every type', () => {
    expect(build([]).received).toBe(3);
    expect(build(undefined).received).toBe(3);
    expect(build(['all']).caseType).toBe('');
  });

  it('folds hand-typed duplicates out of the label', () => {
    // A type differing only in case is the same type; "Zirconia + zirconia"
    // would read as two filters and count nothing twice.
    const report = build(['Zirconia', ' zirconia ']);
    expect(report.caseType).toBe('Zirconia');
    expect(report.received).toBe(1);
  });
});

describe('the date helpers', () => {
  it('reads the business date, not the record time', () => {
    expect(paymentDate(mkPayment({ payment_date: '2026-10-17' }))).toBe('2026-10-17');
  });

  it('dates an invoice by its booking day, like the ledger and Insight', () => {
    // issue_date is rewritten to the delivery date on case edits; created_at
    // is when the invoice was raised. Every other report reads created_at.
    expect(
      invoiceIssuedDate(
        mkInvoice({ created_at: '2026-10-05T10:00:00.000Z', issue_date: '2026-10-20' }),
      ),
    ).toBe('2026-10-05');
    // Legacy rows without a booking stamp still fall back to issue_date.
    expect(invoiceIssuedDate(mkInvoice({ created_at: '', issue_date: '2026-10-20' }))).toBe(
      '2026-10-20',
    );
  });
});
