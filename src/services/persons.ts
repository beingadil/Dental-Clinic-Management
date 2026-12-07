import { personsRepo, labsRepo, auditRepo, clinicOwnershipHistoryRepo } from '../db/repos';
import { getTodayStr } from '../utils/dateUtils';

// Person (partner/referrer) groupings for clinics. Persisted in the local
// SQLite/IndexedDB database (migration 032) so they survive DB export/restore
// and stay consistent across sessions. localStorage is kept as a cache so a
// read before the engine is ready (or on a build without the new table) never
// crashes.
export type PersonRateScope = 'person' | 'clinic';

export interface Person {
  id: string;
  name: string;
  contact?: string;
  /** Default commission rate (0–100) applied to the billed value. */
  commissionRate: number;
  /** Whether the rate is taken from the person or overridden per clinic. */
  rateScope: PersonRateScope;
  createdAt: string;
  updatedAt: string;
}

export interface ClinicAssignment {
  /** Person id, or null when unassigned. */
  personId: string | null;
  /** Optional per-clinic override rate (0–100). Used when rateScope === 'clinic'. */
  rateOverride?: number | null;
}

const PERSONS_CACHE_KEY = 'ds.persons.v1';
const ASSIGNMENTS_CACHE_KEY = 'ds.clinicPersonMap.v1';

const safeParse = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const safeWrite = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore (private mode / quota)
  }
};

const fromDbPerson = (row: any): Person => ({
  id: row.id,
  name: row.name,
  contact: row.contact ?? undefined,
  commissionRate: row.commissionRate ?? row.commission_rate ?? 0,
  rateScope: (row.rateScope ?? row.rate_scope ?? 'person') as PersonRateScope,
  createdAt: row.createdAt ?? row.created_at ?? new Date().toISOString(),
  updatedAt: row.updatedAt ?? row.updated_at ?? new Date().toISOString(),
});

/** One audit entry per ownership change. Best-effort: a partner edit must not
 *  fail because the audit table did. */
const auditOwnership = (
  actor: string,
  action: string,
  entityId: string,
  entityRef: string,
  oldState?: unknown,
  newState?: unknown,
): void => {
  try {
    auditRepo.log({
      actor,
      action,
      entity_type: 'partner',
      entity_id: entityId,
      entity_ref: entityRef,
      old_state: oldState,
      new_state: newState,
    });
  } catch {
    /* the edit already happened; the audit is not allowed to undo it */
  }
};

const personSnapshot = (p: Person) => ({
  name: p.name,
  contact: p.contact ?? null,
  commission_rate: p.commissionRate,
  rate_scope: p.rateScope,
});

export const loadPersons = (): Person[] => {
  try {
    const rows = personsRepo.all();
    const persons = rows.map(fromDbPerson);
    safeWrite(PERSONS_CACHE_KEY, persons);
    return persons;
  } catch {
    return safeParse<Person[]>(PERSONS_CACHE_KEY, []);
  }
};

/**
 * Persist the partner list, recording each ownership change in the audit trail.
 * Returns false when the database rejected the write (the UI says so instead
 * of showing a saved state that never reached SQLite).
 */
export const savePersons = (persons: Person[], actor = 'System'): boolean => {
  // Backstop for the editor's own check: two partners with one name make every
  // statement ambiguous.
  const seenNames = new Set<string>();
  for (const p of persons) {
    const key = (p.name || '').trim().toLowerCase();
    if (!key) continue;
    if (seenNames.has(key)) return false;
    seenNames.add(key);
  }
  let ok = true;
  try {
    const existingRows = personsRepo.all().map(fromDbPerson);
    const existing = new Map(existingRows.map((p) => [p.id, p]));
    const nextIds = new Set(persons.map((p) => p.id));
    // Remove persons no longer present.
    for (const p of existingRows) {
      if (!nextIds.has(p.id)) personsRepo.delete(p.id);
    }
    // Upsert the rest.
    for (const p of persons) {
      const row = personsRepo.byId(p.id);
      if (row) {
        personsRepo.update(p.id, {
          name: p.name,
          contact: p.contact ?? null,
          commission_rate: p.commissionRate,
          rate_scope: p.rateScope,
        });
      } else {
        personsRepo.insert({
          id: p.id,
          name: p.name,
          contact: p.contact ?? null,
          commissionRate: p.commissionRate,
          rateScope: p.rateScope,
          createdAt: p.createdAt,
        });
      }
    }
    // The writes succeeded: record what changed.
    for (const p of persons) {
      const before = existing.get(p.id);
      if (!before) {
        auditOwnership(actor, 'partner.created', p.id, p.name, undefined, personSnapshot(p));
      } else if (JSON.stringify(personSnapshot(before)) !== JSON.stringify(personSnapshot(p))) {
        auditOwnership(actor, 'partner.updated', p.id, p.name, personSnapshot(before), personSnapshot(p));
        /* A rate change moves every assigned clinic's entitlement: record the
           new resolved rate against each of them, effective today, so past
           months keep the rate they were paid at. */
        if (before.commissionRate !== p.commissionRate || before.rateScope !== p.rateScope) {
          for (const lab of labsRepo.all()) {
            if ((lab.person_id ?? null) !== p.id) continue;
            const rate =
              p.rateScope === 'clinic' && lab.commission_rate != null
                ? lab.commission_rate
                : p.commissionRate;
            clinicOwnershipHistoryRepo.record({
              labId: lab.id,
              personId: p.id,
              rate,
              effectiveFrom: getTodayStr(),
              actor,
            });
          }
        }
      }
    }
    for (const p of existingRows) {
      if (!nextIds.has(p.id)) {
        auditOwnership(actor, 'partner.deleted', p.id, p.name, personSnapshot(p), undefined);
      }
    }
  } catch {
    ok = false;
  }
  if (ok) safeWrite(PERSONS_CACHE_KEY, persons);
  return ok;
};

export const loadAssignments = (): Record<string, ClinicAssignment> => {
  try {
    const labs = labsRepo.all();
    const map: Record<string, ClinicAssignment> = {};
    for (const lab of labs) {
      if (lab.person_id) {
        map[lab.id] = {
          personId: lab.person_id,
          rateOverride: lab.commission_rate ?? null,
        };
      }
    }
    safeWrite(ASSIGNMENTS_CACHE_KEY, map);
    return map;
  } catch {
    return safeParse<Record<string, ClinicAssignment>>(ASSIGNMENTS_CACHE_KEY, {});
  }
};

/**
 * Persist clinic ownership/rates, recording each move in the audit trail.
 * Returns false when the database rejected the write.
 */
export const saveAssignments = (
  assignments: Record<string, ClinicAssignment>,
  actor = 'System',
): boolean => {
  let ok = true;
  try {
    const labs = labsRepo.all();
    for (const lab of labs) {
      const a = assignments[lab.id];
      const personId = a?.personId ?? null;
      const rateOverride = (a?.rateOverride ?? null) as number | null;
      // Only write when something changed to avoid needless updates.
      if (lab.person_id !== personId || lab.commission_rate !== rateOverride) {
        labsRepo.update(lab.id, { person_id: personId, commission_rate: rateOverride });
        /* Ownership changes are dated: a later month must not rewrite what an
           earlier one earned. The resolved rate is stored with the owner so a
           partner's later rate change does not repaint this period either. */
        const owner = personId ? personsRepo.byId(personId) : undefined;
        const resolvedRate = personId
          ? owner && owner.rateScope === 'clinic' && rateOverride != null
            ? rateOverride
            : owner?.commissionRate ?? 0
          : 0;
        try {
          clinicOwnershipHistoryRepo.record({
            labId: lab.id,
            personId,
            rate: resolvedRate,
            effectiveFrom: getTodayStr(),
            actor,
          });
        } catch {
          /* history is a record, not a gate: the assignment already happened */
        }
        if ((lab.person_id ?? null) !== personId) {
          auditOwnership(actor, 'partner.clinic_owner_changed', lab.id, lab.name,
            { person_id: lab.person_id ?? null, rate: lab.commission_rate ?? null },
            { person_id: personId, rate: rateOverride });
        } else {
          auditOwnership(actor, 'partner.clinic_rate_changed', lab.id, lab.name,
            { rate: lab.commission_rate ?? null },
            { rate: rateOverride });
        }
      }
    }
  } catch {
    ok = false;
  }
  if (ok) safeWrite(ASSIGNMENTS_CACHE_KEY, assignments);
  return ok;
};

export const newPersonId = (): string =>
  `per_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

export const effectiveRate = (
  labId: string,
  persons: Person[],
  assignments: Record<string, ClinicAssignment>
): number => {
  const a = assignments[labId];
  if (!a || !a.personId) return 0;
  const person = persons.find((p) => p.id === a.personId);
  if (!person) return 0;
  const rate = person.rateScope === 'clinic' && a.rateOverride != null ? a.rateOverride : person.commissionRate;
  // The database has no CHECK on the rate; an imported row must not pay >100%.
  return Math.max(0, Math.min(100, Number.isFinite(rate) ? rate : 0));
};

/** Commission = rate% of the billed value. */
export const commissionFor = (billed: number, rate: number): number =>
  Math.round((billed * rate) / 100);