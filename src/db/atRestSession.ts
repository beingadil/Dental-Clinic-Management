/**
 * The in-memory at-rest key and who may unwrap it.
 *
 * The data key is held ONLY here, for the life of an unlocked session. Every
 * exit path - sign-out, the lock screen, a reload - calls lockAtRest(), which
 * drops the reference: a reloaded page has no key and the database cannot be
 * read until a password is entered again.
 */
import {
  generateDek, unwrapDek, wrapDekForUser, rewrapEntry,
  type AuthIndex,
} from './atRest';
import { loadAuthIndex, saveAuthIndex } from './authIndexStore';

let dek: CryptoKey | null = null;

export const currentDek = (): CryptoKey | null => dek;
export const lockAtRest = (): void => { dek = null; };

/**
 * Replace the in-memory data key.
 *
 * Restore is the one flow that legitimately switches keys mid-session: the
 * incoming database was sealed under the backup's own DEK, so the session
 * must hold that key before the restored engine is written back. `null`
 * restores the previous state when a restore fails and the old engine stays
 * live - otherwise autosave would seal the old database with the new key.
 */
export function adoptDek(key: CryptoKey | null): void {
  dek = key;
}

const indexOrEmpty = async (): Promise<AuthIndex> => (await loadAuthIndex()) ?? { version: 1, entries: [] };

/** The same lookup the index uses: a username is case- and space-insensitive. */
const normalize = (username: string): string => username.trim().toLowerCase();

/**
 * Try to open the data key with one user's password.
 *
 * 'no-key' is not a failure: a legacy install (or a user added before the
 * index existed) has no entry yet, and the caller may create one - it knows
 * the password at this point. 'wrong-password' is: an entry exists but this
 * password does not open it, so the session must stay locked.
 */
export async function unlockAtRest(
  username: string,
  password: string,
): Promise<'ok' | 'wrong-password' | 'no-key'> {
  const index = await indexOrEmpty();
  const entry = index.entries.find((e) => normalize(e.username) === normalize(username));
  if (!entry) return 'no-key';
  const unwrapped = await unwrapDek(entry, password);
  if (!unwrapped) return 'wrong-password';
  dek = unwrapped;
  return 'ok';
}

/**
 * Give a user (with a password we just handled) access to the data key.
 *
 * Uses the key already in memory when there is one, so every entry wraps the
 * SAME data key. Replaces any old entry for this user rather than keeping a
 * stale wrapper.
 *
 * A fresh key is minted ONLY when the index is empty (a brand-new install).
 * With other users' entries present and no key in memory, this returns false:
 * minting here would create a SECOND data key and the database encrypted with
 * the first could never be opened again. That user needs an administrator
 * whose session holds the key to reset their password instead.
 */
export async function ensureUserKey(userId: string, username: string, password: string): Promise<boolean> {
  const index = await indexOrEmpty();
  const mine = index.entries.find((e) => e.userId === userId);
  /* Already wrapped and locked: re-wrapping would need the OLD password,
     which this call does not have. Nothing changed, nothing to report. */
  if (mine && !dek) return true;
  const key = dek ?? (index.entries.length === 0 ? await generateDek() : null);
  if (!key) return false;
  dek = key;
  const without = { ...index, entries: index.entries.filter((e) => e.userId !== userId) };
  without.entries.push(await wrapDekForUser(key, userId, username, password));
  await saveAuthIndex(without);
  return true;
}

/**
 * Password change: rewrap the SAME key under the new password.
 *
 * False when the user has no entry or the old password does not open it - the
 * caller decides whether that is fatal, because a Super Admin reset has no old
 * password to offer.
 */
export async function rewrapAtRest(username: string, oldPassword: string, newPassword: string): Promise<boolean> {
  const index = await indexOrEmpty();
  const at = index.entries.findIndex((e) => normalize(e.username) === normalize(username));
  if (at < 0) return false;
  const next = await rewrapEntry(index.entries[at], oldPassword, newPassword);
  if (!next) return false;
  const entries = index.entries.slice();
  entries[at] = next;
  await saveAuthIndex({ ...index, entries });
  return true;
}
