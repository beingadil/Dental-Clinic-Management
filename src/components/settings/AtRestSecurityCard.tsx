/**
 * Settings → Database & Backup → Database security.
 *
 * One toggle for at-rest sealing (see db/atRestPolicy.ts). It does real work
 * only on click - nothing here polls or loads at boot, so it adds no startup
 * cost.
 *
 * Enabling asks for the CURRENT user's password first: the data key must be in
 * memory before the policy flips, otherwise the very next autosave would have
 * nothing to seal with. The file is sealed immediately after, so the next
 * start asks for the password once (the lock screen).
 *
 * Disabling rewrites the database as plaintext right away, so the operator
 * gets the fast boot they asked for from the very next launch.
 */
import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, KeyRound, Loader2, ShieldCheck, ShieldOff } from 'lucide-react';
import { useAppAuth } from '../../context/AppContext';
import { isAtRestEnabled, setAtRestEnabled } from '../../db/atRestPolicy';
import { currentDek, ensureUserKey, unlockAtRest } from '../../db/atRestSession';
import { migrateToEncryptedAtRest } from '../../db/atRestMigration';
import { persistEngineNow } from '../../db/persistence';
import { getDatabase, isDatabaseReady } from '../../db';

export const AtRestSecurityCard: React.FC = () => {
  const { user } = useAppAuth();
  const [enabled, setEnabled] = useState<boolean>(() => isAtRestEnabled());
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<null | 'on' | 'off'>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const enable = async () => {
    if (!password.trim()) {
      setNotice({ ok: false, text: 'Enter your password to enable encryption.' });
      return;
    }
    setBusy('on');
    setNotice(null);
    try {
      const at = await unlockAtRest(user?.username ?? '', password);
      if (at === 'wrong-password') {
        setNotice({ ok: false, text: 'That password did not open the data key.' });
        return;
      }
      if (at === 'no-key') {
        const made = user ? await ensureUserKey(user.id, user.username, password) : false;
        if (!made) {
          setNotice({ ok: false, text: 'An administrator who can unlock the database must sign in first.' });
          return;
        }
      }
      await migrateToEncryptedAtRest();
      // Flip the policy BEFORE the save so the write goes out sealed.
      setAtRestEnabled(true);
      const saved = isDatabaseReady() ? await persistEngineNow(getDatabase()) : true;
      setEnabled(true);
      setPassword('');
      setNotice({
        ok: true,
        text: saved
          ? 'Encryption is on. The database file is sealed; the next start asks for your password once.'
          : 'Encryption is on, but the file could not be rewritten yet — it will be sealed on the next save.',
      });
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'Could not enable encryption.' });
    } finally {
      setBusy(null);
    }
  };

  const disable = async () => {
    setBusy('off');
    setNotice(null);
    try {
      setAtRestEnabled(false);
      if (isDatabaseReady() && currentDek()) await persistEngineNow(getDatabase());
      setEnabled(false);
      setNotice({
        ok: true,
        text: 'Encryption is off. The database opens without a password stage; the app login still guards the UI.',
      });
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'Could not rewrite the database.' });
    } finally {
      setBusy(null);
    }
  };

  const pill = enabled
    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : 'bg-slate-100 text-slate-600 border-slate-200';

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          {enabled ? <ShieldCheck className="w-4 h-4 text-emerald-600" /> : <ShieldOff className="w-4 h-4 text-slate-500" />}
          <span className="text-xs font-bold text-slate-800">Database security</span>
          <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${pill}`}>
            {enabled ? 'Encrypted at rest' : 'Plain file'}
          </span>
        </div>
      </div>

      <p className="text-[11px] text-slate-500 leading-relaxed">
        {enabled
          ? 'The database file is sealed with AES-GCM. Every start asks for your password before the data can be read.'
          : 'The database is a plain SQLite file: the app opens instantly and the app login guards the UI. Anyone with access to this computer’s disk could read it without the password.'}
      </p>

      {!enabled ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <KeyRound className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void enable(); }}
              placeholder="Your password (needed to seal the data)"
              aria-label="Password to enable database encryption"
              className="w-full h-9 pl-8 pr-2 rounded-lg border border-slate-200 text-xs"
              autoComplete="current-password"
            />
          </div>
          <button
            type="button"
            onClick={() => void enable()}
            disabled={busy !== null}
            className="h-9 px-3 rounded-lg bg-slate-900 text-white text-xs font-bold hover:bg-slate-800 disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5"
          >
            {busy === 'on' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
            Enable encryption
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void disable()}
            disabled={busy !== null}
            className="h-9 px-3 rounded-lg border border-slate-300 text-slate-700 text-xs font-bold hover:bg-slate-50 disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5"
          >
            {busy === 'off' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldOff className="w-3.5 h-3.5" />}
            Turn off encryption
          </button>
          <span className="text-[10px] text-slate-400">Writes the plain database immediately.</span>
        </div>
      )}

      {notice && (
        <div className={`flex items-start gap-1.5 rounded-lg border px-2.5 py-2 text-[11px] font-semibold ${
          notice.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'
        }`}>
          {notice.ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" /> : <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
          <span className="min-w-0">{notice.text}</span>
        </div>
      )}
    </div>
  );
};
