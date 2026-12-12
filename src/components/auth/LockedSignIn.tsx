import React, { useState } from 'react';
import { AlertCircle, ArrowRight, Lock, User } from 'lucide-react';

/**
 * The sign-in screen a sealed database boots into.
 *
 * It runs BEFORE the engine exists, so it cannot read the users table - it
 * proves the password against the auth index instead. Only the password that
 * unwraps the data key gets the database opened; the ordinary sign-in then
 * continues with the same credentials (active account check, session,
 * routing). A legacy plaintext database never reaches this screen.
 */
export type LockedUnlockResult = 'ok' | 'wrong-password' | 'no-key' | 'open-failed';

interface LockedSignInProps {
  /** Unwraps the key, opens the engine, and continues the normal sign-in. */
  onUnlock: (username: string, password: string) => Promise<LockedUnlockResult>;
}

const ERROR_TEXT: Record<Exclude<LockedUnlockResult, 'ok'>, string> = {
  'wrong-password': 'Incorrect username or password.',
  'no-key': 'This account has no key for the database - ask an administrator to reset your password.',
  'open-failed': 'The database could not be opened with this account. Nothing was changed.',
};

export const LockedSignIn: React.FC<LockedSignInProps> = ({ onUnlock }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await onUnlock(username, password);
      if (result !== 'ok') setError(ERROR_TEXT[result]);
      // 'ok' swaps this screen out - the app boots into the normal sign-in.
    } catch {
      setError(ERROR_TEXT['open-failed']);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app-atmos auth-stage relative flex min-h-[100dvh] items-center justify-center bg-slate-50 px-6 py-10 text-slate-900">
      <div className="auth-stage-lighting" aria-hidden="true" />

      <section className="auth-console auth-glass w-full max-w-[27rem] rounded-[28px] px-7 py-7 sm:px-8 sm:py-8">
        <div className="mb-6 flex h-10 w-10 items-center justify-center rounded-xl bg-brand-600">
          <Lock className="h-5 w-5 text-white" strokeWidth={1.75} />
        </div>

        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Database locked</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-600">
          The database on this computer is encrypted. Sign in with your operator password to
          open it for this session.
        </p>

        {error && (
          <div
            role="alert"
            data-purpose="locked-error"
            className="mt-6 flex animate-fadeIn items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-ink-danger" strokeWidth={1.75} />
            <div className="flex-1">{error}</div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-8 space-y-4" noValidate>
          <div className="space-y-2">
            <label htmlFor="locked-user" className="auth-field-label text-slate-600">
              Username or email
            </label>
            <div className="relative">
              <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-ink-muted">
                <User className="h-4 w-4" strokeWidth={1.5} />
              </div>
              <input
                id="locked-user"
                type="text"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  setError(null);
                }}
                autoComplete="username"
                autoFocus
                className="w-full rounded-lg border border-slate-300 bg-slate-100 py-2.5 pl-10 pr-4 text-sm text-slate-900 placeholder-slate-600 transition-all focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-600"
              />
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="locked-password" className="auth-field-label text-slate-600">
              Password
            </label>
            <div className="relative">
              <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-ink-muted">
                <Lock className="h-4 w-4" strokeWidth={1.5} />
              </div>
              <input
                id="locked-password"
                type="password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
                autoComplete="current-password"
                className="w-full rounded-lg border border-slate-300 bg-slate-100 py-2.5 pl-10 pr-4 text-sm text-slate-900 placeholder-slate-600 transition-all focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-600"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={busy || !username.trim() || !password}
            className="flex w-full cursor-pointer items-center justify-center gap-2.5 ds-glass-pill px-4 py-3 text-xs font-bold uppercase tracking-[0.14em] transition-all active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600"
          >
            {busy ? (
              <>Opening database&hellip;</>
            ) : (
              <>
                Unlock
                <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
              </>
            )}
          </button>
        </form>

        <p className="mt-6 text-[11px] leading-relaxed text-slate-500">
          A forgotten password means the data cannot be opened. Ask an administrator to reset
          your password before trying every combination.
        </p>
      </section>
    </div>
  );
};
