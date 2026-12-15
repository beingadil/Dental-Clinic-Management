/**
 * One-shot handoff from the locked boot screen to the normal sign-in.
 *
 * The locked screen proved the password against the auth index (the users
 * table is unreadable until the engine opens). Once it has opened the engine,
 * the ordinary login still has to run - active account check, session row,
 * routing - without asking for the same password twice. Kept in module
 * memory only, never storage: it is a password.
 */
export interface PendingSignIn {
  username: string;
  password: string;
}

let pending: PendingSignIn | null = null;

export const setPendingSignIn = (value: PendingSignIn | null): void => {
  pending = value;
};

/** Returns the handoff once; every later call is null (StrictMode remounts included). */
export const takePendingSignIn = (): PendingSignIn | null => {
  const value = pending;
  pending = null;
  return value;
};

/**
 * Reads the handoff WITHOUT consuming it - for a state initializer, which
 * StrictMode may run twice (a consuming read there would lose the handoff on
 * the second run).
 */
export const peekPendingSignIn = (): PendingSignIn | null => pending;
