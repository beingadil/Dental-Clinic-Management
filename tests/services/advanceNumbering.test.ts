import { describe, it, expect } from 'vitest';
import { nextAdvanceNumber } from '../../src/services/ledgerDomain';
import type { AdvancePayment } from '../../src/types';

/**
 * ML-17. The old `/ADV-(\d+)/` read the YEAR of `ADV-2026-0005` as the
 * sequence, so the next advance was numbered `ADV-2027` - a number that looks
 * like a year and collides with nothing until 2027's first real deposit.
 * The generator must read the sequence, in either number shape.
 */

const YEAR = new Date().getFullYear();

const advance = (payment_number: string): AdvancePayment =>
  ({ id: payment_number, payment_number, lab_id: 'lab-1', lab_name: 'Clinic' }) as AdvancePayment;

describe('nextAdvanceNumber counts the sequence, not the year', () => {
  it('starts at ADV-0001 with no advances', () => {
    expect(nextAdvanceNumber([])).toBe('ADV-0001');
  });

  it('continues a legacy-shaped list', () => {
    expect(nextAdvanceNumber([advance('ADV-0003')])).toBe('ADV-0004');
  });

  it('reads ADV-2026-0005 as sequence 5, not as 2026', () => {
    expect(nextAdvanceNumber([advance(`ADV-${YEAR}-0005`)])).toBe(`ADV-${YEAR}-0006`);
  });

  it('keeps the highest sequence across both shapes', () => {
    expect(
      nextAdvanceNumber([advance(`ADV-${YEAR}-0005`), advance('ADV-0009')]),
    ).toBe(`ADV-${YEAR}-0010`);
  });
});
