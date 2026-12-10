import { describe, it, expect } from 'vitest';
import {
  AT_REST_MAGIC, PBKDF2_ITERATIONS, AtRestLockedError,
  generateDek, wrapDekForUser, unwrapDek, rewrapEntry,
  encryptSnapshot, decryptSnapshot, isEncryptedSnapshot, parseAuthIndex, serializeAuthIndex,
} from '../../src/db/atRest';

const bytes = new TextEncoder().encode('SQLite format 3\0 the real database');

describe('at-rest envelope', () => {
  it('uses the fixed envelope constants', () => {
    expect(AT_REST_MAGIC).toBe('DENTALDB1');
    expect(PBKDF2_ITERATIONS).toBe(600_000);
  });

  it('round-trips a snapshot and never stores the plaintext', async () => {
    const dek = await generateDek();
    expect(isEncryptedSnapshot(bytes)).toBe(false);
    const sealed = await encryptSnapshot(bytes, dek);
    expect(new TextDecoder().decode(sealed)).not.toContain('SQLite format 3');
    expect(new TextDecoder().decode(sealed.slice(0, AT_REST_MAGIC.length))).toBe(AT_REST_MAGIC);
    expect(isEncryptedSnapshot(sealed)).toBe(true);
    expect(await decryptSnapshot(sealed, dek)).toEqual(bytes);
    // A fresh IV per encryption: the same plaintext must never seal twice alike.
    const again = await encryptSnapshot(bytes, dek);
    expect(Array.from(again)).not.toEqual(Array.from(sealed));
  });

  it('refuses to decrypt with another key or a corrupted file', async () => {
    const dek = await generateDek();
    const sealed = await encryptSnapshot(bytes, dek);
    expect(await decryptSnapshot(sealed, await generateDek())).toBeNull();
    const corrupted = sealed.slice();
    corrupted[corrupted.length - 1] ^= 0xff;
    // Same key, damaged ciphertext: only the GCM tag can reject it.
    expect(await decryptSnapshot(corrupted, dek)).toBeNull();
  });

  it('wraps the same DEK for each user and only their password unwraps it', async () => {
    const dek = await generateDek();
    const a = await wrapDekForUser(dek, 'u1', 'mateen', 'password-a');
    const b = await wrapDekForUser(dek, 'u2', 'imran', 'password-b');
    expect(a.salt).not.toBe(b.salt);
    expect(a.userId).toBe('u1');
    expect(a.username).toBe('mateen');
    expect(a.iterations).toBe(600_000);
    // The index is public data: it must carry no raw key material.
    expect(a.wrappedKey).not.toContain('password-a');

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
    expect(next!.userId).toBe('u1');
    expect(next!.username).toBe('mateen');
    expect(await unwrapDek(next!, 'old-password')).toBeNull();
    expect(await unwrapDek(next!, 'new-password')).not.toBeNull();
    expect(await rewrapEntry(entry, 'wrong-password', 'new-password')).toBeNull();
  });

  it('parses only a well-formed index', () => {
    const index = { version: 1 as const, entries: [] };
    expect(parseAuthIndex(serializeAuthIndex(index))).toEqual(index);
    const one = {
      version: 1 as const,
      entries: [{ userId: 'u1', username: 'admin', salt: 'c2FsdA==', iterations: 600_000, wrappedKey: 'd3JhcHBlZA==' }],
    };
    expect(parseAuthIndex(serializeAuthIndex(one))).toEqual(one);
    expect(parseAuthIndex('not json')).toBeNull();
    expect(parseAuthIndex('{"version":2,"entries":[]}')).toBeNull();
    expect(parseAuthIndex('{"version":1,"entries":[{"userId":"u1"}]}')).toBeNull();
  });

  it('names the locked state for callers that must ask for a sign-in', () => {
    const error = new AtRestLockedError();
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/locked/i);
  });
});
