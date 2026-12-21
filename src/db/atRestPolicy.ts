/**
 * Whether stored snapshots are sealed with the data key ("at rest").
 *
 * OFF by default, per the operator's request: the sealed file forced a second
 * password prompt before the database could even open, on every start.
 *
 * What this means plainly:
 *   OFF → the OS file / IndexedDB record holds the PLAINTEXT SQLite database.
 *         The app's own login (users table) still guards the UI, but anyone
 *         with access to the machine's disk can read the data without it.
 *   ON  → the file is the AES-GCM envelope; the password unwraps the data key
 *         at boot (the lock screen) and the file is unreadable without it.
 *
 * The choice is per installation and stored locally, so a sealed database
 * still opens: its first unlocked save rewrites it under the current policy.
 */
const KEY = 'ds.atRest.enabled';

export const isAtRestEnabled = (): boolean => {
  try {
    return localStorage.getItem(KEY) === 'true';
  } catch {
    return false;
  }
};

export const setAtRestEnabled = (enabled: boolean): void => {
  try {
    localStorage.setItem(KEY, enabled ? 'true' : 'false');
  } catch { /* storage unavailable: stay on the default */ }
};

export const AT_REST_POLICY_KEY = KEY;
