import { describe, it, expect } from 'vitest';
import { compareCases } from '../../src/components/cases/CaseListView';
import type { DentalCase } from '../../src/types';

const makeCase = (created_at: string, extra: Partial<DentalCase> = {}): DentalCase => ({
  id: `c-${Math.random()}`,
  case_number: 'DS-0001',
  case_type_id: '',
  case_type_name: '',
  lab_id: 'lab-1',
  lab_name: 'Lab',
  doctor_name: 'Dr',
  delivery_date: '2026-12-25',
  priority: 'normal',
  price: 0,
  discount: 0,
  final_price: 0,
  status: 'received',
  created_at,
  updated_at: created_at,
  history: [],
  ...extra,
} as DentalCase);

const newestFirst = (cases: DentalCase[]): DentalCase[] =>
  cases.slice().sort((a, b) => compareCases(a, b, 'created_at', -1));

describe('Dental Cases Workstation: Newest first with mixed stored timestamps', () => {
  it('orders timed legacy rows and date-only rows by real instant, not raw string', () => {
    // addCase stores date-only created_at; the initial history row keeps the
    // local registration time. All three cases are from the same calendar day.
    const morning = makeCase('2026-12-21 09:00', { case_number: 'DS-0001' });
    const afternoon = makeCase('2026-12-21 14:30', { case_number: 'DS-0002' });
    const latest = makeCase('2026-12-21', {
      case_number: 'DS-4794',
      history: [{ id: 'h1', case_id: 'c', status: 'received', timestamp: '2026-12-21 16:00', updated_by: 'Op' }],
    });

    expect(newestFirst([afternoon, morning, latest]).map((c) => c.case_number)).toEqual([
      'DS-4794', 'DS-0002', 'DS-0001',
    ]);
  });

  it('normalises ISO and slash legacy formats against local stamps', () => {
    const local = makeCase('2026-12-21 14:30', { case_number: 'LOCAL' });
    const iso = makeCase('2026-12-21T15:00', { case_number: 'ISO' });
    const slash = makeCase('2026/12/21 10:00', { case_number: 'SLASH' });

    expect(newestFirst([slash, local, iso]).map((c) => c.case_number)).toEqual([
      'ISO', 'LOCAL', 'SLASH',
    ]);
  });

  it('puts blank and unreadable created_at last in BOTH directions', () => {
    const dated = makeCase('2026-12-01');
    const blank = makeCase('');
    const junk = makeCase('21/12/2026 10:00'); // ambiguous day-first legacy text

    expect(newestFirst([blank, dated, junk]).map((c) => c.created_at)).toEqual([
      '2026-12-01', '', '21/12/2026 10:00',
    ]);
    expect(
      [blank, dated, junk].sort((a, b) => compareCases(a, b, 'created_at', 1)).map((c) => c.created_at),
    ).toEqual(['2026-12-01', '', '21/12/2026 10:00']);
  });

  it('leaves date-only ties stable when no same-day history exists (no case-number tie-break)', () => {
    const older = makeCase('2026-12-21', { case_number: 'DS-0001' });
    const newer = makeCase('2026-12-21', { case_number: 'DS-9999' });
    expect(compareCases(older, newer, 'created_at', -1)).toBe(0);
    expect(newestFirst([older, newer]).map((c) => c.case_number)).toEqual(['DS-0001', 'DS-9999']);
  });

  it('ignores backdated history from another day when recovering a date-only time', () => {
    const backdated = makeCase('2026-12-21', {
      case_number: 'BACKDATED',
      history: [{ id: 'h1', case_id: 'c', status: 'received', timestamp: '2026-12-01 09:00', updated_by: 'Op' }],
    });
    const afternoon = makeCase('2026-12-21 14:30', { case_number: 'TIMED' });
    const yesterday = makeCase('2026-12-20 23:00', { case_number: 'YESTERDAY' });
    // No same-day timestamp to recover: date-only day = start of day (00:00).
    expect(compareCases(backdated, afternoon, 'created_at', -1)).toBeGreaterThan(0);
    // The Dec 1 backdated history must NOT pull it below yesterday's case.
    expect(compareCases(backdated, yesterday, 'created_at', -1)).toBeLessThan(0);
  });

  it('rejects impossible calendar dates instead of rolling them over', () => {
    const good = makeCase('2026-12-01');
    const impossible = makeCase('2026-02-31');
    expect(newestFirst([impossible, good]).map((c) => c.created_at)).toEqual(['2026-12-01', '2026-02-31']);
  });
});
