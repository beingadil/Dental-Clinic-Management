import { describe, it, expect } from 'vitest';
import { allocateAdvancesFifo } from '../../src/services/transactionDomain';
import type { AdvancePayment } from '../../src/types';

/**
 * Advance credit is consumed oldest-first (FIFO). The register is stored
 * newest-first, so the allocator must sort; and legacy rows written before the
 * remaining_amount column must fall back to amount - allocated instead of
 * producing NaN.
 */

const adv = (over: Partial<AdvancePayment> & { id: string }): AdvancePayment =>
  ({
    payment_number: over.id,
    lab_id: 'lab-1',
    lab_name: 'Cedar',
    amount: 500,
    allocated_amount: 0,
    remaining_amount: 500,
    payment_method: 'cash',
    payment_date: '2026-10-01',
    recorded_by: 'Cashier',
    created_at: '2026-10-01 09:00',
    status: 'available',
    ...over,
  }) as AdvancePayment;

describe('allocateAdvancesFifo', () => {
  it('consumes the oldest deposit first, regardless of array order', () => {
    // Stored newest-first, like the register renders them.
    const advances = [
      adv({ id: 'ADV-B', payment_date: '2026-10-10' }),
      adv({ id: 'ADV-A', payment_date: '2026-10-01' }),
    ];

    const result = allocateAdvancesFifo(advances, 'lab-1', 600);

    expect(result.usedRefs).toEqual(['ADV-A', 'ADV-B']);
    expect(result.advances.find((a) => a.id === 'ADV-A')!.remaining_amount).toBe(0);
    expect(result.advances.find((a) => a.id === 'ADV-B')!.remaining_amount).toBe(400);
    expect(result.applied).toBe(600);
  });

  it('falls back to amount - allocated for legacy rows (no NaN)', () => {
    const legacy = {
      ...adv({ id: 'ADV-L' }),
      remaining_amount: undefined as unknown as number,
      amount: 700,
      allocated_amount: 200,
    };

    const result = allocateAdvancesFifo([legacy], 'lab-1', 300);

    const after = result.advances[0];
    expect(after.remaining_amount).toBe(200);
    expect(after.allocated_amount).toBe(500);
    expect(Number.isNaN(after.remaining_amount)).toBe(false);
  });

  it('skips rows with no usable amount instead of poisoning the wallet with NaN', () => {
    const broken = {
      ...adv({ id: 'ADV-X' }),
      remaining_amount: NaN,
      amount: NaN,
      allocated_amount: NaN,
    };
    const result = allocateAdvancesFifo([broken], 'lab-1', 100);
    expect(result.applied).toBe(0);
    expect(result.usedRefs).toEqual([]);
    expect(Number.isNaN(result.advances[0].remaining_amount)).toBe(false);
  });

  it('never touches another clinic’s advances', () => {
    const advances = [adv({ id: 'ADV-OTHER', lab_id: 'lab-2' })];
    const result = allocateAdvancesFifo(advances, 'lab-1', 100);
    expect(result.applied).toBe(0);
    expect(result.advances[0]).toEqual(advances[0]);
  });

  it('caps at what is available', () => {
    const result = allocateAdvancesFifo([adv({ id: 'ADV-A', remaining_amount: 100 })], 'lab-1', 500);
    expect(result.applied).toBe(100);
    expect(result.advances[0].remaining_amount).toBe(0);
  });
});
