// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useRef, useState } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { auditRepo, sessionsRepo, usersRepo } from '../../src/db/repos';
import { useAuthDomain } from '../../src/context/hooks/useAuthDomain';
import type { AuditEvent, UserProfile } from '../../src/types';

/**
 * AUTH-13: security events must reach the durable audit trail.
 *
 * Login already records success and failure. These are the events that were
 * still missing: first-run administrator creation, sign-out, and session
 * revocation. After a restart the audit table is the only record left, so
 * each of them must be a row - not a toast, not an in-memory line.
 *
 * crypto/atRest are stubbed: the cases are about the audit contract, not the
 * password or envelope implementations (which have their own suites).
 */
vi.mock('../../src/db/crypto', () => ({
  hashPassword: async () => 'pbkdf2$600000$c2FsdA==$aGFzaA==',
  needsRehash: () => false,
  verifyPassword: async () => true,
}));

vi.mock('../../src/db/atRestSession', () => ({
  currentDek: () => null,
  ensureUserKey: async () => true,
  lockAtRest: () => {},
  rewrapAtRest: async () => true,
  unlockAtRest: async () => 'ok',
}));

vi.mock('../../src/db/atRestMigration', () => ({
  migrateToEncryptedAtRest: async () => 'noop',
}));

const HASH = 'pbkdf2$600000$c2FsdA==$aGFzaA==';

describe('AUTH-13: security events are durably audited', () => {
  let SQL: any;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function engine() {
    const e = await SqliteEngine.create(SQL, null);
    e.migrate();
    setDatabase(e);
    return e;
  }

  function mountAdmin(options: { users?: UserProfile[] } = {}) {
    const admin = {
      id: 'admin-1', name: 'Admin', username: 'admin', role: 'Super Admin',
      isSuperAdmin: true, permissions: [],
    } as unknown as UserProfile;
    const initial = options.users ?? [admin];

    const { result } = renderHook(() => {
      const [user, setUser] = useState<UserProfile | null>(admin);
      const [users, setUsers] = useState<UserProfile[]>(initial);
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

    return result;
  }

  const actions = () => auditRepo.all().map((row) => row.action);

  it('records first-run administrator creation', async () => {
    await engine();
    const result = renderHook(() => {
      const [user, setUser] = useState<UserProfile | null>(null);
      const [users, setUsers] = useState<UserProfile[]>([]);
      const [, setAuditEvents] = useState<AuditEvent[]>([]);
      const loginBackoffState = useRef(new Map());
      const api = useAuthDomain({
        user, setUser, users, setUsers, setCurrentView: () => {},
        loginBackoffState, showToast: () => {}, genId: (p: string) => `${p}-1`,
        onAtRestMigration: () => {}, snapshot: {} as never, setAuditEvents,
        refreshIntegrityReport: () => {},
      } as never);
      return { api };
    }).result;

    await act(async () => {
      await result.current.api.createInitialAdmin('Ada', 'ada', 'longenough1');
    });

    expect(usersRepo.byUsername('ada')).toBeTruthy();
    expect(actions()).toContain('user.created');
  });

  it('records sign-out with the actor who signed out', async () => {
    await engine();
    const result = mountAdmin();

    act(() => {
      result.current.api.logout();
    });

    const row = auditRepo.all().find((r) => r.action === 'auth.logout');
    expect(row).toBeTruthy();
    expect(row?.actor).toBe('admin');
    expect(row?.entity_id).toBe('admin-1');
  });

  it('records session revocation when a privilege change invalidates tokens', async () => {
    await engine();
    usersRepo.insert({
      id: 'usr-2', username: 'clerk', email: 'clerk@localhost', name: 'Clerk',
      role: 'Audit Checker', password_hash: HASH, password_salt: 'x', created_at: '2026-01-02',
    });
    sessionsRepo.create('b'.repeat(64), 'usr-2', new Date(Date.now() + 60_000).toISOString());
    const clerk = {
      id: 'usr-2', name: 'Clerk', username: 'clerk', role: 'Audit Checker',
      isSuperAdmin: false, permissions: [],
    } as unknown as UserProfile;
    const result = mountAdmin({ users: [
      { id: 'admin-1', name: 'Admin', username: 'admin', role: 'Super Admin', isSuperAdmin: true, permissions: [] } as unknown as UserProfile,
      clerk,
    ] });

    await act(async () => {
      await result.current.api.updateUser('usr-2', { role: 'Clinic Entry Manager' });
    });

    expect(sessionsRepo.forUser('usr-2')).toHaveLength(0);
    expect(actions()).toContain('auth.sessions_revoked');
  });
});
