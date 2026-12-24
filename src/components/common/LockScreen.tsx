import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppAuth } from '../../context/AppContext';
import { verifyPassword } from '../../db/crypto';
import { usersRepo, auditRepo } from '../../db/repos';
import { backoffStore, backoffWaitMs, recordAttempt } from '../../context/hooks/loginBackoff';
import { ensureUserKey, lockAtRest, unlockAtRest } from '../../db/atRestSession';
import { useDialogBehavior } from './ui/useDialogBehavior';
import { cancelSpeech } from '../../services/voiceUtterance';

/** Idle window before the lock screen appears. */
const IDLE_MS = 15 * 60 * 1000;

/**
 * Session flag for the lock. sessionStorage, not localStorage: a lock belongs
 * to this window, and it has to survive a reload in it (the reload used to
 * bypass the overlay entirely) without locking every other tab.
 */
const LOCK_FLAG = 'dsw_locked';

const readLockFlag = (): boolean => {
  try {
    return sessionStorage.getItem(LOCK_FLAG) === '1';
  } catch {
    return false;
  }
};

const writeLockFlag = (locked: boolean): void => {
  try {
    if (locked) sessionStorage.setItem(LOCK_FLAG, '1');
    else sessionStorage.removeItem(LOCK_FLAG);
  } catch {
    /* storage unavailable - the lock still holds for this render */
  }
};

/**
 * Same-document lock signal. The lock lives in this component, but the
 * microphone lives in VoiceShell, a sibling in the same window: it needs to
 * hear the lock engage (and lift) to stop always-on listening, push-to-talk
 * capture and speech. The sessionStorage flag stays the reload-safe truth;
 * the event is only the live hint.
 */
const announceLock = (locked: boolean): void => {
  writeLockFlag(locked);
  try {
    window.dispatchEvent(new CustomEvent('dsw-session-lock', { detail: { locked } }));
  } catch {
    /* the flag already carries it */
  }
};

/**
 * Unlock failures follow the same doubling policy as login (see
 * loginBackoff). Kept module-level so remounting the overlay cannot reset the
 * penalty, and keyed by user so one operator's failures never lock another out.
 */
/* The shared PERSISTED store (see loginBackoff): a reload must not reset the
   penalty, and the login form and module gate enforce the same policy. */
const unlockBackoff = backoffStore();

/**
 * Lock screen (RBAC v2). After 15 minutes of inactivity the app is covered
 * by an overlay that demands the signed-in user's own password. The session
 * token is left intact, so a successful re-entry resumes exactly where the
 * operator left off — this is a lock, not a logout. Failed attempts are
 * audited; the overlay cannot be dismissed without the password.
 */
export const LockScreen: React.FC = () => {
  const { user } = useAppAuth();
  const [locked, setLocked] = useState<boolean>(() => readLockFlag());
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [blockedUntil, setBlockedUntil] = useState(0);
  const [, setTick] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dialogRef = useRef<HTMLFormElement>(null);
  const isLocked = !!user && locked;

  /* The shell behind the lock must be unreachable, not just painted over:
     `inert` removes it from the tab order and hit testing, `aria-hidden`
     from the screen-reader cursor. The lock is portaled to <body>, outside
     #root, so it is not part of the hidden subtree. Speech output is
     cancelled as the lock engages; pausing the always-on mic belongs to
     VoiceShell, which this overlay does not own.

     Declared BEFORE the dialog hook so its cleanup (lifting inert) runs
     before the hook's cleanup restores focus into the shell on unlock. */
  useEffect(() => {
    if (!isLocked) return;
    cancelSpeech();
    const root = document.getElementById('root');
    if (!root) return;
    root.setAttribute('inert', '');
    root.setAttribute('aria-hidden', 'true');
    return () => {
      root.removeAttribute('inert');
      root.removeAttribute('aria-hidden');
    };
  }, [isLocked]);

  /* Modal behaviour while the lock is up: focus moves in, Tab cycles inside
     the form, and Escape is deliberately left unwired - there is nothing to
     close, the password is the only way out. Registering in the shared
     dialog stack also means no dialog underneath reacts to keys any more. */
  useDialogBehavior(dialogRef, isLocked);

  // Idle detection — only while signed in and unlocked.
  useEffect(() => {
    if (!user) return;
    const reset = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (locked) return;
      timerRef.current = setTimeout(() => {
        // A lock is a key boundary, not just an overlay: drop the data key so
        // the database is unreadable until this user's password returns it.
        lockAtRest();
        setLocked(true);
        announceLock(true);
      }, IDLE_MS);
    };
    const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'wheel'];
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => {
      events.forEach((e) => window.removeEventListener(e, reset));
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [user, locked]);

  // A lock only belongs to a signed-in window. When the flag was cleared
  // elsewhere (logout, a fresh login), drop the overlay with it. This only
  // acts once a user exists, so the boot frame where `user` is still null
  // cannot erase a lock that a reload is supposed to restore.
  useEffect(() => {
    if (user && locked && !readLockFlag()) {
      setLocked(false);
      announceLock(false);
    }
  }, [user, locked]);

  // Reset the form whenever the lock engages.
  useEffect(() => {
    if (locked) {
      setPassword('');
      setError(null);
    }
  }, [locked]);

  // A stored penalty survives a reload: restore its deadline (and countdown)
  // when the lock shows again.
  useEffect(() => {
    if (!locked || !user) return;
    const wait = backoffWaitMs(unlockBackoff, `lock:${user.id}`);
    if (wait > 0) setBlockedUntil(Date.now() + wait);
  }, [locked, user]);

  // The backoff is a deadline: re-render once a second so the countdown and
  // the disabled button actually move without the operator having to type.
  const waitSec = Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000));
  useEffect(() => {
    if (blockedUntil <= Date.now()) return;
    const iv = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(iv);
  }, [blockedUntil]);

  if (!user || !locked) return null;

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    if (waitSec > 0) return;
    setChecking(true);
    setError(null);
    try {
      const row = usersRepo.byId(user.id);
      /* A disabled account must not get past the lock. Login already refuses
         this row, but the session behind the overlay would otherwise outlive
         the disable until the next sign-in. Checked before the password so the
         operator is told why, and no backoff is charged: this is a policy
         refusal, not a guess. */
      if (row && !row.is_active) {
        setError('This account is disabled. Ask an administrator to re-enable it.');
        try {
          auditRepo.log({
            actor: user.name,
            action: 'auth.lock.failed',
            entity_type: 'user',
            entity_id: user.id,
            entity_ref: user.username,
            reason: 'inactive_account',
          });
        } catch { /* audit is best-effort */ }
        return;
      }
      if (!row || !(await verifyPassword(password, row.password_hash))) {
        const lockedMs = recordAttempt(unlockBackoff, `lock:${user.id}`, false);
        setBlockedUntil(Date.now() + lockedMs);
        setError('Incorrect password.');
        try {
          auditRepo.log({
            actor: user.name,
            action: 'auth.lock.failed',
            entity_type: 'user',
            entity_id: user.id,
            entity_ref: user.username,
            reason: 'invalid_password',
          });
        } catch { /* audit is best-effort */ }
        return;
      }
      /* The account password is right, but the database also needs its data
         key back. 'no-key' is a legacy install with no index yet - let it in.
         A wrapper that does not open is a stale index, not a bad guess, so it
         gets its own message and no backoff penalty. */
      const atRest = await unlockAtRest(user.username, password);
      if (atRest === 'wrong-password') {
        setError('This password cannot open the database. Ask an administrator to reset it.');
        return;
      }
      /* 'no-key': a legacy install can create its entry from this password,
         but a user with no entry beside another account's key must not get a
         second data key - the encrypted database would be orphaned. */
      if (atRest === 'no-key' && !(await ensureUserKey(user.id, user.username, password))) {
        setError('This account has no key for the database. Ask an administrator to reset it.');
        return;
      }
      try {
        auditRepo.log({
          actor: user.name,
          action: 'auth.lock.unlocked',
          entity_type: 'user',
          entity_id: user.id,
          entity_ref: user.username,
        });
      } catch { /* audit is best-effort */ }
      recordAttempt(unlockBackoff, `lock:${user.id}`, true);
      setBlockedUntil(0);
      setLocked(false);
      announceLock(false);
      setPassword('');
    } finally {
      setChecking(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-slate-900/80 backdrop-blur-sm p-4">
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="lock-screen-title"
        onSubmit={handleUnlock}
        className="w-full max-w-sm bg-white rounded-2xl border border-slate-200 shadow-2xl p-6 space-y-4"
      >
        <div className="text-center">
          <h2 id="lock-screen-title" className="text-base font-bold text-slate-900">Session locked</h2>
          <p className="text-xs text-slate-500 mt-1">
            Inactivity timeout reached. Enter your password to resume.
          </p>
        </div>
        <input
          type="password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Your password"
          className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl font-medium focus:bg-white"
        />
        {error && <p className="text-xs text-rose-600 font-semibold">{error}</p>}
        {waitSec > 0 && (
          <p className="text-xs text-amber-700 font-semibold">
            Too many failed attempts. Try again in {waitSec}s.
          </p>
        )}
        <button
          type="submit"
          disabled={checking || !password || waitSec > 0}
          className="w-full py-2.5 ds-glass-pill disabled:opacity-50 font-bold text-xs cursor-pointer"
        >
          {checking ? 'Checking…' : waitSec > 0 ? `Locked (${waitSec}s)` : 'Unlock'}
        </button>
      </form>
    </div>,
    document.body,
  );
};