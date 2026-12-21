// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useRef, useState } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { sessionsRepo, userClinicsRepo, usersRepo } from '../../src/db/repos';
import { useAuthDomain } from '../../src/context/hooks/useAuthDomain';
import type { AuditEvent, UserProfile } from '../../src/types';

/**
 * AUTH-03: a permission or clinic-scope edit did not revoke tokens.
 *
 * `updateUser` already deletes every session when a role, super-admin flag,
 * password or `is_active` changes, but the two finer-grained authority edits
 * (`setUserPermissions`, `setUserClinicScope`) kept the old tokens alive: the
 * revoked authority kept working in any other live window until expiry, and
 * activity renewed it indefinitely. `setUserClinicScope` additionally had no
 * `users:manage` guard at all.
 *
 * atRestSession is stubbed: these cases are about authority, not the
 * encryption envelope (which has its own suites).
 */
vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => null,
  ensureUserKey: async () => true,
  lockAtRest: () => {},
  rewrapAtRest: async () => true,
  unlockAtRest: async () => 'ok',
}));

const HASH = 'pbkdf2$600000$c2FsdA==$aGFzaA==';

describe('AUTH-03: authority edits revoke the sessions minted under the old authority', () => {
  let SQL: any;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function setup(callerIsAdmin = true) {
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);

    const caller = {
      id: 'admin-1', name: 'Admin', username: 'admin',
      role: callerIsAdmin ? 'Super Admin' : 'Audit Checker',
      isSuperAdmin: callerIsAdmin, permissions: callerIsAdmin ? [] : ['audit:view'],
    } as unknown as UserProfile;
    const target = {
      id: 'usr-2', name: 'Clerk', username: 'clerk', role: 'Clinic Entry Manager',
      isSuperAdmin: false, permissions: [],
    } as unknown as UserProfile;

    usersRepo.insert({
      id: caller.id, username: 'admin', email: 'admin@localhost', name: 'Admin',
      role: caller.role, password_hash: HASH, password_salt: 'x',
      is_super_admin: callerIsAdmin ? 1 : 0, created_at: '2026-01-01',
    });
    usersRepo.insert({
      id: target.id, username: 'clerk', email: 'clerk@localhost', name: 'Clerk',
      role: 'Clinic Entry Manager', password_hash: HASH, password_salt: 'x',
      created_at: '2026-01-02',
    });
    sessionsRepo.create('d'.repeat(64), target.id, new Date(Date.now() + 60_000).toISOString());

    const showToast = vi.fn();
    const { result } = renderHook(() => {
      const [user, setUser] = useState<UserProfile | null>(caller);
      const [users, setUsers] = useState<UserProfile[]>([caller, target]);
      const [, setAuditEvents] = useState<AuditEvent[]>([]);
      const loginBackoffState = useRef(new Map());

      const api = useAuthDomain({
        user, setUser, users, setUsers,
        setCurrentView: () => {},
        loginBackoffState,
        showToast,
        genId: (prefix: string) => `${prefix}-1`,
        onAtRestMigration: () => {},
        snapshot: {} as never,
        setAuditEvents,
        refreshIntegrityReport: () => {},
      } as never);

      return { api };
    });

    return { result, target, showToast };
  }

  it('a permission edit deletes that user\'s sessions', async () => {
    const { result, target } = await setup();
    expect(sessionsRepo.forUser(target.id)).toHaveLength(1);

    await act(async () => {
      result.current.api.setUserPermissions(target.id, ['cases:view']);
    });

    expect(sessionsRepo.forUser(target.id)).toHaveLength(0);
  });

  it('a clinic-scope edit deletes that user\'s sessions', async () => {
    const { result, target } = await setup();

    await act(async () => {
      result.current.api.setUserClinicScope(target.id, ['lab-1']);
    });

    expect(sessionsRepo.forUser(target.id)).toHaveLength(0);
  });

  it('refuses a clinic-scope edit from a caller without users:manage', async () => {
    const { result, target, showToast } = await setup(false);

    await act(async () => {
      result.current.api.setUserClinicScope(target.id, ['lab-1']);
    });

    expect(userClinicsRepo.idsForUser(target.id)).toEqual([]);
    expect(sessionsRepo.forUser(target.id)).toHaveLength(1); // no edit, no revoke
    expect(showToast).toHaveBeenCalled();
  });
});
