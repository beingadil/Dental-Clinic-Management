// @vitest-environment jsdom
/**
 * D-06 · A ring is a proportion of a POPULATION.
 *
 * The deliveries ring divides today's deliveries by today plus everything
 * still scheduled. It was fed `metrics.upcoming.length` - the four-row display
 * list - so five deliveries today against twenty upcoming read as 5/9 (56%)
 * instead of 5/25 (20%). The KPI carries the full count; the panel must use it
 * even when the prop only knows the truncated list.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { KpiCards } from '../../src/components/dashboard/dashboard-panels';
import { computeKpis } from '../../src/components/dashboard/dashboardMetrics';
import type { DentalCase } from '../../src/types';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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

describe('KpiCards ring denominators', () => {
  it('sizes the deliveries ring from the full upcoming count, not the capped list', () => {
    // jsdom has no frames of its own; run them on the timer queue and let
    // cancelAnimationFrame clear them at cleanup.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 0) as unknown as number,
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

    const future = Array.from({ length: 20 }, (_, i) =>
      makeCase({ delivery_date: `2026-10-${String(10 + i).padStart(2, '0')}` }),
    );
    const kpis = computeKpis({
      cases: [makeCase({ delivery_date: TODAY }), ...future],
      invoices: [],
      payments: [],
      labs: [],
      todayStr: TODAY,
    });

    const { container } = render(
      <KpiCards kpis={kpis} onGo={vi.fn()} upcomingCount={4} />,
    );
    const rings = container.querySelectorAll('.dk-ring-fill');
    const offset = Number(rings[2].getAttribute('stroke-dashoffset'));
    const circumference = 2 * Math.PI * 15;
    // 1 delivery today out of 21 scheduled = 4.8%, not 1 of 5 = 20%.
    expect(offset).toBeCloseTo(circumference * (1 - 1 / 21), 5);
  });
});
