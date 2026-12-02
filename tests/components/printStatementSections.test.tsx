// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { BrandingSettings, Invoice } from '../../src/types';
import { PrintDocument } from '../../src/components/print/printRenderer';

afterEach(cleanup);

const branding = {
  appName: 'DENTAL SOLUTIONS',
  tagline: '',
  phone: '',
  email: '',
  address: '',
} as BrandingSettings;

const invoice = {
  id: 'inv-1',
  invoice_number: 'INV-0001',
  case_id: 'case-1',
  case_number: 'DS-1001',
  lab_id: 'lab-1',
  lab_name: 'Clinic One',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr. Tariq',
  patient_name: 'Patient One',
  amount: 10000,
  discount: 0,
  final_amount: 10000,
  amount_paid: 0,
  payment_status: 'unpaid',
  issue_date: '2026-10-22',
  due_date: '2026-11-05',
  created_at: '2026-10-22',
  payments: [],
} as Invoice;

const renderStatement = (sections: string[]) =>
  render(
    <PrintDocument
      kind="statement"
      sections={sections}
      branding={branding}
      invoices={[invoice]}
      cases={[]}
      labName="Clinic One"
      period={{ from: '', to: '' }}
      page={{ page: 2, pageCount: 2 }}
      showBalance={false}
    />,
  );

describe('statement sections on continued pages', () => {
  it('does not print the continued period when the period section is unchecked', () => {
    const { container } = renderStatement([
      'brand',
      'docTitle',
      'statementFor',
      'invoiceTable',
      'footer',
    ]);
    const text = container.textContent || '';

    expect(text).toContain('Statement For');
    expect(text).toContain('Page 2 of 2');
    // The first sheet would not print a period either — the continued line
    // must obey the same checkbox instead of reappearing on page 2.
    expect(text).not.toContain('Period (continued)');
    expect(text).not.toContain('All Time');
  });

  it('prints it on continued pages when the period section is checked', () => {
    const { container } = renderStatement([
      'brand',
      'docTitle',
      'statementFor',
      'period',
      'invoiceTable',
      'footer',
    ]);
    const text = container.textContent || '';

    expect(text).toContain('Period (continued): All Time');
  });
});
