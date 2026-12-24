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

/** First bytes of every encrypted snapshot, so a file can be recognised. */
export const AT_REST_MAGIC = 'DENTALDB1';

/** OWASP's floor for PBKDF2-HMAC-SHA256, matching db/crypto.ts. */
export const PBKDF2_ITERATIONS = 600_000;

/**
 * Highest PBKDF2 count an auth index entry may ask for.
 *
 * The count comes from the index file, which a restored or corrupted backup
 * controls - an absurd value would stall the sign-in screen deriving forever.
 * Anything above this is treated as unreadable, not as a stronger key.
 */
const MAX_ITERATIONS = 4_000_000;

/**
 * Thrown when the database is encrypted and no data key is in memory.
 *
 * Callers catch this to show the sign-in screen instead of crashing: the file
 * is intact, it simply cannot be read until a password unlocks it.
 */
export class AtRestLockedError extends Error {
  constructor() {
    super('The database is locked - sign in to open it.');
    this.name = 'AtRestLockedError';
  }
}

function toBase64(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export interface AuthIndexEntry {
  userId: string;
  username: string;
  /** base64 of the 16 random bytes the KEK was derived with. */
  salt: string;
  iterations: number;
  /** base64(iv ‖ AES-GCM ciphertext of the raw DEK) */
  wrappedKey: string;
}

export interface AuthIndex {
  version: 1;
  entries: AuthIndexEntry[];
}

/**
 * The KEK for one password: PBKDF2-SHA256 stretched into an AES-GCM key.
 * Non-extractable - it encrypts and decrypts the wrapped DEK, nothing else.
 */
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

/**
 * Binds a wrapped key to its owner: a renamed entry cannot be opened even if
 * the password is right, because the tag was computed over this name.
 */
const aadFor = (username: string): Uint8Array =>
  new TextEncoder().encode(`user:${username.trim().toLowerCase()}`);

/** A fresh random 256-bit data key. Extractable, because it must be wrapped. */
export const generateDek = (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as Promise<CryptoKey>;

/**
 * Wrap the shared DEK under one user's password. Everything stored here is
 * public: a salt, a count, and ciphertext that only that password opens.
 */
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
  return { userId, username, salt: toBase64(salt), iterations: PBKDF2_ITERATIONS, wrappedKey: toBase64(combined) };
};

/**
 * Unwrap the DEK with one user's password, or null when it does not open it.
 * A wrong password is a failed GCM tag check, not an error worth throwing.
 */
export const unwrapDek = async (entry: AuthIndexEntry, password: string): Promise<CryptoKey | null> => {
  try {
    const iterations = entry.iterations;
    if (!Number.isFinite(iterations) || iterations <= 0 || iterations > MAX_ITERATIONS) return null;
    const kek = await kekFor(password, fromBase64(entry.salt), iterations);
    const combined = fromBase64(entry.wrappedKey);
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: combined.slice(0, 12), additionalData: aadFor(entry.username) },
      kek,
      combined.slice(12),
    );
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
  } catch {
    return null;
  }
};

/**
 * Re-wrap the same DEK under a new password, keeping the user's identity.
 * Null when the old password does not open the entry.
 */
export const rewrapEntry = async (
  entry: AuthIndexEntry,
  oldPassword: string,
  newPassword: string,
): Promise<AuthIndexEntry | null> => {
  const dek = await unwrapDek(entry, oldPassword);
  if (!dek) return null;
  return wrapDekForUser(dek, entry.userId, entry.username, newPassword);
};

/** True when the bytes start with our envelope magic - i.e. are not SQLite. */
export const isEncryptedSnapshot = (bytes: Uint8Array): boolean =>
  bytes.length > MAGIC.length && MAGIC.every((b, i) => bytes[i] === b);

/** Seal a snapshot: magic ‖ 12-byte IV ‖ AES-GCM ciphertext (tag included). */
export const encryptSnapshot = async (bytes: Uint8Array, dek: CryptoKey): Promise<Uint8Array> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dek, bytes as unknown as BufferSource);
  const out = new Uint8Array(MAGIC.length + iv.length + sealed.byteLength);
  out.set(MAGIC);
  out.set(iv, MAGIC.length);
  out.set(new Uint8Array(sealed), MAGIC.length + iv.length);
  return out;
};

/**
 * Open a sealed snapshot, or null when it is not ours, was truncated or was
 * sealed under a different key.
 */
export const decryptSnapshot = async (file: Uint8Array, dek: CryptoKey): Promise<Uint8Array | null> => {
  if (!isEncryptedSnapshot(file)) return null;
  try {
    // Views, not copies: `file.slice(...)` would clone the whole ciphertext
    // (tens of MB) before WebCrypto sees it, so a sealed open held 2x the file.
    const iv = file.subarray(MAGIC.length, MAGIC.length + 12);
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      dek,
      file.subarray(MAGIC.length + 12) as unknown as BufferSource,
    );
    return new Uint8Array(raw);
  } catch {
    return null;
  }
};

export const serializeAuthIndex = (index: AuthIndex): string => JSON.stringify(index);

/**
 * Read an index back, or null when it is not a v1 index with well-formed
 * entries. The file may be corrupt or from another build; boot must degrade
 * to "no index", never crash on it.
 */
export const parseAuthIndex = (text: string): AuthIndex | null => {
  try {
    const parsed = JSON.parse(text) as AuthIndex;
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) return null;
    const wellFormed = parsed.entries.every(
      (e) =>
        e &&
        typeof e.userId === 'string' &&
        typeof e.username === 'string' &&
        typeof e.salt === 'string' &&
        typeof e.iterations === 'number' &&
        typeof e.wrappedKey === 'string',
    );
    return wellFormed ? parsed : null;
  } catch {
    return null;
  }
};
