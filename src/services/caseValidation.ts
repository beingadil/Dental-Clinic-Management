import type { CaseStatus, DentalCase, PriorityLevel } from '../types';

/**
 * Runtime guards for the case fields that land in CHECK-constrained columns.
 *
 * The TypeScript unions are erased at runtime, and several callers build
 * updates from LLM output (`as never`), so a bad value can reach SQLite and
 * abort the whole sync transaction. These guards are the domain boundary; the
 * database CHECK stays as the last line of defence.
 *
 * The maps are `Record<CaseStatus, true>` on purpose: adding a status to the
 * type without adding it here is a compile error, so the runtime list cannot
 * silently drift from the type.
 */
const CASE_STATUS_MAP: Record<CaseStatus, true> = {
  draft: true,
  received: true,
  in_progress: true,
  qc: true,
  ready: true,
  delivered: true,
  revision: true,
  cancelled: true,
};

const PRIORITY_MAP: Record<PriorityLevel, true> = {
  low: true,
  normal: true,
  high: true,
  urgent: true,
};

export const CASE_STATUSES = Object.keys(CASE_STATUS_MAP) as CaseStatus[];
export const PRIORITY_LEVELS = Object.keys(PRIORITY_MAP) as PriorityLevel[];

export const isCaseStatus = (value: unknown): value is CaseStatus =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(CASE_STATUS_MAP, value);

export const isPriorityLevel = (value: unknown): value is PriorityLevel =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(PRIORITY_MAP, value);

export interface RejectedCaseField {
  field: 'status' | 'priority';
  value: unknown;
}

/**
 * Strips values the case domain cannot store, so one bad LLM argument can
 * never roll back an unrelated sync. Returns the rejected fields so the caller
 * can tell the operator (and audit it) instead of failing silently.
 */
export const sanitizeCaseUpdates = (
  updates: Partial<DentalCase>,
): { updates: Partial<DentalCase>; rejected: RejectedCaseField[] } => {
  const next: Partial<DentalCase> = { ...updates };
  const rejected: RejectedCaseField[] = [];

  if (next.status !== undefined && !isCaseStatus(next.status)) {
    rejected.push({ field: 'status', value: next.status });
    delete next.status;
  }
  if (next.priority !== undefined && !isPriorityLevel(next.priority)) {
    rejected.push({ field: 'priority', value: next.priority });
    delete next.priority;
  }

  return { updates: next, rejected };
};
