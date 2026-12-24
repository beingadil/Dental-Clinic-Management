import React, { useState } from 'react';
import { Key, ShieldCheck } from 'lucide-react';
import { useAppAuth, useAppActions, useAppToast } from '../../context/AppContext';
import { Modal } from '../common/ui';
import { can } from '../../services/permissions';

interface AtRestMigrationDialogProps {
  /** Active accounts with no wrapped key - none of them can open the database yet. */
  accounts: { id: string; name: string; username: string }[];
  onDone: () => void;
}

/**
 * What the administrator must read after the database is first encrypted.
 *
 * Every account except the one that just signed in has no key, so their next
 * sign-in can only fail. The dialog offers the same Reset Password action the
 * Users tab does (updateUser rewraps the key), and refuses to close until the
 * list has been acknowledged - a dismissed dialog would leave staff locked out
 * with no explanation.
 */
export const AtRestMigrationDialog: React.FC<AtRestMigrationDialogProps> = ({ accounts, onDone }) => {
  const { user } = useAppAuth();
  const { updateUser } = useAppActions();
  const { showToast } = useAppToast();
  const [noted, setNoted] = useState(false);
  const [resetId, setResetId] = useState<string | null>(null);
  const [resetValue, setResetValue] = useState('');
  const [resetDone, setResetDone] = useState<Record<string, boolean>>({});

  const mayReset = can(user, 'users:manage');
  const account = accounts.find((a) => a.id === resetId) ?? null;

  const close = () => {
    if (noted) onDone();
  };

  return (
    <Modal
      open
      onClose={close}
      hideClose={!noted}
      label="Database encrypted"
      maxWidth="max-w-lg"
      header={
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-emerald-600" />
          <h3 className="text-sm font-extrabold text-slate-900">Your database is now encrypted</h3>
        </div>
      }
    >
      <div className="space-y-4 p-6 pt-4">
        <p className="text-xs leading-relaxed text-slate-600">
          The database on this computer is now encrypted, and it opens with a password. The
          accounts below do not have a key for it yet, so they cannot sign in until an
          administrator resets their password.
        </p>

        <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
          {accounts.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-xs font-bold text-slate-900">{a.name}</p>
                <p className="truncate font-mono text-[11px] text-slate-500">{a.username}</p>
              </div>
              {resetDone[a.id] ? (
                <span className="shrink-0 text-[11px] font-bold text-emerald-700">Password reset</span>
              ) : mayReset ? (
                <button
                  type="button"
                  onClick={() => {
                    setResetId(a.id);
                    setResetValue('');
                  }}
                  className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-200"
                >
                  <Key className="h-3.5 w-3.5" /> Reset Password
                </button>
              ) : (
                <span className="shrink-0 text-[11px] text-slate-400">Ask an administrator</span>
              )}
            </li>
          ))}
        </ul>

        {account && (
          <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50 p-3">
            <p className="text-xs font-semibold text-slate-700">
              New password for <span className="font-mono">{account.username}</span>
            </p>
            <div className="flex gap-2">
              <input
                type="password"
                value={resetValue}
                onChange={(e) => setResetValue(e.target.value)}
                placeholder="Enter new password"
                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white p-2 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-brand-600"
              />
              <button
                type="button"
                disabled={!resetValue}
                onClick={() => {
                  updateUser(account.id, { password: resetValue });
                  setResetDone((prev) => ({ ...prev, [account.id]: true }));
                  setResetId(null);
                  setResetValue('');
                  showToast('Password reset - that account can now open the database.', 'success');
                }}
                className="shrink-0 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold ds-glass-pill disabled:cursor-not-allowed disabled:opacity-50"
              >
                Update
              </button>
            </div>
          </div>
        )}

        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3">
          <input
            type="checkbox"
            checked={noted}
            onChange={(e) => setNoted(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600 focus:ring-brand-600"
          />
          <span className="text-xs font-medium leading-relaxed text-amber-900">
            I have noted which accounts need a password reset.
          </span>
        </label>

        <div className="flex justify-end">
          <button
            type="button"
            disabled={!noted}
            onClick={onDone}
            className="cursor-pointer rounded-xl px-4 py-2 text-xs font-bold ds-glass-pill disabled:cursor-not-allowed disabled:opacity-50"
          >
            Done
          </button>
        </div>
      </div>
    </Modal>
  );
};
