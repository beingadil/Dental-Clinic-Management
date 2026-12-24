import React, { useState } from 'react';
import { useTransientMessage, TransientBanner } from '../common/useTransient';
import { useAppAuth, useAppActions } from '../../context/AppContext';
import { sessionsRepo } from '../../db/repos';
import {
  User,
  Lock,
  Check,
  Edit2,
  Mail,
  AtSign,
  MonitorSmartphone,
  LogOut,
  RefreshCw,
} from 'lucide-react';

/** TAB: MY ACCOUNT & SECURITY — read-only summary first, edit on demand. */
export const AccountTab: React.FC = () => {
  const { user, users } = useAppAuth();
  const { updateUser, changePassword, logout } = useAppActions();

  /* Sessions this account holds. A session is a row in SQLite and the token in
     localStorage is only a pointer to it, so the list is read from the DB and
     refreshed after every revoke - never derived from React state. */
  const readSessions = () => {
    try {
      return user ? sessionsRepo.forUser(user.id) : [];
    } catch {
      return [];
    }
  };
  const [sessions, setSessions] = useState(readSessions);
  const currentToken = (() => {
    try {
      const raw = localStorage.getItem('dsw_session_token') ?? sessionStorage.getItem('dsw_session_token');
      return JSON.parse(raw || 'null') as string | null;
    } catch {
      return null;
    }
  })();

  const revokeSession = (token: string) => {
    try { sessionsRepo.delete(token); } catch { /* best-effort */ }
    /* Revoking the session in use is a logout, not a list refresh. */
    if (token === currentToken) { logout(); return; }
    setSessions(readSessions());
  };

  const revokeEverywhere = () => {
    if (!user) return;
    try { sessionsRepo.deleteForUser(user.id); } catch { /* best-effort */ }
    logout();
  };

  const fmt = (iso: string) => {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? iso : d.toLocaleString();
  };

  const [isEditing, setIsEditing] = useState(false);
  const [accountForm, setAccountForm] = useState({
    name: user?.name || '',
    username: user?.username || '',
    email: user?.email || '',
    currentPassword: '',
    newPassword: '',
    confirmPassword: ''
  });
  const [accountMsg, flashAccountMsg, clearAccountMsg] = useTransientMessage(4000);

  const roleLabel = user?.role || 'User';
  const roleTone =
    roleLabel === 'Super Admin'
      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
      : roleLabel === 'Clinic Entry Manager'
      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
      : 'bg-amber-50 text-amber-700 border-amber-200';

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    clearAccountMsg();
    if (!user) return;

    const wanted = accountForm.username.trim();
    if (wanted && wanted !== user.username) {
      const taken = users.some((u) => u.id !== user.id && u.username?.toLowerCase() === wanted.toLowerCase());
      if (taken) {
        flashAccountMsg('error', 'That username is already taken.');
        return;
      }
    }

    if (accountForm.newPassword) {
      if (accountForm.newPassword !== accountForm.confirmPassword) {
        flashAccountMsg('error', 'New passwords do not match.');
        return;
      }
      const res = await changePassword(user.id, accountForm.currentPassword, accountForm.newPassword);
      if (!res.success) {
        flashAccountMsg('error', res.message);
        return;
      }
    }

    try {
      await updateUser(user.id, {
        name: accountForm.name,
        username: wanted,
        email: accountForm.email
      });
    } catch {
      /* Keep the form open with the entered values: nothing was saved. */
      flashAccountMsg('error', 'Could not update the account. Please try again.');
      return;
    }

    flashAccountMsg('success', 'Account settings & credentials updated successfully!');
    setAccountForm((prev) => ({ ...prev, currentPassword: '', newPassword: '', confirmPassword: '' }));
    setIsEditing(false);
  };

  const cancelEdit = () => {
    setAccountForm({
      name: user?.name || '',
      username: user?.username || '',
      email: user?.email || '',
      currentPassword: '',
      newPassword: '',
      confirmPassword: ''
    });
    clearAccountMsg();
    setIsEditing(false);
  };

  return (
    <div className="ms-panel p-6 space-y-5">
      <header className="set-tab-head justify-between">
        <div className="flex items-start gap-3 min-w-0">
          <span className="set-tab-icon">
            <User className="w-5 h-5" />
          </span>
          <div className="min-w-0">
            <h2 className="set-tab-title">My Account &amp; Security</h2>
            <p className="set-tab-sub">Display name, login username, email and sign-in password for this account.</p>
          </div>
        </div>
        {!isEditing && (
          <button
            type="button"
            onClick={() => setIsEditing(true)}
            className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Edit2 className="w-3.5 h-3.5" /> Edit
          </button>
        )}
      </header>

      <TransientBanner message={accountMsg} className="rounded-2xl font-semibold" />

      {!isEditing ? (
        /* Read-only summary */
        <div className="space-y-3">
          <div className="set-inset flex items-center gap-4">
            <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white font-bold text-lg flex items-center justify-center shrink-0">
              {user?.name ? user.name.charAt(0).toUpperCase() : 'U'}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-bold text-slate-900 truncate">{user?.name || '—'}</span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${roleTone}`}>
                  {roleLabel}
                </span>
              </div>
              <div className="flex items-center gap-3 mt-1 text-xs text-slate-500 flex-wrap">
                <span className="flex items-center gap-1">
                  <AtSign className="w-3 h-3" /> {user?.username || '—'}
                </span>
                <span className="flex items-center gap-1">
                  <Mail className="w-3 h-3" /> {user?.email || '—'}
                </span>
              </div>
            </div>
          </div>
          <p className="text-xs text-slate-500">
            Click <strong>Edit</strong> above to change your display name, username, email, or security password.
          </p>
        </div>
      ) : (
        <form
          onSubmit={handleSave}
          className="space-y-5"
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Full Display Name</label>
              <input
                type="text"
                required
                value={accountForm.name}
                onChange={(e) => setAccountForm({ ...accountForm, name: e.target.value })}
                className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Login Username</label>
              <input
                type="text"
                required
                value={accountForm.username}
                onChange={(e) => setAccountForm({ ...accountForm, username: e.target.value })}
                className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white font-mono"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">Email Address</label>
              <input
                type="email"
                required
                value={accountForm.email}
                onChange={(e) => setAccountForm({ ...accountForm, email: e.target.value })}
                className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white"
              />
            </div>
          </div>

          <section className="set-section space-y-4">
            <h3 className="set-section-title flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5" /> Password
            </h3>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">Current Password</label>
                <input
                  type="password"
                  placeholder="Enter current password"
                  value={accountForm.currentPassword}
                  onChange={(e) => setAccountForm({ ...accountForm, currentPassword: e.target.value })}
                  className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">New Password</label>
                <input
                  type="password"
                  placeholder="New password"
                  value={accountForm.newPassword}
                  onChange={(e) => setAccountForm({ ...accountForm, newPassword: e.target.value })}
                  className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">Confirm New Password</label>
                <input
                  type="password"
                  placeholder="Confirm new password"
                  value={accountForm.confirmPassword}
                  onChange={(e) => setAccountForm({ ...accountForm, confirmPassword: e.target.value })}
                  className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white"
                />
              </div>
            </div>
          </section>

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={cancelEdit}
              className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition-all cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-6 py-2.5 ds-glass-pill font-bold text-xs transition-all flex items-center gap-2 cursor-pointer"
            >
              <Check className="w-4 h-4" />
              <span>Save Profile Changes</span>
            </button>
          </div>
        </form>
      )}

      {/* Sessions: every live token this account holds, with the current one
          marked. Revoking a session is what makes a stolen/forgotten token
          useless without changing the password. */}
      <section className="set-section space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="set-section-title flex items-center gap-1.5">
            <MonitorSmartphone className="w-3.5 h-3.5" /> Active sessions
          </h3>
          <button
            type="button"
            onClick={() => setSessions(readSessions())}
            className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-semibold rounded-lg flex items-center gap-1 cursor-pointer transition-colors"
          >
            <RefreshCw className="w-3 h-3" /> Refresh
          </button>
        </div>
        <p className="text-[11px] text-slate-500">
          Each row is a signed-in window or device. Sessions expire after 30 days without use.
        </p>
        <div className="space-y-2">
          {sessions.map((s) => (
            <div key={s.token} className="set-inset flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-bold text-slate-800 flex items-center gap-2">
                  {s.token === currentToken ? 'This device' : 'Signed-in device'}
                  {s.token === currentToken && (
                    <span className="px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                      current
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500">
                  Started {fmt(s.created_at)} · Expires {fmt(s.expires_at)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => revokeSession(s.token)}
                className="px-2.5 py-1 text-[11px] font-semibold rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50 cursor-pointer transition-colors whitespace-nowrap"
              >
                Revoke
              </button>
            </div>
          ))}
          {sessions.length === 0 && (
            <p className="text-xs text-slate-500">No live sessions on record.</p>
          )}
        </div>
        <button
          type="button"
          onClick={revokeEverywhere}
          className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-lg flex items-center gap-1.5 cursor-pointer transition-colors"
        >
          <LogOut className="w-3.5 h-3.5" /> Sign out everywhere
        </button>
      </section>
    </div>
  );
};