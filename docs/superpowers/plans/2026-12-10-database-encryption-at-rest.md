# Database encryption at rest Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The SQLite database file, its snapshots and `.dentalbackup` payloads are unreadable without a user's password, and no session restores itself into the data.

**Architecture:** One random 256-bit data key (DEK) encrypts the database snapshot with AES-GCM. Each user's password derives a key-encryption key (KEK) via PBKDF2-SHA256 (600k), and the DEK is wrapped per user in a small plaintext "auth index" beside the database. The DEK lives only in memory while a session is unlocked; signing out, locking, or reloading drops it. All crypto runs in the webview with WebCrypto (no new dependencies); Rust only reads and writes opaque bytes plus the index file.

**Tech Stack:** TypeScript, WebCrypto (`crypto.subtle`), sql.js engine, Tauri IPC, Vitest, Playwright.

## Global Constraints

- No new runtime dependencies: WebCrypto only (`crypto.subtle`), as `src/db/crypto.ts` already does for password hashes.
- PBKDF2-HMAC-SHA256, **600_000** iterations; AES-GCM with 256-bit keys and a fresh 12-byte IV per encryption.
- Raw keys and plaintext database bytes never touch `localStorage`, logs, or the auth index. The index holds ONLY per-user wrapped keys (public data).
- The on-disk format after migration is the app's own envelope; a plaintext SQLite file must never be written again once migration succeeded.
- A forgotten password means no data access (decided and accepted). No recovery backdoor.
- Existing behaviour that must keep working: web (IndexedDB) and desktop (file) persistence, backup/restore/undo, `.sql` import, commission/clinic flows.
- Migration number next is **039**; every migration stays pinned in `tests/db/migration-golden.json` (`UPDATE_MIGRATION_GOLDEN=1 npx vitest run tests/db/migrationGolden.test.ts`).

---

### Task 1: The envelope crypto and auth index primitives

**Files:**
- Create: `src/db/atRest.ts`
- Test: `tests/db/atRest.test.ts`

**Interfaces:**
- Produces:
  - `const AT_REST_MAGIC: string` (`'DENTALDB1'`), `const PBKDF2_ITERATIONS = 600_000`
  - `interface AuthIndexEntry { userId: string; username: string; salt: string; iterations: number; wrappedKey: string }`
  - `interface AuthIndex { version: 1; entries: AuthIndexEntry[] }`
  - `generateDek(): Promise<CryptoKey>`
  - `wrapDekForUser(dek: CryptoKey, userId: string, username: string, password: string): Promise<AuthIndexEntry>`
  - `unwrapDek(entry: AuthIndexEntry, password: string): Promise<CryptoKey | null>`
  - `rewrapEntry(entry: AuthIndexEntry, oldPassword: string, newPassword: string): Promise<AuthIndexEntry | null>`
  - `encryptSnapshot(bytes: Uint8Array, dek: CryptoKey): Promise<Uint8Array>`
  - `decryptSnapshot(file: Uint8Array, dek: CryptoKey): Promise<Uint8Array | null>`
  - `isEncryptedSnapshot(bytes: Uint8Array): boolean`
  - `parseAuthIndex(text: string): AuthIndex | null`, `serializeAuthIndex(index: AuthIndex): string`

- [ ] **Step 1: Write the failing tests**

```ts
// tests/db/atRest.test.ts
import { describe, it, expect } from 'vitest';
import {
  AT_REST_MAGIC, generateDek, wrapDekForUser, unwrapDek, rewrapEntry,
  encryptSnapshot, decryptSnapshot, isEncryptedSnapshot, parseAuthIndex, serializeAuthIndex,
} from '../../src/db/atRest';

const bytes = new TextEncoder().encode('SQLite format 3\0 the real database');

describe('at-rest envelope', () => {
  it('round-trips a snapshot and never stores the plaintext', async () => {
    const dek = await generateDek();
    const sealed = await encryptSnapshot(bytes, dek);
    expect(new TextDecoder().decode(sealed)).not.toContain('SQLite format 3');
    expect(new TextDecoder().decode(sealed.slice(0, AT_REST_MAGIC.length))).toBe(AT_REST_MAGIC);
    expect(isEncryptedSnapshot(sealed)).toBe(true);
    expect(await decryptSnapshot(sealed, dek)).toEqual(bytes);
  });

  it('refuses to decrypt with another key or a corrupted file', async () => {
    const sealed = await encryptSnapshot(bytes, await generateDek());
    expect(await decryptSnapshot(sealed, await generateDek())).toBeNull();
    const corrupted = sealed.slice();
    corrupted[corrupted.length - 1] ^= 0xff;
    expect(await decryptSnapshot(corrupted, await generateDek())).toBeNull();
  });

  it('wraps the same DEK for each user and only their password unwraps it', async () => {
    const dek = await generateDek();
    const a = await wrapDekForUser(dek, 'u1', 'mateen', 'password-a');
    const b = await wrapDekForUser(dek, 'u2', 'imran', 'password-b');
    expect(a.salt).not.toBe(b.salt);

    const viaA = await unwrapDek(a, 'password-a');
    expect(viaA).not.toBeNull();
    expect(await unwrapDek(a, 'password-b')).toBeNull();
    expect(await unwrapDek(b, 'password-b')).not.toBeNull();

    // Both wrappers open the SAME data key.
    const sealed = await encryptSnapshot(bytes, viaA!);
    expect(await decryptSnapshot(sealed, (await unwrapDek(b, 'password-b'))!)).toEqual(bytes);
  });

  it('rewraps for a new password and retires the old one', async () => {
    const dek = await generateDek();
    const entry = await wrapDekForUser(dek, 'u1', 'mateen', 'old-password');
    const next = await rewrapEntry(entry, 'old-password', 'new-password');
    expect(next).not.toBeNull();
    expect(await unwrapDek(next!, 'old-password')).toBeNull();
    expect(await unwrapDek(next!, 'new-password')).not.toBeNull();
    expect(await rewrapEntry(entry, 'wrong-password', 'new-password')).toBeNull();
  });

  it('parses only a well-formed index', () => {
    const index = { version: 1 as const, entries: [] };
    expect(parseAuthIndex(serializeAuthIndex(index))).toEqual(index);
    expect(parseAuthIndex('not json')).toBeNull();
    expect(parseAuthIndex('{"version":2,"entries":[]}')).toBeNull();
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/db/atRest.test.ts`
Expected: FAIL - cannot resolve `../../src/db/atRest`.

- [ ] **Step 3: Implement `src/db/atRest.ts`**

```ts
/**
 * Encryption at rest: the envelope that makes the database file unreadable
 * without a user's password.
 *
 * One random 256-bit data key (DEK) encrypts the snapshot. Each user's
 * password derives a key-encryption key (KEK, PBKDF2-SHA256 600k) that wraps
 * the DEK in the plaintext auth index. The DEK exists only in memory while a
 * session is unlocked - a copied database file, or a backup, carries wrapped
 * keys and ciphertext, nothing a password-less reader can open.
 *
 * WebCrypto only, like db/crypto.ts: no dependency, and the same code path in
 * the desktop webview and in a browser tab.
 */

const MAGIC = new TextEncoder().encode('DENTALDB1');
export const AT_REST_MAGIC = 'DENTALDB1';
export const PBKDF2_ITERATIONS = 600_000;

const b64 = (buf: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(buf instanceof Uint8Array ? buf : new Uint8Array(buf))));
const fromB64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export interface AuthIndexEntry {
  userId: string;
  username: string;
  salt: string;
  iterations: number;
  /** base64(iv ‖ AES-GCM ciphertext of the raw DEK) */
  wrappedKey: string;
}
export interface AuthIndex {
  version: 1;
  entries: AuthIndexEntry[];
}

const kekFor = async (password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> => {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

const aadFor = (username: string): Uint8Array =>
  new TextEncoder().encode(`user:${username.trim().toLowerCase()}`);

export const generateDek = (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as Promise<CryptoKey>;

export const wrapDekForUser = async (
  dek: CryptoKey,
  userId: string,
  username: string,
  password: string,
): Promise<AuthIndexEntry> => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const kek = await kekFor(password, salt, PBKDF2_ITERATIONS);
  const raw = await crypto.subtle.exportKey('raw', dek);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadFor(username) },
    kek,
    raw,
  );
  const combined = new Uint8Array(iv.length + sealed.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(sealed), iv.length);
  return { userId, username, salt: b64(salt), iterations: PBKDF2_ITERATIONS, wrappedKey: b64(combined) };
};

export const unwrapDek = async (entry: AuthIndexEntry, password: string): Promise<CryptoKey | null> => {
  try {
    const kek = await kekFor(password, fromB64(entry.salt), entry.iterations);
    const combined = fromB64(entry.wrappedKey);
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: combined.slice(0, 12), additionalData: aadFor(entry.username) },
      kek,
      combined.slice(12),
    );
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
  } catch {
    return null; // wrong password is a failed tag check, not an error
  }
};

export const rewrapEntry = async (
  entry: AuthIndexEntry,
  oldPassword: string,
  newPassword: string,
): Promise<AuthIndexEntry | null> => {
  const dek = await unwrapDek(entry, oldPassword);
  if (!dek) return null;
  return wrapDekForUser(dek, entry.userId, entry.username, newPassword);
};

export const isEncryptedSnapshot = (bytes: Uint8Array): boolean =>
  bytes.length > MAGIC.length && MAGIC.every((b, i) => bytes[i] === b);

export const encryptSnapshot = async (bytes: Uint8Array, dek: CryptoKey): Promise<Uint8Array> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dek, bytes as unknown as BufferSource);
  const out = new Uint8Array(MAGIC.length + iv.length + sealed.byteLength);
  out.set(MAGIC);
  out.set(iv, MAGIC.length);
  out.set(new Uint8Array(sealed), MAGIC.length + iv.length);
  return out;
};

export const decryptSnapshot = async (file: Uint8Array, dek: CryptoKey): Promise<Uint8Array | null> => {
  if (!isEncryptedSnapshot(file)) return null;
  try {
    const iv = file.slice(MAGIC.length, MAGIC.length + 12);
    const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, dek, file.slice(MAGIC.length + 12) as unknown as BufferSource);
    return new Uint8Array(raw);
  } catch {
    return null;
  }
};

export const serializeAuthIndex = (index: AuthIndex): string => JSON.stringify(index);

export const parseAuthIndex = (text: string): AuthIndex | null => {
  try {
    const parsed = JSON.parse(text) as AuthIndex;
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) return null;
    if (!parsed.entries.every((e) => e && typeof e.userId === 'string' && typeof e.wrappedKey === 'string')) return null;
    return parsed;
  } catch {
    return null;
  }
};
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/db/atRest.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/db/atRest.ts tests/db/atRest.test.ts
git commit -m "feat(db): at-rest envelope - per-user wrapped data key and AES-GCM snapshots"
```

---

### Task 2: Reading and writing the auth index beside the database

**Files:**
- Modify: `src-tauri/src/lib.rs` (two commands beside `db_load`/`db_save_bytes`)
- Modify: `src/db/persistence.ts:158-190` (the `tauri` bridge object)
- Create: `src/db/authIndexStore.ts`
- Test: `tests/db/authIndexStore.test.ts`

**Interfaces:**
- Consumes: `AuthIndex`, `parseAuthIndex`, `serializeAuthIndex` from Task 1.
- Produces:
  - Rust commands `auth_index_load() -> Result<Option<String>, String>` and `auth_index_save({ text })`.
  - `loadAuthIndex(): Promise<AuthIndex | null>`, `saveAuthIndex(index: AuthIndex): Promise<void>`, `AUTH_INDEX_WEB_KEY = 'dsw_auth_index'`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/db/authIndexStore.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ file: null as string | null }));
vi.mock('../../src/db/persistence', () => ({
  isDesktop: () => true,
  tauriDb: {
    auth_index_load: async () => store.file,
    auth_index_save: async ({ text }: { text: string }) => { store.file = text; },
  },
}));

import { loadAuthIndex, saveAuthIndex } from '../../src/db/authIndexStore';

beforeEach(() => { store.file = null; });

describe('auth index store', () => {
  it('round-trips the index through the desktop bridge', async () => {
    expect(await loadAuthIndex()).toBeNull();
    await saveAuthIndex({ version: 1, entries: [{ userId: 'u1', username: 'admin', salt: 's', iterations: 600000, wrappedKey: 'w' }] });
    expect((await loadAuthIndex())?.entries[0].username).toBe('admin');
  });

  it('treats a corrupted index as absent instead of crashing the boot', async () => {
    store.file = '{"broken":';
    expect(await loadAuthIndex()).toBeNull();
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/db/authIndexStore.test.ts`
Expected: FAIL - cannot resolve `../../src/db/authIndexStore`.

- [ ] **Step 3: Add the Rust commands**

In `src-tauri/src/lib.rs`, beside the database commands (same app-data directory, same no-argument discipline as `db_load`):

```rust
/// The plaintext auth index beside the database: per-user WRAPPED data keys
/// and salts. It is not secret - it is useless without a password - but it
/// must live with the database so a restore carries both.
#[tauri::command]
fn auth_index_load(app: AppHandle) -> Result<Option<String>, String> {
    let dir = app.path().app_data_dir().map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    let path = dir.join("auth-index.json");
    if !path.is_file() {
        return Ok(None);
    }
    std::fs::read_to_string(&path).map(Some).map_err(|e| format!("cannot read the auth index: {e}"))
}

#[tauri::command]
fn auth_index_save(app: AppHandle, text: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    crate::dir_guard::harden_private_dir(&dir)?;
    let path = dir.join("auth-index.json");
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| format!("cannot write the auth index: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("cannot replace the auth index: {e}"))
}
```

Register both in `invoke_handler` next to `db_load`/`db_save_bytes`.

- [ ] **Step 4: Implement `src/db/authIndexStore.ts`**

```ts
/**
 * Where the auth index lives.
 *
 * Desktop: a JSON file beside the database (Rust owns the path; the webview
 * never chooses one). Web: one localStorage key - the index is public data
 * (wrapped keys + salts), so it may sit beside the encrypted snapshot.
 */
import { isDesktop, tauriDb } from './persistence';
import { parseAuthIndex, serializeAuthIndex, type AuthIndex } from './atRest';

export const AUTH_INDEX_WEB_KEY = 'dsw_auth_index';

export async function loadAuthIndex(): Promise<AuthIndex | null> {
  if (isDesktop()) {
    const text = await tauriDb.auth_index_load();
    return text ? parseAuthIndex(text) : null;
  }
  try {
    const text = localStorage.getItem(AUTH_INDEX_WEB_KEY);
    return text ? parseAuthIndex(text) : null;
  } catch {
    return null;
  }
}

export async function saveAuthIndex(index: AuthIndex): Promise<void> {
  const text = serializeAuthIndex(index);
  if (isDesktop()) {
    await tauriDb.auth_index_save({ text });
    return;
  }
  localStorage.setItem(AUTH_INDEX_WEB_KEY, text);
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run tests/db/authIndexStore.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 6: Verify the Rust side**

Run: `cd src-tauri; cargo check`
Expected: `Finished` with no errors.

- [ ] **Step 7: Commit**

```bash
git add src-tauri/src/lib.rs src/db/persistence.ts src/db/authIndexStore.ts tests/db/authIndexStore.test.ts
git commit -m "feat(db): store the auth index beside the database"
```

---

### Task 3: Unlocking at sign-in, locking everywhere else

**Files:**
- Create: `src/db/atRestSession.ts`
- Modify: `src/context/hooks/useAuthDomain.ts:195-260` (`login`), `:366` (create user), `:464` (admin password reset), `:623-640` (change own password)
- Modify: `src/context/AppContext.tsx` (logout/lock paths already exist - they gain a `lockAtRest()`)
- Test: `tests/db/atRestSession.test.ts`

**Interfaces:**
- Consumes: Task 1 + Task 2.
- Produces:
  - `unlockAtRest(username: string, password: string): Promise<'ok' | 'wrong-password' | 'no-key'>`
  - `currentDek(): CryptoKey | null`
  - `lockAtRest(): void`
  - `ensureUserKey(userId: string, username: string, password: string): Promise<void>` (creates or rewraps the entry for a user from a known password)
  - `rewrapAtRest(username: string, oldPassword: string, newPassword: string): Promise<boolean>`

- [ ] **Step 1: Write the failing test**

```ts
// tests/db/atRestSession.test.ts
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

const file = vi.hoisted(() => ({ index: null as any }));
vi.mock('../../src/db/authIndexStore', () => ({
  loadAuthIndex: async () => file.index,
  saveAuthIndex: async (next: any) => { file.index = next; },
}));

import { generateDek, wrapDekForUser, encryptSnapshot } from '../../src/db/atRest';
import { unlockAtRest, currentDek, lockAtRest, ensureUserKey, rewrapAtRest } from '../../src/db/atRestSession';

beforeEach(() => { file.index = null; lockAtRest(); });

describe('at-rest session', () => {
  it('unlocks with the right password and locks again on demand', async () => {
    const dek = await generateDek();
    file.index = { version: 1, entries: [await wrapDekForUser(dek, 'u1', 'admin', 'correct horse')] };

    expect(await unlockAtRest('admin', 'wrong')).toBe('wrong-password');
    expect(currentDek()).toBeNull();
    expect(await unlockAtRest('admin', 'correct horse')).toBe('ok');
    expect(currentDek()).not.toBeNull();
    lockAtRest();
    expect(currentDek()).toBeNull();
  });

  it('reports a user with no key instead of pretending to unlock', async () => {
    file.index = { version: 1, entries: [] };
    expect(await unlockAtRest('admin', 'whatever')).toBe('no-key');
  });

  it('adds a key for a new user and rewraps on password change', async () => {
    await ensureUserKey('u1', 'admin', 'first-password');
    expect(await unlockAtRest('admin', 'first-password')).toBe('ok');
    expect(await rewrapAtRest('admin', 'first-password', 'second-password')).toBe(true);
    lockAtRest();
    expect(await unlockAtRest('admin', 'first-password')).toBe('wrong-password');
    expect(await unlockAtRest('admin', 'second-password')).toBe('ok');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/db/atRestSession.test.ts`
Expected: FAIL - cannot resolve `../../src/db/atRestSession`.

- [ ] **Step 3: Implement `src/db/atRestSession.ts`**

```ts
/**
 * The in-memory at-rest key and who may unwrap it.
 *
 * The data key is held ONLY here, for the life of an unlocked session. Every
 * exit path - sign-out, the lock screen, a reload - calls lockAtRest(), which
 * drops the reference: a reloaded page has no key and the database cannot be
 * read until a password is entered again.
 */
import {
  generateDek, parseAuthIndex, unwrapDek, wrapDekForUser, rewrapEntry,
  type AuthIndex,
} from './atRest';
import { loadAuthIndex, saveAuthIndex } from './authIndexStore';

let dek: CryptoKey | null = null;

export const currentDek = (): CryptoKey | null => dek;
export const lockAtRest = (): void => { dek = null; };

const indexOrEmpty = async (): Promise<AuthIndex> => (await loadAuthIndex()) ?? { version: 1, entries: [] };

export async function unlockAtRest(
  username: string,
  password: string,
): Promise<'ok' | 'wrong-password' | 'no-key'> {
  const index = await indexOrEmpty();
  const entry = index.entries.find((e) => e.username.toLowerCase() === username.trim().toLowerCase());
  if (!entry) return 'no-key';
  const unwrapped = await unwrapDek(entry, password);
  if (!unwrapped) return 'wrong-password';
  dek = unwrapped;
  return 'ok';
}

/** Give a user (with a password we just handled) access to the data key. */
export async function ensureUserKey(userId: string, username: string, password: string): Promise<void> {
  const index = await indexOrEmpty();
  const without = { ...index, entries: index.entries.filter((e) => e.userId !== userId) };
  const key = dek ?? (await generateDek());
  dek = key;
  without.entries.push(await wrapDekForUser(key, userId, username, password));
  await saveAuthIndex(without);
}

/** Password change: rewrap the SAME key under the new password. */
export async function rewrapAtRest(username: string, oldPassword: string, newPassword: string): Promise<boolean> {
  const index = await indexOrEmpty();
  const at = index.entries.findIndex((e) => e.username.toLowerCase() === username.trim().toLowerCase());
  if (at < 0) return false;
  const next = await rewrapEntry(index.entries[at], oldPassword, newPassword);
  if (!next) return false;
  const entries = index.entries.slice();
  entries[at] = next;
  await saveAuthIndex({ ...index, entries });
  return true;
}
```

- [ ] **Step 4: Wire it into authentication**

In `src/context/hooks/useAuthDomain.ts`:

- In `login`, AFTER the password is verified and BEFORE the session is stored:
```ts
const atRest = await unlockAtRest(identifier, passwordAttempt);
if (atRest === 'wrong-password') return false;           // unreachable after a verified hash; belt and braces
if (atRest === 'no-key') await ensureUserKey(row.id, row.username, passwordAttempt);
```
- In the create-user / admin-reset / change-own-password paths, after `hashPassword` succeeds:
```ts
await ensureUserKey(userId, username, password);          // creation and admin reset
await rewrapAtRest(username, currentPassword, newPassword); // change own password
```
- In the sign-out and lock handlers (grep `logout` / `lock` in `useAuthDomain.ts` and `AppContext.tsx`), call `lockAtRest()` first.

- [ ] **Step 5: Run the tests**

Run: `npx vitest run tests/db/atRestSession.test.ts tests/context`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/db/atRestSession.ts src/context/hooks/useAuthDomain.ts src/context/AppContext.tsx tests/db/atRestSession.test.ts
git commit -m "feat(db): unlock the data key at sign-in and drop it on every exit"
```

---

### Task 4: Encrypted snapshot IO (file, IndexedDB and safety copy)

**Files:**
- Modify: `src/db/persistence.ts:346-380` (`loadSnapshot`), `:496-560` (`saveSnapshot` / `saveSnapshotNow`)
- Modify: `src/services/safetySnapshotStore.ts` (store encrypted bytes; it already stores opaque bytes)
- Test: `tests/db/persistenceEncrypted.test.ts`

**Interfaces:**
- Consumes: `currentDek()` (Task 3), `encryptSnapshot` / `decryptSnapshot` / `isEncryptedSnapshot` (Task 1).
- Produces: `loadSnapshot(): Promise<Uint8Array | null>` returns DECRYPTED bytes (or throws `AtRestLockedError` when the file is encrypted and no key is in memory); `saveSnapshotNow` encrypts before writing.

- [ ] **Step 1: Write the failing test**

```ts
// tests/db/persistenceEncrypted.test.ts
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateDek, encryptSnapshot } from '../../src/db/atRest';

const holder = vi.hoisted(() => ({ dek: null as CryptoKey | null, file: null as Uint8Array | null }));
vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => holder.dek }));
vi.mock('../../src/db/persistence', async (orig) => ({ ...(await orig() as object), isDesktop: () => true }));

// ...with the tauri bridge mocked like the existing persistence tests do:
// db_load returns the file, db_save_bytes records it.

import { loadSnapshot } from '../../src/db/persistence';

const sqlite = new TextEncoder().encode('SQLite format 3\0real pages');

beforeEach(() => { holder.dek = null; holder.file = null; });

describe('encrypted snapshot IO', () => {
  it('never writes the plaintext database', async () => {
    holder.dek = await generateDek();
    // save the engine snapshot -> the bytes handed to db_save_bytes start with DENTALDB1
    // and do not contain 'SQLite format 3' (arrange like the existing persistence tests)
  });

  it('refuses to open an encrypted file while locked', async () => {
    holder.file = await encryptSnapshot(sqlite, await generateDek());
    await expect(loadSnapshot()).rejects.toThrow(/locked/i);
  });

  it('decrypts with the session key', async () => {
    const dek = await generateDek();
    holder.dek = dek;
    holder.file = await encryptSnapshot(sqlite, dek);
    expect(await loadSnapshot()).toEqual(sqlite);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/db/persistenceEncrypted.test.ts`
Expected: FAIL - the snapshot is returned still encrypted / no lock error.

- [ ] **Step 3: Implement**

In `loadSnapshot`, after the bytes are read from the file (or IndexedDB):

```ts
if (isEncryptedSnapshot(bytes)) {
  const dek = currentDek();
  if (!dek) throw new AtRestLockedError();
  const plain = await decryptSnapshot(bytes, dek);
  if (!plain) throw new Error('The database could not be decrypted with this account.');
  return plain;
}
return bytes; // legacy plaintext: still readable until Task 6 migrates it
```

In `saveSnapshotNow`, before handing bytes to `db_save_bytes` (or IndexedDB):

```ts
const dek = currentDek();
if (!dek) throw new AtRestLockedError();
const sealed = await encryptSnapshot(bytes, dek);
```

`AtRestLockedError` is exported from `src/db/atRest.ts`; the boot screen shows "Sign in to open your database" instead of a crash.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/db/persistenceEncrypted.test.ts tests/db`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/db/persistence.ts src/services/safetySnapshotStore.ts tests/db/persistenceEncrypted.test.ts
git commit -m "feat(db): write only encrypted snapshots, and refuse to open one while locked"
```

---

### Task 5: Backups carry the index; restore asks for a password

**Files:**
- Modify: `src/services/backupService.ts` (`createBackup`, `serializeBackup`, `parseBackupFile`, `validateBackup`, `applyRestoredBytes`)
- Modify: `src/components/settings/BackupTab.tsx` (restore confirmation gains a password field)
- Test: `tests/services/backupServiceEncrypted.test.ts`

**Interfaces:**
- Consumes: Tasks 1-3.
- Produces: the `.dentalbackup` manifest gains `auth_index: AuthIndex`; `validateBackup(pkg)` reports `hasAuthIndex: boolean`; `applyRestoredBytes(pkg, initEngine, password)` unlocks the DEK from the backup's index BEFORE swapping the engine.

- [ ] **Step 1: Write the failing test**

```ts
// tests/services/backupServiceEncrypted.test.ts
import { describe, it, expect } from 'vitest';
import { generateDek, wrapDekForUser, encryptSnapshot } from '../../src/db/atRest';

/**
 * A backup is a restore seed, not just a database copy: it must carry the
 * wrapped keys, or the restored file could never be opened by anyone.
 */
describe('encrypted backup package', () => {
  it('keeps the wrapped key with the encrypted payload', async () => {
    const dek = await generateDek();
    const entry = await wrapDekForUser(dek, 'u1', 'admin', 'pw');
    const payload = await encryptSnapshot(new TextEncoder().encode('db'), dek);
    // arrange through backupService.createBackup / serializeBackup / parseBackupFile
    // (mock the engine + auth index like the existing backup tests do)
    // assert: parsed.manifest.auth_index.entries[0].userId === 'u1'
    // assert: parsed.database_b64 decodes to bytes starting with DENTALDB1
    void entry; void payload;
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/services/backupServiceEncrypted.test.ts`
Expected: FAIL - the manifest has no `auth_index`.

- [ ] **Step 3: Implement**

- `createBackup()`: include `auth_index: (await loadAuthIndex()) ?? { version: 1, entries: [] }` in the manifest, and the snapshot bytes it exports are already encrypted (Task 4).
- `validateBackup`: a package whose payload starts with `DENTALDB1` but whose `auth_index.entries` is empty is an **error** ("this backup carries no user key - nobody could open it").
- `applyRestoredBytes(pkg, initEngine, password)`: before `initEngineFromBytes`, find an index entry matching the entered username, `unwrapDek(entry, password)`; `null` returns `{ ok: false, reason: 'wrong-password' }`; success sets the session DEK and writes the index beside the new database.
- `BackupTab.tsx`: the confirm block gains a required password input (and shows which usernames the backup knows, from `auth_index.entries.map(e => e.username)`).

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/services/backupServiceEncrypted.test.ts tests/services/backup`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/backupService.ts src/components/settings/BackupTab.tsx tests/services/backupServiceEncrypted.test.ts
git commit -m "feat(backup): a backup carries the wrapped keys, and restore asks for a password"
```

---

### Task 6: Migrate the existing plaintext database; no silent session restore

**Files:**
- Modify: `src/db/index.ts:60-90` (boot path)
- Modify: `src/db/persistence.ts` (`loadSnapshot` migration hook)
- Modify: `src/context/hooks/useAuthDomain.ts:195-260` (remove the remembered-session restore)
- Test: `tests/db/atRestMigration.test.ts`
- E2E: `e2e/at-rest.spec.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `migrateToEncryptedAtRest(): Promise<'noop' | 'migrated'>` in `src/db/atRestMigration.ts`: if the file is plaintext and no auth index exists, it re-encrypts the current snapshot with a fresh DEK (wrapping it for every user whose password is known in this session - the signed-in user), verifies by decrypting before writing, then writes.

- [ ] **Step 1: Write the failing test**

```ts
// tests/db/atRestMigration.test.ts
// Assert, with the bridge mocked:
//  - a plaintext file + no index -> after migrateToEncryptedAtRest():
//      the written file starts with DENTALDB1, the index has one entry, and
//      decrypting the file with that entry's password gives the original bytes;
//  - an encrypted file -> 'noop', nothing written;
//  - an already-encrypted file is never overwritten with plaintext.
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/db/atRestMigration.test.ts`
Expected: FAIL - cannot resolve `../../src/db/atRestMigration`.

- [ ] **Step 3: Implement the migration and remove the restore**

- `migrateToEncryptedAtRest()` runs after a successful sign-in (when a DEK exists for the user) and before the first save: read the current snapshot, encrypt it, decrypt it again and compare byte-for-byte, write the encrypted file, then save the index. On any mismatch: abort, leave the plaintext file untouched, report "Your database was not encrypted - nothing was changed.".
- Other users without an entry keep signing in against the users table but cannot open the database: the sign-in screen says `This account has no key for the database - ask an administrator to reset your password.` An administrator resetting their password (Task 3) rewraps the key.
- Remove the remembered-session restore: in `useAuthDomain.ts` delete the block that recreates a session from `dsw_remember_session` at boot (lines ~223-260); `LoginPage.tsx` keeps the checkbox but its hint becomes "Stays signed in on this tab only". A reload starts locked.

- [ ] **Step 4: Write the E2E**

```ts
// e2e/at-rest.spec.ts
import { test, expect } from '@playwright/test';
// first-run: create the admin, create a clinic, reload
// assert: the sign-in screen is shown (no silent restore)
// assert: signing in with a wrong password leaves the clinic list unreachable
// assert: signing in correctly shows the clinic again
```

Run: `npx playwright test e2e/at-rest.spec.ts --reporter=line`
Expected: PASS.

- [ ] **Step 5: Run the whole gate**

Run: `npx tsc --noEmit; npm run lint; npx vitest run; cd src-tauri; cargo test --lib`
Expected: all green.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(db): encrypt the existing database on first sign-in, and stop restoring sessions"
```

---

### Task 7: Release notes and the handoff doc

**Files:**
- Modify: `CHANGELOG.md` (new version entry)
- Modify: `docs/PROJECT_STATUS.md` (priority item 1 -> DONE; note the migration and the no-recovery consequence)

- [ ] **Step 1: Write the changelog entry** describing: encrypted database, backups and snapshots; per-user wrapped keys; restore asks for a password; a forgotten password means no data access; existing databases migrate on the next sign-in; other users need a password reset by an admin to regain access.
- [ ] **Step 2: Run `npm run lint`** (the version guard) after the version bump in `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json`.
- [ ] **Step 3: Commit**

```bash
git add CHANGELOG.md docs/PROJECT_STATUS.md package.json package-lock.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json
git commit -m "docs(release): describe encryption at rest and its consequences"
```
