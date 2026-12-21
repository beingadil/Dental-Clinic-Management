import { describe, it, expect } from 'vitest';
import {
  CASE_STATUSES,
  PRIORITY_LEVELS,
  isCaseStatus,
  isPriorityLevel,
  sanitizeCaseUpdates,
} from '../../src/services/caseValidation';

/**
 * The case status/priority values are written to SQLite columns with CHECK
 * constraints. One invalid value aborts the whole sync transaction and loses
 * every unsaved change, so the domain must reject them before they reach state.
 */

describe('isCaseStatus', () => {
  it('accepts every value the CaseStatus type defines', () => {
    expect(CASE_STATUSES.length).toBeGreaterThan(0);
    for (const status of CASE_STATUSES) expect(isCaseStatus(status)).toBe(true);
  });

  it('rejects unknown statuses, wrong casing and non-strings', () => {
    for (const value of ['complete', 'READY', 'in-progress', '', 42, null, undefined, {}, ['ready']]) {
      expect(isCaseStatus(value), `expected ${String(value)} to be rejected`).toBe(false);
    }
  });
});

describe('isPriorityLevel', () => {
  it('accepts every value the PriorityLevel type defines', () => {
    expect(PRIORITY_LEVELS.length).toBeGreaterThan(0);
    for (const priority of PRIORITY_LEVELS) expect(isPriorityLevel(priority)).toBe(true);
  });

  it('rejects unknown priorities, wrong casing and non-strings', () => {
    for (const value of ['medium', 'URGENT', 'critical', '', 1, null, undefined, []]) {
      expect(isPriorityLevel(value), `expected ${String(value)} to be rejected`).toBe(false);
    }
  });
});

describe('sanitizeCaseUpdates', () => {
  it('drops an invalid status and priority but keeps every valid field', () => {
    const result = sanitizeCaseUpdates({
      status: 'complete' as never,
      priority: 'medium' as never,
      shade: 'A2',
      instructions: 'polish',
    });

    expect(result.updates).toEqual({ shade: 'A2', instructions: 'polish' });
    expect(result.rejected.map((r) => r.field).sort()).toEqual(['priority', 'status']);
  });

  it('keeps valid status and priority untouched', () => {
    const result = sanitizeCaseUpdates({ status: 'ready', priority: 'urgent', shade: 'B1' });
    expect(result.updates).toEqual({ status: 'ready', priority: 'urgent', shade: 'B1' });
    expect(result.rejected).toEqual([]);
  });

  it('does not invent fields that were not supplied', () => {
    const result = sanitizeCaseUpdates({ shade: 'A1' });
    expect(result.updates).toEqual({ shade: 'A1' });
    expect('status' in result.updates).toBe(false);
    expect('priority' in result.updates).toBe(false);
  });
});
