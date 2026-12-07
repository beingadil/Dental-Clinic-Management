/**
 * Local password hashing via WebCrypto PBKDF2-SHA256 (fully offline, no dependencies).
 * Format: pbkdf2$<iterations>$<salt-b64>$<hash-b64>
 */

/**
 * Current PBKDF2 cost. OWASP's floor for PBKDF2-HMAC-SHA256 is 600k; hashes
 * made with a lower count stay verifiable and are upgraded on next login
 * (`needsRehash`).
 */
const ITERATIONS = 600_000;

/**
 * Highest iteration count a stored hash may ask for.
 *
 * The count comes from the stored string, which a restored/corrupted database
 * controls - an absurd value would stall the login screen deriving forever.
 * Anything above this is treated as unreadable, not as a stronger hash.
 */
const MAX_ITERATIONS = 4_000_000;

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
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

async function deriveBits(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  return crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
}

function randomSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(16));
}

export async function hashPassword(password: string): Promise<string> {
  if (!password) throw new Error('Password must not be empty');
  const salt = randomSalt();
  const bits = await deriveBits(password, salt, ITERATIONS);
  return `pbkdf2$${ITERATIONS}$${toBase64(salt.buffer as ArrayBuffer)}$${toBase64(bits)}`;
}

/**
 * Iteration count of a stored hash, or null when it is unreadable or outside
 * the accepted range.
 */
export function storedIterations(stored: string): number | null {
  const [scheme, iterStr] = (stored || '').split('$');
  if (scheme !== 'pbkdf2' || !iterStr) return null;
  const iterations = parseInt(iterStr, 10);
  if (!Number.isFinite(iterations) || iterations <= 0 || iterations > MAX_ITERATIONS) {
    return null;
  }
  return iterations;
}

/**
 * True when a stored hash is cheaper than today's cost and should be rewritten
 * after a successful verify. A hash this build cannot read also counts - the
 * only safe moment to replace it is right after the password proved correct.
 */
export function needsRehash(stored: string): boolean {
  const iterations = storedIterations(stored);
  return iterations === null || iterations < ITERATIONS;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const [scheme, , saltB64, hashB64] = stored.split('$');
    if (scheme !== 'pbkdf2' || !saltB64 || !hashB64) return false;
    const iterations = storedIterations(stored);
    if (iterations === null) return false;
    const salt = fromBase64(saltB64);
    const expected = fromBase64(hashB64);
    const bits = await deriveBits(password, salt, iterations);
    const actual = new Uint8Array(bits);
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}

/** SHA-256 checksum for attachment integrity. */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}


