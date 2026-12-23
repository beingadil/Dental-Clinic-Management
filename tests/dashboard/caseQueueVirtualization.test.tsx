// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { CaseQueueModal } from '../../src/components/dashboard/CaseQueueModal';
import type { DentalCase } from '../../src/types';

/**
 * The "Open Cases" queue used to mount one <li> per matching case inside a
 * 46vh scroller - on a real database that is thousands of buttons, badges and
 * chevrons rendered for the ~10 rows the operator can actually see. The list is
 * windowed now: only the rows near the viewport mount, and scrolling brings a
 * distant row in without a load-more step.
 */

const CASES = Array.from({ length: 800 }, (_, i) =>
  ({
    id: `case-${i}`,
    case_number: `DS-${String(i).padStart(4, '0')}`,
    patient_name: `Patient ${i}`,
    doctor_name: 'Dr Queue',
    lab_name: 'Queue Clinic',
    lab_id: 'lab-q',
    case_type_name: 'Zirconia',
    status: 'received',
    priority: 'normal',
    delivery_date: '2026-12-20',
    created_at: '2026-12-01 09:00',
  }) as unknown as DentalCase,
);

afterEach(cleanup);

const openQueue = () =>
  render(
    <CaseQueueModal
      queue="open"
      cases={CASES}
      onSelectCase={() => {}}
      onOpenWorkstation={() => {}}
      onClose={() => {}}
    />,
  );

const mountedRows = (container: HTMLElement) => container.querySelectorAll('li[data-index]');

describe('case queue windowing', () => {
  it('mounts a window, not all 800 rows', () => {
    const { container } = openQueue();
    expect(mountedRows(container).length).toBeGreaterThan(0);
    expect(mountedRows(container).length).toBeLessThan(50);
    // The header still states the real total.
    expect(screen.getByText('800 cases')).toBeTruthy();
  });

  it('brings a distant row in when the list scrolls', () => {
    const { container } = openQueue();
    const scroller = container.querySelector('ul[data-windowed="true"]') as HTMLUListElement;
    expect(scroller).toBeTruthy();

    fireEvent.scroll(scroller, { target: { scrollTop: 440 * 64 } });

    expect(screen.getByText('#DS-0440')).toBeTruthy();
    expect(mountedRows(container).length).toBeLessThan(50);
    // The rows before the window are represented by one spacer, not by DOM.
    expect(container.querySelector('li[aria-hidden="true"]')).toBeTruthy();
  });
});
