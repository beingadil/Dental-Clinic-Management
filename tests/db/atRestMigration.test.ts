import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The one-time migration from a plaintext database to the sealed envelope.
 *
 * It replaces the only copy of the clinic's database, so the tests pin the
 * safety properties, not the happy path alone: the original bytes are kept,
 * the sealed file is proven to reopen BEFORE it is written, and an abort
 * changes nothing. The storage layer is mocked (its file/browser backends are
 * covered by persistenceEncrypted.test.ts); the crypto is real.
 */
const state = vi.hoisted(() => ({
  dek: null as CryptoKey | null,
  index: null as AuthIndex | null,
  stored: null as Uint8Array | null,
  written: [] as Uint8Array[],
  kept: [] as Uint8Array[],
  saveError: null as Error | null,
}));

vi.mock('../../src/db/atRestSession', () => ({ currentDek: () => state.dek }));
vi.mock('../../src/db/authIndexStore', () => ({ loadAuthIndex: async () => state.index }));
vi.mock('../../src/db/persistence', () => ({
  loadRawSnapshot: async () => state.stored,
  saveRawSnapshot: async (bytes: Uint8Array) => {
    if (state.saveError) throw state.saveError;
    state.written.push(bytes);
    state.stored = bytes;
  },
  keepPreMigrationSnapshot: async (bytes: Uint8Array) => {
    state.kept.push(bytes);
  },
}));

/* Only the verification step is replaceable, so an abort can be forced while
   every other operation stays real WebCrypto. */
vi.mock('../../src/db/atRest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/atRest')>();
  return { ...actual, decryptSnapshot: vi.fn(actual.decryptSnapshot) };
});

import type { AuthIndex } from '../../src/db/atRest';
import {
  AT_REST_MAGIC,
  decryptSnapshot,
  encryptSnapshot,
  generateDek,
  isEncryptedSnapshot,
  unwrapDek,
  wrapDekForUser,
} from '../../src/db/atRest';
import { migrateToEncryptedAtRest, AtRestMigrationAborted } from '../../src/db/atRestMigration';

const plaintext = new TextEncoder().encode('SQLite format 3\u0000real pages of a clinic database');

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

beforeEach(() => {
  state.dek = null;
  state.index = null;
  state.stored = plaintext.slice();
  state.written = [];
  state.kept = [];
  state.saveError = null;
  vi.mocked(decryptSnapshot).mockClear();
});

describe('plaintext database migration', () => {
  it('seals the file, keeps the original, and the index password reopens it', async () => {
    state.dek = await generateDek();
    state.index = { version: 1, entries: [await wrapDekForUser(state.dek, 'u1', 'admin', 'password-1')] };

    expect(await migrateToEncryptedAtRest()).toBe('migrated');

    expect(state.written).toHaveLength(1);
    const sealed = state.written[0];
    expect(isEncryptedSnapshot(sealed)).toBe(true);
    expect(new TextDecoder().decode(sealed.slice(0, AT_REST_MAGIC.length))).toBe(AT_REST_MAGIC);
    expect(new TextDecoder().decode(sealed)).not.toContain('SQLite format 3');

    // The pre-migration copy is the ORIGINAL plaintext, byte for byte.
    expect(state.kept).toHaveLength(1);
    expect(bytesEqual(state.kept[0], plaintext)).toBe(true);

    // And the user's password opens the sealed file back to the same bytes.
    const key = await unwrapDek(state.index.entries[0], 'password-1');
    expect(key).not.toBeNull();
    expect(bytesEqual((await decryptSnapshot(sealed, key!))!, plaintext)).toBe(true);
  });

  it('aborts on ANY mismatch: nothing written, nothing kept, original untouched', async () => {
    state.dek = await generateDek();
    state.index = { version: 1, entries: [await wrapDekForUser(state.dek, 'u1', 'admin', 'password-1')] };
    const corrupt = plaintext.slice();
    corrupt[0] ^= 0xff;
    vi.mocked(decryptSnapshot).mockResolvedValueOnce(corrupt);

    const error = await migrateToEncryptedAtRest().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AtRestMigrationAborted);
    expect((error as Error).message).toBe('Your database was not encrypted - nothing was changed.');

    expect(state.written).toHaveLength(0);
    expect(state.kept).toHaveLength(0);
    expect(bytesEqual(state.stored!, plaintext)).toBe(true);
  });

  it('leaves an already-encrypted file alone - never rewrites it as plaintext', async () => {
    state.dek = await generateDek();
    state.index = { version: 1, entries: [await wrapDekForUser(state.dek, 'u1', 'admin', 'password-1')] };
    const sealed = await encryptSnapshot(plaintext, state.dek);
    state.stored = sealed;

    expect(await migrateToEncryptedAtRest()).toBe('noop');
    expect(state.written).toHaveLength(0);
    expect(isEncryptedSnapshot(state.stored!)).toBe(true);
  });

  it('does nothing without a key in memory (a locked session cannot seal)', async () => {
    state.index = { version: 1, entries: [] };
    expect(await migrateToEncryptedAtRest()).toBe('noop');
    expect(state.written).toHaveLength(0);
  });

  it('does nothing when no index entry could ever open the result', async () => {
    state.dek = await generateDek();
    state.index = null;
    expect(await migrateToEncryptedAtRest()).toBe('noop');
    expect(state.written).toHaveLength(0);
  });

  it('keeps the original file when the write itself fails', async () => {
    state.dek = await generateDek();
    state.index = { version: 1, entries: [await wrapDekForUser(state.dek, 'u1', 'admin', 'password-1')] };
    state.saveError = new Error('disk full');

    await expect(migrateToEncryptedAtRest()).rejects.toThrow('disk full');
    expect(state.written).toHaveLength(0);
    expect(bytesEqual(state.stored!, plaintext)).toBe(true);
  });
});
