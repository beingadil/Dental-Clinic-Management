// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useRef, useState } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { getDatabase, setDatabase } from '../../src/db/core';
import { labsRepo, monthCloseRepo } from '../../src/db/repos';
import { useAuthDomain } from '../../src/context/hooks/useAuthDomain';
import { clearSafetySnapshot } from '../../src/services/safetySnapshotStore';
import type { AuditEvent, UserProfile } from '../../src/types';

/**
 * DATA-16: a factory reset left the previous clinic recoverable.
 *
 * The reset empties the React collections and the tables the sync does not
 * own, but money-adjacent rows with no collection owner (partner commission
 * payouts, the person directory, month closes), every authority table
 * (sessions, roles, per-user permissions, clinic scope), the numbering
 * counters, print templates and per-user preferences survived in the same
 * file. The pre-restore safety copy and the desktop `.bak` rotation are full
 * copies of the erased database too.
 *
 * This drives the real `wipeAllData()` and asserts the file is a blank slate
 * afterwards - not just the React state.
 */

vi.mock('../../src/services/safetySnapshotStore', () => ({
  clearSafetySnapshot: vi.fn(async () => {}),
}));

vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => null,
  ensureUserKey: async () => true,
  lockAtRest: () => {},
  rewrapAtRest: async () => true,
  unlockAtRest: async () => 'ok',
}));

const HASH = 'pbkdf2$600000$c2FsdA==$aGFzaA==';

/** Tables a factory reset must leave empty (users are kept on purpose). */
const MUST_BE_EMPTY = [
  'persons',
  'commission_payouts',
  'sessions',
  'roles',
  'user_permissions',
  'user_clinics',
  'doc_sequences',
  'user_preferences',
  'print_templates',
  'month_closes',
] as const;

let engine: SqliteEngine;
let SQL: any;

function count(table: string): number {
  return Number(engine.scalar(`SELECT COUNT(*) FROM ${table}`) ?? 0);
}

/** Every row a reset must not leave behind, in one populated database. */
function seedResiduals(): void {
  const db = getDatabase();
  labsRepo.insert({ id: 'lab-1', name: 'Old Clinic', created_at: '2026-01-01' });
  db.run(`INSERT INTO persons (id, name, commission_rate, created_at) VALUES ('per-1', 'Partner', 10, '2026-01-01')`);
  db.run(
    `INSERT INTO commission_payouts (id, person_id, period_key, period_start, period_end, billed, collected, rate, amount, paid_on, created_at)
     VALUES ('cp-1', 'per-1', '2026-10', '2026-10-01', '2026-10-31', 1000, 800, 10, 80, '2026-11-01', '2026-11-01')`,
  );
  db.run(`INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, 'admin-1', '2026-01-01', '2099-01-01')`, ['c'.repeat(64)]);
  db.run(`INSERT INTO roles (id, name, permissions, is_system, created_at) VALUES ('role-x', 'Custom Role', '[]', 0, '2026-01-01')`);
  db.run(`INSERT INTO user_permissions (user_id, action) VALUES ('admin-1', 'cases:view')`);
  db.run(`INSERT INTO user_clinics (user_id, lab_id, created_at) VALUES ('admin-1', 'lab-1', '2026-01-01')`);
  db.run(`INSERT INTO doc_sequences (seq_key, next_value) VALUES ('invoice', 42)`);
  db.run(`INSERT INTO user_preferences (user_id, value, updated_at) VALUES ('admin-1', '{"ui_zoom":1.5}', '2026-01-01')`);
  db.run(`INSERT INTO print_templates (id, kind, name, sections, created_at) VALUES ('pt-1', 'invoice', 'Old letterhead', '[]', '2026-01-01')`);
  monthCloseRepo.upsert({
    month: '2026-10', lab_id: 'lab-1', cases_billed: 1, billed: 1000, collected: 500,
    advance_received: 0, advance_applied: 0, credit_notes: 0, debit_adjustments: 0,
    opening_balance: 0, closing_balance: 500, advance_credit: 0,
    closed_by: 'Admin', closed_at: '2026-10-31 23:59',
  });
}

function mountReset() {
  const admin = {
    id: 'admin-1', name: 'Admin', username: 'admin', role: 'Super Admin',
    isSuperAdmin: true, permissions: [],
  } as unknown as UserProfile;

  const noop = vi.fn();
  const { result } = renderHook(() => {
    const [user, setUser] = useState<UserProfile | null>(admin);
    const [users, setUsers] = useState<UserProfile[]>([admin]);
    const [, setAuditEvents] = useState<AuditEvent[]>([]);
    const loginBackoffState = useRef(new Map());

    const api = useAuthDomain({
      user, setUser, users, setUsers,
      setCurrentView: noop,
      loginBackoffState,
      showToast: noop,
      genId: (prefix: string) => `${prefix}-1`,
      onAtRestMigration: noop,
      snapshot: {} as never,
      setCases: noop, setLabs: noop, setCaseTypes: noop, setInvoices: noop,
      setAdvancePayments: noop, setAccountAdjustments: noop, setJournalEntries: noop,
      setAuditEvents, setReconciliationItems: noop, setNotifications: noop,
      setTemplates: noop, setLabContacts: noop, setLabAddresses: noop,
      setPricingOverrides: noop, setLabReviews: noop, setDoctorPreferences: noop,
      setUserPreferences: noop, setBrandingSettings: noop, setSavedVouchers: noop,
      setCaseAttachments: noop, setCaseNotes: noop, setQcInspections: noop,
      refreshIntegrityReport: noop,
    } as never);

    return { api };
  });
  return result;
}

beforeAll(async () => {
  SQL = await initSqlJs();
});

beforeEach(async () => {
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  engine.run(
    `INSERT INTO users (id, username, email, name, role, password_hash, password_salt, is_super_admin, created_at)
     VALUES ('admin-1', 'admin', 'admin@localhost', 'Admin', 'Super Admin', ?, 'x', 1, '2026-01-01')`,
    [HASH],
  );
  seedResiduals();
  vi.mocked(clearSafetySnapshot).mockClear();
  (window as any).__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(0) };
});

afterEach(() => {
  cleanup();
  delete (window as any).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe('DATA-16: a factory reset leaves no recoverable copy behind', () => {
  it('purges every residual table the sync does not own', () => {
    const result = mountReset();
    // Baseline: the fixture really populated the tables, or the assertion
    // below would pass vacuously.
    for (const table of MUST_BE_EMPTY) expect(count(table), `seeded ${table}`).toBeGreaterThan(0);

    act(() => result.current.api.wipeAllData());

    for (const table of MUST_BE_EMPTY) {
      expect(count(table), `${table} survived the reset`).toBe(0);
    }
    // The accounts are kept on purpose so staff can sign back in.
    expect(count('users')).toBe(1);
  });

  it('clears the pre-restore safety snapshot', () => {
    const result = mountReset();

    act(() => result.current.api.wipeAllData());

    expect(clearSafetySnapshot).toHaveBeenCalled();
  });

  it('asks the desktop shell to purge the .bak copies of the database', () => {
    const result = mountReset();

    act(() => result.current.api.wipeAllData());

    const invoke = (window as any).__TAURI_INTERNALS__.invoke as ReturnType<typeof vi.fn>;
    expect(invoke).toHaveBeenCalledWith('backup_purge_all');
  });
});
