// @vitest-environment jsdom
/**
 * D-15 · Today's Schedule and Upcoming Deliveries truncate at four rows.
 *
 * The metrics functions cap their lists at four so the panels stay glanceable,
 * but the panel then rendered those four rows as if they were everything: the
 * KPI said seven deliveries and the list showed four with no explanation. The
 * panels now receive the full total and offer the remainder.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { TodaySchedule, UpcomingDeliveries } from '../../src/components/dashboard/dashboard-panels';
import type { ScheduleRow, UpcomingRow } from '../../src/components/dashboard/dashboardMetrics';

afterEach(cleanup);

const scheduleRow = (i: number): ScheduleRow => ({
  id: `c${i}`,
  clock: '09:00',
  caseNumber: `#DS-${String(i).padStart(4, '0')}`,
  patient: `Patient ${i}`,
  caseType: 'Zirconia Crown',
  status: 'Ready',
  tone: 'pos',
});

const upcomingRow = (i: number): UpcomingRow => ({
  id: `u${i}`,
  caseNumber: `#DS-${String(i).padStart(4, '0')}`,
  patient: `Patient ${i}`,
  caseType: 'Zirconia Crown',
  clock: '09:00',
  dateLabel: '10/09',
  status: 'In Production',
  tone: 'accent',
});

describe("D-15 · Today's Schedule overflow", () => {
  it('offers the rows it could not show, and opens the full list', () => {
    const onViewAll = vi.fn();
    render(
      <TodaySchedule
        rows={[0, 1, 2, 3].map(scheduleRow)}
        total={7}
        dateLabel="Today"
        onOpenCase={vi.fn()}
        onViewCalendar={vi.fn()}
        onViewAll={onViewAll}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /\+3 more/i }));
    expect(onViewAll).toHaveBeenCalledTimes(1);
  });

  it('adds no affordance when the list is complete', () => {
    render(
      <TodaySchedule
        rows={[0, 1, 2, 3].map(scheduleRow)}
        total={4}
        dateLabel="Today"
        onOpenCase={vi.fn()}
        onViewCalendar={vi.fn()}
        onViewAll={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /more/i })).toBeNull();
  });
});

describe('D-15 · Upcoming Deliveries overflow', () => {
  it('offers the rows it could not show, and opens the full list', () => {
    const onViewAll = vi.fn();
    render(
      <UpcomingDeliveries
        rows={[0, 1, 2, 3].map(upcomingRow)}
        total={9}
        onOpenCase={vi.fn()}
        onViewAll={onViewAll}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /\+5 more/i }));
    expect(onViewAll).toHaveBeenCalledTimes(1);
  });

  it('adds no affordance when the list is complete', () => {
    render(
      <UpcomingDeliveries rows={[0, 1].map(upcomingRow)} total={2} onOpenCase={vi.fn()} onViewAll={vi.fn()} />,
    );
    expect(screen.queryByRole('button', { name: /more/i })).toBeNull();
  });
});
