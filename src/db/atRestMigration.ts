/**
 * The one-time move from a plaintext database to the sealed envelope.
 *
 * This rewrites the only copy of the clinic's database, so it never trusts the
 * write: the plaintext file is read, sealed, opened again, and compared
 * byte-for-byte with the original. Only a proven round trip is allowed to
 * replace the file, and the original is kept beside it until a later boot has
 * opened the sealed database successfully.
 *
 * Runs after a successful sign-in, while the data key is in memory. The key
 * has already been wrapped into the auth index for the signed-in user, so an
 * interrupted migration can always be retried with that password.
 */
import { decryptSnapshot, encryptSnapshot, isEncryptedSnapshot } from './atRest';
import { loadAuthIndex } from './authIndexStore';
import { currentDek } from './atRestSession';
import { keepPreMigrationSnapshot, loadRawSnapshot, saveRawSnapshot } from './persistence';

export type AtRestMigrationResult = 'noop' | 'migrated';

/**
 * The sealed copy did not reopen to the original bytes.
 *
 * The message is the user-facing one: the sign-in is refused with it, because
 * continuing would let autosave encrypt the file without this verification.
 */
export class AtRestMigrationAborted extends Error {
  constructor() {
    super('Your database was not encrypted - nothing was changed.');
    this.name = 'AtRestMigrationAborted';
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Seals the stored snapshot if it is still plaintext.
 *
 * 'noop' covers every state where sealing would be pointless or unsafe: no
 * key (locked), no index entry (nobody could ever open the result), no stored
 * file (first run), or an already-sealed file that must never be rewritten.
 */
export async function migrateToEncryptedAtRest(): Promise<AtRestMigrationResult> {
  const dek = currentDek();
  if (!dek) return 'noop';

  const index = await loadAuthIndex();
  if (!index || index.entries.length === 0) return 'noop';

  const original = await loadRawSnapshot();
  if (!original || isEncryptedSnapshot(original)) return 'noop';

  const sealed = await encryptSnapshot(original, dek);
  const reopened = await decryptSnapshot(sealed, dek);
  if (!reopened || !sameBytes(reopened, original)) {
    throw new AtRestMigrationAborted();
  }

  // The original stays as the recovery copy until the sealed file has opened
  // once; the write itself is atomic (tmp + rename on desktop, a transaction
  // in IndexedDB).
  await keepPreMigrationSnapshot(original);
  await saveRawSnapshot(sealed);
  return 'migrated';
}
