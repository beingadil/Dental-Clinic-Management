import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import {
  syncCollectionsToDb,
  getLastSyncError,
  hasPendingSync,
  type SyncCollections,
} from '../../src/db/syncCore';
import { casesRepo, labsRepo, userClinicsRepo } from '../../src/db/repos';

/**
 * Persistence-durability regressions from the 2026-12-07 audit.
 *
 * DATA-01  a failed collection sync was never retried, and the next autosave
 *          cleared the dirty flag over the rolled-back engine.
 * DATA-06  three unguarded insert sites (dangling doctor preference, tooth 99,
 *          raw QC enum/counter) aborted the one sync transaction, so a single
 *          stale row stopped ALL persistence.
 * SCH-01   the labs rebuild cascade-deleted every user_clinics scope, silently
 *          widening a restricted user to every clinic.
 * SCH-04   casesRepo never read cases.department, so the next sync wrote NULL
 *          over the bench department after every restart.
 */

let engine: SqliteEngine;

beforeEach(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setDatabase(null);
});

function collections(overrides: Partial<Record<keyof SyncCollections, any>> = {}): SyncCollections {
  return {
    labs: [],
    caseTypes: [],
    cases: [],
    invoices: [],
    advancePayments: [],
    accountAdjustments: [],
    journalEntries: [],
    reconciliationItems: [],
    notifications: [],
    savedVouchers: [],
    auditEvents: [],
    templates: [],
    labContacts: [],
    labAddresses: [],
    pricingOverrides: [],
    labReviews: [],
    doctorPreferences: [],
    caseNotes: {},
    caseAttachments: {},
    qcInspections: [],
    ...overrides,
  } as SyncCollections;
}

/** Run the 150 ms debounce synchronously. */
function flush(data: SyncCollections): void {
  vi.useFakeTimers();
  try {
    syncCollectionsToDb(data);
    vi.advanceTimersByTime(150);
  } finally {
    vi.useRealTimers();
  }
}

const lab = (id = 'lab-1', name = 'Test Clinic') => ({ id, name, created_at: '2026-10-01T09:00' });

const kase = (overrides: Record<string, any> = {}) => ({
  id: 'case-1',
  case_number: 'DS-0001',
  lab_id: 'lab-1',
  lab_name: 'Test Clinic',
  doctor_name: 'Dr. Test',
  patient_name: 'Patient',
  selected_teeth: [16],
  status: 'received',
  priority: 'normal',
  price: 1000,
  discount: 0,
  final_price: 1000,
  delivery_date: '2026-10-05',
  created_at: '2026-10-01T09:00',
  updated_at: '2026-10-01T09:00',
  history: [],
  ...overrides,
});

describe('DATA-01 failed sync stays pending and retries', () => {
  it('retries a failed sync on its own and clears the pending state on success', () => {
    // Force exactly one failed attempt; the retry then runs against the real engine.
    vi.spyOn(engine, 'withTransaction').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    const data = collections({ labs: [lab()] });

    vi.useFakeTimers();
    syncCollectionsToDb(data);
    vi.advanceTimersByTime(150); // first attempt fails
    expect(getLastSyncError()).toContain('disk I/O error');
    // The dirty state must survive the failure: nothing was written.
    expect(hasPendingSync()).toBe(true);
    expect(engine.all('SELECT * FROM labs')).toHaveLength(0);

    vi.advanceTimersByTime(1_000); // automatic retry after the 1 s backoff
    expect(getLastSyncError()).toBeNull();
    expect(hasPendingSync()).toBe(false);
    expect(engine.all('SELECT * FROM labs')).toHaveLength(1);
  });

  it('backs off exponentially (1 s -> 30 s cap) while the failure repeats', () => {
    const spy = vi.spyOn(engine, 'withTransaction');
    const fail = () => {
      throw new Error('still failing');
    };
    // Six failed attempts: delays 1 s, 2 s, 4 s, 8 s, 16 s, then the 30 s cap.
    for (let i = 0; i < 6; i++) spy.mockImplementationOnce(fail);
    const data = collections({ labs: [lab()] });

    vi.useFakeTimers();
    syncCollectionsToDb(data);
    vi.advanceTimersByTime(150); // attempt 1 fails -> retry in 1 s
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000); // attempt 2 fails -> retry in 2 s
    expect(spy).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_999);
    expect(spy).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1); // attempt 3 fails -> retry in 4 s
    expect(spy).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(4_000); // attempt 4 fails -> retry in 8 s
    expect(spy).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(8_000); // attempt 5 fails -> retry in 16 s
    expect(spy).toHaveBeenCalledTimes(5);
    vi.advanceTimersByTime(16_000); // attempt 6 fails -> retry is capped at 30 s
    expect(spy).toHaveBeenCalledTimes(6);
    vi.advanceTimersByTime(29_999);
    expect(spy).toHaveBeenCalledTimes(6);
    vi.advanceTimersByTime(1); // attempt 7 succeeds against the real engine
    expect(spy).toHaveBeenCalledTimes(7);
    expect(hasPendingSync()).toBe(false);
  });
});

describe('DATA-06 one bad row cannot stop all persistence', () => {
  it('skips a doctor preference whose lab is not in state', () => {
    flush(collections({
      labs: [lab()],
      doctorPreferences: [
        { id: 'dp-bad', doctor_name: 'Dr. X', lab_id: 'lab-missing', lab_name: 'Gone', created_at: '2026-10-01' },
        { id: 'dp-ok', doctor_name: 'Dr. X', lab_id: 'lab-1', lab_name: 'Test Clinic', created_at: '2026-10-01' },
      ],
    }));
    expect(getLastSyncError()).toBeNull();
    const rows = engine.all<{ id: string }>('SELECT id FROM doctor_preferred_labs ORDER BY id');
    expect(rows.map((r) => r.id)).toEqual(['dp-ok']);
  });

  it('skips out-of-range tooth numbers instead of aborting the sync', () => {
    flush(collections({
      labs: [lab()],
      cases: [kase({ selected_teeth: [16, 99, '18'] })],
    }));
    expect(getLastSyncError()).toBeNull();
    const teeth = engine.all<{ tooth_number: number }>(
      'SELECT tooth_number FROM case_teeth WHERE case_id = ? ORDER BY tooth_number',
      ['case-1'],
    );
    expect(teeth.map((t) => t.tooth_number)).toEqual([16, 18]);
    // The case itself still persists, and so does the clinic.
    expect(engine.all('SELECT * FROM cases')).toHaveLength(1);
    expect(engine.all('SELECT * FROM labs')).toHaveLength(1);
  });

  it('skips an invalid QC result and coerces the counter and kind', () => {
    flush(collections({
      labs: [lab()],
      cases: [kase()],
      qcInspections: [
        { id: 'qc-ok', case_id: 'case-1', inspection_no: 3, kind: 'inspection', result: 'fail', dedupe_key: 'k1', created_at: '2026-10-02' },
        { id: 'qc-bad-result', case_id: 'case-1', inspection_no: 2, kind: 'inspection', result: 'maybe', dedupe_key: 'k2', created_at: '2026-10-02' },
        { id: 'qc-bad-no', case_id: 'case-1', inspection_no: 0, kind: 'inspection', result: 'pass', dedupe_key: 'k3', created_at: '2026-10-02' },
        { id: 'qc-bad-kind', case_id: 'case-1', inspection_no: 1, kind: 'visual', result: 'pass', dedupe_key: 'k4', created_at: '2026-10-02' },
      ],
    }));
    expect(getLastSyncError()).toBeNull();
    expect(engine.get('SELECT * FROM qc_inspections WHERE id = ?', ['qc-bad-result'])).toBeUndefined();
    const zero = engine.get<{ inspection_no: number }>(
      'SELECT inspection_no FROM qc_inspections WHERE id = ?', ['qc-bad-no'],
    );
    expect(zero?.inspection_no).toBe(1);
    const kind = engine.get<{ kind: string }>(
      'SELECT kind FROM qc_inspections WHERE id = ?', ['qc-bad-kind'],
    );
    expect(kind?.kind).toBe('inspection');
    const ok = engine.get<{ inspection_no: number; result: string }>(
      'SELECT inspection_no, result FROM qc_inspections WHERE id = ?', ['qc-ok'],
    );
    expect(ok).toEqual({ inspection_no: 3, result: 'fail' });
  });
});

describe('SCH-01 clinic scopes survive the labs rebuild', () => {
  function seedScopedUser(): void {
    engine.run(
      `INSERT INTO users (id, username, email, name, role, password_hash, password_salt, created_at)
       VALUES ('u-scope', 'scoped', 'scoped@localhost', 'Scoped', 'Clinic Entry Manager', 'h', 's', '2026-10-01')`,
    );
    labsRepo.insert({ id: 'lab-1', name: 'Clinic One', created_at: '2026-10-01' });
    userClinicsRepo.setForUser('u-scope', ['lab-1']);
  }

  it('keeps the assignment across repeated syncs', () => {
    seedScopedUser();
    flush(collections({ labs: [lab('lab-1', 'Clinic One')] }));
    flush(collections({ labs: [lab('lab-1', 'Clinic One Renamed')] }));
    expect(labsRepo.byId('lab-1').name).toBe('Clinic One Renamed'); // both syncs really ran
    expect(userClinicsRepo.idsForUser('u-scope')).toEqual(['lab-1']);
  });

  it('still drops the assignment when the clinic is genuinely gone', () => {
    seedScopedUser();
    flush(collections({ labs: [] }));
    expect(userClinicsRepo.idsForUser('u-scope')).toEqual([]);
  });
});

describe('SCH-04 cases.department survives a repo round-trip', () => {
  it('reads the department back from insert, update, all() and the sync', () => {
    labsRepo.insert({ id: 'lab-1', name: 'Test Clinic', created_at: '2026-10-01' });
    const created = casesRepo.insert(kase({ department: 'Ceramics' }));
    expect(created.department).toBe('Ceramics');

    casesRepo.update('case-1', { department: 'Orthodontics' });
    expect(casesRepo.byId('case-1').department).toBe('Orthodontics');
    expect(casesRepo.all()[0].department).toBe('Orthodontics');

    // The mount sync writes hydrated state back: an omitted field is erased.
    flush(collections({ labs: [lab()], cases: [casesRepo.all()[0]] }));
    expect(getLastSyncError()).toBeNull();
    expect(
      engine.get<{ department: string | null }>('SELECT department FROM cases WHERE id = ?', ['case-1'])?.department,
    ).toBe('Orthodontics');
    expect(casesRepo.byId('case-1').department).toBe('Orthodontics');
  });
});
