// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useRef, useState } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { sessionsRepo, usersRepo } from '../../src/db/repos';
import { useAuthDomain } from '../../src/context/hooks/useAuthDomain';
import type { AuditEvent, UserProfile } from '../../src/types';

/**
 * AUTH-10: `is_active` was a dead control.
 *
 * Login refuses an inactive row, but nothing in the app could ever set one:
 * `updateUser` persisted every profile field except `is_active`, and no
 * action revoked the account's sessions. An administrator who "disabled"
 * a departed employee would leave them signed in until the token expired.
 *
 * atRestSession is stubbed: these cases are about account lifecycle, not the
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

describe('AUTH-10: a disabled account is a real control', () => {
  let SQL: any;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function setup(targetActive = true) {
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);

    const admin = {
      id: 'admin-1', name: 'Admin', username: 'admin', role: 'Super Admin',
      isSuperAdmin: true, permissions: [],
    } as unknown as UserProfile;
    const target = {
      id: 'usr-2', name: 'Departed', username: 'departed', role: 'Clinic Entry Manager',
      isSuperAdmin: false, permissions: [],
    } as unknown as UserProfile;

    usersRepo.insert({
      id: admin.id, username: 'admin', email: 'admin@localhost', name: 'Admin',
      role: 'Super Admin', password_hash: HASH, password_salt: 'x', is_super_admin: 1,
      created_at: '2026-01-01',
    });
    usersRepo.insert({
      id: target.id, username: 'departed', email: 'departed@localhost', name: 'Departed',
      role: 'Clinic Entry Manager', password_hash: HASH, password_salt: 'x',
      is_active: targetActive ? 1 : 0, created_at: '2026-01-02',
    });
    sessionsRepo.create('a'.repeat(64), target.id, new Date(Date.now() + 60_000).toISOString());

    const { result } = renderHook(() => {
      const [user, setUser] = useState<UserProfile | null>(admin);
      const [users, setUsers] = useState<UserProfile[]>([admin, target]);
      const [, setAuditEvents] = useState<AuditEvent[]>([]);
      const loginBackoffState = useRef(new Map());

      const api = useAuthDomain({
        user,
        setUser,
        users,
        setUsers,
        setCurrentView: () => {},
        loginBackoffState,
        showToast: () => {},
        genId: (prefix: string) => `${prefix}-1`,
        onAtRestMigration: () => {},
        snapshot: {} as never,
        setAuditEvents,
        refreshIntegrityReport: () => {},
      } as never);

      return { api, user };
    });

    return { result, target };
  }

  it('persists is_active=false and revokes the account sessions when disabled', async () => {
    const { result, target } = await setup();

    await act(async () => {
      await result.current.api.updateUser(target.id, { is_active: false });
    });

    // Persisted: the row the login check actually reads.
    expect(usersRepo.byId(target.id)?.is_active).toBe(0);
    // Every token minted under the old authority is gone.
    expect(sessionsRepo.forUser(target.id)).toHaveLength(0);
  });

  it('refuses sign-in for a disabled account', async () => {
    const { result } = await setup(false);

    const ok = await result.current.api.login('departed', 'any-password');

    expect(ok).toBe(false);
  });
});
