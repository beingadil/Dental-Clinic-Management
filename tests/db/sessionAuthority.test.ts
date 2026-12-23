import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { sessionsRepo, usersRepo } from '../../src/db/repos';

/**
 * AUTH-03 / AUTH-10: a session check must re-read the user row.
 *
 * `sessionsRepo.findValid` used to trust the token row alone (token + expiry).
 * A session restored from an older backup - or left behind by any path that
 * did not revoke it - kept working for an account that had since been
 * disabled, because the account row was never consulted. Every enforce path
 * (boot, focus, the five-minute timer) goes through this lookup, so the
 * authority check belongs here: an inactive user resolves no session.
 */

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
});

async function engine(): Promise<SqliteEngine> {
  const e = await SqliteEngine.create(SQL, null);
  e.migrate();
  setDatabase(e);
  return e;
}

const future = () => new Date(Date.now() + 60_000).toISOString();
const TOKEN = 'e'.repeat(64);

function insertUser(id: string, isActive: number): void {
  usersRepo.insert({
    id, username: id, email: `${id}@clinic.test`, name: id,
    role: 'Clinic Entry Manager', password_hash: 'h', password_salt: 's',
    is_active: isActive, created_at: '2026-01-01',
  });
}

describe('a session is only valid while its user row is active', () => {
  it('resolves a session for an active user', async () => {
    await engine();
    insertUser('usr-live', 1);
    sessionsRepo.create(TOKEN, 'usr-live', future());

    expect(sessionsRepo.findValid(TOKEN)?.user_id).toBe('usr-live');
  });

  it('does not resolve a restored session once the account is disabled', async () => {
    await engine();
    insertUser('usr-off', 1);
    sessionsRepo.create(TOKEN, 'usr-off', future());
    expect(sessionsRepo.findValid(TOKEN)).toBeDefined();

    // What restoring an older database (or a missed revocation) leaves behind:
    // the session row still exists, the account is now disabled.
    usersRepo.update('usr-off', { is_active: 0 });

    expect(sessionsRepo.findValid(TOKEN)).toBeUndefined();
  });
});
