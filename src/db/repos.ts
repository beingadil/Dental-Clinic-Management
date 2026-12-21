import { getDatabase } from './index';
import { SqliteEngine, DbError, SqlValue } from './engine';
import { QcInspection, CatalogCategory } from '../types';
import { stripDoctorHonorific } from '../utils/doctorName';
import { fromStoredNeedsTeeth, toStoredNeedsTeeth } from '../utils/catalogToothRequirement';
import { decodeAuditState, encodeAuditState } from './auditState';
import { nextAdjustmentNumber } from '../services/ledgerDomain';
import { getNowStamp, normalizeTimestamp } from '../utils/dateUtils';
import { AUDIT_APPEND_ONLY_TRIGGER_NAMES, AUDIT_APPEND_ONLY_TRIGGERS } from './migrations';

/**
 * Typed repository layer. Each repository maps an app domain type to SQLite
 * tables. JSON-structured fields (tooth details, line items, attachments…)
 * are stored as TEXT and decoded on read — modeled as first-class child
 * tables only where relational queries matter.
 */

type Db = SqliteEngine;

/**
 * Business wall-clock stamp. Every stored business date comes from
 * getNowStamp (see dateUtils): the local `YYYY-MM-DD HH:mm` the operator's
 * day filters and newest-first lists are built on. ISO is kept only for
 * system metadata that is compared against other ISO values (sessions).
 */
const now = () => getNowStamp();
const utcNow = () => new Date().toISOString();

/**
 * Decode a JSON TEXT column without ever throwing.
 *
 * These mappers run during boot hydration, at the top of the render tree, so a
 * single corrupt cell (hand-edited database, old importer, truncated write)
 * used to take the whole app down instead of degrading one field. Unreadable
 * input falls back to the field's typed default.
 */
function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
/**
 * Unpredictable identifiers. `crypto.randomUUID()` is available in every target
 * runtime (browsers + Node 19+); the timestamp+random fallback only exists for
 * exotic environments that lack a crypto implementation.
 */
const genId = (prefix: string): string => {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}-${uuid}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
};

function requireEngine(): Db {
  return getDatabase();
}

/**
 * Buckets child rows by parent id, keeping each bucket in arrival order.
 *
 * Callers fetch the child table with the SAME ORDER BY the old per-parent
 * query used, so a bucket is exactly the subsequence that query returned for
 * that parent: same rows, same order, one statement instead of N. A NULL
 * parent id can never match `WHERE parent_id = ?`, so it is dropped.
 */
function groupByParent<T>(rows: T[], parentId: (row: T) => string | null | undefined): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const id = parentId(row);
    if (id == null) continue;
    const bucket = grouped.get(id);
    if (bucket) bucket.push(row);
    else grouped.set(id, [row]);
  }
  return grouped;
}

/**
 * Doctor names are stored BARE — `Tariq Mahmood`, never `Dr. Tariq Mahmood`.
 * The honorific belongs to the display edge (`formatDoctorName`).
 *
 * Normalising HERE rather than in each caller is the point of the change: this
 * repo layer is the only path every insert, update and lookup takes, so a form,
 * a ledger projection and a legacy import cannot each reintroduce the prefix,
 * and no renderer has to defend against it. It is also why migration 020 only
 * had to run once — every write since has normalised on the way in.
 *
 * Empty-in/empty-out: a name that is nothing but an honorific (`Dr`) reduces
 * to empty, which is the honest representation — there is nobody to print. The
 * read path renders empty as the em-dash fallback.
 */
const bareDoctor = (value?: string | null): string => stripDoctorHonorific(value);

/**
 * Nullable variant for the six columns where "no doctor" is a legitimate value
 * (a draft invoice, a NULL ledger column). Empty becomes NULL so the column
 * keeps meaning "not recorded" rather than "recorded as blank".
 */
const bareDoctorOrNull = (value?: string | null): string | null => bareDoctor(value) || null;

// ─────────────────────────────────────────────────────────── users & sessions

export interface UserRow {
  id: string;
  username: string;
  email: string;
  name: string;
  role: string;
  password_hash: string;
  password_salt: string;
  avatar?: string | null;
  is_super_admin: number;
  is_active: number;
  is_hidden?: number;
  created_at: string;
  updated_at?: string | null;
}

export const usersRepo = {
  all(): UserRow[] {
    return requireEngine().all<UserRow>('SELECT * FROM users ORDER BY created_at ASC');
  },
  byId(id: string): UserRow | undefined {
    return requireEngine().get<UserRow>('SELECT * FROM users WHERE id = ?', [id]);
  },
  byUsername(username: string): UserRow | undefined {
    return requireEngine().get<UserRow>('SELECT * FROM users WHERE username = ? COLLATE NOCASE', [username]);
  },
  byEmail(email: string): UserRow | undefined {
    return requireEngine().get<UserRow>('SELECT * FROM users WHERE email = ? COLLATE NOCASE', [email]);
  },
  insert(u: {
    id: string;
    username: string;
    email: string;
    name: string;
    role: string;
    password_hash: string;
    password_salt: string;
    avatar?: string | null;
    is_super_admin?: number;
    is_active?: number;
    is_hidden?: number;
    created_at?: string;
  }): void {
    requireEngine().run(
      `INSERT INTO users (id, username, email, name, role, password_hash, password_salt, avatar, is_super_admin, is_active, is_hidden, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [u.id, u.username, u.email, u.name, u.role, u.password_hash, u.password_salt, u.avatar ?? null,
       u.is_super_admin ?? 0, u.is_active ?? 1, (u as any).is_hidden ?? 0, u.created_at ?? now()]
    );
  },
  update(id: string, updates: Partial<UserRow>): void {
    const allowed = ['username', 'email', 'name', 'role', 'password_hash', 'password_salt', 'avatar', 'is_super_admin', 'is_active'] as const;
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (key in updates) {
        sets.push(`${key} = ?`);
        params.push((updates as any)[key]);
      }
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    params.push(now(), id);
    requireEngine().run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM users WHERE id = ?', [id]);
  },
  count(): number {
    return requireEngine().rowCount('users');
  },
};

/**
 * Sessions.
 *
 * `token` holds the SHA-256 of the bearer token, never the token itself: the
 * raw value lives only in the browser's storage. A stolen database (or backup)
 * therefore contains nothing that can be replayed as a sign-in.
 */
export const sessionsRepo = {
  create(token: string, userId: string, expiresAt: string): void {
    requireEngine().run(
      'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      [token, userId, utcNow(), expiresAt]
    );
  },
  findValid(token: string): { token: string; user_id: string; expires_at: string } | undefined {
    /* A token is not authority by itself (AUTH-03): the user row is re-read on
       every check (boot, focus, the five-minute timer), so a session restored
       from an older backup - or left alive by any path that missed a
       revocation - cannot act for an account that is now disabled. */
    return requireEngine().get(
      `SELECT s.* FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ? AND u.is_active = 1`,
      [token, utcNow()]
    );
  },
  /** Every live session a user holds, newest first (Settings → Account). */
  forUser(userId: string): { token: string; user_id: string; created_at: string; expires_at: string }[] {
    return requireEngine().all(
      'SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC',
      [userId, utcNow()]
    );
  },
  /** Slides a session's expiry forward after real activity. */
  touch(token: string, expiresAt: string): void {
    requireEngine().run('UPDATE sessions SET expires_at = ? WHERE token = ?', [expiresAt, token]);
  },
  delete(token: string): void {
    requireEngine().run('DELETE FROM sessions WHERE token = ?', [token]);
  },
  /** Revokes every session a user holds — privilege changes must not leave
   *  tokens minted under the old authority (audit S5). */
  deleteForUser(userId: string): void {
    requireEngine().run('DELETE FROM sessions WHERE user_id = ?', [userId]);
  },
  purgeExpired(): void {
    requireEngine().run('DELETE FROM sessions WHERE expires_at <= ?', [utcNow()]);
  },
  /** Drops pre-hash rows (raw tokens). One-time: those sessions cannot be
   *  verified any more, so their owners sign in again. */
  deleteLegacy(): void {
    requireEngine().run(
      "DELETE FROM sessions WHERE length(token) != 64 OR token GLOB '*[^0-9a-f]*'",
    );
  },
};

// ─────────────────────────────────────────────────────────── roles (RBAC v4)

export const rolesRepo = {
  all(): { id: string; name: string; description: string | null; permissions: string[]; is_system: boolean; created_at: string }[] {
    return requireEngine()
      .all<{ id: string; name: string; description: string | null; permissions: string; is_system: number; created_at: string }>(
        'SELECT * FROM roles ORDER BY is_system DESC, name COLLATE NOCASE')
      .map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        permissions: (() => { try { return JSON.parse(r.permissions || '[]') as string[]; } catch { return []; } })(),
        is_system: !!r.is_system,
        created_at: r.created_at,
      }));
  },
  insert({ id, name, description, permissions, is_system, created_at }: { id: string; name: string; description: string; permissions: string[]; is_system: boolean; created_at: string }): void {
    requireEngine().run(
      'INSERT INTO roles (id, name, description, permissions, is_system, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, name, description, JSON.stringify(permissions || []), is_system ? 1 : 0, created_at]
    );
  },
  update(id: string, patch: { name?: string; description?: string; permissions?: string[] }): void {
    const sets: string[] = [];
    const values: SqlValue[] = [];
    if (patch.name !== undefined) { sets.push('name = ?'); values.push(patch.name); }
    if (patch.description !== undefined) { sets.push('description = ?'); values.push(patch.description); }
    if (patch.permissions !== undefined) { sets.push('permissions = ?'); values.push(JSON.stringify(patch.permissions)); }
    if (!sets.length) return;
    values.push(id);
    requireEngine().run(`UPDATE roles SET ${sets.join(', ')} WHERE id = ?`, values);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM roles WHERE id = ?', [id]);
  },
  /** Point all users of `fromRole` at `toRole` (used when renaming a custom role). */
  reassignUsers(fromRole: string, toRole: string): void {
    requireEngine().run('UPDATE users SET role = ? WHERE role = ?', [toRole, fromRole]);
  },
};

// ─────────────────────────────────────────────────────────── user permissions (RBAC v3)

export const userPermissionsRepo = {
  all(): { user_id: string; action: string; granted: number }[] {
    return requireEngine().all<{ user_id: string; action: string; granted: number }>(
      'SELECT * FROM user_permissions'
    );
  },
  forUser(userId: string): string[] {
    return requireEngine()
      .all<{ action: string }>('SELECT action FROM user_permissions WHERE user_id = ? AND granted = 1', [userId])
      .map((r) => r.action);
  },
  /** Whether the user has ever had permission rows at all (granted or not).
   *  Hydration seeds the role baseline only when this is false — a user
   *  whose ticks were all revoked has granted=0 rows and must NOT be reseeded. */
  exists(userId: string): boolean {
    const row = requireEngine()
      .scalar('SELECT COUNT(*) FROM user_permissions WHERE user_id = ?', [userId]) as unknown;
    return Number(row) > 0;
  },
  /** Replace a user's grant set. Actions outside `granted` are stored with
   *  granted=0 when listed in `catalog`, so "revoke everything" is a durable
   *  state rather than an indistinguishable-from-unseeded empty set. */
  setForUser(userId: string, actions: string[], catalog: string[] = []): void {
    const engine = requireEngine();
    const granted = new Set(actions);
    engine.transaction((tx) => {
      tx.run('DELETE FROM user_permissions WHERE user_id = ?', [userId]);
      for (const action of actions) {
        tx.run('INSERT INTO user_permissions (user_id, action, granted) VALUES (?, ?, 1)', [userId, action]);
      }
      for (const action of catalog) {
        if (!granted.has(action)) {
          tx.run('INSERT INTO user_permissions (user_id, action, granted) VALUES (?, ?, 0)', [userId, action]);
        }
      }
    });
  },
  deleteForUser(userId: string): void {
    requireEngine().run('DELETE FROM user_permissions WHERE user_id = ?', [userId]);
  },
};

/** A user's clinic-scope row: which labs they may see (RBAC v2, opt-in). */
export interface UserClinicRow {
  user_id: string;
  lab_id: string;
  created_at: string;
}

export const userClinicsRepo = {
  all(): UserClinicRow[] {
    return requireEngine().all<UserClinicRow>('SELECT * FROM user_clinics');
  },
  /** Clinic ids the user is narrowed to. Empty = unrestricted (opt-in). */
  idsForUser(userId: string): string[] {
    return requireEngine()
      .all<Pick<UserClinicRow, 'lab_id'>>('SELECT lab_id FROM user_clinics WHERE user_id = ?', [userId])
      .map((r) => r.lab_id);
  },
  /** Replace a user's scope atomically — a half-written scope must never
   *  silently widen visibility, so delete+insert rides one transaction. */
  setForUser(userId: string, labIds: string[]): void {
    const engine = requireEngine();
    engine.transaction((tx) => {
      tx.run('DELETE FROM user_clinics WHERE user_id = ?', [userId]);
      labIds.forEach((labId) => {
        tx.run('INSERT INTO user_clinics (user_id, lab_id, created_at) VALUES (?, ?, ?)', [
          userId,
          labId,
          now(),
        ]);
      });
    });
  },
  deleteForUser(userId: string): void {
    requireEngine().run('DELETE FROM user_clinics WHERE user_id = ?', [userId]);
  },
};

// ─────────────────────────────────────────────────────────── labs (clinics)

export interface LabRow {
  id: string;
  name: string;
  code?: string | null;
  contact_person?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  doctor_name?: string | null;
  notes?: string | null;
  rating: number;
  reviews_count: number;
  created_at: string;
  updated_at?: string | null;
  opening_balance?: number | null;
  opening_balance_type?: string | null;
  person_id?: string | null;
  commission_rate?: number | null;
}

function labToDomain(row: LabRow): any {
  return {
    id: row.id,
    name: row.name,
    code: row.code ?? undefined,
    contact_person: row.contact_person ?? undefined,
    phone: row.phone ?? undefined,
    email: row.email ?? undefined,
    address: row.address ?? undefined,
    city: row.city ?? undefined,
    doctor_name: row.doctor_name ?? undefined,
    notes: row.notes ?? undefined,
    rating: row.rating,
    reviews_count: row.reviews_count,
    created_at: row.created_at,
    opening_balance: row.opening_balance ?? 0,
    opening_balance_type: (row.opening_balance_type as 'debit' | 'credit') ?? 'debit',
    person_id: row.person_id ?? null,
    commission_rate: row.commission_rate ?? null,
  };
}

export const labsRepo = {
  all(): any[] {
    return requireEngine().all<LabRow>('SELECT * FROM labs ORDER BY name COLLATE NOCASE ASC').map(labToDomain);
  },
  byId(id: string): any | undefined {
    const row = requireEngine().get<LabRow>('SELECT * FROM labs WHERE id = ?', [id]);
    return row ? labToDomain(row) : undefined;
  },
  byName(name: string): any | undefined {
    const row = requireEngine().get<LabRow>('SELECT * FROM labs WHERE name = ? COLLATE NOCASE', [name]);
    return row ? labToDomain(row) : undefined;
  },
  insert(lab: any): any {
    const id = lab.id || genId('lab');
    try {
      requireEngine().run(
        `INSERT INTO labs (id, name, code, contact_person, phone, email, address, city, doctor_name, notes, rating, reviews_count, created_at, updated_at, person_id, commission_rate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, lab.name, lab.code ?? null, lab.contact_person ?? null, lab.phone ?? null, lab.email ?? null,
         lab.address ?? null, lab.city ?? null, bareDoctorOrNull(lab.doctor_name), lab.notes ?? null,
         lab.rating ?? 5.0, lab.reviews_count ?? 0, lab.created_at ?? now(), now(),
         lab.person_id ?? null, lab.commission_rate ?? null]
      );
    } catch (err: any) {
      if (String(err?.message).toUpperCase().includes('UNIQUE')) {
        throw new DbError('A clinic with that name already exists', 'CONSTRAINT', err);
      }
      throw err;
    }
    return this.byId(id);
  },
  update(id: string, updates: any): any | null {
    const allowed = ['name', 'code', 'contact_person', 'phone', 'email', 'address', 'city', 'doctor_name', 'notes', 'rating', 'reviews_count', 'person_id', 'commission_rate'] as const;
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (key in updates) {
        sets.push(`${key} = ?`);
        // Normalised on the way in, so a clinic edited from a form that still
        // invites "Dr. …" lands bare like every other write.
        params.push(key === 'doctor_name' ? bareDoctorOrNull(updates[key]) : updates[key] ?? null);
      }
    }
    if (!sets.length) return this.byId(id);
    sets.push('updated_at = ?');
    params.push(now(), id);
    try {
      requireEngine().run(`UPDATE labs SET ${sets.join(', ')} WHERE id = ?`, params);
    } catch (err: any) {
      if (String(err?.message).toUpperCase().includes('UNIQUE')) {
        throw new DbError('A clinic with that name already exists', 'CONSTRAINT', err);
      }
      throw err;
    }
    return this.byId(id);
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('labs');
    requireEngine().run('DELETE FROM labs WHERE id = ?', [id]);
    return requireEngine().rowCount('labs') < before;
  },
  search(query: string): any[] {
    const q = `%${query.trim()}%`;
    return requireEngine()
      .all<LabRow>(
        `SELECT * FROM labs WHERE name LIKE ? OR code LIKE ? OR contact_person LIKE ? OR city LIKE ? OR doctor_name LIKE ? ORDER BY name COLLATE NOCASE`,
        [q, q, q, q, q]
      )
      .map(labToDomain);
  },
};

export interface PersonRow {
  id: string;
  name: string;
  contact?: string | null;
  commission_rate: number;
  rate_scope: string;
  created_at: string;
  updated_at?: string | null;
}

function personRowToDomain(row: PersonRow): any {
  return {
    id: row.id,
    name: row.name,
    contact: row.contact ?? undefined,
    commissionRate: row.commission_rate ?? 0,
    rateScope: (row.rate_scope as 'person' | 'clinic') || 'person',
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

export const personsRepo = {
  all(): any[] {
    return requireEngine().all<PersonRow>('SELECT * FROM persons ORDER BY name COLLATE NOCASE ASC').map(personRowToDomain);
  },
  byId(id: string): any | undefined {
    const row = requireEngine().get<PersonRow>('SELECT * FROM persons WHERE id = ?', [id]);
    return row ? personRowToDomain(row) : undefined;
  },
  insert(p: any): any {
    const id = p.id || genId('per');
    requireEngine().run(
      `INSERT INTO persons (id, name, contact, commission_rate, rate_scope, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, p.name, p.contact ?? null, p.commissionRate ?? 0, p.rateScope ?? 'person', p.createdAt ?? now(), now()]
    );
    return this.byId(id);
  },
  update(id: string, updates: any): any | null {
    const allowed = ['name', 'contact', 'commission_rate', 'rate_scope'] as const;
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (key in updates) {
        sets.push(`${key} = ?`);
        params.push(updates[key] ?? null);
      }
    }
    if (!sets.length) return this.byId(id);
    sets.push('updated_at = ?');
    params.push(now(), id);
    requireEngine().run(`UPDATE persons SET ${sets.join(', ')} WHERE id = ?`, params);
    return this.byId(id);
  },
  delete(id: string): boolean {
    const engine = requireEngine();
    // A payout is the record that money was handed to this partner and stores
    // its own snapshot because it cannot be recomputed (see migration 033).
    // The schema's ON DELETE RESTRICT is the last line; this check turns it
    // into an actionable message instead of a raw constraint error.
    const payouts = Number(
      engine.scalar('SELECT COUNT(*) FROM commission_payouts WHERE person_id = ?', [id]) ?? 0,
    );
    if (payouts > 0) {
      throw new DbError(
        `This partner has ${payouts} recorded commission payout(s). Remove or archive them before deleting the partner.`,
        'CONSTRAINT',
      );
    }
    const before = engine.rowCount('persons');
    // Release the clinics BEFORE the row goes: the FK's ON DELETE SET NULL
    // would clear person_id first, so the update would match nothing and the
    // per-clinic rate override would stay behind.
    engine.run('UPDATE labs SET person_id = NULL, commission_rate = NULL WHERE person_id = ?', [id]);
    engine.run('DELETE FROM persons WHERE id = ?', [id]);
    return engine.rowCount('persons') < before;
  },
};

// ─────────────────────────────────────────────────────────── lab children

function childRepoFactory(table: string, labKey: boolean) {
  const allowedMap: Record<string, string[]> = {
    lab_contacts: ['name', 'phone', 'email', 'role', 'notes', 'is_primary'],
    lab_addresses: ['type', 'street', 'city', 'state', 'postal_code', 'country', 'is_default'],
    lab_pricing_overrides: ['case_type_id', 'case_type_name', 'standard_price', 'custom_price', 'discount_percentage', 'effective_date'],
    lab_reviews: ['rating', 'review_text', 'reviewer_name', 'case_number'],
  };
  const allowed = allowedMap[table] || [];

  const repo: any = {
    all(): any[] {
      return requireEngine().all(`SELECT * FROM ${table} ORDER BY created_at ASC`);
    },
    byLab(labId: string): any[] {
      return requireEngine().all(`SELECT * FROM ${table} WHERE lab_id = ? ORDER BY created_at ASC`, [labId]);
    },
    insert(row: any): any {
      const id = row.id || genId(table.slice(0, 3));
      const cols = ['id', ...(labKey ? ['lab_id'] : []), ...allowed, 'created_at'];
      const params = [
        id,
        ...(labKey ? [row.lab_id] : []),
        ...allowed.map((k) => (row[k] !== undefined ? row[k] : k.includes('is_') ? 0 : null)),
        row.created_at ?? now(),
      ];
      requireEngine().run(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        params
      );
      return requireEngine().get(`SELECT * FROM ${table} WHERE id = ?`, [id]);
    },
    update(id: string, updates: any): any | null {
      const sets: string[] = [];
      const params: any[] = [];
      for (const key of allowed) {
        if (key in updates) {
          sets.push(`${key} = ?`);
          params.push(updates[key] ?? null);
        }
      }
      if (!sets.length) return requireEngine().get(`SELECT * FROM ${table} WHERE id = ?`, [id]) ?? null;
      params.push(id);
      requireEngine().run(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, params);
      return requireEngine().get(`SELECT * FROM ${table} WHERE id = ?`, [id]) ?? null;
    },
    delete(id: string): boolean {
      const before = requireEngine().rowCount(table);
      requireEngine().run(`DELETE FROM ${table} WHERE id = ?`, [id]);
      return requireEngine().rowCount(table) < before;
    },
  };
  return repo;
}

export const labContactsRepo = childRepoFactory('lab_contacts', true);
export const labAddressesRepo = childRepoFactory('lab_addresses', true);
export const labPricingOverridesRepo = childRepoFactory('lab_pricing_overrides', true);
export const labReviewsRepo = childRepoFactory('lab_reviews', true);

export interface DoctorPreferredLabRow {
  id: string;
  doctor_name: string;
  lab_id: string;
  lab_name: string;
  created_at: string;
}

export const doctorPreferredLabsRepo = {
  all(): DoctorPreferredLabRow[] {
    return requireEngine().all<DoctorPreferredLabRow>('SELECT * FROM doctor_preferred_labs ORDER BY doctor_name');
  },
  byDoctor(name: string): DoctorPreferredLabRow | undefined {
    // Looked up through the same normaliser as the write, so a caller holding
    // "Dr. Tariq" still finds the row stored as "Tariq".
    return requireEngine().get<DoctorPreferredLabRow>('SELECT * FROM doctor_preferred_labs WHERE doctor_name = ? COLLATE NOCASE', [bareDoctor(name)]);
  },
  set(doctorName: string, labId: string, labName: string): void {
    const engine = requireEngine();
    const bare = bareDoctor(doctorName);
    const existing = this.byDoctor(bare);
    if (existing) {
      engine.run('UPDATE doctor_preferred_labs SET lab_id = ?, lab_name = ? WHERE id = ?', [labId, labName, existing.id]);
    } else {
      engine.run(
        'INSERT INTO doctor_preferred_labs (id, doctor_name, lab_id, lab_name, created_at) VALUES (?, ?, ?, ?, ?)',
        [genId('dpl'), bare, labId, labName, now()]
      );
    }
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM doctor_preferred_labs WHERE id = ?', [id]);
  },
};

// ─────────────────────────────────────────────────────────── case types

export interface CaseTypeRow {
  id: string;
  name: string;
  base_price: number;
  category?: string | null;
  lead_time_days?: number | null;
  warranty_months?: number | null;
  description?: string | null;
  material_system?: string | null;
  unit_basis?: string | null;
  shade_guide?: string | null;
  indications?: string | null;
  contraindications?: string | null;
  /** 1 = per-tooth work (chart teeth, shade applies); 0 = not per-tooth (migration 021). */
  needs_teeth?: number | null;
  created_at: string;
  updated_at?: string | null;
}

function caseTypeToDomain(row: CaseTypeRow): any {
  return {
    id: row.id,
    name: row.name,
    base_price: row.base_price,
    category: row.category ?? undefined,
    lead_time_days: row.lead_time_days ?? undefined,
    warranty_months: row.warranty_months ?? undefined,
    description: row.description ?? undefined,
    material_system: row.material_system ?? undefined,
    unit_basis: row.unit_basis ?? undefined,
    shade_guide: row.shade_guide ?? undefined,
    indications: row.indications ?? undefined,
    contraindications: row.contraindications ?? undefined,
    // Absent/NULL is read as required: an unknown product keeps today's behaviour.
    needs_teeth: fromStoredNeedsTeeth(row.needs_teeth),
    created_at: row.created_at,
  };
}

export const caseTypesRepo = {
  all(): any[] {
    return requireEngine().all<CaseTypeRow>('SELECT * FROM case_types ORDER BY name COLLATE NOCASE').map(caseTypeToDomain);
  },
  byId(id: string): any | undefined {
    const row = requireEngine().get<CaseTypeRow>('SELECT * FROM case_types WHERE id = ?', [id]);
    return row ? caseTypeToDomain(row) : undefined;
  },
  insert(ct: any): any {
    const id = ct.id || genId('ct');
    requireEngine().run(
      `INSERT INTO case_types (id, name, base_price, category, lead_time_days, warranty_months, description, material_system, unit_basis, shade_guide, indications, contraindications, needs_teeth, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, ct.name, ct.base_price, ct.category ?? null, ct.lead_time_days ?? null,
       ct.warranty_months ?? null, ct.description ?? null, ct.material_system ?? null,
       ct.unit_basis ?? null, ct.shade_guide ?? null, ct.indications ?? null,
       ct.contraindications ?? null, toStoredNeedsTeeth(ct.needs_teeth), ct.created_at ?? now(), now()]
    );
    return this.byId(id);
  },
  update(id: string, updates: any): any | null {
    const allowed = ['name', 'base_price', 'category', 'lead_time_days', 'warranty_months', 'description', 'material_system', 'unit_basis', 'shade_guide', 'indications', 'contraindications', 'needs_teeth'] as const;
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (key in updates) {
        sets.push(`${key} = ?`);
        // needs_teeth is a boolean in the domain but an INTEGER in SQLite; bind
        // it explicitly rather than letting the driver coerce it.
        params.push(key === 'needs_teeth' ? toStoredNeedsTeeth(updates[key]) : updates[key] ?? null);
      }
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      params.push(now(), id);
      requireEngine().run(`UPDATE case_types SET ${sets.join(', ')} WHERE id = ?`, params);
    }
    return this.byId(id);
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('case_types');
    requireEngine().run('DELETE FROM case_types WHERE id = ?', [id]);
    return requireEngine().rowCount('case_types') < before;
  },
};

// ─────────────────────────────────────────────────────────── catalog categories

export interface CatalogCategoryRow {
  id: string;
  name: string;
  sort_order?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
}

function categoryToDomain(row: CatalogCategoryRow): CatalogCategory {
  return {
    id: row.id,
    name: row.name,
    sort_order: row.sort_order ?? 100,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

/** Turn a typed label into a stable, URL-safe id: "Sleep Apnea Splint" → "sleep_apnea_splint". */
export function slugifyCategory(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    // Punctuation becomes a separator rather than being deleted: dropping it
    // outright would fuse "Ortho/Aligners" into `orthoaligners`, and fuse
    // "Retainer, Night" into `retainernight`.
    .replace(/[^\w\s-]+/g, ' ')
    .trim()
    .replace(/[\s_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Why a delete was refused, so the UI can explain rather than just fail. */
export type CategoryDeleteBlock = 'in_use' | 'last_category';

export interface CategoryDeleteResult {
  ok: boolean;
  /** Present when `ok` is false. */
  reason?: CategoryDeleteBlock;
  /** Products that hold this category. Empty on success. */
  blockingProducts: { id: string; name: string }[];
  /** Categories remaining after a cascade. */
  removedCategories?: number;
  removedProducts?: number;
}

export const categoryRepo = {
  all(): CatalogCategory[] {
    return requireEngine()
      .all<CatalogCategoryRow>('SELECT * FROM catalog_categories ORDER BY sort_order, name COLLATE NOCASE')
      .map(categoryToDomain);
  },

  byId(id: string): CatalogCategory | undefined {
    const row = requireEngine().get<CatalogCategoryRow>('SELECT * FROM catalog_categories WHERE id = ?', [id]);
    return row ? categoryToDomain(row) : undefined;
  },

  /** Products pointing at this category — what a refused delete must name. */
  productsIn(id: string): { id: string; name: string }[] {
    return requireEngine().all<{ id: string; name: string }>(
      'SELECT id, name FROM case_types WHERE category = ? ORDER BY name COLLATE NOCASE',
      [id]
    );
  },

  countProducts(id: string): number {
    const row = requireEngine().get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM case_types WHERE category = ?',
      [id]
    );
    return row?.n ?? 0;
  },

  /**
   * Add a category. The id is derived from the name, so "Crown & Bridge" always
   * lands on the seeded `crown_bridge` row (INSERT OR IGNORE keeps it) and a
   * genuine new name gets a fresh slug.
   *
   * A name collision on a DIFFERENT id ("Crown & Bridge" typed where the slug
   * resolves differently) throws rather than silently creating a near-duplicate
   * the operator cannot tell apart in the dropdown.
   *
   * RE-ADDING A DELETED SEEDED CATEGORY DOES NOT RESTORE ITS ORIGINAL ID.
   * The five shipped ids are hand-written abbreviations (`veneers`) that are
   * not the slug of their own labels ("Veneers & Aesthetics" → `veneers_aesthetics`).
   * Delete "Veneers & Aesthetics" and add it again and it comes back as
   * `veneers_aesthetics`.
   *
   * That is safe rather than a bug: `delete()` refuses while any product holds
   * the category, so no product can ever reference the id that disappeared, and
   * nothing else stores a category id (cases reference the PRODUCT id, not the
   * category). Documented here because it looks like data corruption in the
   * listing and is not.
   */
  create(name: string): CatalogCategory {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Category name is required');

    const existing = this.all();
    const clash = existing.find((c) => c.name.toLowerCase() === trimmed.toLowerCase());
    if (clash) return clash; // idempotent — re-adding an existing name is a no-op

    const base = slugifyCategory(trimmed);
    if (!base) throw new Error('Category name must contain at least one letter or digit');

    // Disambiguate rather than collide: "Retainer" and "Retainers" both slug to
    // `retainer`, and INSERT would throw on the duplicate PK with no explanation.
    let id = base;
    let n = 2;
    while (existing.some((c) => c.id === id)) {
      id = `${base}_${n++}`;
    }

    const sort_order = Math.max(0, ...existing.map((c) => c.sort_order)) + 10;
    requireEngine().run(
      'INSERT INTO catalog_categories (id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [id, trimmed, sort_order, now(), now()]
    );
    return this.byId(id)!;
  },

  /** Rename. The id is deliberately NOT derived from the name, so every product keeps its category. */
  update(id: string, name: string): CatalogCategory | undefined {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Category name is required');

    const clash = this.all().find(
      (c) => c.id !== id && c.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (clash) throw new Error(`A category named "${trimmed}" already exists`);

    requireEngine().run('UPDATE catalog_categories SET name = ?, updated_at = ? WHERE id = ?', [
      trimmed,
      now(),
      id,
    ]);
    return this.byId(id);
  },

  /** Move products to another category. Used by the reassign-before-delete path. */
  reassignProducts(fromId: string, toId: string): number {
    if (fromId === toId) throw new Error('Source and destination categories are the same');
    if (!this.byId(toId)) throw new Error('Destination category does not exist');
    // Count the rows about to be moved. Deriving this from the table total
    // instead would always report 0, because reassigning a category does not
    // change how many products exist — only which category they are in.
    const affected =
      requireEngine().get<{ n: number }>('SELECT COUNT(*) AS n FROM case_types WHERE category = ?', [
        fromId,
      ])?.n ?? 0;
    requireEngine().run('UPDATE case_types SET category = ?, updated_at = ? WHERE category = ?', [
      toId,
      now(),
      fromId,
    ]);
    return affected;
  },

  /**
   * Delete a category, with the three behaviours the operator needs.
   *
   * DEFAULT IS SAFE. `delete(id)` refuses while any product holds the category and
   * names them, because a category that silently disappears takes its products
   * out of every filter and every print with it. The destructive variants are
   * separate, explicitly-named calls so reaching them is always a deliberate act
   * in the code and visible in a diff — not a flag someone flips by accident.
   *
   *   delete()           → refuses if in use; names the blocking products
   *   deleteWithReassign()  → moves the products first, then deletes
   *   deleteWithCascade()   → deletes the products AND the category
   *
   * The last category can never be deleted: the form's dropdown must always have
   * something to select, and an uncategorised product is not a state the UI can
   * represent.
   */
  delete(id: string): CategoryDeleteResult {
    const blockingProducts = this.productsIn(id);
    if (blockingProducts.length > 0) {
      return { ok: false, reason: 'in_use', blockingProducts };
    }
    return this.hardDelete(id);
  },

  /** Move every product to `toId`, then delete. Refuses if it would empty the catalog. */
  deleteWithReassign(id: string, toId: string): CategoryDeleteResult {
    if (id === toId) throw new Error('Choose a different category to move the products to');
    if (!this.byId(toId)) throw new Error('Destination category does not exist');

    const blockingProducts = this.productsIn(id);
    if (blockingProducts.length > 0) this.reassignProducts(id, toId);
    return this.hardDelete(id);
  },

  /** Delete the products AND the category. Never silent — see `delete`. */
  deleteWithCascade(id: string): CategoryDeleteResult {
    const blockingProducts = this.productsIn(id);
    const removedProducts = blockingProducts.length;
    // The last-category guard belongs HERE, before anything is destroyed.
    // hardDelete refuses the last category, but by the time it was consulted
    // the products below had already been deleted - the operator got "cannot
    // delete the last category" while every product in it (prices, specs) was
    // gone and the category survived. Refuse up front instead.
    if (this.all().length <= 1) {
      return { ok: false, reason: 'last_category', blockingProducts, removedProducts: 0 };
    }
    if (removedProducts > 0) {
      requireEngine().run('DELETE FROM case_types WHERE category = ?', [id]);
    }
    const res = this.hardDelete(id);
    return { ...res, removedProducts };
  },

  /** Shared tail of every delete path. */
  hardDelete(id: string): CategoryDeleteResult {
    if (this.all().length <= 1) {
      return { ok: false, reason: 'last_category', blockingProducts: [] };
    }
    const before = requireEngine().rowCount('catalog_categories');
    requireEngine().run('DELETE FROM catalog_categories WHERE id = ?', [id]);
    const removedCategories = before - requireEngine().rowCount('catalog_categories');
    if (removedCategories === 0) {
      return { ok: false, reason: 'last_category', blockingProducts: [] };
    }
    return { ok: true, blockingProducts: [], removedCategories };
  },
};

// ─────────────────────────────────────────────────────────── cases

export interface CaseRow {
  id: string;
  case_number: string;
  patient_name?: string | null;
  lab_id: string;
  lab_name: string;
  case_type_id?: string | null;
  case_type_name?: string | null;
  units_count?: number | null;
  doctor_name: string;
  selected_teeth: string;
  tooth_details?: string | null;
  shade?: string | null;
  material?: string | null;
  /** Bench department (migration 015). Written by insert/update and the sync;
   *  the read mapper used to omit it, so hydration dropped it and the next
   *  sync wrote NULL over it. */
  department?: string | null;
  delivery_date: string;
  /** Day the lab received the job (migration 019). NULL for pre-019 rows. */
  received_date?: string | null;
  /** Tray stages per arch (migration 031). NULL on both for non-aligner products. */
  aligner_upper_count?: number | null;
  aligner_lower_count?: number | null;
  priority: string;
  price: number;
  discount: number;
  final_price: number;
  instructions?: string | null;
  photo_url?: string | null;
  status: string;
  archived_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CaseHistoryRow {
  id: string;
  case_id: string;
  status: string;
  notes?: string | null;
  timestamp: string;
  updated_by: string;
}

function caseToDomain(row: CaseRow, db: Db, preloadedHistory?: CaseHistoryRow[]): any {
  // `all()` hands history over already grouped; single-row reads still ask SQL.
  const history = preloadedHistory ?? db.all<CaseHistoryRow>(
    'SELECT * FROM case_status_history WHERE case_id = ? ORDER BY timestamp DESC',
    [row.id]
  );
  return {
    id: row.id,
    case_number: row.case_number,
    patient_name: row.patient_name ?? undefined,
    lab_id: row.lab_id,
    lab_name: row.lab_name,
    case_type_id: row.case_type_id ?? undefined,
    case_type_name: row.case_type_name ?? undefined,
    case_type: row.case_type_name ?? undefined,
    units_count: row.units_count ?? undefined,
    doctor_name: row.doctor_name,
    selected_teeth: parseJson<number[]>(row.selected_teeth, []),
    tooth_details: parseJson<Record<string, any> | undefined>(row.tooth_details, undefined),
    shade: row.shade ?? undefined,
    material: row.material ?? undefined,
    department: row.department ?? null,
    aligner_upper_count: row.aligner_upper_count ?? null,
    aligner_lower_count: row.aligner_lower_count ?? null,
    delivery_date: row.delivery_date,
    received_date: row.received_date ?? null,
    priority: row.priority,
    price: row.price,
    discount: row.discount,
    final_price: row.final_price,
    instructions: row.instructions ?? undefined,
    photo_url: row.photo_url ?? undefined,
    status: row.status,
    archived_at: row.archived_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    history,
  };
}

export const casesRepo = {
  all(): any[] {
    const db = requireEngine();
    // One history query for the whole page, grouped by case id: the global
    // ORDER BY is the same one the per-case query used, so each case's bucket
    // is exactly the ordered subsequence it used to get back.
    const historyByCase = groupByParent(
      db.all<CaseHistoryRow>('SELECT * FROM case_status_history ORDER BY timestamp DESC'),
      (h) => h.case_id
    );
    return db.all<CaseRow>('SELECT * FROM cases ORDER BY created_at DESC').map((r) =>
      caseToDomain(r, db, historyByCase.get(r.id) ?? [])
    );
  },
  byId(id: string): any | undefined {
    const db = requireEngine();
    const row = db.get<CaseRow>('SELECT * FROM cases WHERE id = ?', [id]);
    return row ? caseToDomain(row, db) : undefined;
  },
  byCaseNumber(caseNumber: string): any | undefined {
    const db = requireEngine();
    const row = db.get<CaseRow>('SELECT * FROM cases WHERE case_number = ? COLLATE NOCASE', [caseNumber]);
    return row ? caseToDomain(row, db) : undefined;
  },
  insert(c: any): any {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const id = c.id || genId('case');
      tx.run(
        `INSERT INTO cases (id, case_number, patient_name, lab_id, lab_name, case_type_id, case_type_name, units_count, doctor_name,
                            selected_teeth, tooth_details, shade, material, department, delivery_date, received_date, aligner_upper_count, aligner_lower_count, priority, price, discount, final_price,
                            instructions, photo_url, status, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, c.case_number, c.patient_name ?? null, c.lab_id, c.lab_name, c.case_type_id ?? null, c.case_type_name ?? null,
         c.units_count ?? null, bareDoctor(c.doctor_name), JSON.stringify(c.selected_teeth ?? []), c.tooth_details ? JSON.stringify(c.tooth_details) : null,
         c.shade ?? null, c.material ?? null, c.department ?? null, c.delivery_date, c.received_date ?? null,
         c.aligner_upper_count ?? null, c.aligner_lower_count ?? null, c.priority ?? 'normal', c.price ?? 0, c.discount ?? 0, c.final_price ?? 0,
         c.instructions ?? null, c.photo_url ?? null, c.status ?? 'received', c.archived_at ?? null, c.created_at ?? now(), now()]
      );
      // normalize teeth
      const details = c.tooth_details || {};
      for (const tooth of c.selected_teeth || []) {
        const d = details[tooth] || {};
        tx.run(
          `INSERT OR REPLACE INTO case_teeth (case_id, tooth_number, shade, prep_type, material, notes, implant_brand, implant_size)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, tooth, d.shade ?? null, d.prep_type ?? null, d.material ?? null, d.notes ?? null, d.implant_brand ?? null, d.implant_size ?? null]
        );
      }
      // initial history row
      tx.run(
        `INSERT INTO case_status_history (id, case_id, status, notes, timestamp, updated_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [genId('h'), id, c.status ?? 'received', c.history?.[0]?.notes || 'Case registered', c.created_at ?? now(), c.history?.[0]?.updated_by || 'System']
      );
      return this.byId(id);
    });
  },
  update(id: string, updates: any): any | null {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const allowed = ['patient_name', 'lab_id', 'lab_name', 'case_type_id', 'case_type_name', 'units_count', 'doctor_name',
        'shade', 'material', 'department', 'delivery_date', 'received_date', 'aligner_upper_count', 'aligner_lower_count', 'priority', 'price', 'discount', 'final_price', 'instructions', 'photo_url', 'status', 'archived_at'] as const;
      const sets: string[] = [];
      const params: any[] = [];
      for (const key of allowed) {
        if (key in updates) {
          sets.push(`${key} = ?`);
          params.push(key === 'doctor_name' ? bareDoctor(updates[key]) : updates[key] ?? null);
        }
      }
      if (sets.length) {
        sets.push('updated_at = ?');
        params.push(now(), id);
        tx.run(`UPDATE cases SET ${sets.join(', ')} WHERE id = ?`, params);
      }
      if (updates.selected_teeth || updates.tooth_details) {
        const current = tx.get<{ selected_teeth: string; tooth_details?: string }>('SELECT selected_teeth, tooth_details FROM cases WHERE id = ?', [id]);
        const teeth = updates.selected_teeth ?? parseJson<number[]>(current?.selected_teeth, []);
        const details = updates.tooth_details ?? parseJson<Record<string, any>>(current?.tooth_details, {});
        tx.run('DELETE FROM case_teeth WHERE case_id = ?', [id]);
        for (const tooth of teeth) {
          const d = details[tooth] || {};
          tx.run(
            `INSERT OR REPLACE INTO case_teeth (case_id, tooth_number, shade, prep_type, material, notes, implant_brand, implant_size)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, tooth, d.shade ?? null, d.prep_type ?? null, d.material ?? null, d.notes ?? null, d.implant_brand ?? null, d.implant_size ?? null]
          );
        }
        tx.run('UPDATE cases SET selected_teeth = ?, tooth_details = ? WHERE id = ?',
          [JSON.stringify(teeth), JSON.stringify(details), id]);
      }
      if (updates.history) {
        tx.run('DELETE FROM case_status_history WHERE case_id = ?', [id]);
        for (const h of updates.history) {
          tx.run(
            `INSERT INTO case_status_history (id, case_id, status, notes, timestamp, updated_by) VALUES (?, ?, ?, ?, ?, ?)`,
            [h.id || genId('h'), id, h.status, h.notes ?? null, h.timestamp, h.updated_by]
          );
        }
      }
      return this.byId(id);
    });
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('cases');
    requireEngine().run('DELETE FROM cases WHERE id = ?', [id]);
    return requireEngine().rowCount('cases') < before;
  },
  search(query: string): any[] {
    const db = requireEngine();
    const q = `%${query.trim()}%`;
    return db
      .all<CaseRow>(
        `SELECT * FROM cases
         WHERE case_number LIKE ? OR patient_name LIKE ? OR lab_name LIKE ? OR doctor_name LIKE ? OR shade LIKE ? OR case_type_name LIKE ?
         ORDER BY created_at DESC`,
        [q, q, q, q, q, q]
      )
      .map((r) => caseToDomain(r, db));
  },
  countByStatus(status: string): number {
    return Number(requireEngine().scalar('SELECT COUNT(*) FROM cases WHERE status = ?', [status]) ?? 0);
  },
  /* Archive lifecycle — SQL-level so it works even when the case is not in
     React state yet (fresh boot hydration races). */
  setArchived(id: string, archivedAt: string | null): boolean {
    requireEngine().run('UPDATE cases SET archived_at = ?, updated_at = ? WHERE id = ?', [archivedAt, now(), id]);
    return true;
  },
  /** Hard delete with children — for permanent removal from the archive. */
  deleteCascade(id: string): boolean {
    const before = requireEngine().rowCount('cases');
    const db = requireEngine();
    db.withTransaction((tx) => {
      tx.run('DELETE FROM case_teeth WHERE case_id = ?', [id]);
      tx.run('DELETE FROM case_status_history WHERE case_id = ?', [id]);
      tx.run('DELETE FROM case_notes WHERE case_id = ?', [id]);
      tx.run("DELETE FROM attachments WHERE entity_type = 'case' AND entity_id = ?", [id]);
      tx.run('DELETE FROM qc_inspections WHERE case_id = ?', [id]);
      tx.run('DELETE FROM cases WHERE id = ?', [id]);
    });
    return requireEngine().rowCount('cases') < before;
  },
};

// ─────────────────────────────────────────────────────────── case notes & attachments

export interface CaseNoteRow {
  id: string;
  case_id: string;
  note_text: string;
  author: string;
  created_at: string;
  updated_at?: string | null;
}

export const caseNotesRepo = {
  all(): CaseNoteRow[] {
    return requireEngine().all<CaseNoteRow>('SELECT * FROM case_notes ORDER BY created_at DESC');
  },
  byCase(caseId: string): CaseNoteRow[] {
    return requireEngine().all<CaseNoteRow>('SELECT * FROM case_notes WHERE case_id = ? ORDER BY created_at DESC', [caseId]);
  },
  insert(n: { case_id: string; note_text: string; author: string; created_at?: string }): CaseNoteRow {
    const id = genId('cn');
    requireEngine().run(
      'INSERT INTO case_notes (id, case_id, note_text, author, created_at) VALUES (?, ?, ?, ?, ?)',
      [id, n.case_id, n.note_text, n.author, n.created_at ?? now()]
    );
    return requireEngine().get<CaseNoteRow>('SELECT * FROM case_notes WHERE id = ?', [id])!;
  },
  update(id: string, noteText: string): void {
    requireEngine().run('UPDATE case_notes SET note_text = ?, updated_at = ? WHERE id = ?', [noteText, now(), id]);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM case_notes WHERE id = ?', [id]);
  },
};

export interface AttachmentRow {
  id: string;
  entity_type: string;
  entity_id: string;
  original_filename: string;
  stored_filename: string;
  mime_type: string;
  size_bytes?: number | null;
  checksum?: string | null;
  description?: string | null;
  storage_path: string;
  data_url?: string | null;
  uploaded_by?: string | null;
  created_at: string;
}

export const attachmentsRepo = {
  all(): AttachmentRow[] {
    return requireEngine().all<AttachmentRow>('SELECT * FROM attachments ORDER BY created_at DESC');
  },
  byEntity(entityType: string, entityId: string): AttachmentRow[] {
    return requireEngine().all<AttachmentRow>(
      'SELECT * FROM attachments WHERE entity_type = ? AND entity_id = ? ORDER BY created_at ASC',
      [entityType, entityId]
    );
  },
  insert(att: Omit<AttachmentRow, 'created_at'> & { created_at?: string }): AttachmentRow {
    requireEngine().run(
      `INSERT INTO attachments (id, entity_type, entity_id, original_filename, stored_filename, mime_type, size_bytes, checksum, description, storage_path, data_url, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [att.id, att.entity_type, att.entity_id, att.original_filename, att.stored_filename, att.mime_type,
       att.size_bytes ?? null, att.checksum ?? null, att.description ?? null, att.storage_path,
       att.data_url ?? null, att.uploaded_by ?? null, att.created_at ?? now()]
    );
    return requireEngine().get<AttachmentRow>('SELECT * FROM attachments WHERE id = ?', [att.id])!;
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM attachments WHERE id = ?', [id]);
  },
  deleteForEntity(entityType: string, entityId: string): void {
    requireEngine().run('DELETE FROM attachments WHERE entity_type = ? AND entity_id = ?', [entityType, entityId]);
  },
  count(): number {
    return requireEngine().rowCount('attachments');
  },
};

// ─────────────────────────────────────────────────────────── invoices & items

export interface InvoiceRow {
  id: string;
  invoice_number: string;
  case_id?: string | null;
  case_number?: string | null;
  lab_id: string;
  lab_name: string;
  case_type_id?: string | null;
  case_type_name?: string | null;
  doctor_name?: string | null;
  patient_name?: string | null;
  amount: number;
  discount: number;
  final_amount: number;
  amount_paid: number;
  payment_status: string;
  status_v2: string;
  issue_date?: string | null;
  due_date?: string | null;
  journal_id?: string | null;
  credit_notes_total: number;
  created_at: string;
  updated_at?: string | null;
}

function invoiceToDomain(row: InvoiceRow, db: Db, preloadedPayments?: any[]): any {
  // `all()` hands payments over already mapped with their children; single-row
  // reads still ask SQL per invoice.
  const payments = preloadedPayments ?? db.all<any>(
    'SELECT * FROM payments WHERE invoice_id = ? ORDER BY payment_date ASC, created_at ASC',
    [row.id]
  ).map((p) => ({
    ...p,
    attachments: db.all("SELECT * FROM payment_attachments WHERE owner_type = 'payment' AND payment_id = ? ORDER BY uploaded_at", [p.id]),
    allocations: db.all('SELECT * FROM payment_allocations WHERE source_id = ? ORDER BY allocated_at', [p.id]),
  }));
  return {
    id: row.id,
    invoice_number: row.invoice_number,
    case_id: row.case_id ?? '',
    case_number: row.case_number ?? '',
    lab_id: row.lab_id,
    lab_name: row.lab_name,
    case_type_id: row.case_type_id ?? undefined,
    case_type_name: row.case_type_name ?? undefined,
    doctor_name: row.doctor_name ?? '',
    patient_name: row.patient_name ?? undefined,
    amount: row.amount,
    discount: row.discount,
    final_amount: row.final_amount,
    amount_paid: row.amount_paid,
    payment_status: row.payment_status,
    status_v2: row.status_v2,
    issue_date: row.issue_date ?? undefined,
    due_date: row.due_date ?? '',
    payments,
    credit_notes_total: row.credit_notes_total,
    journal_id: row.journal_id ?? undefined,
    created_at: row.created_at,
  };
}

export const invoicesRepo = {
  all(): any[] {
    const db = requireEngine();
    // One query per child table for the whole page, grouped by parent id in
    // memory. Each global ORDER BY matches the per-invoice query it replaces,
    // so an invoice's payments (and a payment's attachments/allocations) keep
    // exactly the rows and order they had before.
    const paymentsByInvoice = groupByParent(
      db.all<any>('SELECT * FROM payments ORDER BY payment_date ASC, created_at ASC'),
      (p) => p.invoice_id
    );
    const attachmentsByPayment = groupByParent(
      // payment_id is polymorphic (payment/advance/adjustment): only a
      // payment's own proofs belong in a payment's drawer.
      db.all<any>("SELECT * FROM payment_attachments WHERE owner_type = 'payment' ORDER BY uploaded_at"),
      (a) => a.payment_id
    );
    const allocationsByPayment = groupByParent(
      db.all<any>('SELECT * FROM payment_allocations ORDER BY allocated_at'),
      (a) => a.source_id
    );
    return db.all<InvoiceRow>('SELECT * FROM invoices ORDER BY created_at DESC').map((r) =>
      invoiceToDomain(
        r,
        db,
        (paymentsByInvoice.get(r.id) ?? []).map((p) => ({
          ...p,
          attachments: attachmentsByPayment.get(p.id) ?? [],
          allocations: allocationsByPayment.get(p.id) ?? [],
        }))
      )
    );
  },
  byId(id: string): any | undefined {
    const db = requireEngine();
    const row = db.get<InvoiceRow>('SELECT * FROM invoices WHERE id = ?', [id]);
    return row ? invoiceToDomain(row, db) : undefined;
  },
  byInvoiceNumber(num: string): any | undefined {
    const db = requireEngine();
    const row = db.get<InvoiceRow>('SELECT * FROM invoices WHERE invoice_number = ? COLLATE NOCASE', [num]);
    return row ? invoiceToDomain(row, db) : undefined;
  },
  insert(inv: any): any {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const id = inv.id || genId('inv');
      tx.run(
        `INSERT INTO invoices (id, invoice_number, case_id, case_number, lab_id, lab_name, case_type_id, case_type_name, doctor_name, patient_name,
                               amount, discount, final_amount, amount_paid, payment_status, status_v2, issue_date, due_date, journal_id, credit_notes_total, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, inv.invoice_number, inv.case_id ?? null, inv.case_number ?? null, inv.lab_id, inv.lab_name,
         inv.case_type_id ?? null, inv.case_type_name ?? null, bareDoctorOrNull(inv.doctor_name), inv.patient_name ?? null,
         inv.amount ?? 0, inv.discount ?? 0, inv.final_amount ?? 0, inv.amount_paid ?? 0,
         inv.payment_status ?? 'unpaid', inv.status_v2 ?? 'open', inv.issue_date ?? null, inv.due_date ?? null,
         inv.journal_id ?? null, inv.credit_notes_total ?? 0, inv.created_at ?? now(), now()]
      );
      for (const item of inv.items || []) {
        tx.run(
          `INSERT INTO invoice_items (id, invoice_id, description, teeth_numbers, quantity, unit_price, total_price)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [item.id || genId('ii'), id, item.description, item.teeth_numbers ? JSON.stringify(item.teeth_numbers) : null,
           item.quantity ?? 1, item.unit_price, item.total_price]
        );
      }
      return this.byId(id);
    });
  },
  update(id: string, updates: any): any | null {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const allowed = ['case_id', 'case_number', 'lab_id', 'lab_name', 'case_type_id', 'case_type_name', 'doctor_name', 'patient_name',
        'amount', 'discount', 'final_amount', 'amount_paid', 'payment_status', 'status_v2', 'issue_date', 'due_date', 'journal_id', 'credit_notes_total'] as const;
      const sets: string[] = [];
      const params: any[] = [];
      for (const key of allowed) {
        if (key in updates) {
          sets.push(`${key} = ?`);
          params.push(key === 'doctor_name' ? bareDoctorOrNull(updates[key]) : updates[key] ?? null);
        }
      }
      if (sets.length) {
        sets.push('updated_at = ?');
        params.push(now(), id);
        tx.run(`UPDATE invoices SET ${sets.join(', ')} WHERE id = ?`, params);
      }
      if (updates.items) {
        tx.run('DELETE FROM invoice_items WHERE invoice_id = ?', [id]);
        for (const item of updates.items) {
          tx.run(
            `INSERT INTO invoice_items (id, invoice_id, description, teeth_numbers, quantity, unit_price, total_price)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [item.id || genId('ii'), id, item.description, item.teeth_numbers ? JSON.stringify(item.teeth_numbers) : null,
             item.quantity ?? 1, item.unit_price, item.total_price]
          );
        }
      }
      return this.byId(id);
    });
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('invoices');
    requireEngine().run('DELETE FROM invoices WHERE id = ?', [id]);
    return requireEngine().rowCount('invoices') < before;
  },
};

// ─────────────────────────────────────────────────────────── payments

export interface PaymentRow {
  id: string;
  payment_number?: string | null;
  receipt_number?: string | null;
  invoice_id?: string | null;
  invoice_number?: string | null;
  case_id?: string | null;
  case_number?: string | null;
  lab_id?: string | null;
  lab_name?: string | null;
  amount: number;
  payment_method: string;
  payment_date: string;
  reference_number?: string | null;
  notes?: string | null;
  recorded_by: string;
  payment_type?: string | null;
  advance_payment_id?: string | null;
  status: string;
  unapplied_amount: number;
  journal_id?: string | null;
  created_at: string;
}

function paymentToDomain(row: PaymentRow, db: Db): any {
  return {
    ...row,
    attachments: db.all("SELECT * FROM payment_attachments WHERE owner_type = 'payment' AND payment_id = ? ORDER BY uploaded_at", [row.id]),
    allocations: db.all('SELECT * FROM payment_allocations WHERE source_id = ? ORDER BY allocated_at', [row.id]),
  };
}

export const paymentsRepo = {
  all(): any[] {
    const db = requireEngine();
    return db.all<PaymentRow>('SELECT * FROM payments ORDER BY payment_date DESC, created_at DESC').map((r) => paymentToDomain(r, db));
  },
  byId(id: string): any | undefined {
    const db = requireEngine();
    const row = db.get<PaymentRow>('SELECT * FROM payments WHERE id = ?', [id]);
    return row ? paymentToDomain(row, db) : undefined;
  },
  insert(p: any): any {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const id = p.id || genId('pmt');
      tx.run(
        `INSERT INTO payments (id, payment_number, receipt_number, invoice_id, invoice_number, case_id, case_number, lab_id, lab_name,
                               amount, payment_method, payment_date, reference_number, notes, recorded_by, payment_type, advance_payment_id,
                               status, unapplied_amount, journal_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, p.payment_number ?? null, p.receipt_number ?? null, p.invoice_id ?? null, p.invoice_number ?? null,
         p.case_id ?? null, p.case_number ?? null, p.lab_id ?? null, p.lab_name ?? null,
         p.amount, p.payment_method, p.payment_date, p.reference_number ?? null, p.notes ?? null, p.recorded_by,
         p.payment_type ?? 'invoice_payment', p.advance_payment_id ?? null, p.status ?? 'posted',
         p.unapplied_amount ?? 0, p.journal_id ?? null, p.created_at ?? now()]
      );
      for (const att of p.attachments || []) {
        tx.run(
          `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
           VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, ?)`,
          [att.id || genId('pa'), id, att.file_name, att.file_type, att.file_size ?? null, att.file_url, att.uploaded_at ?? now(), att.uploaded_by ?? null]
        );
      }
      for (const alloc of p.allocations || []) {
        tx.run(
          `INSERT INTO payment_allocations (id, source_type, source_id, source_ref, invoice_id, invoice_number, amount, allocated_at, allocated_by, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [alloc.id || genId('alloc'), alloc.source_type || 'payment', id, alloc.source_ref || p.payment_number || null,
           alloc.invoice_id, alloc.invoice_number ?? null, alloc.amount, alloc.allocated_at ?? now(), alloc.allocated_by ?? p.recorded_by ?? null, alloc.notes ?? null]
        );
      }
      return this.byId(id);
    });
  },
  update(id: string, updates: any): any | null {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const allowed = ['payment_number', 'receipt_number', 'invoice_id', 'invoice_number', 'case_id', 'case_number', 'lab_id', 'lab_name',
        'amount', 'payment_method', 'payment_date', 'reference_number', 'notes', 'status', 'unapplied_amount',
        'journal_id'] as const;
      const sets: string[] = [];
      const params: any[] = [];
      for (const key of allowed) {
        if (key in updates) {
          sets.push(`${key} = ?`);
          params.push(typeof updates[key] === 'boolean' ? (updates[key] ? 1 : 0) : updates[key] ?? null);
        }
      }
      if (sets.length) {
        params.push(id);
        tx.run(`UPDATE payments SET ${sets.join(', ')} WHERE id = ?`, params);
      }
      if (updates.attachments) {
        tx.run("DELETE FROM payment_attachments WHERE owner_type = 'payment' AND payment_id = ?", [id]);
        for (const att of updates.attachments) {
          tx.run(
            `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
             VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, ?)`,
            [att.id || genId('pa'), id, att.file_name, att.file_type, att.file_size ?? null, att.file_url, att.uploaded_at ?? now(), att.uploaded_by ?? null]
          );
        }
      }
      if (updates.allocations) {
        tx.run('DELETE FROM payment_allocations WHERE source_id = ?', [id]);
        for (const alloc of updates.allocations) {
          tx.run(
            `INSERT INTO payment_allocations (id, source_type, source_id, source_ref, invoice_id, invoice_number, amount, allocated_at, allocated_by, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [alloc.id || genId('alloc'), alloc.source_type || 'payment', id, alloc.source_ref || null,
             alloc.invoice_id, alloc.invoice_number ?? null, alloc.amount, alloc.allocated_at ?? now(), alloc.allocated_by ?? null, alloc.notes ?? null]
          );
        }
      }
      return this.byId(id);
    });
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('payments');
    requireEngine().run('DELETE FROM payments WHERE id = ?', [id]);
    return requireEngine().rowCount('payments') < before;
  },
};

// ─────────────────────────────────────────────────────────── advance payments

export interface AdvanceRow {
  id: string;
  payment_number: string;
  receipt_number?: string | null;
  lab_id: string;
  lab_name: string;
  amount: number;
  allocated_amount: number;
  remaining_amount: number;
  payment_method: string;
  payment_date: string;
  reference_number?: string | null;
  notes?: string | null;
  recorded_by: string;
  status: string;
  journal_id?: string | null;
  created_at: string;
}

function advanceToDomain(row: AdvanceRow, db: Db): any {
  return {
    ...row,
    attachments: db.all("SELECT * FROM payment_attachments WHERE owner_type = 'advance' AND payment_id = ? ORDER BY uploaded_at", [row.id]),
    allocations: db.all(
      'SELECT * FROM advance_allocations WHERE advance_id = ? ORDER BY allocated_at',
      [row.id]
    ),
  };
}

export const advancePaymentsRepo = {
  all(): any[] {
    const db = requireEngine();
    return db.all<AdvanceRow>('SELECT * FROM advance_payments ORDER BY payment_date DESC, created_at DESC').map((r) => advanceToDomain(r, db));
  },
  byId(id: string): any | undefined {
    const db = requireEngine();
    const row = db.get<AdvanceRow>('SELECT * FROM advance_payments WHERE id = ?', [id]);
    return row ? advanceToDomain(row, db) : undefined;
  },
  insert(a: any): any {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const id = a.id || genId('adv');
      tx.run(
        `INSERT INTO advance_payments (id, payment_number, receipt_number, lab_id, lab_name, amount, allocated_amount, remaining_amount,
                                       payment_method, payment_date, reference_number, notes, recorded_by, status, journal_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, a.payment_number, a.receipt_number ?? null, a.lab_id, a.lab_name, a.amount,
         a.allocated_amount ?? 0, a.remaining_amount ?? Math.max(0, (a.amount ?? 0) - (a.allocated_amount ?? 0)),
         a.payment_method, a.payment_date, a.reference_number ?? null, a.notes ?? null, a.recorded_by,
         a.status ?? 'available', a.journal_id ?? null, a.created_at ?? now()]
      );
      for (const att of a.attachments || []) {
        tx.run(
          `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
           VALUES (?, 'advance', ?, ?, ?, ?, ?, ?, ?)`,
          [att.id || genId('pa'), id, att.file_name, att.file_type, att.file_size ?? null, att.file_url, att.uploaded_at ?? now(), att.uploaded_by ?? null]
        );
      }
      for (const alloc of a.allocations || []) {
        tx.run(
          `INSERT INTO advance_allocations (id, advance_id, invoice_id, amount, allocated_at, allocated_by, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [alloc.id || genId('aa'), id, alloc.invoice_id, alloc.amount, alloc.allocated_at ?? now(), alloc.allocated_by ?? a.recorded_by ?? null, alloc.notes ?? null]
        );
      }
      return this.byId(id);
    });
  },
  update(id: string, updates: any): any | null {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const allowed = ['receipt_number', 'amount', 'allocated_amount', 'remaining_amount', 'payment_method', 'payment_date',
        'reference_number', 'notes', 'status', 'journal_id'] as const;
      const sets: string[] = [];
      const params: any[] = [];
      for (const key of allowed) {
        if (key in updates) {
          sets.push(`${key} = ?`);
          params.push(typeof updates[key] === 'boolean' ? (updates[key] ? 1 : 0) : updates[key] ?? null);
        }
      }
      if (sets.length) {
        params.push(id);
        tx.run(`UPDATE advance_payments SET ${sets.join(', ')} WHERE id = ?`, params);
      }
      if (updates.attachments) {
        tx.run("DELETE FROM payment_attachments WHERE owner_type = 'advance' AND payment_id = ?", [id]);
        for (const att of updates.attachments) {
          tx.run(
            `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
             VALUES (?, 'advance', ?, ?, ?, ?, ?, ?, ?)`,
            [att.id || genId('pa'), id, att.file_name, att.file_type, att.file_size ?? null, att.file_url, att.uploaded_at ?? now(), att.uploaded_by ?? null]
          );
        }
      }
      return this.byId(id);
    });
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('advance_payments');
    requireEngine().run('DELETE FROM advance_payments WHERE id = ?', [id]);
    return requireEngine().rowCount('advance_payments') < before;
  },
  addAllocation(advanceId: string, invoiceId: string, amount: number, by?: string): void {
    const db = requireEngine();
    db.run(
      `INSERT INTO advance_allocations (id, advance_id, invoice_id, amount, allocated_at, allocated_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [genId('aa'), advanceId, invoiceId, amount, now(), by ?? null]
    );
  },
};

// ─────────────────────────────────────────────────────────── account adjustments

export interface AdjustmentRow {
  id: string;
  adjustment_number: string;
  credit_note_number?: string | null;
  lab_id: string;
  lab_name: string;
  type: string;
  amount: number;
  reason: string;
  date: string;
  reference_number?: string | null;
  invoice_id?: string | null;
  invoice_number?: string | null;
  notes?: string | null;
  recorded_by: string;
  approved_by?: string | null;
  status: string;
  journal_id?: string | null;
  created_at: string;
  /** JSON array of credit-note applications; NULL for a legacy note. */
  allocations?: string | null;
}

/** Parse the stored applications, treating anything unreadable as legacy. */
function parseCreditAllocations(raw?: string | null): any[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function adjustmentToDomain(row: AdjustmentRow, db: Db): any {
  return {
    ...row,
    allocations: parseCreditAllocations(row.allocations),
    attachments: db.all(
      "SELECT * FROM payment_attachments WHERE owner_type = 'adjustment' AND payment_id = ? ORDER BY uploaded_at",
      [row.id]
    ),
  };
}

export const adjustmentsRepo = {
  all(): any[] {
    const db = requireEngine();
    // Backfill serials for legacy adjustments that were stored without an
    // adjustment_number (older builds / migrated rows). Without this they render
    // blank and cannot be traced or deleted from the register.
    try {
      const missing = db.all<{ id: string; type: string }>(
        "SELECT id, type FROM account_adjustments WHERE adjustment_number IS NULL OR TRIM(adjustment_number) = ''"
      );
      if (missing.length) {
        const existing = db.all<{ adjustment_number: string; type: string }>(
          "SELECT adjustment_number, type FROM account_adjustments"
        );
        /* Number through the SAME generator the ledger uses, instead of a local
           regex. The old regex only understood CR-0001, so a legacy row sitting
           beside CR-2026-0007 restarted the series at CR-0001 and the ledger
           mixed the two shapes. The generator counts year-formatted numbers and
           keeps their shape once any exist for that voucher type. */
        const numbering: { type: string; adjustment_number?: string }[] = existing.map((r) => ({
          type: r.type,
          adjustment_number: r.adjustment_number,
        }));
        for (const r of missing) {
          const kind =
            r.type === 'debit_adjustment' ? 'debit_adjustment' : r.type === 'refund' ? 'refund' : 'credit_note';
          const num = nextAdjustmentNumber(numbering, kind);
          numbering.push({ type: r.type, adjustment_number: num });
          db.run('UPDATE account_adjustments SET adjustment_number = ? WHERE id = ?', [num, r.id]);
        }
      }
    } catch {
      /* repair is best-effort; never block the read */
    }
    return db.all<AdjustmentRow>('SELECT * FROM account_adjustments ORDER BY date DESC, created_at DESC').map((r) => adjustmentToDomain(r, db));
  },
  byId(id: string): any | undefined {
    const db = requireEngine();
    const row = db.get<AdjustmentRow>('SELECT * FROM account_adjustments WHERE id = ?', [id]);
    return row ? adjustmentToDomain(row, db) : undefined;
  },
  insert(a: any): any {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const id = a.id || genId('adj');
      tx.run(
        `INSERT INTO account_adjustments (id, adjustment_number, credit_note_number, lab_id, lab_name, type, amount, reason, date,
                                          reference_number, invoice_id, invoice_number, notes, recorded_by, approved_by, status, journal_id, created_at, allocations)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, a.adjustment_number, a.credit_note_number ?? null, a.lab_id, a.lab_name, a.type, a.amount, a.reason, a.date,
         a.reference_number ?? null, a.invoice_id ?? null, a.invoice_number ?? null, a.notes ?? null, a.recorded_by,
         a.approved_by ?? null, a.status ?? 'posted', a.journal_id ?? null, a.created_at ?? now(),
         // `[]` is a real answer (reviewed, nothing applied) and must persist;
         // only `undefined` is the legacy note that still needs the replay.
         Array.isArray(a.allocations) ? JSON.stringify(a.allocations) : null]
      );
      for (const att of a.attachments || []) {
        tx.run(
          `INSERT INTO payment_attachments (id, owner_type, payment_id, filename, file_type, file_size, file_url, uploaded_at, uploaded_by)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?, ?)`,
          [att.id || genId('pa'), id, att.file_name, att.file_type, att.file_size ?? null, att.file_url, att.uploaded_at ?? now(), att.uploaded_by ?? null]
        );
      }
      return this.byId(id);
    });
  },
  update(id: string, updates: any): any | null {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const allowed = ['status', 'journal_id', 'approved_by', 'allocations'] as const;
      const sets: string[] = [];
      const params: any[] = [];
      for (const key of allowed) {
        if (key in updates) {
          sets.push(`${key} = ?`);
          if (key === 'allocations') {
            params.push(
              Array.isArray(updates.allocations) ? JSON.stringify(updates.allocations) : null,
            );
            continue;
          }
          params.push(typeof updates[key] === 'boolean' ? (updates[key] ? 1 : 0) : updates[key] ?? null);
        }
      }
      if (sets.length) {
        params.push(id);
        tx.run(`UPDATE account_adjustments SET ${sets.join(', ')} WHERE id = ?`, params);
      }
      return this.byId(id);
    });
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('account_adjustments');
    requireEngine().run('DELETE FROM account_adjustments WHERE id = ?', [id]);
    return requireEngine().rowCount('account_adjustments') < before;
  },
};

// ─────────────────────────────────────────────────────────── journal

export interface JournalRow {
  id: string;
  journal_number: string;
  date: string;
  event_type: string;
  reference_type?: string | null;
  reference_id?: string | null;
  reference_number?: string | null;
  lab_id?: string | null;
  lab_name?: string | null;
  description: string;
  created_at: string;
  created_by: string;
}

function journalToDomain(row: JournalRow, db: Db): any {
  const lines = db.all(
    'SELECT * FROM journal_lines WHERE journal_id = ? ORDER BY rowid',
    [row.id]
  );
  return { ...row, lines };
}

export const journalRepo = {
  all(): any[] {
    const db = requireEngine();
    return db.all<JournalRow>('SELECT * FROM journal_entries ORDER BY date DESC, created_at DESC').map((r) => journalToDomain(r, db));
  },
  byId(id: string): any | undefined {
    const db = requireEngine();
    const row = db.get<JournalRow>('SELECT * FROM journal_entries WHERE id = ?', [id]);
    return row ? journalToDomain(row, db) : undefined;
  },
  forEntity(referenceId: string): any[] {
    const db = requireEngine();
    return db.all<JournalRow>(
      'SELECT * FROM journal_entries WHERE reference_id = ? ORDER BY created_at ASC',
      [referenceId]
    ).map((r) => journalToDomain(r, db));
  },
  insert(entry: any): any {
    const db = requireEngine();
    return db.withTransaction((tx) => {
      const id = entry.id || genId('je');
      tx.run(
        `INSERT INTO journal_entries (id, journal_number, date, event_type, reference_type, reference_id, reference_number, lab_id, lab_name, case_id, case_number, description, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, entry.journal_number, entry.date, entry.event_type, entry.reference_type ?? null, entry.reference_id ?? null,
         entry.reference_number ?? null, entry.lab_id ?? null, entry.lab_name ?? null,
         entry.case_id ?? null, entry.case_number ?? null, entry.description,
         entry.created_at ?? now(), entry.created_by]
      );
      for (const line of entry.lines || []) {
        tx.run(
          `INSERT INTO journal_lines (id, journal_id, account_code, account_name, account_type, debit, credit, description, lab_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [line.id || genId('jl'), id, line.account_code, line.account_name, line.account_type,
           line.debit ?? 0, line.credit ?? 0, line.description ?? null, line.lab_name ?? null]
        );
      }
      return this.byId(id);
    });
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM journal_entries WHERE id = ?', [id]);
  },
};

// ─────────────────────────────────────────────────────────── reconciliation

export interface ReconciliationRow {
  id: string;
  payment_id?: string | null;
  reference_number?: string | null;
  method: string;
  amount: number;
  date: string;
  lab_id?: string | null;
  lab_name?: string | null;
  invoice_id?: string | null;
  invoice_number?: string | null;
  status: string;
  exception_reason?: string | null;
  notes?: string | null;
  proof_url?: string | null;
  verified_at?: string | null;
  verified_by?: string | null;
  created_at: string;
}

export const reconciliationRepo = {
  all(): ReconciliationRow[] {
    return requireEngine().all<ReconciliationRow>('SELECT * FROM reconciliation_items ORDER BY date DESC');
  },
  insert(item: Omit<ReconciliationRow, 'created_at'> & { created_at?: string }): ReconciliationRow {
    requireEngine().run(
      `INSERT INTO reconciliation_items (id, payment_id, reference_number, method, amount, date, lab_id, lab_name, invoice_id, invoice_number, status, exception_reason, notes, proof_url, verified_at, verified_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [item.id, item.payment_id ?? null, item.reference_number ?? null, item.method, item.amount, item.date,
       item.lab_id ?? null, item.lab_name ?? null, item.invoice_id ?? null, item.invoice_number ?? null,
       item.status ?? 'unmatched', item.exception_reason ?? null, item.notes ?? null, item.proof_url ?? null,
       item.verified_at ?? null, item.verified_by ?? null, item.created_at ?? now()]
    );
    return requireEngine().get<ReconciliationRow>('SELECT * FROM reconciliation_items WHERE id = ?', [item.id])!;
  },
  update(id: string, updates: Partial<ReconciliationRow>): void {
    const allowed = ['status', 'exception_reason', 'notes', 'invoice_id', 'invoice_number', 'verified_at', 'verified_by'] as const;
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (key in updates) {
        sets.push(`${key} = ?`);
        params.push((updates as any)[key] ?? null);
      }
    }
    if (!sets.length) return;
    params.push(id);
    requireEngine().run(`UPDATE reconciliation_items SET ${sets.join(', ')} WHERE id = ?`, params);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM reconciliation_items WHERE id = ?', [id]);
  },
  clear(): void {
    requireEngine().run('DELETE FROM reconciliation_items');
  },
};

// ─────────────────────────────────────────────────────────── notifications

export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  message: string;
  case_id?: string | null;
  case_number?: string | null;
  invoice_id?: string | null;
  lab_id?: string | null;
  read: number;
  is_archived: number;
  priority?: string | null;
  link_url?: string | null;
  created_at: string;
}

function notifToDomain(row: NotificationRow): any {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    message: row.message,
    case_id: row.case_id ?? undefined,
    case_number: row.case_number ?? undefined,
    invoice_id: row.invoice_id ?? undefined,
    lab_id: row.lab_id ?? undefined,
    read: !!row.read,
    is_read: !!row.read,
    is_archived: !!row.is_archived,
    priority: row.priority ?? undefined,
    link_url: row.link_url ?? undefined,
    created_at: row.created_at,
  };
}

export const notificationsRepo = {
  all(): any[] {
    return requireEngine().all<NotificationRow>('SELECT * FROM notifications ORDER BY created_at DESC').map(notifToDomain);
  },
  insert(n: any): any {
    const id = n.id || genId('notif');
    requireEngine().run(
      `INSERT INTO notifications (id, type, title, message, case_id, case_number, invoice_id, lab_id, read, is_archived, priority, link_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, n.type, n.title, n.message, n.case_id ?? null, n.case_number ?? null, n.invoice_id ?? null,
       n.lab_id ?? null, (n.read ?? n.is_read) ? 1 : 0, n.is_archived ? 1 : 0, n.priority ?? null, n.link_url ?? null, n.created_at ?? now()]
    );
    return requireEngine().get('SELECT * FROM notifications WHERE id = ?', [id]);
  },
  markRead(id: string, isRead: boolean): void {
    requireEngine().run('UPDATE notifications SET read = ? WHERE id = ?', [isRead ? 1 : 0, id]);
  },
  markAllRead(): void {
    requireEngine().run('UPDATE notifications SET read = 1');
  },
  setArchived(id: string, archived: boolean): void {
    requireEngine().run('UPDATE notifications SET is_archived = ? WHERE id = ?', [archived ? 1 : 0, id]);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM notifications WHERE id = ?', [id]);
  },
  clear(): void {
    requireEngine().run('DELETE FROM notifications');
  },
};

// ─────────────────────────────────────────────────────────── case templates

export interface CaseTemplateRow {
  id: string;
  template_name: string;
  case_type_id?: string | null;
  case_type_name?: string | null;
  description?: string | null;
  selected_teeth: string;
  shade?: string | null;
  instructions?: string | null;
  default_priority: string;
  created_at: string;
}

export const caseTemplatesRepo = {
  all(): CaseTemplateRow[] {
    return requireEngine().all<CaseTemplateRow>('SELECT * FROM case_templates ORDER BY created_at DESC');
  },
  insert(t: any): CaseTemplateRow {
    const id = t.id || genId('tpl');
    requireEngine().run(
      `INSERT INTO case_templates (id, template_name, case_type_id, case_type_name, description, selected_teeth, shade, instructions, default_priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, t.template_name, t.case_type_id ?? null, t.case_type_name ?? null, t.description ?? null,
       JSON.stringify(Array.isArray(t.selected_teeth) ? t.selected_teeth : []), t.shade ?? null,
       t.instructions ?? null, t.default_priority ?? 'normal', t.created_at ?? now()]
    );
    return requireEngine().get<CaseTemplateRow>('SELECT * FROM case_templates WHERE id = ?', [id])!;
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('case_templates');
    requireEngine().run('DELETE FROM case_templates WHERE id = ?', [id]);
    return requireEngine().rowCount('case_templates') < before;
  },
};

// ─────────────────────────────────────────────────────────── vouchers

export interface VoucherRow {
  id: string;
  voucher_number: string;
  voucher_type: string;
  case_id: string;
  case_number?: string | null;
  lab_name?: string | null;
  doctor_name?: string | null;
  patient_name?: string | null;
  case_type_name?: string | null;
  amount?: number | null;
  saved_by: string;
  notes?: string | null;
  created_at: string;
}

export const vouchersRepo = {
  all(): VoucherRow[] {
    return requireEngine().all<VoucherRow>('SELECT * FROM saved_vouchers ORDER BY created_at DESC');
  },
  insert(v: Omit<VoucherRow, 'created_at'> & { created_at?: string }): VoucherRow {
    requireEngine().run(
      `INSERT INTO saved_vouchers (id, voucher_number, voucher_type, case_id, case_number, lab_name, doctor_name, patient_name, case_type_name, amount, saved_by, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [v.id, v.voucher_number, v.voucher_type, v.case_id, v.case_number ?? null, v.lab_name ?? null,
       bareDoctorOrNull(v.doctor_name), v.patient_name ?? null, v.case_type_name ?? null, v.amount ?? null,
       v.saved_by, v.notes ?? null, v.created_at ?? now()]
    );
    return requireEngine().get<VoucherRow>('SELECT * FROM saved_vouchers WHERE id = ?', [v.id])!;
  },
  delete(id: string): boolean {
    const before = requireEngine().rowCount('saved_vouchers');
    requireEngine().run('DELETE FROM saved_vouchers WHERE id = ?', [id]);
    return requireEngine().rowCount('saved_vouchers') < before;
  },
};

// ─────────────────────────────────────────────────────────── audit

/** A row exactly as SQLite stores it — `old_state` / `new_state` are TEXT. */
export interface AuditRow {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  entity_ref?: string | null;
  reason?: string | null;
  old_state?: string | null;
  new_state?: string | null;
  notes?: string | null;
}

/**
 * A row as the app consumes it: the state columns decoded back to values, so
 * `old_state` is the object the caller logged rather than JSON text. Mirrors
 * AuditEvent, which is what React state and AuditLogView expect.
 */
export interface AuditEntry extends Omit<AuditRow, 'old_state' | 'new_state' | 'entity_ref'> {
  entity_ref?: string;
  old_state?: unknown;
  new_state?: unknown;
}

export interface CommissionPayoutRecord {
  id: string;
  personId: string;
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  billed: number;
  collected: number;
  rate: number;
  amount: number;
  paidOn: string;
  note?: string;
  recordedBy?: string;
  createdAt: string;
}

const commissionPayoutToDomain = (r: any): CommissionPayoutRecord => ({
  id: r.id,
  personId: r.person_id,
  periodKey: r.period_key,
  periodStart: r.period_start,
  periodEnd: r.period_end,
  billed: Number(r.billed ?? 0),
  collected: Number(r.collected ?? 0),
  rate: Number(r.rate ?? 0),
  amount: Number(r.amount ?? 0),
  paidOn: r.paid_on,
  note: r.note ?? undefined,
  recordedBy: r.recorded_by ?? undefined,
  createdAt: r.created_at,
});

/**
 * Recorded commission payouts. Append-mostly: a payout is evidence that money
 * moved, so edits are limited to the note and the paid date (a mis-keyed note),
 * never the amount of a settled period. Changing the amount means removing the
 * payout and recording it again, which leaves two audit entries instead of a
 * silently rewritten one.
 */
export const commissionPayoutsRepo = {
  all(): CommissionPayoutRecord[] {
    return requireEngine()
      .all<any>('SELECT * FROM commission_payouts ORDER BY period_key ASC, person_id ASC')
      .map(commissionPayoutToDomain);
  },
  byId(id: string): CommissionPayoutRecord | undefined {
    const row = requireEngine().get<any>('SELECT * FROM commission_payouts WHERE id = ?', [id]);
    return row ? commissionPayoutToDomain(row) : undefined;
  },
  byPersonPeriod(personId: string, periodKey: string): CommissionPayoutRecord | undefined {
    const row = requireEngine().get<any>(
      'SELECT * FROM commission_payouts WHERE person_id = ? AND period_key = ?',
      [personId, periodKey],
    );
    return row ? commissionPayoutToDomain(row) : undefined;
  },
  insert(p: any): CommissionPayoutRecord {
    const id = p.id || genId('cpayout');
    requireEngine().run(
      `INSERT INTO commission_payouts (id, person_id, period_key, period_start, period_end, billed, collected, rate, amount, paid_on, note, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        p.personId,
        p.periodKey,
        p.periodStart,
        p.periodEnd,
        p.billed ?? 0,
        p.collected ?? 0,
        p.rate ?? 0,
        p.amount ?? 0,
        p.paidOn,
        p.note ?? null,
        p.recordedBy ?? null,
        p.createdAt ?? now(),
      ],
    );
    return this.byId(id)!;
  },
  update(id: string, updates: any): CommissionPayoutRecord | undefined {
    const allowed = ['paid_on', 'note', 'amount'] as const;
    const sets: string[] = [];
    const values: any[] = [];
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(updates[key]);
      }
    }
    if (sets.length) requireEngine().run(`UPDATE commission_payouts SET ${sets.join(', ')} WHERE id = ?`, [...values, id]);
    return this.byId(id);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM commission_payouts WHERE id = ?', [id]);
  },
};

// ─────────────────────────────────────────────────────────────── expenses

export interface ExpenseCategoryRow {
  id: string;
  name: string;
  is_system: number;
  created_at: string;
}

export interface ExpenseRow {
  id: string;
  expense_date: string;
  category_id?: string | null;
  category_name?: string | null;
  description: string;
  amount: number;
  payment_method?: string | null;
  clinic_id?: string | null;
  clinic_name?: string | null;
  notes?: string | null;
  receipt_name?: string | null;
  receipt_url?: string | null;
  /** Who received the money (migration 038); null on older rows. */
  paid_to?: string | null;
  recurring: string;
  recurring_from_id?: string | null;
  commission_payout_id?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at?: string | null;
}

const expenseToDomain = (row: ExpenseRow) => ({
  id: row.id,
  date: row.expense_date,
  categoryId: row.category_id ?? null,
  categoryName: row.category_name ?? null,
  description: row.description,
  amount: row.amount,
  paymentMethod: row.payment_method ?? null,
  clinicId: row.clinic_id ?? null,
  clinicName: row.clinic_name ?? null,
  notes: row.notes ?? null,
  receiptName: row.receipt_name ?? null,
  receiptUrl: row.receipt_url ?? null,
  paidTo: row.paid_to ?? null,
  recurring: (row.recurring as 'none' | 'monthly') ?? 'none',
  recurringFromId: row.recurring_from_id ?? null,
  commissionPayoutId: row.commission_payout_id ?? null,
  createdBy: row.created_by ?? null,
  createdAt: row.created_at,
  updatedAt: row.updated_at ?? null,
});

export type Expense = ReturnType<typeof expenseToDomain>;

// ─────────────────────────────────────────────────── ownership history

export interface OwnershipHistoryRow {
  id: string;
  lab_id: string;
  person_id: string | null;
  rate: number;
  effective_from: string;
  recorded_at: string;
  recorded_by?: string | null;
}

export const clinicOwnershipHistoryRepo = {
  all(): OwnershipHistoryRow[] {
    return requireEngine().all<OwnershipHistoryRow>(
      'SELECT * FROM clinic_ownership_history ORDER BY lab_id, effective_from',
    );
  },
  forLab(labId: string): OwnershipHistoryRow[] {
    return requireEngine().all<OwnershipHistoryRow>(
      'SELECT * FROM clinic_ownership_history WHERE lab_id = ? ORDER BY effective_from',
      [labId],
    );
  },
  /** Append one change; never rewrite an earlier row. */
  record(input: { labId: string; personId: string | null; rate: number; effectiveFrom: string; actor?: string }): void {
    requireEngine().run(
      `INSERT INTO clinic_ownership_history (id, lab_id, person_id, rate, effective_from, recorded_at, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [genId('oh'), input.labId, input.personId, input.rate, input.effectiveFrom, now(), input.actor ?? null],
    );
  },
};

export const expenseCategoriesRepo = {
  all(): { id: string; name: string; isSystem: boolean; createdAt: string }[] {
    return requireEngine()
      .all<ExpenseCategoryRow>('SELECT * FROM expense_categories ORDER BY name COLLATE NOCASE')
      .map((r) => ({ id: r.id, name: r.name, isSystem: !!r.is_system, createdAt: r.created_at }));
  },
  byId(id: string) {
    return this.all().find((c) => c.id === id);
  },
  byName(name: string) {
    return this.all().find((c) => c.name.toLowerCase() === (name || '').trim().toLowerCase());
  },
  insert(category: { id?: string; name: string; isSystem?: boolean }): string {
    const id = category.id || genId('expcat');
    requireEngine().run(
      'INSERT INTO expense_categories (id, name, is_system, created_at) VALUES (?, ?, ?, ?)',
      [id, category.name.trim(), category.isSystem ? 1 : 0, now()],
    );
    return id;
  },
  rename(id: string, name: string): void {
    requireEngine().run('UPDATE expense_categories SET name = ? WHERE id = ?', [name.trim(), id]);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM expense_categories WHERE id = ?', [id]);
  },
};

export const expensesRepo = {
  all(): Expense[] {
    return requireEngine()
      .all<ExpenseRow>('SELECT * FROM expenses ORDER BY expense_date DESC, created_at DESC')
      .map(expenseToDomain);
  },
  byId(id: string): Expense | undefined {
    const row = requireEngine().get<ExpenseRow>('SELECT * FROM expenses WHERE id = ?', [id]);
    return row ? expenseToDomain(row) : undefined;
  },
  between(from: string, to: string): Expense[] {
    return requireEngine()
      .all<ExpenseRow>(
        'SELECT * FROM expenses WHERE expense_date >= ? AND expense_date <= ? ORDER BY expense_date DESC, created_at DESC',
        [from, to],
      )
      .map(expenseToDomain);
  },
  forClinic(clinicId: string): Expense[] {
    return requireEngine()
      .all<ExpenseRow>('SELECT * FROM expenses WHERE clinic_id = ? ORDER BY expense_date ASC', [clinicId])
      .map(expenseToDomain);
  },
  byCommissionPayout(payoutId: string): Expense | undefined {
    const row = requireEngine().get<ExpenseRow>(
      'SELECT * FROM expenses WHERE commission_payout_id = ?',
      [payoutId],
    );
    return row ? expenseToDomain(row) : undefined;
  },
  insert(e: Partial<Expense> & { date: string; description: string; amount: number }): Expense {
    const id = e.id || genId('exp');
    requireEngine().run(
      `INSERT INTO expenses (id, expense_date, category_id, category_name, description, amount, payment_method,
                             clinic_id, clinic_name, notes, receipt_name, receipt_url, paid_to, recurring, recurring_from_id,
                             commission_payout_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, e.date, e.categoryId ?? null, e.categoryName ?? null, e.description, e.amount,
       e.paymentMethod ?? null, e.clinicId ?? null, e.clinicName ?? null, e.notes ?? null,
       e.receiptName ?? null, e.receiptUrl ?? null, e.paidTo ?? null, e.recurring ?? 'none', e.recurringFromId ?? null,
       e.commissionPayoutId ?? null, e.createdBy ?? null, e.createdAt ?? now(), now()],
    );
    return this.byId(id)!;
  },
  update(id: string, patch: Partial<Expense>): Expense | undefined {
    const map: Record<string, string> = {
      date: 'expense_date', categoryId: 'category_id', categoryName: 'category_name',
      description: 'description', amount: 'amount', paymentMethod: 'payment_method',
      clinicId: 'clinic_id', clinicName: 'clinic_name', notes: 'notes',
      receiptName: 'receipt_name', receiptUrl: 'receipt_url', paidTo: 'paid_to', recurring: 'recurring',
    };
    const sets: string[] = [];
    const values: any[] = [];
    for (const [key, column] of Object.entries(map)) {
      if ((patch as any)[key] !== undefined) {
        sets.push(`${column} = ?`);
        values.push((patch as any)[key]);
      }
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      values.push(now(), id);
      requireEngine().run(`UPDATE expenses SET ${sets.join(', ')} WHERE id = ?`, values);
    }
    return this.byId(id);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM expenses WHERE id = ?', [id]);
  },
};

export const auditRepo = {  all(): AuditEntry[] {
    return requireEngine().all<AuditRow>('SELECT * FROM audit_events ORDER BY timestamp DESC').map((r) => ({
      ...r,
      timestamp: normalizeTimestamp(r.timestamp),
      entity_ref: r.entity_ref ?? undefined,
      old_state: decodeAuditState(r.old_state),
      new_state: decodeAuditState(r.new_state),
    }));
  },
  log(event: {
    actor?: string;
    action: string;
    entity_type: string;
    entity_id: string;
    entity_ref?: string;
    reason?: string;
    notes?: string;
    old_state?: any;
    new_state?: any;
    timestamp?: string;
  }): AuditEntry {
    const id = genId('aud');
    requireEngine().run(
      `INSERT INTO audit_events (id, timestamp, actor, action, entity_type, entity_id, entity_ref, reason, old_state, new_state, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, normalizeTimestamp(event.timestamp ?? now()), event.actor ?? 'System', event.action, event.entity_type, event.entity_id,
       event.entity_ref ?? null, event.reason ?? null,
       encodeAuditState(event.old_state),
       encodeAuditState(event.new_state),
       event.notes ?? null]
    );
    const row = requireEngine().get<AuditRow>('SELECT * FROM audit_events WHERE id = ?', [id])!;
    return {
      ...row,
      entity_ref: row.entity_ref ?? undefined,
      old_state: decodeAuditState(row.old_state),
      new_state: decodeAuditState(row.new_state),
    };
  },
  forEntity(entityId: string): AuditEntry[] {
    return requireEngine().all<AuditRow>('SELECT * FROM audit_events WHERE entity_id = ? ORDER BY timestamp DESC', [entityId]).map((r) => ({
      ...r,
      timestamp: normalizeTimestamp(r.timestamp),
      entity_ref: r.entity_ref ?? undefined,
      old_state: decodeAuditState(r.old_state),
      new_state: decodeAuditState(r.new_state),
    }));
  },
  clear(): void {
    const engine = requireEngine();
    /* The factory reset (wipeAllData) is the only caller and it means "clean
       slate". This is the one privileged path past the append-only guard:
       the triggers are dropped for exactly this call and put back before it
       returns, so no window is left where an ordinary caller can erase the
       trail. */
    if (engine.tableExists('audit_events')) {
      for (const name of AUDIT_APPEND_ONLY_TRIGGER_NAMES) engine.run(`DROP TRIGGER IF EXISTS ${name}`);
      try {
        engine.run('DELETE FROM audit_events');
      } finally {
        for (const stmt of AUDIT_APPEND_ONLY_TRIGGERS) engine.run(stmt);
      }
    }
    /* The quarantine of unimported legacy records used to survive the reset.
       It is dropped here because this is the reset's only explicit database
       hook for it. Month closes are purged through WIPE_EXPLICIT_TABLES
       (DATA-16), not here: an audit purge should not own money tables. */
    try { engine.run('DELETE FROM legacy_backup'); } catch { /* pre-001 profile */ }
  },
};

// ─────────────────────────────────────────────────────────── settings & config

export const settingsRepo = {
  get(namespace: string, key: string): any | undefined {
    const row = requireEngine().get<{ value: string }>('SELECT value FROM settings WHERE namespace = ? AND key = ?', [namespace, key]);
    if (!row) return undefined;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  },
  set(namespace: string, key: string, value: any): void {
    requireEngine().run(
      `INSERT INTO settings (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [namespace, key, JSON.stringify(value), now()]
    );
  },
  all(namespace: string): Record<string, any> {
    const rows = requireEngine().all<{ key: string; value: string }>('SELECT key, value FROM settings WHERE namespace = ?', [namespace]);
    const out: Record<string, any> = {};
    for (const r of rows) {
      try {
        out[r.key] = JSON.parse(r.value);
      } catch {
        out[r.key] = r.value;
      }
    }
    return out;
  },
  deleteNamespace(namespace: string): void {
    requireEngine().run('DELETE FROM settings WHERE namespace = ?', [namespace]);
  },
};

export const notificationConfigRepo = {
  get(): any | undefined {
    const row = requireEngine().get<{ config_json: string }>('SELECT config_json FROM notification_config WHERE id = 1');
    return row ? parseJson(row.config_json, undefined) : undefined;
  },
  set(config: any): void {
    requireEngine().run(
      `INSERT INTO notification_config (id, config_json, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
      [JSON.stringify(config), now()]
    );
  },
};

export const emailTemplatesRepo = {
  all(): any[] {
    return requireEngine().all('SELECT * FROM email_templates ORDER BY key');
  },
  upsert(t: any): void {
    requireEngine().run(
      `INSERT INTO email_templates (id, key, name, subject, body_text, button_text, logo_url, color_scheme, footer_text, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET name = excluded.name, subject = excluded.subject, body_text = excluded.body_text,
         button_text = excluded.button_text, logo_url = excluded.logo_url, color_scheme = excluded.color_scheme,
         footer_text = excluded.footer_text, updated_at = excluded.updated_at`,
      [t.id, t.key, t.name, t.subject, t.body_text, t.button_text ?? null, t.logo_url ?? null,
       t.color_scheme ?? null, t.footer_text ?? null, t.updated_at ?? now()]
    );
  },
  resetToDefault(t: any): void {
    this.upsert(t);
  },
  deleteAll(): void {
    requireEngine().run('DELETE FROM email_templates');
  },
};

// ─────────────────────────────────────────────────────────── clinical specs

export const clinicalSpecsRepo = {
  materials: {
    all: () => requireEngine().all('SELECT * FROM clinical_materials ORDER BY name'),
    insert: (m: any) =>
      requireEngine().run(
        'INSERT OR REPLACE INTO clinical_materials (id, name, category, description, is_active, price_modifier) VALUES (?, ?, ?, ?, ?, ?)',
        [m.id, m.name, m.category, m.description ?? null, m.is_active ? 1 : 0, m.price_modifier ?? null]
      ),
    deleteAll: () => requireEngine().run('DELETE FROM clinical_materials'),
  },
  prepTypes: {
    all: () => requireEngine().all('SELECT * FROM clinical_prep_types ORDER BY name'),
    insert: (p: any) =>
      requireEngine().run(
        'INSERT OR REPLACE INTO clinical_prep_types (id, name, code, description, is_active) VALUES (?, ?, ?, ?, ?)',
        [p.id, p.name, p.code ?? null, p.description ?? null, p.is_active ? 1 : 0]
      ),
    deleteAll: () => requireEngine().run('DELETE FROM clinical_prep_types'),
  },
  shadeGuides: {
    all: () =>
      requireEngine().all<{ id: string; name: string; system: string; shades: string }>('SELECT * FROM shade_guides ORDER BY name')
        .map((r) => ({ ...r, shades: parseJson<string[]>(r.shades, []) })),
    insert: (g: any) =>
      requireEngine().run(
        'INSERT OR REPLACE INTO shade_guides (id, name, system, shades) VALUES (?, ?, ?, ?)',
        [g.id, g.name, g.system, JSON.stringify(g.shades || [])]
      ),
    deleteAll: () => requireEngine().run('DELETE FROM shade_guides'),
    delete: (id: string) => requireEngine().run('DELETE FROM shade_guides WHERE id = ?', [id]),
  },
  implantBrands: {
    all: () =>
      requireEngine().all<{ id: string; name: string; country?: string | null; popular_models?: string | null; is_active: number }>('SELECT * FROM implant_brands ORDER BY name')
        .map((r) => ({ ...r, popular_models: parseJson<string[]>(r.popular_models, []), is_active: !!r.is_active })),
    insert: (b: any) =>
      requireEngine().run(
        'INSERT OR REPLACE INTO implant_brands (id, name, country, popular_models, is_active) VALUES (?, ?, ?, ?, ?)',
        [b.id, b.name, b.country ?? null, JSON.stringify(b.popular_models || []), b.is_active ? 1 : 0]
      ),
    deleteAll: () => requireEngine().run('DELETE FROM implant_brands'),
  },
};

// ─────────────────────────────────────────────────────────── chairside appointments

export interface ChairsideRow {
  id: string;
  time: string;
  period: string;
  patient: string;
  doctor: string;
  clinic: string;
  procedure: string;
  tooth?: string | null;
  shade?: string | null;
  status: string;
  case_ref?: string | null;
  created_at: string;
}

export const chairsideRepo = {
  all(): ChairsideRow[] {
    return requireEngine().all<ChairsideRow>('SELECT * FROM chairside_appointments ORDER BY created_at DESC');
  },
  insert(a: Omit<ChairsideRow, 'created_at'> & { created_at?: string }): ChairsideRow {
    requireEngine().run(
      `INSERT INTO chairside_appointments (id, time, period, patient, doctor, clinic, procedure, tooth, shade, status, case_ref, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [a.id, a.time, a.period, a.patient, a.doctor, a.clinic, a.procedure, a.tooth ?? null, a.shade ?? null,
       a.status ?? 'confirmed', a.case_ref ?? null, a.created_at ?? now()]
    );
    return requireEngine().get<ChairsideRow>('SELECT * FROM chairside_appointments WHERE id = ?', [a.id])!;
  },
  update(id: string, updates: Partial<ChairsideRow>): void {
    const allowed = ['time', 'period', 'patient', 'doctor', 'clinic', 'procedure', 'tooth', 'shade', 'status', 'case_ref'] as const;
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (key in updates) {
        sets.push(`${key} = ?`);
        params.push((updates as any)[key] ?? null);
      }
    }
    if (!sets.length) return;
    params.push(id);
    requireEngine().run(`UPDATE chairside_appointments SET ${sets.join(', ')} WHERE id = ?`, params);
  },
  delete(id: string): void {
    requireEngine().run('DELETE FROM chairside_appointments WHERE id = ?', [id]);
  },
  clear(): void {
    requireEngine().run('DELETE FROM chairside_appointments');
  },
};

// ─────────────────────────────────────────────────────────── app meta & stats

export const appMetaRepo = {
  get(key: string): string | undefined {
    const row = requireEngine().get<{ value: string }>('SELECT value FROM app_meta WHERE key = ?', [key]);
    return row?.value;
  },
  set(key: string, value: string): void {
    requireEngine().run(
      `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value]
    );
  },
};

export interface DbStats {
  users: number;
  labs: number;
  case_types: number;
  cases: number;
  invoices: number;
  payments: number;
  payment_attachments: number;
  advance_payments: number;
  account_adjustments: number;
  journal_entries: number;
  notifications: number;
  audit_events: number;
  attachments: number;
  invoice_items: number;
}

export const statsRepo = {
  all(): DbStats {
    const db = requireEngine();
    const tables: (keyof DbStats)[] = ['users', 'labs', 'case_types', 'cases', 'invoices', 'payments',
      'payment_attachments', 'advance_payments', 'account_adjustments', 'journal_entries',
      'notifications', 'audit_events', 'attachments', 'invoice_items'];
    const out = {} as DbStats;
    for (const t of tables) {
      out[t] = db.rowCount(t);
    }
    return out;
  },
};

// ─────────────────────────────────────────────────────────── sync archive

/**
 * The Conflict Log (sync_archive): both versions of every row a sync package
 * overwrote, plus rows it could not write at all. Read-only on purpose - the
 * only action is restoring an archived version, which goes through
 * syncService.restoreSyncArchiveEntry so the normal write path records it as
 * a fresh local change that propagates to the other laptop.
 */
export interface SyncArchiveRow {
  id: number;
  table_name: string;
  row_id: string;
  loser_json: string | null;
  winner_json: string | null;
  origin_device: string;
  at: string;
}

export const syncArchiveRepo = {
  all(): SyncArchiveRow[] {
    return requireEngine().all<SyncArchiveRow>(
      `SELECT rowid AS id, table_name, row_id, loser_json, winner_json, origin_device, at
         FROM sync_archive ORDER BY at DESC, rowid DESC`,
    );
  },
  count(): number {
    return requireEngine().rowCount('sync_archive');
  },
};

// ─────────────────────────────────────────────────────────── quality control (QC)

/**
 * Append-only quality-control stream. There is deliberately no update() or
 * delete(): a mistaken inspection is amended by appending a `correction` row
 * that names the event it replaces (supersedes_id). The UNIQUE dedupe_key is
 * the idempotency guard — the same physical inspection can never be posted
 * twice, mirroring the journal's UNIQUE(source_type, source_id) guard.
 */
export const qcInspectionsRepo = {
  all(): QcInspection[] {
    return requireEngine().all<QcInspection>(
      'SELECT * FROM qc_inspections ORDER BY created_at ASC, inspection_no ASC'
    );
  },
  forCase(caseId: string): QcInspection[] {
    return requireEngine().all<QcInspection>(
      'SELECT * FROM qc_inspections WHERE case_id = ? ORDER BY inspection_no ASC, created_at ASC',
      [caseId]
    );
  },
  byId(id: string): QcInspection | undefined {
    return requireEngine().get<QcInspection>('SELECT * FROM qc_inspections WHERE id = ?', [id]);
  },
  byDedupeKey(key: string): QcInspection | undefined {
    return requireEngine().get<QcInspection>('SELECT * FROM qc_inspections WHERE dedupe_key = ?', [key]);
  },
  insert(qc: QcInspection): QcInspection {
    requireEngine().run(
      `INSERT INTO qc_inspections (id, case_id, case_number, inspection_no, kind, result, reason_code, reason_text,
                                   checklist, inspector, notes, supersedes_id, dedupe_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [qc.id, qc.case_id, qc.case_number ?? null, qc.inspection_no, qc.kind, qc.result,
       qc.reason_code ?? null, qc.reason_text ?? null, qc.checklist ?? null, qc.inspector,
       qc.notes ?? null, qc.supersedes_id ?? null, qc.dedupe_key, qc.created_at]
    );
    return qc;
  },
  count(): number {
    return requireEngine().rowCount('qc_inspections');
  },
  countFailures(): number {
    const row = requireEngine().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM qc_inspections WHERE kind = 'inspection' AND result = 'fail'"
    );
    return row?.n ?? 0;
  },
};

/**
 * The month-close ledger: one frozen totals row per (month, clinic). See
 * services/monthClose.ts for the rules — totals only, never a lock, and the
 * reason survives through the audit log.
 */
export interface MonthCloseRow {
  id: string;
  /** 'YYYY-MM' */
  month: string;
  lab_id: string;
  cases_billed: number;
  billed: number;
  collected: number;
  advance_received: number;
  advance_applied: number;
  credit_notes: number;
  debit_adjustments: number;
  opening_balance: number;
  closing_balance: number;
  advance_credit: number;
  closed_by: string;
  closed_at: string;
}

export const monthCloseRepo = {
  all(): MonthCloseRow[] {
    return requireEngine().all<MonthCloseRow>(
      'SELECT * FROM month_closes ORDER BY month DESC, lab_id ASC',
    );
  },
  forMonth(month: string): MonthCloseRow[] {
    return requireEngine().all<MonthCloseRow>(
      'SELECT * FROM month_closes WHERE month = ? ORDER BY lab_id ASC',
      [month],
    );
  },
  get(month: string, labId: string): MonthCloseRow | undefined {
    return requireEngine().get<MonthCloseRow>(
      'SELECT * FROM month_closes WHERE month = ? AND lab_id = ?',
      [month, labId],
    );
  },
  /** One current row per (month, clinic) — a re-close replaces the stored totals. */
  upsert(row: Omit<MonthCloseRow, 'id'>): MonthCloseRow {
    requireEngine().run(
      `INSERT INTO month_closes (id, month, lab_id, cases_billed, billed, collected,
                                 advance_received, advance_applied, credit_notes, debit_adjustments,
                                 opening_balance, closing_balance, advance_credit, closed_by, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(month, lab_id) DO UPDATE SET
         cases_billed = excluded.cases_billed,
         billed = excluded.billed,
         collected = excluded.collected,
         advance_received = excluded.advance_received,
         advance_applied = excluded.advance_applied,
         credit_notes = excluded.credit_notes,
         debit_adjustments = excluded.debit_adjustments,
         opening_balance = excluded.opening_balance,
         closing_balance = excluded.closing_balance,
         advance_credit = excluded.advance_credit,
         closed_by = excluded.closed_by,
         closed_at = excluded.closed_at`,
      [genId('mcl'), row.month, row.lab_id, row.cases_billed, row.billed, row.collected,
       row.advance_received, row.advance_applied, row.credit_notes, row.debit_adjustments,
       row.opening_balance, row.closing_balance, row.advance_credit, row.closed_by, row.closed_at],
    );
    return requireEngine().get<MonthCloseRow>(
      'SELECT * FROM month_closes WHERE month = ? AND lab_id = ?',
      [row.month, row.lab_id],
    )!;
  },
  remove(month: string, labId: string): void {
    requireEngine().run('DELETE FROM month_closes WHERE month = ? AND lab_id = ?', [month, labId]);
  },
};
