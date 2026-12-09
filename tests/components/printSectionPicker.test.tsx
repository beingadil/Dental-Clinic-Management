// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { PrintSectionPicker } from '../../src/components/common/PrintSectionPicker';
import {
  ACCOUNT_DETAIL_ROWS,
  isAccountBalanceRow,
} from '../../src/services/printSections';

afterEach(cleanup);

const renderPicker = (value: string[]) => {
  const onChange = vi.fn();
  const utils = render(<PrintSectionPicker kind="invoice" value={value} onChange={onChange} />);
  return { ...utils, onChange };
};

describe('PrintSectionPicker account summary', () => {
  it('offers one level entry AND the individual account options again', () => {
    const { getByText } = renderPicker([
      'brand', 'openingBalance', 'invoiceAmount', 'cashPaid', 'closingBalance',
    ]);

    // The level shortcut is still there…
    expect(getByText('Account summary')).toBeTruthy();
    expect(getByText('Standard')).toBeTruthy();
    // …and every old per-row option is available underneath it.
    expect(getByText('Opening balance')).toBeTruthy();
    expect(getByText('Closing balance')).toBeTruthy();
  });

  it('toggles one account option without touching the others', () => {
    const { getByText, onChange } = renderPicker([
      'brand', 'openingBalance', 'invoiceAmount', 'cashPaid', 'closingBalance',
    ]);

    fireEvent.click(getByText('Opening balance'));
    const next = onChange.mock.calls[0][0] as string[];
    expect(next.filter(isAccountBalanceRow)).toEqual([
      'invoiceAmount', 'cashPaid', 'closingBalance',
    ]);
    expect(next).toContain('brand');
  });

  it('writes a level straight into the section list', () => {
    const { getByText, onChange } = renderPicker([
      'brand', 'openingBalance', 'invoiceAmount', 'cashPaid', 'closingBalance',
    ]);

    fireEvent.click(getByText('Simple'));
    const next = onChange.mock.calls[0][0] as string[];
    expect(next.filter(isAccountBalanceRow)).toEqual([...ACCOUNT_DETAIL_ROWS.simple]);
    // The rest of the document is untouched.
    expect(next).toContain('brand');
  });

  it('turns the whole account summary off from the same entry', () => {
    const { getByText, onChange } = renderPicker([
      'brand', 'openingBalance', 'invoiceAmount', 'cashPaid', 'closingBalance',
    ]);

    fireEvent.click(getByText('Account summary'));
    const next = onChange.mock.calls[0][0] as string[];
    expect(next.filter(isAccountBalanceRow)).toEqual([]);
    expect(next).toContain('brand');
  });

  it('turns it back on at the standard level', () => {
    const { getByText, onChange } = renderPicker(['brand']);

    fireEvent.click(getByText('Account summary'));
    const next = onChange.mock.calls[0][0] as string[];
    expect(next.filter(isAccountBalanceRow)).toEqual([...ACCOUNT_DETAIL_ROWS.standard]);
  });
});
