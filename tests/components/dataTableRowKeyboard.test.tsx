// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { DataTable } from '../../src/components/common/ui/DataTable';

/**
 * SHELL-18: a row with `onRowClick` was mouse-only - `<tr onClick>` with no
 * tabIndex and no key handler. Opening a voucher from the billing register or
 * the ledger was unreachable by keyboard.
 */

afterEach(cleanup);

const COLUMNS = [
  { header: 'Clinic', render: (row: { id: string; name: string }) => row.name },
  { header: 'Amount', render: (row: { id: string; name: string }) => `PKR ${row.id}` },
];
const DATA = [
  { id: '100', name: 'Clinic A' },
  { id: '200', name: 'Clinic B' },
];

const renderTable = (onRowClick?: (row: (typeof DATA)[number]) => void) =>
  render(
    <DataTable
      columns={COLUMNS}
      data={DATA}
      rowKey={(row) => row.id}
      onRowClick={onRowClick}
    />,
  );

const bodyRow = (name: string) => {
  const cell = screen.getByText(name);
  const row = cell.closest('tr');
  if (!row) throw new Error(`no row for ${name}`);
  return row;
};

describe('DataTable clickable rows (SHELL-18)', () => {
  it('makes a clickable row focusable', () => {
    renderTable(vi.fn());
    expect(bodyRow('Clinic A').getAttribute('tabindex')).toBe('0');
  });

  it('opens the row with Enter and Space', () => {
    const onRowClick = vi.fn();
    renderTable(onRowClick);
    const row = bodyRow('Clinic A');

    fireEvent.keyDown(row, { key: 'Enter' });
    expect(onRowClick).toHaveBeenCalledWith(DATA[0]);

    fireEvent.keyDown(row, { key: ' ' });
    expect(onRowClick).toHaveBeenCalledTimes(2);
  });

  it('leaves a plain data row out of the tab order', () => {
    renderTable(undefined);
    expect(bodyRow('Clinic A').hasAttribute('tabindex')).toBe(false);
  });
});
