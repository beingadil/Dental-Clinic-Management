// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useRef, useState } from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase, getDatabase } from '../../src/db/core';
import { useAuthDomain } from '../../src/context/hooks/useAuthDomain';
import type { AuditEvent, UserProfile } from '../../src/types';

/**
 * AUTH-12: plaintext legacy passwords quarantined in `legacy_backup`.
 *
 * The legacy importer preserves the raw record of anything it could not
 * import - and a user record is preserved with its plaintext password. The
 * table is part of the database and of every restored copy, so the secret
 * would outlive the migration forever. Sign-in is the one moment the database
 * is unlocked and the migration has already run at boot: the quarantine is
 * scrubbed there, keeping the record itself (the report still points at it).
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

describe('AUTH-12: legacy plaintext credentials are scrubbed', () => {
  let SQL: any;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('removes password fields from quarantined legacy records at sign-in', async () => {
    const engine = await SqliteEngine.create(SQL, null);
    engine.migrate();
    setDatabase(engine);

    engine.run(
      `INSERT INTO users (id, username, email, name, role, password_hash, password_salt, is_super_admin, created_at)
       VALUES ('admin-1', 'admin', 'admin@localhost', 'Admin', 'Super Admin',
               'pbkdf2$600000$c2FsdA==$aGFzaA==', 'x', 1, '2026-01-01')`,
    );
    const legacyRecord = JSON.stringify({
      id: 'legacy-9', username: 'old-user', name: '', password: 'hunter2',
      password_hash: 'plain-hash', role: 'Technician',
    });
    engine.run(
      `INSERT INTO legacy_backup (table_name, record_id, record_json, imported_at)
       VALUES ('users', 'legacy-9', ?, '2026-01-01T00:00:00.000Z')`,
      [legacyRecord],
    );

    const admin = {
      id: 'admin-1', name: 'Admin', username: 'admin', role: 'Super Admin',
      isSuperAdmin: true, permissions: [],
    } as unknown as UserProfile;

    const { result } = renderHook(() => {
      const [user, setUser] = useState<UserProfile | null>(null);
      const [users, setUsers] = useState<UserProfile[]>([admin]);
      const [, setAuditEvents] = useState<AuditEvent[]>([]);
      const loginBackoffState = useRef(new Map());
      const api = useAuthDomain({
        user, setUser, users, setUsers, setCurrentView: () => {},
        loginBackoffState, showToast: () => {}, genId: (p: string) => `${p}-1`,
        onAtRestMigration: () => {}, snapshot: {} as never, setAuditEvents,
        refreshIntegrityReport: () => {},
      } as never);
      return { api };
    });

    let signedIn = false;
    await act(async () => {
      signedIn = await result.current.api.login('admin', 'correct-password');
    });
    expect(signedIn).toBe(true);

    const row = getDatabase().get<{ record_json: string }>(
      `SELECT record_json FROM legacy_backup WHERE table_name = 'users' AND record_id = 'legacy-9'`,
    )!;
    const record = JSON.parse(row.record_json);
    // The secret is gone...
    expect(row.record_json).not.toContain('hunter2');
    expect(row.record_json).not.toContain('plain-hash');
    expect(record.password).toBeUndefined();
    expect(record.password_hash).toBeUndefined();
    // ...the record itself is kept: the migration report still points at it.
    expect(record.username).toBe('old-user');
    expect(record.role).toBe('Technician');
  });
});
