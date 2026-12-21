/**
 * @vitest-environment jsdom
 *
 * The dashboard's contract is that every figure traces to a real row. These
 * tests pin that contract: the module must never invent a number, must judge
 * business dates in local time, and must report emptiness honestly.
 */
import { describe, it, expect } from 'vitest';
import {
  computeAttention,
  computeDashboardMetrics,
  computeKpis,
  computeRevenue,
  computeWorkload,
  computeTodaySchedule,
  computeAtRisk,
  computeUpcoming,
  computeWorkflow,
  type MetricsInput,
} from '../../src/components/dashboard/dashboardMetrics';
import { computePerformance } from '../../src/components/dashboard/dashboardPerformance';
import type { DentalCase, Invoice, PaymentRecord } from '../../src/types';

const TODAY = '2026-10-03';

let seq = 0;
const makeCase = (over: Partial<DentalCase> = {}): DentalCase => ({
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
  history: [
    {
      id: `h${seq}`,
      case_id: `c${seq}`,
      status: 'received',
      notes: '',
      timestamp: `${TODAY} 09:00`,
      updated_by: 'adil',
    },
  ],
  ...over,
});

const makeInvoice = (over: Partial<Invoice> = {}): Invoice => ({
  id: `i${++seq}`,
  invoice_number: `INV-${seq}`,
  case_id: `c${seq}`,
  case_number: 'DS-0001',
  lab_id: 'lab-1',
  lab_name: 'ABC Dental',
  case_type_name: 'Zirconia Crown',
  doctor_name: 'Dr. Khan',
  amount: 1000,
  discount: 0,
  final_amount: 1000,
  amount_paid: 0,
  payment_status: 'unpaid',
  due_date: TODAY,
  created_at: `${TODAY} 09:00`,
  payments: [],
  ...over,
});

const makePayment = (over: Partial<PaymentRecord> = {}): PaymentRecord => ({
  id: `p${++seq}`,
  invoice_id: 'i1',
  amount: 500,
  payment_method: 'cash',
  payment_date: TODAY,
  recorded_by: 'adil',
  ...over,
});

const base = (over: Partial<MetricsInput> = {}): MetricsInput => ({
  cases: [],
  invoices: [],
  payments: [],
  labs: [],
  todayStr: TODAY,
  ...over,
});

describe('computeKpis', () => {
  it('counts active cases and excludes delivered and cancelled ones', () => {
    const kpis = computeKpis(
      base({
        cases: [
          makeCase({ status: 'received' }),
          makeCase({ status: 'in_progress' }),
          makeCase({ status: 'qc' }),
          makeCase({ status: 'ready' }),
          makeCase({ status: 'delivered' }),
          makeCase({ status: 'cancelled' }),
        ],
      })
    );
    expect(kpis.activeCases).toBe(4);
    expect(kpis.inProduction).toBe(3); // in_progress + qc + ready
  });

  it('sums outstanding as billed minus paid and never goes negative', () => {
    const kpis = computeKpis(
      base({
        invoices: [
          makeInvoice({ final_amount: 1000, amount_paid: 400 }),
          makeInvoice({ final_amount: 500, amount_paid: 0 }),
          // A credit note overpaid this one; the balance must floor at zero.
          makeInvoice({ final_amount: 200, amount_paid: 650 }),
        ],
      })
    );
    expect(kpis.outstanding).toBe(1100);
  });

  it('counts only unpaid, past-due invoices as overdue', () => {
    const kpis = computeKpis(
      base({
        invoices: [
          makeInvoice({ due_date: '2026-10-01', amount_paid: 0, final_amount: 1000 }),
          makeInvoice({ due_date: '2026-10-01', amount_paid: 1000, final_amount: 1000, payment_status: 'paid' }),
          makeInvoice({ due_date: '2026-10-05', amount_paid: 0, final_amount: 1000 }),
        ],
      })
    );
    expect(kpis.overdueCount).toBe(1);
    expect(kpis.overdueAmount).toBe(1000);
  });

  it('judges "today" against the injected day, not the wall clock', () => {
    // A case delivered on the injected today is a today delivery even though
    // the machine clock is nowhere near 2026-10-03.
    const kpis = computeKpis(base({ cases: [makeCase({ delivery_date: TODAY })] }));
    expect(kpis.deliveriesToday).toBe(1);
  });

  it('returns zeros rather than throwing on an empty dataset', () => {
    const kpis = computeKpis(base());
    expect(kpis.activeCases).toBe(0);
    expect(kpis.outstanding).toBe(0);
    expect(kpis.nextDeliveryRef).toBeNull();
  });
});

describe('computeRevenue', () => {
  const thisMonth = { from: '2026-10-01', to: '2026-10-31' };

  it('reports null percentages rather than dividing by zero', () => {
    const revenue = computeRevenue(base({ revenueRange: thisMonth }));
    expect(revenue.billed).toBe(0);
    expect(revenue.collectedPct).toBeNull();
    expect(revenue.outstandingPct).toBeNull();
    expect(revenue.overduePct).toBeNull();
    expect(revenue.momPct).toBeNull();
  });

  it('defaults to the current calendar month when no range is given', () => {
    const revenue = computeRevenue(
      base({
        invoices: [
          makeInvoice({ created_at: `${TODAY} 10:00`, final_amount: 1000 }),
          makeInvoice({ created_at: '2026-09-14 10:00', final_amount: 4000 }),
        ],
      }),
    );
    expect(revenue.from).toBe('2026-10-01');
    expect(revenue.to).toBe('2026-10-31');
    expect(revenue.billed).toBe(1000);
  });

  it('scopes every money line to the picked range', () => {
    const revenue = computeRevenue(
      base({
        revenueRange: thisMonth,
        invoices: [
          makeInvoice({ created_at: '2026-10-02 10:00', final_amount: 1000, due_date: '2026-10-01' }),
          // September: billed, unpaid and past due, but not this window.
          makeInvoice({ created_at: '2026-09-14 10:00', final_amount: 4000, due_date: '2026-09-01' }),
        ],
        payments: [
          makePayment({ amount: 300, payment_date: '2026-10-02' }),
          makePayment({ amount: 700, payment_date: '2026-09-20' }),
        ],
      })
    );
    expect(revenue.billed).toBe(1000);
    expect(revenue.collected).toBe(300);
    // Outstanding and overdue are the SAME population as billed - the
    // September invoice may not inflate them.
    expect(revenue.outstanding).toBe(1000);
    expect(revenue.overdue).toBe(1000);
    expect(revenue.overduePct).toBe(100);
    expect(revenue.from).toBe('2026-10-01');
  });

  it('dates an invoice by booking day, not the rewritten issue_date', () => {
    // issue_date says October (a case edit rewrote it to the delivery date),
    // the booking day is September: the ledger counts it in September.
    const revenue = computeRevenue(
      base({
        revenueRange: thisMonth,
        invoices: [
          makeInvoice({ created_at: '2026-09-30 10:00', issue_date: '2026-10-02', final_amount: 500 }),
        ],
      })
    );
    expect(revenue.billed).toBe(0);
  });

  it('counts collections from the dated payment register, not undated amount_paid', () => {
    // The invoice says 900 was paid, but the payment landed outside the range.
    // The total must follow the payment's own date.
    const revenue = computeRevenue(
      base({
        revenueRange: thisMonth,
        invoices: [
          makeInvoice({ created_at: `${TODAY} 10:00`, final_amount: 900, amount_paid: 900, payment_status: 'paid' }),
        ],
        payments: [makePayment({ amount: 900, payment_date: '2026-09-20' })],
      })
    );
    expect(revenue.collected).toBe(0);
  });

  it('keeps a credited invoice out of outstanding and out of the overdue alarm', () => {
    const revenue = computeRevenue(
      base({
        revenueRange: thisMonth,
        invoices: [
          makeInvoice({
            final_amount: 1000,
            amount_paid: 0,
            credit_notes_total: 1000,
            due_date: '2026-09-01',
          }),
        ],
      })
    );
    expect(revenue.billed).toBe(1000);
    expect(revenue.outstanding).toBe(0);
    expect(revenue.overdue).toBe(0);
  });
});

describe('computeWorkload', () => {
  it('reports an empty bench as empty, not as zero-width bars', () => {
    const { rows, overallPct, unassigned } = computeWorkload(base());
    expect(rows).toEqual([]);
    expect(overallPct).toBeNull();
    expect(unassigned).toBe(0);
  });

  it('groups by cases.department, not by material', () => {
    const { rows } = computeWorkload(
      base({
        cases: [
          makeCase({ department: 'CAD / CAM', material: 'Zirconia' }),
          makeCase({ department: 'CAD / CAM', material: 'E.max' }),
          makeCase({ department: 'Sintering', material: 'Zirconia' }),
        ],
      })
    );
    // Two distinct materials must not split the CAD / CAM bench.
    expect(rows.map((r) => r.label).sort()).toEqual(['CAD / CAM', 'Sintering']);
    expect(rows.find((r) => r.label === 'CAD / CAM')?.pct).toBe(67);
  });

  it('shows un-routed cases as a visible Unassigned row, never spreading them across benches', () => {
    const { rows, unassigned } = computeWorkload(
      base({
        cases: [makeCase({ department: null }), makeCase({ department: 'Waxing' })],
      })
    );
    expect(unassigned).toBe(1);
    const unassignedRow = rows.find((r) => r.label === 'Unassigned');
    expect(unassignedRow).toMatchObject({ pct: 50, tone: 'muted' });
  });

  it('excludes delivered, cancelled and draft cases from the bench', () => {
    const { rows } = computeWorkload(
      base({
        cases: [
          makeCase({ department: 'Waxing' }),
          makeCase({ department: 'Waxing', status: 'delivered' }),
          makeCase({ department: 'Waxing', status: 'cancelled' }),
          makeCase({ department: 'Waxing', status: 'draft' }),
        ],
      })
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].pct).toBe(100);
  });

  it('orders rows by the department roster so bars stay comparable between loads', () => {
    const { rows } = computeWorkload(
      base({
        cases: [
          makeCase({ department: 'QC' }),
          makeCase({ department: 'CAD / CAM' }),
          makeCase({ department: 'Waxing' }),
          makeCase({ department: 'Waxing' }),
        ],
      })
    );
    // Roster order, not count order — Waxing has the most work but is listed last.
    expect(rows.map((r) => r.label)).toEqual(['CAD / CAM', 'Waxing', 'QC']);
  });
});

describe('computeTodaySchedule', () => {
  it('lists only today and reads the clock from the last recorded transition', () => {
    const rows = computeTodaySchedule(
      base({
        cases: [
          makeCase({
            delivery_date: TODAY,
            status: 'in_progress',
            history: [
              { id: 'h1', case_id: 'c1', status: 'received', notes: '', timestamp: `${TODAY} 08:00`, updated_by: 'a' },
              { id: 'h2', case_id: 'c1', status: 'in_progress', notes: '', timestamp: `${TODAY} 14:32`, updated_by: 'a' },
            ],
          }),
          makeCase({ delivery_date: '2026-10-09' }),
        ],
      })
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].clock).toBe('14:32');
    expect(rows[0].status).toBe('In Production');
  });

  it('falls back to the case timestamp when no transition was recorded', () => {
    const rows = computeTodaySchedule(
      base({ cases: [makeCase({ history: [], updated_at: `${TODAY} 09:00` })] })
    );
    // A real recorded time, not a slot invented from the row's index.
    expect(rows[0].clock).toBe('09:00');
  });

  it('reports a null clock when there is genuinely no timestamp at all', () => {
    const rows = computeTodaySchedule(base({ cases: [makeCase({ history: [], updated_at: '' })] }));
    expect(rows[0].clock).toBeNull();
  });
});

describe('archived and draft cases never reach the dashboard', () => {
  const archived = `${TODAY} 08:00`;

  it('excludes them from the Active Cases KPI', () => {
    const kpis = computeKpis(
      base({
        cases: [
          makeCase({ status: 'in_progress' }),
          makeCase({ status: 'in_progress', archived_at: archived }),
          makeCase({ status: 'draft' }),
        ],
      })
    );
    expect(kpis.activeCases).toBe(1);
  });

  it("excludes them from Today's Schedule, which lists a delivered case due today", () => {
    const rows = computeTodaySchedule(
      base({
        cases: [
          makeCase({ delivery_date: TODAY, status: 'delivered' }),
          makeCase({ delivery_date: TODAY, archived_at: archived }),
          makeCase({ delivery_date: TODAY, status: 'draft' }),
        ],
      })
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('Ready');
  });

  it('excludes them from the stage counts', () => {
    const received = computeWorkflow(
      base({
        cases: [
          makeCase({ status: 'received' }),
          makeCase({ status: 'received', archived_at: archived }),
          makeCase({ status: 'draft' }),
        ],
      })
    ).find((s) => s.key === 'received');
    expect(received!.count).toBe(1);
  });

  it('excludes them from In Production and from Deliveries Today', () => {
    // An archived case keeps its status and its delivery date - a status-only
    // filter counts it as bench work and as a delivery.
    const kpis = computeKpis(
      base({
        cases: [
          makeCase({ status: 'in_progress' }), // due today, real
          makeCase({ status: 'in_progress', archived_at: archived }),
          makeCase({ status: 'cancelled' }), // due today, cancelled
          makeCase({ status: 'draft' }), // due today, never registered
        ],
      })
    );
    expect(kpis.inProduction).toBe(1);
    // The KPI agrees with Today's Schedule, which lists only the real one.
    expect(kpis.deliveriesToday).toBe(
      computeTodaySchedule(
        base({ cases: [makeCase({ status: 'in_progress' })] })
      ).length
    );
    expect(kpis.deliveriesToday).toBe(1);
  });

  it('does not ask to inspect archived QC or archived ready work', () => {
    const rows = computeAttention(
      base({
        cases: [
          makeCase({ status: 'qc' }),
          makeCase({ status: 'qc', archived_at: archived }),
          makeCase({ status: 'ready' }),
          makeCase({ status: 'ready', archived_at: archived }),
        ],
      })
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r.count]));
    expect(byKey.qc).toBe(1);
    expect(byKey.ready).toBe(1);
  });
});

describe('stage ageing', () => {
  /** `days` before TODAY, as a local-day string. */
  const daysAgo = (days: number) => {
    const [y, m, d] = TODAY.split('-').map(Number);
    const dt = new Date(y, m - 1, d - days);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(
      dt.getDate(),
    ).padStart(2, '0')}`;
  };

  const at = (days: number, over: Partial<DentalCase> = {}) =>
    makeCase({
      status: 'received',
      delivery_date: '2026-10-30',
      history: [
        {
          id: 'h',
          case_id: 'c',
          status: 'received',
          notes: '',
          timestamp: `${daysAgo(days)} 09:00`,
          updated_by: 'adil',
        },
      ],
      ...over,
    });

  it('reports how long the oldest case has sat in the stage', () => {
    const stages = computeWorkflow(base({ cases: [at(1), at(6)] }));
    const received = stages.find((s) => s.key === 'received')!;
    expect(received.count).toBe(2);
    expect(received.oldestDays).toBe(6);
  });

  it('is null for an empty stage rather than a misleading zero', () => {
    const stages = computeWorkflow(base({ cases: [] }));
    expect(stages.every((s) => s.oldestDays === null)).toBe(true);
  });

  it('never goes negative when a transition is stamped today', () => {
    const stages = computeWorkflow(base({ cases: [at(0)] }));
    expect(stages.find((s) => s.key === 'received')!.oldestDays).toBe(0);
  });
});

describe('computeAtRisk', () => {
  it('grades a past-due case as Behind and a soon-due one as At Risk', () => {
    const rows = computeAtRisk(
      base({
        cases: [
          makeCase({ delivery_date: '2026-09-28' }), // 5 days late
          makeCase({ delivery_date: '2026-10-05' }), // 2 days out
        ],
      })
    );
    expect(rows.map((r) => r.level)).toEqual(['Behind', 'At Risk']);
  });

  it('omits On Track cases — the panel is titled "Cases At Risk"', () => {
    const rows = computeAtRisk(
      base({
        cases: [
          makeCase({ delivery_date: '2026-11-20' }), // 48 days out
          makeCase({ delivery_date: '2026-09-28' }), // late, must survive
        ],
      })
    );
    expect(rows.map((r) => r.caseNumber)).toEqual([`#DS-${String(seq).padStart(4, '0')}`]);
    expect(rows.every((r) => r.level !== 'On Track')).toBe(true);
  });

  it('returns nothing when every open case is comfortably on track', () => {
    const rows = computeAtRisk(
      base({ cases: [makeCase({ delivery_date: '2026-12-01' })] })
    );
    expect(rows).toEqual([]);
  });
});

describe('computeWorkflow', () => {
  it('counts only live cases — archived and draft are not on the bench', () => {
    const stages = computeWorkflow(
      base({
        cases: [
          makeCase({ status: 'received', archived_at: `${TODAY} 08:00` }),
          makeCase({ status: 'draft' }),
          makeCase({ status: 'received' }),
        ],
      })
    );
    expect(stages.find((s) => s.key === 'received')!.count).toBe(1);
  });

  it('counts an archived delivery as not dispatched today', () => {
    const stages = computeWorkflow(
      base({
        cases: [
          makeCase({ status: 'delivered', delivery_date: TODAY, archived_at: `${TODAY} 08:00` }),
          makeCase({ status: 'delivered', delivery_date: TODAY }),
        ],
      })
    );
    expect(stages.find((s) => s.key === 'dispatched')!.count).toBe(1);
  });
});

describe('computeUpcoming', () => {
  it('starts from tomorrow — today already has its own panel', () => {
    const rows = computeUpcoming(
      base({
        cases: [
          makeCase({ delivery_date: TODAY }),
          makeCase({ delivery_date: '2026-10-04' }),
        ],
      })
    );
    expect(rows.map((r) => r.dateLabel)).toEqual(['10/04']);
    expect(rows.every((r) => r.dateLabel !== 'Today')).toBe(true);
  });
});

describe('computePerformance', () => {
  it('marks every metric unsupported on an empty dataset, so the panel drops them all', () => {
    const rows = computePerformance({ cases: [], invoices: [], todayStr: TODAY });
    expect(rows.every((r) => !r.supported)).toBe(true);
    expect(rows.every((r) => r.value === '—')).toBe(true);
  });

  it('supports only the metrics the data actually backs', () => {
    const rows = computePerformance({
      cases: [
        makeCase({
          status: 'delivered',
          delivery_date: '2026-10-02',
          history: [
            { id: 'h', case_id: 'c', status: 'delivered', notes: '', timestamp: `${TODAY} 10:00`, updated_by: 'a' },
          ],
        }),
      ],
      invoices: [makeInvoice({ created_at: `${TODAY} 10:00`, final_amount: 900 })],
      todayStr: TODAY,
    });
    const supported = rows.filter((r) => r.supported).map((r) => r.label);
    expect(supported).toContain('On-Time Delivery');
    expect(supported).toContain('Cases Completed');
    expect(supported).toContain('Revenue / Case');
    // Nothing has been marked ready to ship in this fixture.
    expect(supported).not.toContain('Ready to Ship');
  });

  it('measures on-time delivery against the promised date', () => {
    const rows = computePerformance({
      cases: [
        makeCase({
          status: 'delivered',
          delivery_date: '2026-10-02',
          history: [
            { id: 'h', case_id: 'c', status: 'delivered', notes: '', timestamp: `${TODAY} 10:00`, updated_by: 'a' },
          ],
        }),
      ],
      invoices: [],
      todayStr: TODAY,
    });
    const byLabel = Object.fromEntries(rows.map((r) => [r.label, r.value]));
    // Promised 10-02, actually delivered 10-03 — that is a late delivery.
    expect(byLabel['On-Time Delivery']).toBe('0%');
  });
});

describe('computeDashboardMetrics', () => {
  it('returns a complete, empty-safe bundle', () => {
    const m = computeDashboardMetrics(base());
    expect(m.workflow).toHaveLength(5);
    expect(m.attention).toHaveLength(4);
    expect(m.performance.length).toBeGreaterThan(0);
    expect(m.clinicCount).toBe(0);
    expect(m.activeClinics).toEqual([]);
  });

  it('produces no NaN anywhere, for any dataset', () => {
    const m = computeDashboardMetrics(
      base({
        cases: [makeCase({ delivery_date: '2020-01-01', status: 'revision', material: 'Zirconia' })],
        invoices: [makeInvoice({ final_amount: 0, amount_paid: 0, due_date: '2019-01-01' })],
        payments: [makePayment({ amount: 0, payment_date: '2019-05-05' })],
      })
    );
    const json = JSON.stringify(m);
    expect(json).not.toContain('null,null');
    expect(json).not.toMatch(/NaN/);
    expect(json).not.toMatch(/Infinity/);
  });
});

/* ─────────────────────────────────────────────────────────────────────────
 * S2 batch: D-05, D-06, D-09, D-10.
 * ───────────────────────────────────────────────────────────────────────── */

const historyEntry = (status: DentalCase['status'], timestamp: string) => ({
  id: `h-${status}-${timestamp}`,
  case_id: 'c1',
  status,
  notes: '',
  timestamp,
  updated_by: 'tester',
});

describe('D-05 · active-case delta', () => {
  it('is the net change in the active population, not raw registrations', () => {
    const cases = [
      // Active at the start of the week, delivered during it.
      makeCase({
        status: 'delivered',
        created_at: '2026-09-20 09:00',
        history: [
          historyEntry('received', '2026-09-20 09:00'),
          historyEntry('delivered', '2026-10-01 10:00'),
        ],
      }),
      // Registered this week.
      makeCase({ status: 'received', created_at: '2026-10-01 09:00' }),
      // Registered before the week and still open: no change.
      makeCase({ status: 'received', created_at: '2026-09-25 09:00' }),
    ];
    // One left, one arrived → the active count is unchanged. Counting raw
    // registrations instead reports a fall (1 new vs 2 last week).
    expect(computeKpis(base({ cases })).activeDelta).toBe(0);
  });
});

describe('D-06 · ring denominators', () => {
  it('carries the full upcoming-delivery count, not the four-row panel list', () => {
    const future = Array.from({ length: 20 }, (_, i) =>
      makeCase({ delivery_date: `2026-10-${String(10 + i).padStart(2, '0')}` })
    );
    const kpis = computeKpis(
      base({ cases: [makeCase({ delivery_date: TODAY }), ...future] })
    );
    expect(kpis.deliveriesToday).toBe(1);
    expect(kpis.upcomingDeliveries).toBe(20);
    // The panel list stays short; only the denominator needs the whole set.
    expect(computeUpcoming(base({ cases: future })).length).toBeLessThanOrEqual(4);
  });
});

describe('D-09 · lab performance uses one window', () => {
  const byLabel = (rows: ReturnType<typeof computePerformance>) =>
    Object.fromEntries(rows.map((r) => [r.label, r.value]));

  it('drops completion metrics when the only delivered case completed last month', () => {
    const rows = computePerformance({
      cases: [
        makeCase({
          status: 'delivered',
          delivery_date: '2026-09-10',
          created_at: '2026-08-01 09:00',
          history: [
            historyEntry('received', '2026-08-01 09:00'),
            historyEntry('delivered', '2026-09-05 10:00'),
          ],
        }),
      ],
      invoices: [],
      todayStr: TODAY,
    });
    const v = byLabel(rows);
    // All-time completion numbers under a "This month" subtitle are the bug.
    expect(v['Avg. Turnaround']).toBe('—');
    expect(v['On-Time Delivery']).toBe('—');
    expect(v['Cases Completed']).toBe('—');
    expect(v['Rework Rate']).toBe('—');
  });

  it('counts a completion in the month it was delivered, not its promised date', () => {
    const rows = computePerformance({
      cases: [
        makeCase({
          status: 'delivered',
          delivery_date: '2026-10-30', // promised this month
          created_at: '2026-09-01 09:00',
          history: [historyEntry('delivered', '2026-09-29 10:00')], // delivered last month
        }),
      ],
      invoices: [],
      todayStr: TODAY,
    });
    expect(byLabel(rows)['Cases Completed']).toBe('—');
  });
});

describe('D-10 · matched populations', () => {
  const completedThisMonth = (over: Partial<DentalCase> = {}) =>
    makeCase({
      status: 'delivered',
      delivery_date: TODAY,
      created_at: '2026-10-01 09:00',
      history: [historyEntry('delivered', '2026-10-02 09:00')],
      ...over,
    });
  const byLabel = (rows: ReturnType<typeof computePerformance>) =>
    Object.fromEntries(rows.map((r) => [r.label, r.value]));

  it('rework rate is the share of completed cases reworked, not events per case', () => {
    const rows = computePerformance({
      cases: [
        completedThisMonth({
          id: 'c1',
          history: [
            historyEntry('revision', '2026-10-03 09:00'),
            historyEntry('revision', '2026-10-04 09:00'),
            historyEntry('delivered', '2026-10-05 09:00'),
          ],
        }),
        completedThisMonth({ id: 'c2' }),
      ],
      invoices: [],
      todayStr: TODAY,
    });
    // Two revision events on one of two completed cases is a 50% rework rate,
    // not 100% and never more than 100%.
    expect(byLabel(rows)['Rework Rate']).toBe('50%');
  });

  it('revenue per case divides one population: month invoices by their cases', () => {
    const rows = computePerformance({
      cases: [completedThisMonth({ id: 'c1' }), completedThisMonth({ id: 'c2' })],
      invoices: [makeInvoice({ case_id: 'c1', created_at: `${TODAY} 10:00`, final_amount: 9000 })],
      todayStr: TODAY,
    });
    // 9,000 was invoiced for one case. Dividing it by two completed cases
    // invents a 4,500 average that belongs to neither.
    expect(byLabel(rows)['Revenue / Case']).toBe('PKR 9,000');
  });
});