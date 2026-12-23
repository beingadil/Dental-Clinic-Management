// @vitest-environment jsdom
/**
 * D-07 / D-08 · A tile's number and the queue behind it are one claim.
 *
 * The old queue predicate applied the archived/draft exclusion only to the
 * four `stage_*` branches, so "Overdue 1" could open a two-row list containing
 * an archived case, and "QC Pending 2" opened a one-row list because the count
 * included revisions the queue never matched. These tests drive the real
 * `CaseQueueModal` - not a re-implemented probe - and compare its row count
 * with the tile's own count.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { CaseQueueModal, type QueueId } from '../../src/components/dashboard/CaseQueueModal';
import { computeAttention, computeWorkflow, type MetricsInput } from '../../src/components/dashboard/dashboardMetrics';
import { STAGE_QUEUE } from '../../src/components/dashboard/dashboard-panels';
import type { DentalCase } from '../../src/types';

afterEach(cleanup);

const TODAY = '2026-10-03';

let seq = 0;
const makeCase = (over: Partial<DentalCase> = {}): DentalCase =>
  ({
    id: `c${++seq}`,
    case_number: `DS-${String(seq).padStart(4, '0')}`,
    lab_id: 'lab-1',
    lab_name: 'ABC Dental',
    case_type_id: 'ct-1',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr. Khan',
    selected_teeth: [11],
    delivery_date: TODAY,
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    status: 'received',
    created_at: `${TODAY} 09:00`,
    updated_at: `${TODAY} 09:00`,
    history: [],
    ...over,
  }) as DentalCase;

const input = (cases: DentalCase[]): MetricsInput => ({
  cases,
  invoices: [],
  payments: [],
  labs: [],
  todayStr: TODAY,
});

/** Rows the real queue modal lists. */
const queueCount = (queue: QueueId, cases: DentalCase[]): number => {
  const { unmount } = render(
    <CaseQueueModal
      queue={queue}
      cases={cases}
      onSelectCase={vi.fn()}
      onOpenWorkstation={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  const count = screen.queryAllByRole('listitem').length;
  unmount();
  return count;
};

describe('D-07 · queue drill-downs agree with their tiles', () => {
  it('keeps an archived overdue case out of the Overdue queue, like the tile', () => {
    const cases = [
      makeCase({ delivery_date: '2026-10-01' }),
      makeCase({ delivery_date: '2026-10-01', archived_at: '2026-10-02 09:00' }),
    ];
    const tile = computeAttention(input(cases)).find((r) => r.key === 'overdue')!;
    expect(tile.count).toBe(1);
    expect(queueCount('overdue', cases)).toBe(tile.count);
  });

  it('lists no draft or archived case in Open Cases', () => {
    const cases = [
      makeCase({ status: 'received' }),
      makeCase({ status: 'draft' }),
      makeCase({ status: 'received', archived_at: '2026-10-02 09:00' }),
    ];
    // "Every active case" is the subtitle; a draft was never registered.
    expect(queueCount('open', cases)).toBe(1);
  });

  it('keeps an archived ready case out of the Ready queue, like the tile', () => {
    const cases = [
      makeCase({ status: 'ready' }),
      makeCase({ status: 'ready', archived_at: '2026-10-02 09:00' }),
    ];
    const tile = computeAttention(input(cases)).find((r) => r.key === 'ready')!;
    expect(queueCount('ready', cases)).toBe(tile.count);
  });

  it('keeps a stage tile and its stage queue equal', () => {
    const cases = [
      makeCase({ status: 'received' }),
      makeCase({ status: 'received', archived_at: '2026-10-02 09:00' }),
      makeCase({ status: 'draft' }),
    ];
    const stage = computeWorkflow(input(cases)).find((s) => s.key === 'received')!;
    expect(queueCount(STAGE_QUEUE.received, cases)).toBe(stage.count);
  });
});

describe('D-08 · QC Pending agrees with its queue', () => {
  it('lists revisions when the tile counts them', () => {
    const cases = [makeCase({ status: 'qc' }), makeCase({ status: 'revision' })];
    const tile = computeAttention(input(cases)).find((r) => r.key === 'qc')!;
    expect(tile.count).toBe(2);
    expect(queueCount('qc', cases)).toBe(tile.count);
  });
});
