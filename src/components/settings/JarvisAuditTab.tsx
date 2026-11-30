/**
 * JarvisAuditTab — read-only display of every AI action Jarvis performed.
 *
 * Each entry shows: timestamp, user, action kind, target, risk level,
 * confirmed status, and before/after values (when available).
 * Never mutates — this is an audit trail, not a control surface.
 */
import React, { useMemo } from 'react';
import { Activity, ShieldCheck, Search } from 'lucide-react';
import { useJarvisAuditLog } from '../../services/jarvisAudit';
import { formatDate } from '../../utils/dateUtils';

const RISK_META: Record<'read' | 'write' | 'destructive', { label: string; color: string; icon: React.ComponentType<{ className?: string }> }> = {
  read: { label: 'Read', color: 'text-blue-500 bg-blue-50 border-blue-200', icon: Activity },
  write: { label: 'Write', color: 'text-amber-500 bg-amber-50 border-amber-200', icon: Activity },
  destructive: { label: 'Destructive', color: 'text-rose-500 bg-rose-50 border-rose-200', icon: ShieldCheck },
};

/** Short label for an action + target, e.g. "payment · DS-0001" → "payment DS-0001". */
const actionLabel = (entry: ReturnType<typeof useJarvisAuditLog>[number]): string => {
  const action = entry.action || 'action';
  const target = entry.target || '';
  if (!target) return action;
  return `${action} ${target}`;
};

/**
 * What changed, in one line: "status: ready → delivered".
 *
 * Writes record field snapshots (before) and the intended values (after), so a
 * diff reads better than two stringified objects in an 80px column. Older
 * scalars and commands without a snapshot fall back to plain before → after.
 */
const changesSummary = (entry: ReturnType<typeof useJarvisAuditLog>[number]): string => {
  const b = entry.before, a = entry.after;
  if (b === undefined || b === null || a === undefined || a === null) return '';
  const fmt = (v: unknown) => (typeof v === 'number' ? v.toLocaleString() : String(v).slice(0, 40));
  const isPlain = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (isPlain(b) && isPlain(a)) {
    const keys = Array.from(new Set([...Object.keys(b as object), ...Object.keys(a as object)]));
    const diffs = keys
      .filter((k) => JSON.stringify((b as Record<string, unknown>)[k]) !== JSON.stringify((a as Record<string, unknown>)[k]))
      .map((k) => `${k}: ${fmt((b as Record<string, unknown>)[k] ?? '—')} → ${fmt((a as Record<string, unknown>)[k] ?? '—')}`);
    return diffs.join('; ');
  }
  return `${fmt(b)} → ${fmt(a)}`;
};

export const JarvisAuditTab: React.FC = () => {
  const log = useJarvisAuditLog();

  const sorted = useMemo(
    () => [...log].sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime()),
    [log],
  );

  return (
    <div className="max-w-4xl ms-panel p-6 space-y-5">
      <header className="set-tab-head">
        <span className="set-tab-icon">
          <Activity className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h2 className="set-tab-title">Jarvis Audit</h2>
          <p className="set-tab-sub">
            Every AI action — who, what, where, and whether it was confirmed. Read-only.
          </p>
        </div>
      </header>

      {sorted.length === 0 ? (
        <div className="rounded-2xl border-2 border-dashed border-slate-200 p-10 text-center">
          <Search className="mx-auto w-8 h-8 text-slate-300 mb-2" />
          <p className="text-sm font-bold text-slate-700">No AI actions logged yet.</p>
          <p className="text-xs text-slate-400 mt-1">
            Tell Jarvis to do something: “Open the general ledger”, “Record payment of PKR 1,000 for Mir Dental”.
          </p>
        </div>
      ) : (
        <div className="ms-panel overflow-hidden">
          <div className="grid grid-cols-[110px_90px_1fr_90px_70px_60px_80px] px-4 py-3 text-[10px] font-bold uppercase tracking-widest text-slate-400 bg-slate-50 border-b border-slate-200">
            <div>Time</div>
            <div>User</div>
            <div>Action</div>
            <div>Risk</div>
            <div>Confirmed</div>
            <div></div>
            <div>Changes</div>
          </div>
          <div className="divide-y divide-slate-100">
            {sorted.map((entry, i) => {
              const meta = RISK_META[entry.risk] || RISK_META.read;
              const label = actionLabel(entry);
              const changes = changesSummary(entry);
              return (
                <div
                  key={`${entry.ts}-${i}`}
                  className="grid grid-cols-[110px_90px_1fr_90px_70px_60px_80px] items-start px-4 py-3 hover:bg-slate-50 transition-colors"
                >
                  <div className="text-[11px] font-mono text-slate-500 pt-0.5">
                    {formatDate(entry.ts)}
                  </div>
                  <div className="text-[11px] font-mono font-semibold text-slate-700 whitespace-nowrap pt-0.5">
                    {entry.userId || '-'}
                  </div>
                  <div className="text-[11px] font-mono font-bold text-slate-900 pt-0.5 line-clamp-2" title={label}>
                    {label}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <meta.icon className={`w-3 h-3 ${meta.color.split(' ')[0]}`} />
                    <span className={`text-[9px] px-2 py-0.5 rounded border font-bold uppercase tracking-wider ${meta.color}`}>
                      {meta.label}
                    </span>
                  </div>
                  <div className="pt-0.5">
                    <span className={`text-[9px] px-2 py-0.5 rounded-full font-bold uppercase tracking-wider border ${entry.failed ? 'bg-rose-50 text-rose-600 border-rose-200' : entry.confirmed ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-slate-50 text-slate-400 border-slate-200'}`}>
                      {entry.failed ? 'Failed' : entry.confirmed ? 'Yes' : '—'}
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400 pt-0.5">#{sorted.length - i}</div>
                  <div className="text-[10px] font-mono text-slate-500 pt-0.5" title={changes || '—'}>
                    {changes || '—'}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="set-inset flex gap-2">
        <Search className="w-4 h-4 text-ink-muted shrink-0 mt-0.5" />
        <p className="text-[11px] text-ds-muted">
          The log is in-memory and rolls over at 100 entries. It fills as voice commands execute.
        </p>
      </div>
    </div>
  );
};
