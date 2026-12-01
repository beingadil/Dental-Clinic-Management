import { describe, it, expect, beforeEach } from 'vitest';
import {
  addWatchRule, detectAnomalies, evaluateWatchRules, findWatchRule, loadWatchRules,
  measureWatch, removeWatchRule, __resetWatchForTests,
} from '../../src/services/jarvisWatch';
import { VOICE_TOOLS } from '../../src/services/voiceRegistry';

const TODAY = '2026-12-01';
const lab = { id: 'lab-1', name: 'Mir Dental' };
const otherLab = { id: 'lab-2', name: 'Iqbal Dental' };

const invoice = (id: string, labId: string, final: number, paid: number, month: string) => ({
  id,
  invoice_number: id,
  case_id: `case-${id}`,
  case_number: 'DS-0001',
  lab_id: labId,
  lab_name: labId === lab.id ? lab.name : otherLab.name,
  case_type_name: 'Crown',
  doctor_name: 'Dr Ahmed',
  amount: final,
  discount: 0,
  final_amount: final,
  amount_paid: paid,
  payment_status: paid >= final ? 'paid' : 'unpaid',
  due_date: `${month}-28`,
  issue_date: `${month}-05`,
  created_at: `${month}-05T09:00:00.000Z`,
  payments: [],
}) as never;

const dentalCase = (number: string, labId: string, delivery: string, status: string) => ({
  id: `id-${number}`,
  case_number: number,
  lab_id: labId,
  lab_name: labId === lab.id ? lab.name : otherLab.name,
  status,
  delivery_date: delivery,
  archived_at: null,
}) as never;

const inspection = (id: string, caseId: string, result: 'pass' | 'fail', createdAt: string) => ({
  id,
  case_id: caseId,
  inspection_no: 1,
  kind: 'inspection',
  result,
  inspector: 'Mateen',
  dedupe_key: `k-${id}`,
  created_at: createdAt,
}) as never;

const run = async (id: string, ctx: unknown, args: Record<string, unknown>) => {
  const tool = VOICE_TOOLS.find((t) => t.id === id);
  expect(tool, `tool ${id} is registered`).toBeTruthy();
  return tool!.run(ctx as never, args);
};

beforeEach(() => {
  __resetWatchForTests();
});

describe('watch rules — the numbers they measure', () => {
  const facts = {
    labs: [lab, otherLab],
    invoices: [
      invoice('INV-1', lab.id, 90000, 20000, '2026-11'),
      invoice('INV-2', otherLab.id, 500000, 0, '2026-11'),
    ],
    cases: [
      dentalCase('DS-0001', lab.id, '2026-11-20', 'ready'),
      dentalCase('DS-0002', lab.id, '2026-11-25', 'delivered'),
      dentalCase('DS-0003', otherLab.id, '2026-11-01', 'ready'),
    ],
  };

  it('reads a clinic balance and ignores other clinics', () => {
    expect(measureWatch({ clinic: 'Mir Dental', metric: 'balance' }, facts, TODAY)).toBe(70000);
  });

  it('counts only that clinic’s overdue, undelivered cases', () => {
    expect(measureWatch({ clinic: 'Mir Dental', metric: 'overdue_cases' }, facts, TODAY)).toBe(1);
  });

  it('computes a QC pass rate, and stays silent with no inspections', () => {
    const withQc = {
      ...facts,
      qcInspections: [
        inspection('q1', 'id-DS-0001', 'pass', '2026-11-10T09:00:00.000Z'),
        inspection('q2', 'id-DS-0001', 'pass', '2026-11-11T09:00:00.000Z'),
        inspection('q3', 'id-DS-0001', 'fail', '2026-11-12T09:00:00.000Z'),
        inspection('q4', 'id-DS-0001', 'pass', '2026-11-13T09:00:00.000Z'),
      ],
    };
    expect(measureWatch({ clinic: 'Mir Dental', metric: 'qc_pass_rate' }, withQc, TODAY)).toBe(75);
    expect(measureWatch({ clinic: 'Mir Dental', metric: 'qc_pass_rate' }, facts, TODAY)).toBeNull();
  });

  it('trips only in the direction the rule asks for', () => {
    const above = addWatchRule({ clinic: 'Mir Dental', metric: 'balance', direction: 'above', threshold: 50000 });
    const below = addWatchRule({ clinic: 'Mir Dental', metric: 'balance', direction: 'below', threshold: 50000 });
    const hits = evaluateWatchRules(loadWatchRules(), facts, TODAY);
    expect(hits.map((h) => h.rule.id)).toEqual([above.id]);
    expect(hits[0].text).toContain('now PKR 70,000');
    expect(below.id).not.toBe(above.id);
  });

  it('keeps one rule per condition, and removes it by its words', () => {
    addWatchRule({ clinic: 'Mir Dental', metric: 'balance', direction: 'above', threshold: 100000 });
    addWatchRule({ clinic: 'Mir Dental', metric: 'balance', direction: 'above', threshold: 100000 });
    expect(loadWatchRules()).toHaveLength(1);
    const found = findWatchRule('100,000');
    expect(found).toBeTruthy();
    expect(removeWatchRule('100,000')?.id).toBe(found!.id);
    expect(loadWatchRules()).toHaveLength(0);
  });
});

describe('anomaly notes', () => {
  it('flags a clinic whose billing jumped against last month', () => {
    const facts = {
      labs: [lab],
      invoices: [
        invoice('INV-A', lab.id, 100000, 100000, '2026-11'),
        invoice('INV-B', lab.id, 220000, 0, '2026-12'),
      ],
    };
    const found = detectAnomalies(facts, TODAY);
    expect(found).toHaveLength(1);
    expect(found[0].text).toContain('jumped 120%');
  });

  it('flags a QC pass rate that fell, and ignores a small sample', () => {
    const cases = [dentalCase('DS-0001', lab.id, '2026-12-20', 'ready')];
    const lastMonth = [1, 2, 3, 4].map((n) => inspection(`p${n}`, 'id-DS-0001', 'pass', `2026-11-0${n}T09:00:00.000Z`));
    const thisMonth = [
      inspection('n1', 'id-DS-0001', 'pass', '2026-12-01T09:00:00.000Z'),
      inspection('n2', 'id-DS-0001', 'fail', '2026-12-02T09:00:00.000Z'),
      inspection('n3', 'id-DS-0001', 'fail', '2026-12-03T09:00:00.000Z'),
      inspection('n4', 'id-DS-0001', 'fail', '2026-12-04T09:00:00.000Z'),
    ];
    const found = detectAnomalies({ labs: [lab], invoices: [], cases, qcInspections: [...lastMonth, ...thisMonth] }, TODAY);
    expect(found.some((a) => a.text.includes('QC pass rate fell 75 points'))).toBe(true);

    const thin = [lastMonth[0], thisMonth[0]];
    expect(detectAnomalies({ labs: [lab], invoices: [], cases, qcInspections: thin }, TODAY)).toHaveLength(0);
  });

  it('says nothing when the month looks ordinary', () => {
    const facts = {
      labs: [lab],
      invoices: [
        invoice('INV-A', lab.id, 100000, 100000, '2026-11'),
        invoice('INV-B', lab.id, 110000, 0, '2026-12'),
      ],
    };
    expect(detectAnomalies(facts, TODAY)).toHaveLength(0);
  });

  it('flags a clinic that stopped billing altogether', () => {
    const facts = { labs: [lab], invoices: [invoice('INV-A', lab.id, 100000, 100000, '2026-11')] };
    const found = detectAnomalies(facts, TODAY);
    expect(found).toHaveLength(1);
    expect(found[0].text).toContain('fell 100%');
  });
});

describe('the tools behind it', () => {
  it('proposes a watch rule through the amber gate', async () => {
    const ctx = { labs: [lab], invoices: [], cases: [] };
    const res = await run('watch_add', ctx, { metric: 'balance', direction: 'above', threshold: 100000, clinic: 'Mir Dental' });
    expect(res).toMatchObject({ kind: 'action', risk: 'write' });
    expect((res as { pending: { kind: string } }).pending.kind).toBe('watchAdd');
    expect((res as { summary: string }).summary).toContain('PKR 100,000');
  });

  it('asks which number to watch instead of guessing', async () => {
    const res = await run('watch_add', { labs: [lab] }, { metric: 'vibes', direction: 'above', threshold: 1 });
    expect(res).toMatchObject({ kind: 'read' });
    expect((res as { text: string }).text).toMatch(/Which number/);
  });

  it('lists stored rules and offers to remove one', async () => {
    addWatchRule({ clinic: 'Mir Dental', metric: 'overdue_cases', direction: 'above', threshold: 5 });
    const listed = await run('watch_list', {}, {});
    expect((listed as { text: string }).text).toContain('overdue cases above 5');
    const remove = await run('watch_remove', {}, { id: 'Mir Dental' });
    expect((remove as { pending: { kind: string } }).pending.kind).toBe('watchRemove');
  });

  it('reports the month’s anomalies through one tool', async () => {
    const ctx = {
      labs: [lab],
      invoices: [invoice('INV-A', lab.id, 100000, 100000, '2026-11'), invoice('INV-B', lab.id, 220000, 0, '2026-12')],
      cases: [],
    };
    const res = await run('anomalies', ctx, {});
    expect((res as { text: string }).text).toMatch(/jumped 120%|Nothing unusual/);
  });
});
