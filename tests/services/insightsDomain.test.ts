import { describe, it, expect } from 'vitest';
import { buildInsightsSnapshot, isInsightsPeriodEmpty, periodRange } from '../../src/services/insightsDomain';
import type { DentalCase, DentalLab, Invoice, CaseType, PaymentRecord } from '../../src/types';

const lab = (id: string, name: string): DentalLab => ({ id, name, contact_person: '', phone: '', email: '', address: '' } as DentalLab);
const ct = (id: string, name: string): CaseType => ({ id, name } as CaseType);
const cas = (over: Partial<DentalCase>): DentalCase => ({
  id: 'c1', case_number: 'DS-0001', lab_id: 'l1', lab_name: 'Cedar', case_type_id: 'ct1', case_type_name: 'Crown',
  doctor_name: 'Dr A', selected_teeth: [], delivery_date: '2026-10-10', priority: 'normal', price: 1000,
  discount: 0, final_price: 1000, status: 'delivered', created_at: '2026-10-05', updated_at: '2026-10-10', history: [],
  ...over,
} as DentalCase);
const pay = (over: Partial<PaymentRecord>): PaymentRecord => ({
  id: 'p1', invoice_id: 'i1', invoice_number: 'INV-0001', lab_id: 'l1', lab_name: 'Cedar',
  amount: 600, payment_method: 'cash', payment_date: '2026-10-05', recorded_by: 'tester',
  ...over,
} as PaymentRecord);
const inv = (over: Partial<Invoice>): Invoice => ({
  id: 'i1', invoice_number: 'INV-0001', case_id: 'c1', case_number: 'DS-0001', lab_id: 'l1', lab_name: 'Cedar',
  case_type_name: 'Crown', doctor_name: 'Dr A', amount: 1000, discount: 0, final_amount: 1000, amount_paid: 600,
  payment_status: 'partial', due_date: '2026-10-20', created_at: '2026-10-05', payments: [pay({})],
  ...over,
} as Invoice);

describe('insightsDomain', () => {
  it('returns zeros for empty data', () => {
    const m = buildInsightsSnapshot({ cases: [], invoices: [], labs: [], caseTypes: [] }, { kind: 'thisMonth', now: new Date('2026-10-15') });
    expect(m.kpi.invoiced).toBe(0);
    expect(m.kpi.collected).toBe(0);
    expect(m.kpi.cases).toBe(0);
    expect(m.productMix.items).toEqual([]);
    expect(m.clinicStandings.rows).toEqual([]);
  });

  it('aggregates invoiced/collected/outstanding and case counts', () => {
    const m = buildInsightsSnapshot(
      { cases: [cas({})], invoices: [inv({})], labs: [lab('l1', 'Cedar')], caseTypes: [ct('ct1', 'Crown')] },
      { kind: 'thisMonth', now: new Date('2026-10-15') },
    );
    expect(m.kpi.invoiced).toBe(1000);
    expect(m.kpi.collected).toBe(600);
    expect(m.kpi.outstanding).toBe(400);
    expect(m.kpi.cases).toBe(1);
    expect(m.rings.collectionRate).toBe(60);
    expect(m.rings.deliveryRate).toBe(100);
    // Cases, not money: one Crown case is 1, never its PKR value.
    expect(m.productMix.items[0]).toMatchObject({ name: 'Crown', value: 1 });
    expect(m.clinicStandings.rows[0]).toMatchObject({ name: 'Cedar', revenue: 1000, balance: 400, cases: 1 });
    expect(m.dayHeat.total).toBe(1);
  });

  it('counts credit notes in outstanding and clamps each invoice, not the aggregate', () => {
    const m = buildInsightsSnapshot(
      {
        cases: [cas({ id: 'c1' }), cas({ id: 'c2' })],
        invoices: [
          // Fully credited: owes nothing even though amount_paid is 0.
          inv({ id: 'i1', case_id: 'c1', final_amount: 1000, amount_paid: 0, credit_notes_total: 1000 }),
          // Overpaid: its excess must not cancel the first invoice's real balance.
          inv({ id: 'i2', case_id: 'c2', final_amount: 1000, amount_paid: 2000 }),
        ],
        labs: [lab('l1', 'Cedar')],
        caseTypes: [ct('ct1', 'Crown')],
      },
      { kind: 'thisMonth', now: new Date('2026-10-15') },
    );
    expect(m.kpi.outstanding).toBe(0);
    expect(m.clinicStandings.rows[0].balance).toBe(0);
  });

  it('does not let one overpaid invoice cancel another invoice balance', () => {
    const m = buildInsightsSnapshot(
      {
        cases: [cas({ id: 'c1' }), cas({ id: 'c2' })],
        invoices: [
          inv({ id: 'i1', case_id: 'c1', final_amount: 1000, amount_paid: 0 }),
          inv({ id: 'i2', case_id: 'c2', final_amount: 1000, amount_paid: 2000 }),
        ],
        labs: [lab('l1', 'Cedar')],
        caseTypes: [ct('ct1', 'Crown')],
      },
      { kind: 'thisMonth', now: new Date('2026-10-15') },
    );
    expect(m.kpi.outstanding).toBe(1000);
  });

  it('attributes collected cash to the month the payment landed, not the invoice month', () => {
    const m = buildInsightsSnapshot(
      {
        cases: [cas({ id: 'c1' })],
        // Booked in September, paid in full on 2 October.
        invoices: [
          inv({ id: 'i1', case_id: 'c1', created_at: '2026-09-30', final_amount: 1000, amount_paid: 1000 }),
        ],
        payments: [pay({ id: 'p1', invoice_id: 'i1', amount: 1000, payment_date: '2026-10-02' })],
        labs: [lab('l1', 'Cedar')],
        caseTypes: [ct('ct1', 'Crown')],
      },
      { kind: 'thisMonth', now: new Date('2026-10-15') },
    );
    // Nothing was invoiced in October, but the cash did arrive in October.
    expect(m.kpi.invoiced).toBe(0);
    expect(m.kpi.collected).toBe(1000);
    // The flow point carrying that cash must sit inside October, not September.
    const point = m.flow.points.find((p) => p.collected > 0);
    expect(point).toBeDefined();
    expect(point!.ts).toBeGreaterThanOrEqual(m.period.start);
    expect(point!.ts).toBeLessThan(m.period.end);
  });

  it('does not count a payment received before the period on an invoice booked inside it', () => {
    const m = buildInsightsSnapshot(
      {
        cases: [cas({ id: 'c1' })],
        // Booked 5 October, but the money was received 29 September.
        invoices: [
          inv({ id: 'i1', case_id: 'c1', created_at: '2026-10-05', final_amount: 1000, amount_paid: 1000 }),
        ],
        payments: [pay({ id: 'p1', invoice_id: 'i1', amount: 1000, payment_date: '2026-09-29' })],
        labs: [lab('l1', 'Cedar')],
        caseTypes: [ct('ct1', 'Crown')],
      },
      { kind: 'thisMonth', now: new Date('2026-10-15') },
    );
    expect(m.kpi.invoiced).toBe(1000);
    expect(m.kpi.collected).toBe(0);
    expect(m.flow.points.every((p) => p.collected === 0)).toBe(true);
    // The same cash belongs to the previous (September) window.
    expect(m.kpi.collectedPrev).toBe(1000);
  });

  it('periodRange produces local-midnight boundaries', () => {
    const r = periodRange({ kind: 'thisMonth', now: new Date('2026-10-15T23:30:00+05:00') });
    // start should be Oct 1 local
    expect(new Date(r.start).getDate()).toBe(1);
    expect(new Date(r.start).getMonth()).toBe(9);
  });
});

/* ─────────────────────────────────────────────────────────────────────────
 * S2 batch: I-03 … I-08. Each test states the property the board depends on,
 * in a scenario where the old derivation gives the wrong answer.
 * ───────────────────────────────────────────────────────────────────────── */

const inOct = { kind: 'thisMonth' as const, now: new Date('2026-10-15') };

/** A history entry, in the shape the case records carry. */
const hist = (status: DentalCase['status'], timestamp: string) => ({
  id: `h-${status}-${timestamp}`,
  case_id: 'c1',
  status,
  notes: '',
  timestamp,
  updated_by: 'tester',
});

const emptyInput = { cases: [], invoices: [], labs: [], caseTypes: [] };

describe('I-03 · throughput buckets are chronological', () => {
  it('orders W10 after W9, not after W1', () => {
    // Winter window = weekly buckets; a case in week 1, 2 and 10.
    const m = buildInsightsSnapshot(
      {
        ...emptyInput,
        cases: [
          cas({ id: 'c1', created_at: '2026-01-01', status: 'in_progress' }),
          cas({ id: 'c2', created_at: '2026-01-08', status: 'in_progress' }),
          cas({ id: 'c3', created_at: '2026-03-10', status: 'in_progress' }),
        ],
      },
      { from: '2026-01-01', to: '2026-03-31' },
    );
    const labels = m.throughput.points.map((p) => p.label);
    // Every week between the first and the last activity, in order.
    expect(labels).toEqual(['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7', 'W8', 'W9', 'W10']);
    expect(labels.indexOf('W2')).toBeLessThan(labels.indexOf('W10'));
  });
});

describe('I-04 · delivered is a delivery event, not an edit timestamp', () => {
  it('counts a delivery in the week it happened, not the week the case was edited', () => {
    const m = buildInsightsSnapshot(
      {
        ...emptyInput,
        cases: [
          // Delivered 2 Oct, last edited 28 Oct.
          cas({
            id: 'c1',
            created_at: '2026-10-01',
            updated_at: '2026-10-28 12:00',
            status: 'delivered',
            history: [hist('received', '2026-10-01 09:00'), hist('delivered', '2026-10-02 10:00')],
          }),
          // Delivered 29 Sep, edited 5 Oct: not an October delivery.
          cas({
            id: 'c2',
            created_at: '2026-09-20',
            updated_at: '2026-10-05 12:00',
            status: 'delivered',
            history: [hist('delivered', '2026-09-29 10:00')],
          }),
        ],
      },
      inOct,
    );
    const deliveredLabels = m.throughput.points.filter((p) => p.delivered > 0).map((p) => p.label);
    expect(deliveredLabels).toEqual(['W1']);
  });
});

describe('I-05 · filters treat unattributed invoices consistently', () => {
  const invoiceNoCase = inv({
    id: 'i1',
    case_id: undefined,
    case_number: 'DS-9999',
    doctor_name: 'Dr B',
    final_amount: 500,
    payments: [],
  });

  it('keeps an unattributed invoice when no doctor/case-type filter is active', () => {
    const m = buildInsightsSnapshot(
      { ...emptyInput, invoices: [invoiceNoCase] },
      inOct,
    );
    expect(m.kpi.invoiced).toBe(500);
  });

  it('drops an unattributed invoice while a doctor filter is active', () => {
    // It cannot be shown to belong to Dr A, so it must not silently stay in
    // every card of a filtered board.
    const m = buildInsightsSnapshot(
      {
        ...emptyInput,
        cases: [cas({ id: 'c1', doctor_name: 'Dr A' })],
        invoices: [invoiceNoCase],
      },
      inOct,
      { clinicIds: [], doctorNames: ['Dr A'], caseTypeIds: [] },
    );
    expect(m.kpi.invoiced).toBe(0);
  });

  it('the emptiness probe applies the same unattributed-invoice rule', () => {
    // Otherwise the fallback period could be judged non-empty by an invoice
    // the board then filters out entirely.
    expect(
      isInsightsPeriodEmpty(
        { ...emptyInput, invoices: [invoiceNoCase] },
        inOct,
        { clinicIds: [], doctorNames: ['Dr A'], caseTypeIds: [] },
      ),
    ).toBe(true);
  });
});

describe('I-06 · joins use a map, not a scan per row', () => {
  it('resolves case types without scanning the type list once per case', () => {
    let reads = 0;
    const types = new Proxy(
      Array.from({ length: 200 }, (_, i) => ct(`t${i}`, `Type ${i}`)),
      {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1;
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const cases = Array.from({ length: 100 }, (_, i) =>
      cas({ id: `c${i}`, case_type_id: `t${i}`, created_at: '2026-10-05' }),
    );
    const m = buildInsightsSnapshot(
      { cases, invoices: [], labs: [lab('l1', 'Cedar')], caseTypes: types },
      inOct,
    );
    expect(m.productMix.items.length).toBeGreaterThan(0);
    // A map reads each type once (200). A per-case scan reads ~100 per case.
    expect(reads).toBeLessThan(400);
  });
});

describe('I-07 · empty buckets stay on the axis', () => {
  it('zero-fills the quiet week between two busy ones in the flow series', () => {
    const m = buildInsightsSnapshot(
      {
        ...emptyInput,
        cases: [cas({ id: 'c1' })],
        invoices: [inv({ id: 'i1', case_id: 'c1', created_at: '2026-10-01', final_amount: 1000, payments: [] })],
        payments: [pay({ id: 'p1', invoice_id: 'i1', amount: 1000, payment_date: '2026-10-20' })],
      },
      inOct,
    );
    const w2 = m.flow.points.find((p) => p.label === 'W2');
    expect(w2).toBeDefined();
    expect(w2).toMatchObject({ invoiced: 0, collected: 0 });
  });

  it('zero-fills the quiet week in the throughput series', () => {
    const m = buildInsightsSnapshot(
      {
        ...emptyInput,
        cases: [
          cas({ id: 'c1', created_at: '2026-10-01', status: 'in_progress' }),
          cas({ id: 'c2', created_at: '2026-10-20', status: 'in_progress' }),
        ],
      },
      inOct,
    );
    expect(m.throughput.points.map((p) => p.label)).toEqual(['W1', 'W2', 'W3']);
    expect(m.throughput.points[1]).toMatchObject({ received: 0, delivered: 0 });
  });
});

describe('I-08 · delivery and revision rings are outcomes, not current status', () => {
  it('counts a case that was delivered and later reopened, and a revision that was repaired', () => {
    const m = buildInsightsSnapshot(
      {
        ...emptyInput,
        cases: [
          // Received in October, delivered in November, reopened for revision.
          cas({
            id: 'c1',
            created_at: '2026-10-05',
            status: 'revision',
            history: [hist('received', '2026-10-05 09:00'), hist('delivered', '2026-11-02 10:00'), hist('revision', '2026-11-10 10:00')],
          }),
          // Received in October, revised then repaired: still counts as revised.
          cas({
            id: 'c2',
            created_at: '2026-10-06',
            status: 'in_progress',
            history: [hist('received', '2026-10-06 09:00'), hist('revision', '2026-10-20 10:00'), hist('in_progress', '2026-10-25 10:00')],
          }),
        ],
      },
      inOct,
    );
    // Only c1 was ever delivered; both were ever revised - and neither is in
    // that status now, so a current-status share would report 0% and 50%.
    expect(m.rings.deliveryRate).toBe(50);
    expect(m.rings.revisionRate).toBe(100);
    expect(m.rings.totalCases).toBe(2);
  });
});
