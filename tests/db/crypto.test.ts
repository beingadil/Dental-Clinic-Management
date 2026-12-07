import { describe, it, expect } from 'vitest';
import {
  hashPassword,
  needsRehash,
  sha256Hex,
  storedIterations,
  verifyPassword,
} from '../../src/db/crypto';

describe('password hashing (WebCrypto PBKDF2)', () => {
  it('produces a verifiable hash', async () => {
    // Deliberately NOT a real credential: an earlier revision used the
    // operator's actual password here, which kept that string in the public
    // repository even after bootstrap accounts were removed from src/.
    const hash = await hashPassword('fixture-password');
    expect(hash.startsWith('pbkdf2$')).toBe(true);
    expect(await verifyPassword('fixture-password', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
  });

  it('generates unique salts per call', async () => {
    const a = await hashPassword('same-password');
    const b = await hashPassword('same-password');
    expect(a).not.toBe(b);
  });

  it('rejects empty passwords', async () => {
    await expect(hashPassword('')).rejects.toThrow();
  });

  it('handles malformed stored hashes safely', async () => {
    expect(await verifyPassword('x', 'garbage')).toBe(false);
    expect(await verifyPassword('x', 'pbkdf2$abc$$$')).toBe(false);
  });

  it('refuses an iteration count the stored string could only have by corruption', async () => {
    // The count comes from the file; an absurd one must not stall the login
    // screen deriving forever.
    expect(storedIterations('pbkdf2$999999999$c2FsdA==$aGFzaA==')).toBeNull();
    expect(await verifyPassword('x', 'pbkdf2$999999999$c2FsdA==$aGFzaA==')).toBe(false);
  });

  it('flags hashes made with an older cost for upgrade, current ones not', async () => {
    const current = await hashPassword('fixture-password');
    expect(needsRehash(current)).toBe(false);
    expect(needsRehash('pbkdf2$1000$c2FsdA==$aGFzaA==')).toBe(true);
    expect(needsRehash('garbage')).toBe(true);
  });

  it('still verifies a hash made with the old cost', async () => {
    // 1,000 iterations stands in for any pre-upgrade hash: verification reads
    // the count from the string, so old databases keep working.
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const saltB64 = btoa(String.fromCharCode(...salt));
    const material = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode('old-password'), 'PBKDF2', false, ['deriveBits'],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' }, material, 256,
    );
    const hashB64 = btoa(String.fromCharCode(...new Uint8Array(bits)));
    const stored = `pbkdf2$1000$${saltB64}$${hashB64}`;
    expect(await verifyPassword('old-password', stored)).toBe(true);
    expect(needsRehash(stored)).toBe(true);
  });
});

describe('sha256 checksums', () => {
  it('hashes strings deterministically', async () => {
    const h1 = await sha256Hex('dental');
    const h2 = await sha256Hex('dental');
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
  });
});
