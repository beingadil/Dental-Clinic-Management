// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Ownership changes are money changes: who owns a clinic decides which partner
 * is paid its commission. The register must leave an audit trail for every
 * partner edit and clinic move, and a rejected database write must be reported
 * rather than shown as saved.
 */
const store = vi.hoisted(() => ({
  persons: [] as any[],
  labs: [] as any[],
  logs: [] as any[],
  history: [] as any[],
  fail: false,
}));

vi.mock('../../src/db/repos', () => {
  const guard = () => {
    if (store.fail) throw new Error('disk full');
  };
  return {
    personsRepo: {
      all: () => store.persons,
      byId: (id: string) => store.persons.find((p) => p.id === id),
      insert: (p: any) => { guard(); store.persons.push({ ...p }); },
      update: (id: string, patch: any) => {
        guard();
        const i = store.persons.findIndex((p) => p.id === id);
        if (i >= 0) store.persons[i] = { ...store.persons[i], ...patch };
      },
      delete: (id: string) => { guard(); store.persons = store.persons.filter((p) => p.id !== id); },
    },
    labsRepo: {
      all: () => store.labs,
      update: (id: string, patch: any) => {
        guard();
        const i = store.labs.findIndex((l) => l.id === id);
        if (i >= 0) store.labs[i] = { ...store.labs[i], ...patch };
      },
    },
    auditRepo: {
      log: (event: any) => { store.logs.push(event); return event; },
    },
    clinicOwnershipHistoryRepo: {
      record: (row: any) => { store.history.push(row); },
    },
  };
});

import { savePersons, saveAssignments } from '../../src/services/persons';

const person = (over: Record<string, unknown> = {}) => ({
  id: 'per-1',
  name: 'Imran',
  contact: '0300',
  commissionRate: 5,
  rateScope: 'person' as const,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  ...over,
});

beforeEach(() => {
  localStorage.clear();
  store.persons = [];
  store.labs = [
    { id: 'lab-1', name: 'Alpha Clinic', person_id: null, commission_rate: null },
  ];
  store.logs = [];
  store.history = [];
  store.fail = false;
});

describe('partner ownership audit trail', () => {
  it('records creation, a rate change and deletion with before/after', () => {
    expect(savePersons([person()], 'Mateen')).toBe(true);
    expect(store.logs.at(-1)).toMatchObject({
      actor: 'Mateen',
      action: 'partner.created',
      entity_type: 'partner',
      entity_id: 'per-1',
      new_state: { commission_rate: 5 },
    });

    expect(savePersons([person({ commissionRate: 7 })], 'Mateen')).toBe(true);
    expect(store.logs.at(-1)).toMatchObject({
      action: 'partner.updated',
      old_state: { commission_rate: 5 },
      new_state: { commission_rate: 7 },
    });

    expect(savePersons([], 'Mateen')).toBe(true);
    expect(store.logs.at(-1)).toMatchObject({ action: 'partner.deleted', entity_id: 'per-1' });
  });

  it('records a clinic moving to a partner and back to the owner', () => {
    store.persons = [person()];
    expect(saveAssignments({ 'lab-1': { personId: 'per-1' } }, 'Mateen')).toBe(true);
    expect(store.logs.at(-1)).toMatchObject({
      action: 'partner.clinic_owner_changed',
      entity_id: 'lab-1',
      old_state: { person_id: null },
      new_state: { person_id: 'per-1' },
    });
    // The labs table really moved.
    expect(store.labs[0].person_id).toBe('per-1');

    expect(saveAssignments({ 'lab-1': { personId: null } }, 'Mateen')).toBe(true);
    expect(store.logs.at(-1)).toMatchObject({
      action: 'partner.clinic_owner_changed',
      old_state: { person_id: 'per-1' },
      new_state: { person_id: null },
    });
  });

  it('records a per-clinic rate change without calling it a move', () => {
    store.persons = [person({ rateScope: 'clinic' })];
    store.labs[0].person_id = 'per-1';
    expect(saveAssignments({ 'lab-1': { personId: 'per-1', rateOverride: 3 } }, 'Mateen')).toBe(true);
    expect(store.logs.at(-1)).toMatchObject({
      action: 'partner.clinic_rate_changed',
      old_state: { rate: null },
      new_state: { rate: 3 },
    });
  });

  it('reports a rejected write instead of pretending it saved', () => {
    store.fail = true;
    expect(savePersons([person()], 'Mateen')).toBe(false);
    expect(saveAssignments({ 'lab-1': { personId: 'per-1' } }, 'Mateen')).toBe(false);
    // No audit entry for a change that did not happen.
    expect(store.logs).toHaveLength(0);
  });
});
