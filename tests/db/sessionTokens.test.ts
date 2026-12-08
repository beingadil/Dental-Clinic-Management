import { describe, it, expect, beforeAll } from 'vitest';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { sessionsRepo, usersRepo } from '../../src/db/repos';
import { sha256Hex } from '../../src/db/crypto';

/**
 * A session token is a 30-day bearer credential: whoever reads the database
 * could otherwise sign in as its owner. The table stores only its SHA-256;
 * the raw value lives in the browser's storage.
 */

let SQL: any;

beforeAll(async () => {
  SQL = await initSqlJs();
  const engine = await SqliteEngine.create(SQL, null);
  engine.migrate();
  setDatabase(engine);
  usersRepo.insert({
    id: 'user-1',
    username: 'admin',
    email: 'admin@localhost',
    name: 'Admin',
    role: 'Super Admin',
    password_hash: 'pbkdf2$1$x$y',
    password_salt: 'x',
    is_super_admin: 1,
    created_at: '2026-01-01',
  });
});

describe('session tokens are stored hashed', () => {
  it('never stores the raw bearer token, and only the hash finds the row', async () => {
    const raw = `raw-token-${Math.random()}`;
    const hash = await sha256Hex(raw);
    sessionsRepo.create(hash, 'user-1', new Date(Date.now() + 60_000).toISOString());

    const row = sessionsRepo.findValid(hash);
    expect(row?.user_id).toBe('user-1');
    expect(row?.token).toBe(hash);
    // The raw value is not a key: replaying it from a stolen file finds nothing.
    expect(sessionsRepo.findValid(raw)).toBeUndefined();
  });

  it('drops legacy raw-token rows on boot', () => {
    sessionsRepo.create('legacy-raw-token', 'user-1', new Date(Date.now() + 60_000).toISOString());

    sessionsRepo.deleteLegacy();

    expect(sessionsRepo.findValid('legacy-raw-token')).toBeUndefined();
  });
});
